#!/bin/bash
#
# Quox System Backup Script — Phase D.1b
# Backs up all 22 critical components for zero-data-loss disaster recovery
#
# Usage: backup-quox.sh [--full|--quick|--list]
#   --full   Full backup including git repos (default)
#   --quick  Quick backup - data only, no git repos
#   --list   List existing backups
#

set -euo pipefail

# Configuration
# BACKUP_ROOT is env-overridable for deploys that don't live under /opt/quoxcore
# (e.g. /opt/quoxcore on prod boxes). runBackupProcess (backups.js) sets it and
# passes it through; a bare /opt/quoxcore box without the /opt/quoxcore bind
# mount MUST override this or the backup archive has nowhere valid to land.
BACKUP_ROOT="${BACKUP_ROOT:-/opt/quoxcore/backups}"
# CONTAINER_PREFIX names the stack this run targets. The default install's
# containers are quox-auth / quox-collector / ... and its qdrant volume is
# quox-qdrant-data; a rehearsal or second stack on the same box uses another
# prefix (the G2d restore drill uses "gtm"). Host paths are NOT prefixed — only
# docker container names and docker volume names are.
CONTAINER_PREFIX="${CONTAINER_PREFIX:-quox}"
TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_DIR="${BACKUP_ROOT}/${TIMESTAMP}"
LOG_FILE="${BACKUP_ROOT}/backup.log"
RETENTION_DAYS=30
# ARCHIVE ENCRYPTION (ENQRYPT-SEC, FND_01M6XXGZ337BJ4T0GMBJ050M1P, 2026-11-08).
# The archive holds .env (MASTER_ENCRYPTION_KEY) and SSH keys, so it is
# encrypted with age to the PUBLIC keys listed in this file, one age1... per
# line. The private key never lives on this server. The default sits under
# /opt/quoxcore, which the auth container bind-mounts (/opt/quoxcore:/opt/quoxcore)
# and which its job containers inherit, so the scheduler sees the same file as
# the host. No file means a plaintext archive with a loud warning every run
# (no backup at all is worse); a configured file that cannot be honoured
# (unreadable, or age not installed) fails the run instead of silently writing
# plaintext. See docs/RESTORE_RUNBOOK.md, "Encrypted archives".
BACKUP_AGE_RECIPIENTS="${BACKUP_AGE_RECIPIENTS:-/opt/quoxcore/.config/quox/backup-age-recipients.txt}"

# SINGLE-RUN LOCK (2026-08-19).
#
# There was none, and nothing else prevented overlap. The stale marker in
# services/auth/routes/backups.js only updates a DB ROW after 30 minutes; it
# never kills the process. So the 02:00 run on 2026-08-19 was still writing its
# tarball at 14:09 while its row said "failed", and the next scheduled run was
# free to start on top of it. Two concurrent backups double the IO and the disk
# for no benefit, on a box whose builds were already degrading under disk
# pressure.
#
# Non-blocking for quick runs on purpose: a second quick should EXIT saying why,
# not queue up behind a job that may have hours left. Full runs wait (see below).
LOCK_FILE="${BACKUP_ROOT}/.backup-quox.lock"
mkdir -p "$BACKUP_ROOT"
# 9<> not 9>: `>` TRUNCATES on open, so a second run wiped the holder pid
# before it could read it and the refusal message said "held by pid " with
# nothing after it. The pid IS the diagnostic here.
exec 9<>"$LOCK_FILE"
# A FULL backup must never be lost to the lock (2026-10-25 03:02 Weekly Full was
# recorded failed after 5s because the 02:00 quick was still running, so the week
# had no full). A full therefore WAITS for the holder, bounded: at most
# BACKUP_FULL_LOCK_WAIT_SECS (default 2700: 45 min, so wait plus a ~70 min full stays inside the 180 min container deadline) and never past 07:30 UTC, so it
# cannot collide with the Sunday 08:00 UTC PBS window. A quick stays non-blocking.
# >>> lock-wait (extracted verbatim by the unit test)
lock_wait_secs() {
    local mode_arg=${1:-full} now=${2:-$(date -u +%s)} cap=${BACKUP_FULL_LOCK_WAIT_SECS:-2700}
    case "$mode_arg" in --quick|-q|--list|-l) echo 0; return 0 ;; esac
    local cutoff left
    cutoff=$(date -u -d "@$now" +%Y-%m-%d)
    cutoff=$(date -u -d "${cutoff} 07:30:00" +%s)
    left=$(( cutoff - now ))
    [ "$left" -lt 0 ] && left=0
    [ "$left" -gt "$cap" ] && left=$cap
    echo "$left"
}
# <<< lock-wait
LOCK_WAIT=$(lock_wait_secs "${1:-full}")
if [ "$LOCK_WAIT" -gt 0 ]; then
    flock -w "$LOCK_WAIT" 9 && LOCK_OK=1 || LOCK_OK=0
else
    flock -n 9 && LOCK_OK=1 || LOCK_OK=0
fi
if [ "$LOCK_OK" != "1" ]; then
    holder=$(head -n1 "$LOCK_FILE" 2>/dev/null || true)
    holder=${holder:-unknown}
    echo "backup-quox: another backup is already running (pid ${holder}); refusing to start a second (waited ${LOCK_WAIT}s)." >&2
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) SKIPPED - lock held by pid ${holder} (waited ${LOCK_WAIT}s)" >> "$LOG_FILE" 2>/dev/null || true
    exit 0
fi
: >"$LOCK_FILE"
echo $$ >&9

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Logging function
log() {
    local level=$1
    shift
    local msg="[$(date '+%Y-%m-%d %H:%M:%S')] [$level] $*"
    echo -e "$msg" | tee -a "$LOG_FILE"
}

info() { log "INFO" "$*"; }
warn() { log "WARN" "${YELLOW}$*${NC}"; }
error() { log "ERROR" "${RED}$*${NC}"; }
success() { log "OK" "${GREEN}$*${NC}"; }

# ----------------------------------------------------------------------------
# STORE LEDGER (2026-09-17, G2d)
#
# restore-quox.sh cannot rebuild an instance from a static list of what a backup
# is SUPPOSED to contain — it needs what this run actually did. Every capture
# path records itself here, including the ones that skipped or failed, because a
# store that is silently absent from the manifest is indistinguishable from a
# store that was never meant to be there. Emitted as manifest.json .stores[].
#
# Fields: name|kind(sqlite|postgres|volume|dir)|file(relative to run dir)|
#         status(ok|skipped|failed)|extra(raw JSON k/v fragment, no leading comma)
# ----------------------------------------------------------------------------
STORE_RECORDS=()
record_store() {
    local name=$1 kind=$2 file=$3 status=$4 extra=${5:-}
    # First write wins. The call sites guard themselves with `|| { record ... }`
    # fallbacks, so a capture function that recorded its own outcome and THEN
    # returned non-zero would otherwise emit the same store twice and leave the
    # restore engine to guess which entry is true.
    local existing
    for existing in ${STORE_RECORDS[@]+"${STORE_RECORDS[@]}"}; do
        [ "${existing%%|*}" = "$name" ] && return 0
    done
    STORE_RECORDS+=("${name}|${kind}|${file}|${status}|${extra}")
    return 0
}

# ----------------------------------------------------------------------------
# QUICK vs FULL (daily-backup creep, 2026-10-29)
#
# The daily --quick run defers the biggest regenerable or ledger stores to the
# weekly --full: quoxflow-evidence, Qdrant, and the volt + ward ledgers. A
# deferred store is recorded with status "deferred" (and deferred_to "full") so
# verify/restore and a human reading the manifest can tell "absent on purpose"
# from "missing". restore-quox.sh only restores status "ok" stores, so a deferred
# store is left untouched on restore. classify_degraded does not count it.
# ----------------------------------------------------------------------------
BACKUP_MODE="full"
DEFERRED_TO_FULL=()
# QUICK_DEFERRED_STORES: the ONE list of stores a quick run defers, as "store|docker volume|path in
# volume" (a trailing * globs sqlite -wal/-shm). estimate_backup_data_bytes subtracts exactly these
# in quick mode, and defer_to_full warns on any store missing here, so the two cannot drift.
QUICK_DEFERRED_STORES=(
    "qdrant_data|${CONTAINER_PREFIX}-qdrant-data|_data"
    "volt_db|${CONTAINER_PREFIX}-collector-data|_data/volt.db*"
    "ward_db|${CONTAINER_PREFIX}-collector-data|_data/ward.db*"
    "quoxflow-evidence|${CONTAINER_PREFIX}-quoxflow-data|_data/evidence"
)
defer_to_full() {
    local name=$1 kind=$2 file=$3 extra=${4:-}
    case " ${QUICK_DEFERRED_STORES[*]} " in
        *" ${name}|"*) ;;
        *) warn "defer_to_full: $name is not in QUICK_DEFERRED_STORES; the quick preflight will over-estimate" ;;
    esac
    record_store "$name" "$kind" "$file" "deferred" "\"deferred_to\":\"full\"${extra:+,${extra}}"
    DEFERRED_TO_FULL+=("$name")
    info "Quick backup: $name deferred to the weekly full backup"
    return 0
}

# ----------------------------------------------------------------------------
# REQUIRED vs OPTIONAL components (GRIPE-710)
#
# A backup that skips a REQUIRED component must not report plain success: the
# nightly run used to say "completed" + "verify valid" while the evidence chain
# (volt_db), the memory store and quoxflow evidence were not in the archive.
# If any REQUIRED component is not "ok" the manifest gets "degraded": true plus
# "skipped_required", and the script exits 2 (EXIT_DEGRADED) AFTER the archive
# is built, so the archive is kept and marked rather than discarded.
#
# REQUIRED: auth db, collector aee/volt/ward dbs, quoxbrain db, memory store
#           (memory_db; + quox-memory where BACKUP_REQUIRE_QUOX_MEMORY=1), quoxflow evidence.
# OPTIONAL: ssh keys, claude config, bastion audit logs, dashboard-data, and
#           everything else (skip is recorded, never degrades the run).
# ----------------------------------------------------------------------------
EXIT_DEGRADED=2
COMPONENT_RECORDS=()   # name|status(ok|skipped|failed)|reason  (non-store components)
record_component() {
    COMPONENT_RECORDS+=("${1}|${2}|${3:-}")
    return 0
}

# >>> degraded-classifier (extracted verbatim by the bash unit test)
# quox#1024: quox-memory is the dev box's live memory data dir; a customer install keeps memory in
# memory_db. Whether it is REQUIRED comes from deployment config (BACKUP_REQUIRE_QUOX_MEMORY=1, set by the
# dev box), never from the path existing, so a dev box that LOSES it still goes degraded (GRIPE-710)
# while a public install without it can finish 'completed' and verify.
REQUIRED_COMPONENTS=(auth_db collector_aee_db volt_db ward_db quoxbrain_db memory_db quoxflow-evidence)
[ "${BACKUP_REQUIRE_QUOX_MEMORY:-0}" = "1" ] && REQUIRED_COMPONENTS+=(quox-memory)
DEGRADED=false
SKIPPED_REQUIRED=()
DEGRADED_REASONS=()
VOLT_SKIP_MSG=""
# classify_degraded — scan STORE_RECORDS (name|kind|file|status|extra) and
# COMPONENT_RECORDS (name|status|reason). Any REQUIRED name that is not "ok",
# or never recorded at all, is skipped-required. Sets DEGRADED,
# SKIPPED_REQUIRED, DEGRADED_REASONS. Pure: no I/O.
classify_degraded() {
    DEGRADED=false
    SKIPPED_REQUIRED=()
    DEGRADED_REASONS=()
    local req rec name status reason found
    for req in "${REQUIRED_COMPONENTS[@]}"; do
        found=""
        for rec in ${STORE_RECORDS[@]+"${STORE_RECORDS[@]}"}; do
            IFS='|' read -r name _ _ status _ <<< "$rec"
            if [ "$name" = "$req" ]; then found="$status"; reason="store $status"; break; fi
        done
        # Deliberately deferred to the weekly full by a quick run: not a skip.
        if [ "$found" = "deferred" ]; then continue; fi
        if [ -z "$found" ]; then
            for rec in ${COMPONENT_RECORDS[@]+"${COMPONENT_RECORDS[@]}"}; do
                IFS='|' read -r name status reason <<< "$rec"
                if [ "$name" = "$req" ]; then found="$status"; break; fi
            done
        fi
        if [ -z "$found" ]; then found="missing"; reason="never attempted"; fi
        if [ "$found" != "ok" ]; then
            DEGRADED=true
            SKIPPED_REQUIRED+=("$req")
            if [ "$req" = "volt_db" ] && [ -n "$VOLT_SKIP_MSG" ]; then
                DEGRADED_REASONS+=("$VOLT_SKIP_MSG")
            else
                DEGRADED_REASONS+=("${req}: ${found} (${reason:-no reason recorded})")
            fi
        fi
    done
    return 0
}
# <<< degraded-classifier

# json_str_array — print args as a JSON array of strings (no escaping beyond
# backslash and double quote, which is all our reason strings can contain).
json_str_array() {
    local out="" a
    for a in "$@"; do
        a=${a//\\/\\\\}; a=${a//\"/\\\"}
        out="${out:+${out}, }\"${a}\""
    done
    echo "[${out}]"
}

# Ensure backup directory exists, restrictively — archives contain auth.db
# and .env (master encryption key). New files default to owner-only and the
# root dir is not group/world traversable. (restoreValidation.test.js asserts
# both lines; the assertions predated the implementation — DASH-TES 2026-07-04.)
umask 077
mkdir -p "$BACKUP_ROOT"
chmod 700 "$BACKUP_ROOT"

# List backups
list_backups() {
    echo "Available backups in $BACKUP_ROOT:"
    echo "========================================"
    if [ -d "$BACKUP_ROOT" ]; then
        for dir in "$BACKUP_ROOT"/*/; do
            if [ -d "$dir" ]; then
                name=$(basename "$dir")
                size=$(du -sh "$dir" 2>/dev/null | cut -f1)
                echo "  $name  ($size)"
            fi
        done
        # Also list archives: age-encrypted (.tar.gz.age) and legacy plaintext (.tar.gz)
        for archive in "$BACKUP_ROOT"/*.tar.gz.age; do
            if [ -f "$archive" ]; then
                name=$(basename "$archive")
                size=$(du -sh "$archive" 2>/dev/null | cut -f1)
                echo "  $name  ($size, encrypted)"
            fi
        done
        for archive in "$BACKUP_ROOT"/*.tar.gz; do
            if [ -f "$archive" ]; then
                name=$(basename "$archive")
                size=$(du -sh "$archive" 2>/dev/null | cut -f1)
                echo "  $name  ($size, UNENCRYPTED)"
            fi
        done
        echo ""
        echo "Total backup size: $(du -sh "$BACKUP_ROOT" 2>/dev/null | cut -f1)"
    else
        echo "No backups found."
    fi
}

# ============================================================================
# SAFE BACKUP METHODS
# ============================================================================

# backup_component — rsync or copy a host path
backup_component() {
    local name=$1
    local src=$2
    local dest="${BACKUP_DIR}/${name}"
    # optional "info" mode (3rd arg): a missing source is an expected condition,
    # logged as info and recorded skipped, not a warning.
    local absent_is_info=${3:-}

    if [ -e "$src" ] && [ -r "$src" ]; then
        info "Backing up $name from $src"
        mkdir -p "$dest"

        if [ -d "$src" ]; then
            if rsync -a --exclude='node_modules' --exclude='.git' --exclude='__pycache__' \
                  --exclude='*.log' --exclude='*.tmp' "$src/" "$dest/" 2>/dev/null; then
                success "Backed up $name ($(du -sh "$dest" | cut -f1))"
                record_component "$name" "ok" ""
            else
                warn "Skipping $name — rsync failed (permission denied?)"
                record_component "$name" "failed" "rsync failed (permission denied?) for $src"
            fi
        else
            if cp "$src" "$dest/" 2>/dev/null; then
                success "Backed up $name ($(du -sh "$dest" | cut -f1))"
                record_component "$name" "ok" ""
            else
                warn "Skipping $name — copy failed (permission denied?)"
                record_component "$name" "failed" "copy failed (permission denied?) for $src"
            fi
        fi
    elif [ -n "$absent_is_info" ] && [ ! -e "$src" ]; then
        info "Skipping $name (optional): path does not exist: $src"
        record_component "$name" "skipped" "optional, path absent: $src"
    else
        warn "Skipping $name - path not found or not readable: $src"
        record_component "$name" "skipped" "path not found or not readable: $src"
    fi
}

# backup_sqlite — safe SQLite backup via docker exec sqlite3 .backup (WAL-safe)
# Usage: backup_sqlite <name> <container> <db_path_in_container> [compose_service]
# compose_service is recorded in the manifest so restore-quox.sh can resolve the
# same target on a DIFFERENT box, where the container id will not match.
# >>> sqlite-capture (extracted verbatim by scripts/tests/backup-resilience.test.sh)
# container_ready <id>: running AND accepting exec (a container mid-recreate
# can report Running before exec works).
container_ready() {
    [ -n "${1:-}" ] || return 1
    docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null | grep -q true \
        && docker exec "$1" true >/dev/null 2>&1
}
# container_still <id> <service>: the service still resolves to this same,
# ready container (false if it was recreated or is down).
container_still() {
    local now
    now=$(get_container "$2" 2>/dev/null) || return 1
    [ "$now" = "$1" ] && container_ready "$1"
}
# wait_for_service <service>: print the service's container id once it is
# ready, polling every 10s for at most BACKUP_CONTAINER_WAIT seconds (600).
wait_for_service() {
    local service=$1 max=${BACKUP_CONTAINER_WAIT:-600} waited=0 c
    while :; do
        if c=$(get_container "$service" 2>/dev/null) && container_ready "$c"; then
            echo "$c"; return 0
        fi
        [ "$waited" -ge "$max" ] && return 1
        sleep 10
        waited=$((waited + 10))
    done
}
# sqlite_timeout_for <container> <db_path> <base>: the copy ceiling, scaled to the database size
# (200s per started GiB, never below <base>). A fixed 400s fit quoxbrain.db at 1.9G and stopped
# fitting at 3.5G (2026-10-14/15). Unknown size falls back to <base>.
sqlite_timeout_for() {
    local container=$1 db_path=$2 base=$3 bytes t
    bytes=$(docker exec "$container" stat -c %s "$db_path" 2>/dev/null) || bytes=""
    case "$bytes" in ''|*[!0-9]*) echo "$base"; return 0 ;; esac
    t=$(( (bytes / 1073741824 + 1) * 200 ))
    if [ "$t" -gt "$base" ]; then echo "$t"; else echo "$base"; fi
}

# lowprio_prefix <container>: echo the idle-I/O + low-CPU command prefix the
# container supports (ionice -c3 nice -n 19, else nice -n 19, else nothing).
# Probed once per container (cache filled in the main shell by lowprio_probe).
# Heavy per-DB steps run under it so a backup cannot saturate the host disk
# and starve live services (collector freezes, 2026-10-24).
declare -A LOWPRIO_CACHE=()
lowprio_probe() {
    local c=$1 p=""
    [ -n "${LOWPRIO_CACHE[$c]+x}" ] && return 0
    if docker exec "$c" sh -c 'command -v ionice >/dev/null 2>&1 && ionice -c3 true >/dev/null 2>&1' 2>/dev/null; then
        p="ionice -c3 nice -n 19"
    elif docker exec "$c" sh -c 'command -v nice >/dev/null 2>&1' 2>/dev/null; then
        p="nice -n 19"
    fi
    LOWPRIO_CACHE[$c]=$p
}
lowprio_prefix() { echo "${LOWPRIO_CACHE[$1]-}"; }

# sqlite_vacuum_verified <container> <db_path> <dbname>: VACUUM INTO a scratch
# copy inside the container and quick_check it; 0 only for a verified copy.
sqlite_vacuum_verified() {
    local container=$1 db_path=$2 dbname=$3 lp
    lowprio_probe "$container"
    lp=$(lowprio_prefix "$container")
    docker exec "$container" rm -f "/tmp/${dbname}.bak" 2>/dev/null || true
    # shellcheck disable=SC2086  # $lp is a deliberate word-split command prefix
    docker exec "$container" timeout "$SQLITE_BACKUP_TIMEOUT" $lp sqlite3 "$db_path" "VACUUM INTO '/tmp/${dbname}.bak'" 2>/dev/null \
        && docker exec "$container" timeout "$(( SQLITE_BACKUP_TIMEOUT > 300 ? SQLITE_BACKUP_TIMEOUT : 300 ))" $lp sqlite3 "/tmp/${dbname}.bak" "PRAGMA quick_check" 2>/dev/null | grep -q '^ok$'
}

backup_sqlite() {
    local name=$1
    local container=$2
    local db_path=$3
    local service=${4:-}
    local dest="${BACKUP_DIR}/databases"
    local dbname
    dbname=$(basename "$db_path")
    local meta="\"service\":\"${service}\",\"path\":\"${db_path}\""

    mkdir -p "$dest"

    info "Backing up $name (SQLite .backup from $container)"

    # Check container is running. The id may be stale: get_container returns
    # the compose container ID, which a rebuild replaces, so a backup that
    # resolved it before a rebuild would hit a dead id for every later step
    # (quox#739: ward_db failed 2026-10-09 though collector was back up).
    # Re-resolve by service and wait out a recreate, bounded.
    if ! container_ready "$container"; then
        if [ -n "$service" ] && container=$(wait_for_service "$service"); then
            info "$name - re-resolved $service to container $container"
        else
            warn "Skipping $name — container for ${service:-$container} not running (waited up to ${BACKUP_CONTAINER_WAIT:-600}s)"
            record_store "$name" "sqlite" "databases/$dbname" "skipped" "$meta"
            return 0
        fi
    fi

    # Use sqlite3 .backup for a WAL-safe copy, but BOUND IT.
    #
    # sqlite's backup API restarts from the beginning whenever the source is
    # written during the copy. On a hot database that means it can spin
    # forever, and it did: on 2026-08-19 collector_aee_db spent 19.5 minutes
    # in .backup, FAILED anyway, then succeeded in 2 minutes via the fallback
    # below. That one doomed attempt ate two thirds of the job's 30-minute cap
    # and is the single largest reason six consecutive nightly backups failed.
    #
    # Failing fast and falling through is strictly better than spinning: the
    # fallback is the path that actually completes on these databases.
    #
    # The timeout MUST run INSIDE the container. A host-side
    # `timeout N docker exec ...` kills only the docker exec CLIENT; the
    # exec'd sqlite3 keeps running as an orphan and spins against the hot DB
    # indefinitely. On 2026-08-21 exactly that orphan ran 02:00-03:07 (65
    # minutes, root, restart-looping on aee.db), drove load to 281, timed out
    # docker health-check execs estate-wide, and stretched a 75s collector
    # build to 48 minutes; it only died when a deploy recreated the container.
    # The same orphan appears in a ps capture from 2026-08-14, so this was
    # every night the cap tripped. Both service images ship /usr/bin/timeout.
    SQLITE_BACKUP_TIMEOUT=$(sqlite_timeout_for "$container" "$db_path" "${SQLITE_BACKUP_TIMEOUT:-180}")
    # Primary method is VACUUM INTO, not .backup: .backup restarts from zero
    # whenever a writer touches the source, so it never finishes on a hot DB
    # (the exact spin the timeout exists for). VACUUM INTO reads one
    # consistent snapshot under WAL and is immune to writer interference —
    # measured ~2 min for the 5.2G aee.db while live. The copy is then
    # quick_check-VERIFIED in the container before export, because on
    # 2026-08-21 the nightly logged green while the aee.db it shipped failed
    # integrity_check (rowid disorder from a mid-write file copy): a backup
    # that is not restore-verified is a hope, not a backup.
    local verified=false
    if sqlite_vacuum_verified "$container" "$db_path" "$dbname"; then
        verified=true
    elif [ -n "$service" ] && ! container_still "$container" "$service"; then
        # The container was recreated under us (a rebuild mid-backup). Wait
        # for the new one and try once more rather than dropping a required
        # database (quox#739: auth_db and ward_db were lost this way).
        warn "$name - $service container restarted during the copy; waiting for it and retrying once"
        local again
        if again=$(wait_for_service "$service") && sqlite_vacuum_verified "$again" "$db_path" "$dbname"; then
            container=$again
            verified=true
        fi
    fi
    if [ "$verified" = true ]; then
        docker cp "$container:/tmp/${dbname}.bak" "$dest/$dbname"
        docker exec "$container" rm -f "/tmp/${dbname}.bak" 2>/dev/null || true
        record_store "$name" "sqlite" "databases/$dbname" "ok" "${meta},\"verified\":true"
        success "Backed up $name (VACUUM INTO, quick_check ok, $(du -sh "$dest/$dbname" | cut -f1))"
    else
        docker exec "$container" rm -f "/tmp/${dbname}.bak" 2>/dev/null || true
        # Fallback: copy the file directly, plus -wal/-shm sidecars. A copy of
        # a LIVE WAL database taken this way is NOT guaranteed consistent (it
        # produced the corrupt 2026-08-21 aee.db artefact), so say so loudly:
        # a restore from this artefact must run its own integrity_check first.
        warn "$name - VACUUM INTO did not produce a verified copy within ${SQLITE_BACKUP_TIMEOUT}s; falling back to raw file+WAL copy, CONSISTENCY NOT VERIFIED"
        if [ -n "$service" ] && ! container_ready "$container"; then
            local fresh
            fresh=$(wait_for_service "$service") && container=$fresh
        fi
        docker cp "$container:$db_path" "$dest/$dbname" 2>/dev/null || {
            warn "Skipping $name - both VACUUM INTO and docker cp failed"
            record_store "$name" "sqlite" "databases/$dbname" "failed" "$meta"
            return 0
        }
        docker cp "$container:${db_path}-wal" "$dest/${dbname}-wal" 2>/dev/null || true
        docker cp "$container:${db_path}-shm" "$dest/${dbname}-shm" 2>/dev/null || true
        # verified:false travels with the store so a restore can say out loud
        # that this artefact was never integrity-checked at capture time.
        record_store "$name" "sqlite" "databases/$dbname" "ok" "${meta},\"verified\":false"
        warn "Backed up $name via UNVERIFIED file copy with WAL ($(du -sh "$dest/$dbname" | cut -f1)) - integrity_check before trusting a restore"
    fi
}
# <<< sqlite-capture

# backup_sqlite_host — safe SQLite backup for host-accessible databases
# Usage: backup_sqlite_host <name> <host_db_path>
backup_sqlite_host() {
    local name=$1
    local db_path=$2
    local dest="${BACKUP_DIR}/databases"
    local dbname
    dbname=$(basename "$db_path")

    mkdir -p "$dest"

    if [ ! -f "$db_path" ]; then
        warn "Skipping $name — file not found: $db_path"
        return 0
    fi

    info "Backing up $name (SQLite .backup from host)"

    # Use sqlite3 .backup for WAL-safe copy
    if command -v sqlite3 &>/dev/null; then
        if sqlite3 "$db_path" ".backup '$dest/$dbname'" 2>/dev/null; then
            success "Backed up $name ($(du -sh "$dest/$dbname" | cut -f1))"
            return 0
        fi
    fi

    # Fallback: plain copy
    warn "$name — sqlite3 not available or .backup failed, using cp"
    cp "$db_path" "$dest/$dbname"
    success "Backed up $name via cp fallback ($(du -sh "$dest/$dbname" | cut -f1))"
}

# backup_postgres — PostgreSQL dump via docker exec pg_dump
# Usage: backup_postgres <name> <container> <database> [compose_service]
backup_postgres() {
    local name=$1
    local container=$2
    local database=$3
    local service=${4:-}
    local dest="${BACKUP_DIR}/databases"
    local meta="\"service\":\"${service}\",\"database\":\"${database}\""

    mkdir -p "$dest"

    info "Backing up $name (pg_dump from $container)"

    # Check container is running
    if ! docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null | grep -q true; then
        warn "Skipping $name — container $container not running"
        record_store "$name" "postgres" "databases/${database}.pgdump" "skipped" "$meta"
        return 0
    fi

    # Detect the POSTGRES_USER from the container env (default: postgres)
    local pg_user
    pg_user=$(docker exec "$container" printenv POSTGRES_USER 2>/dev/null || echo "postgres")

    # pg_dump with custom format (supports pg_restore)
    lowprio_probe "$container"
    # shellcheck disable=SC2086
    if docker exec "$container" $(lowprio_prefix "$container") pg_dump -U "$pg_user" --format=custom --no-owner "$database" > "$dest/${database}.pgdump" 2>/dev/null; then
        local size
        size=$(du -sh "$dest/${database}.pgdump" | cut -f1)
        if [ -s "$dest/${database}.pgdump" ]; then
            record_store "$name" "postgres" "databases/${database}.pgdump" "ok" "$meta"
            success "Backed up $name ($size)"
        else
            warn "$name — pg_dump produced empty file"
            rm -f "$dest/${database}.pgdump"
            record_store "$name" "postgres" "databases/${database}.pgdump" "failed" "$meta"
        fi
    else
        warn "Skipping $name — pg_dump failed"
        rm -f "$dest/${database}.pgdump"
        record_store "$name" "postgres" "databases/${database}.pgdump" "failed" "$meta"
    fi
    return 0
}

# backup_docker_path — use docker cp to extract data from a container
# Usage: backup_docker_path <name> <container> <path_in_container> [compose_service]
backup_docker_path() {
    local name=$1
    local container=$2
    local container_path=$3
    local service=${4:-}
    local dest="${BACKUP_DIR}/${name}"
    # docker cp of `ctr:/a/b/` lands as `$dest/b`, so that is the path a restore
    # has to read back from. Record the real leaf, not the wrapper dir.
    local leaf
    leaf=$(basename "${container_path%/}")
    local meta="\"service\":\"${service}\",\"path\":\"${container_path}\""

    mkdir -p "$dest"

    info "Backing up $name (docker cp from $container:$container_path)"

    # Check container is running
    if ! docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null | grep -q true; then
        warn "Skipping $name — container $container not running"
        record_store "$name" "dir" "${name}/${leaf}" "skipped" "$meta"
        return 0
    fi

    if docker cp "$container:$container_path" "$dest/" 2>/dev/null && [ -e "$dest/$leaf" ]; then
        record_store "$name" "dir" "${name}/${leaf}" "ok" "$meta"
        success "Backed up $name ($(du -sh "$dest" | cut -f1))"
    else
        warn "Skipping $name — docker cp failed for $container:$container_path"
        record_store "$name" "dir" "${name}/${leaf}" "failed" "$meta"
    fi
    return 0
}

# ============================================================================
# DYNAMIC CONTAINER DISCOVERY
# ============================================================================

# Resolve a docker compose service name to its running container ID.
# Uses `docker compose ps -q` so we never rely on hardcoded container names.
# Overridable for deploys that don't live at /opt/quoxcore (e.g. /opt/quoxcore
# on public boxes) — see docs/PUBLIC_DEPLOY_RUNBOOK.md.
COMPOSE_DIR="${QUOX_COMPOSE_DIR:-/opt/quoxcore}"

get_container() {
    local service="$1"
    local container
    local named="${CONTAINER_PREFIX}-${service}"

    # A NON-DEFAULT CONTAINER_PREFIX means the caller is naming a specific stack
    # (the rehearsal stack, a second instance). Compose discovery would resolve
    # COMPOSE_DIR's stack instead — i.e. quietly back up the wrong instance —
    # so the explicit name wins when the operator was explicit.
    if [ "$CONTAINER_PREFIX" != "quox" ]; then
        if docker inspect --format '{{.State.Running}}' "$named" 2>/dev/null | grep -q true; then
            echo "$named"
            return 0
        fi
    fi

    # Try docker compose first (may need DOCKER_GID env var)
    container=$(cd "$COMPOSE_DIR" && DOCKER_GID="${DOCKER_GID:-0}" docker compose ps -q "$service" 2>/dev/null | head -1) || true
    if [ -n "$container" ]; then
        echo "$container"
        return 0
    fi
    # Fallback: try legacy name pattern (<prefix>-<service>)
    if docker inspect --format '{{.State.Running}}' "$named" 2>/dev/null | grep -q true; then
        echo "$named"
        return 0
    fi
    # Brain2's compose service is `quoxbrain` but its container is `<prefix>-brain`. Resolving the
    # alias HERE (not only in quoxbrain_container) is what lets container_still / wait_for_service
    # find it by service name: on 2026-10-14/15 they could not, reported a restart that never
    # happened, and the nightly dropped quoxbrain_db.
    if [ "$service" = "quoxbrain" ] && docker inspect --format '{{.State.Running}}' "${CONTAINER_PREFIX}-brain" 2>/dev/null | grep -q true; then
        echo "${CONTAINER_PREFIX}-brain"
        return 0
    fi
    return 1
}

# Brain2's compose service is `quoxbrain` (profile-only, so `docker compose ps`
# returns nothing for it) but its container is `quox-brain`, not the
# `<prefix>-quoxbrain` fallback get_container tries. Without this the nightly
# log said "container not found" and Brain2 (NotesQ notes) was in no backup
# (found 2026-10-07; test: src/test/backupQuoxbrainLookup.test.js).
quoxbrain_container() {
    get_container "quoxbrain" || get_container "brain"
}

# ============================================================================
# BACKUP DATABASES (safe per-database methods)
# ============================================================================

backup_databases() {
    info "Backing up databases..."

    local db_backup="${BACKUP_DIR}/databases"
    mkdir -p "$db_backup"

    # 1. Auth DB — always from container (host path is a stale dev artifact)
    local auth_ctr
    auth_ctr=$(get_container "auth" || wait_for_service "auth") && \
        backup_sqlite "auth_db" "$auth_ctr" "/var/lib/quox/auth.db" "auth" || {
        warn "Skipping auth_db — container not found"
        record_store "auth_db" "sqlite" "databases/auth.db" "skipped" "\"service\":\"auth\",\"path\":\"/var/lib/quox/auth.db\""
    }

    # 2. Collector AEE DB (container SQLite)
    local collector_ctr
    collector_ctr=$(get_container "collector" || wait_for_service "collector") && \
        backup_sqlite "collector_aee_db" "$collector_ctr" "/var/lib/quox/aee.db" "collector" || {
        warn "Skipping collector_aee_db — container not found"
        record_store "collector_aee_db" "sqlite" "databases/aee.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/aee.db\""
    }

    # 3. Memory Service DB (container SQLite)
    local memory_ctr
    memory_ctr=$(get_container "memory" || wait_for_service "memory") && \
        backup_sqlite "memory_db" "$memory_ctr" "/var/lib/quox/memory.db" "memory" || {
        warn "Skipping memory_db — container not found"
        record_store "memory_db" "sqlite" "databases/memory.db" "skipped" "\"service\":\"memory\",\"path\":\"/var/lib/quox/memory.db\""
    }

    # 4. PostgreSQL — QuoxFlow
    local pg_ctr
    pg_ctr=$(get_container "postgres") && \
        backup_postgres "postgres_db" "$pg_ctr" "quoxflow" "postgres" || {
        warn "Skipping postgres_db — container not found"
        record_store "postgres_db" "postgres" "databases/quoxflow.pgdump" "skipped" "\"service\":\"postgres\",\"database\":\"quoxflow\""
    }

    # 5. Qdrant snapshots (try compose service, then legacy names)
    local qdrant_container
    local qdrant_volume="${CONTAINER_PREFIX}-qdrant-data"
    qdrant_container=$(get_container "qdrant") || qdrant_container=""
    if [ -z "$qdrant_container" ]; then
        # Try bare "qdrant" container name
        if docker inspect --format '{{.State.Running}}' qdrant 2>/dev/null | grep -q true; then
            qdrant_container="qdrant"
        fi
    fi
    if [ "$BACKUP_MODE" = "quick" ]; then
        defer_to_full "qdrant_data" "volume" "databases/qdrant-data" "\"service\":\"qdrant\",\"path\":\"/qdrant/storage\""
    elif docker inspect --format '{{.State.Running}}' "$qdrant_container" 2>/dev/null | grep -q true; then
        # Resolve the REAL volume from the container's /qdrant/storage mount
        # rather than guessing "${prefix}-qdrant-data". A stack whose volume
        # names differ from the container prefix (a rehearsal stack, or any
        # default-compose "<project>_qdrant-data" naming) does not match the
        # guess, and `docker run -v <missing-name>:/q` silently mounts a FRESH
        # EMPTY volume — the backup then records "failed/empty" while the real
        # vectors sit untouched in the actual volume (G2d qdrant drill, 2026-09-18).
        local resolved_vol
        resolved_vol=$(docker inspect "$qdrant_container" \
            --format '{{range .Mounts}}{{if eq .Destination "/qdrant/storage"}}{{.Name}}{{end}}{{end}}' 2>/dev/null)
        [ -n "$resolved_vol" ] && qdrant_volume="$resolved_vol"
        info "Backing up Qdrant storage volume (${qdrant_volume})..."
        # TRUST-GATE-OPS restore drill 2026-07-04: the live data is the
        # quox-qdrant-data docker volume (mounted at /qdrant/storage), NOT the
        # legacy /opt/qdrant/data path — that stale path silently produced an
        # EMPTY qdrant-data/ dir in every nightly since the compose migration.
        # Copy via a throwaway container so this works regardless of which
        # user/host context runs the backup. Fail LOUDLY if the copy is empty.
        # The copy runs as root inside the throwaway container; hand ownership
        # back to the user running this script, or retention can never delete
        # the run dir (prod 2026-10-11: 250 runs, 37 GB, disk 100% full).
        if docker run --rm -e OWN="$(id -u):$(id -g)" -v "${qdrant_volume}":/q:ro -v "$db_backup":/dest alpine \
            sh -c 'cp -a /q /dest/qdrant-data && chown -R "$OWN" /dest/qdrant-data && [ -n "$(ls /dest/qdrant-data 2>/dev/null)" ]' 2>/dev/null; then
            record_store "qdrant_data" "volume" "databases/qdrant-data" "ok" "\"service\":\"qdrant\",\"volume\":\"${qdrant_volume}\",\"path\":\"/qdrant/storage\""
            success "Backed up Qdrant data ($(du -sh "$db_backup/qdrant-data" 2>/dev/null | cut -f1))"
        else
            record_store "qdrant_data" "volume" "databases/qdrant-data" "failed" "\"service\":\"qdrant\",\"volume\":\"${qdrant_volume}\",\"path\":\"/qdrant/storage\""
            error "Qdrant volume backup FAILED or empty — vector memory NOT in this backup"
        fi
    else
        record_store "qdrant_data" "volume" "databases/qdrant-data" "skipped" "\"service\":\"qdrant\",\"volume\":\"${qdrant_volume}\",\"path\":\"/qdrant/storage\""
        warn "Skipping Qdrant — container not running"
    fi

    # 6. Tasks DB (container SQLite)
    local tasks_ctr
    tasks_ctr=$(get_container "tasks") && \
        backup_sqlite "tasks_db" "$tasks_ctr" "/var/lib/quox/tasks.db" "tasks" || {
        warn "Skipping tasks_db — container not found"
        record_store "tasks_db" "sqlite" "databases/tasks.db" "skipped" "\"service\":\"tasks\",\"path\":\"/var/lib/quox/tasks.db\""
    }

    # 6b. Brain2 DB (container SQLite, quoxbrain is profile-optional: with-quoxbrain/full)
    # ~3.4G in WAL mode; VACUUM INTO of the 5.2G aee.db took ~2 min, so give it
    # a 400s ceiling (override: QUOXBRAIN_BACKUP_TIMEOUT) instead of the 180s default.
    local quoxbrain_ctr
    if quoxbrain_ctr=$(quoxbrain_container); then
        SQLITE_BACKUP_TIMEOUT="${QUOXBRAIN_BACKUP_TIMEOUT:-400}" backup_sqlite "quoxbrain_db" "$quoxbrain_ctr" "/var/lib/quox/quoxbrain.db" "quoxbrain" || {
            warn "quoxbrain_db backup FAILED (container ${quoxbrain_ctr} found; see the lines above)"
            record_store "quoxbrain_db" "sqlite" "databases/quoxbrain.db" "failed" "\"service\":\"quoxbrain\",\"path\":\"/var/lib/quox/quoxbrain.db\""
        }
    else
        warn "Skipping quoxbrain_db — container not found"
        record_store "quoxbrain_db" "sqlite" "databases/quoxbrain.db" "skipped" "\"service\":\"quoxbrain\",\"path\":\"/var/lib/quox/quoxbrain.db\""
    fi

    # 7. VOLT DB (container SQLite, inside collector)
    #
    # SIZE GUARD, added 2026-08-19 after SIX consecutive failed nightly runs.
    #
    # volt.db reached 89.3GB (unbounded tool.call.executed payloads, since
    # fixed at the emitter). Copying and gzipping it blew this job's 30-minute
    # cap every night, so the WHOLE backup failed and the org had no
    # recoverable copy of anything, auth and memory and tasks and uploads
    # included, for five days. Confirmed on 2026-08-19 02:35 with 103GB free,
    # so it is the time cap and not disk space.
    #
    # Everything other than volt.db fits comfortably inside the cap. Skipping
    # one oversized component to save the other twenty is the right trade, and
    # it is what makes a verified backup possible again before any reclaim.
    #
    # The skip is LOUD and RECORDED. A backup that quietly omits the evidence
    # chain would be worse than a failed one: a failed backup is visibly
    # broken, a silently partial backup is trusted until the day it is needed.
    VOLT_MAX_BYTES=${VOLT_MAX_BYTES:-$((8 * 1024 * 1024 * 1024))}
    VOLT_SKIPPED_BYTES=0
    if [ "$BACKUP_MODE" = "quick" ]; then
        defer_to_full "volt_db" "sqlite" "databases/volt.db" "\"service\":\"collector\",\"path\":\"/var/lib/quox/volt.db\""
    elif [ -n "${collector_ctr:-}" ]; then
        volt_bytes=$(docker exec "$collector_ctr" stat -c %s /var/lib/quox/volt.db 2>/dev/null || echo 0)
        if [ "${volt_bytes:-0}" -gt "$VOLT_MAX_BYTES" ]; then
            VOLT_SKIPPED_BYTES=$volt_bytes
            record_store "volt_db" "sqlite" "databases/volt.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/volt.db\",\"skip_reason\":\"size_guard\",\"skipped_bytes\":${volt_bytes}"
            VOLT_SKIP_MSG="volt_db NOT BACKED UP ($(awk -v b="$volt_bytes" 'BEGIN{printf "%.1f", b/1073741824}')GB > VOLT_MAX_BYTES)"
            warn "$VOLT_SKIP_MSG"
            warn "  The rest of this backup will complete, marked DEGRADED. The EVIDENCE CHAIN IS NOT IN IT."
            warn "  Raise VOLT_MAX_BYTES to include it, or reclaim volt.db (QuoxPlan VOLT-RETENTION)."
        else
            backup_sqlite "volt_db" "$collector_ctr" "/var/lib/quox/volt.db" "collector"
        fi
    else
        warn "Skipping volt_db - collector container not found"
        record_store "volt_db" "sqlite" "databases/volt.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/volt.db\""
    fi

    # 8. WARD DB (container SQLite — inside collector)
    if [ "$BACKUP_MODE" = "quick" ]; then
        defer_to_full "ward_db" "sqlite" "databases/ward.db" "\"service\":\"collector\",\"path\":\"/var/lib/quox/ward.db\""
    elif [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "ward_db" "$collector_ctr" "/var/lib/quox/ward.db" "collector"
    else
        warn "Skipping ward_db — collector container not found"
        record_store "ward_db" "sqlite" "databases/ward.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/ward.db\""
    fi

    # 9. Feedback DB (container SQLite — inside collector)
    if [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "feedback_db" "$collector_ctr" "/var/lib/quox/feedback.db" "collector"
    else
        warn "Skipping feedback_db — collector container not found"
        record_store "feedback_db" "sqlite" "databases/feedback.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/feedback.db\""
    fi

    # 9b. InboxQ DB (container SQLite — inside collector). RECOVERABLE dimension:
    # holds connected mailbox accounts, triaged messages, watches, reports and
    # filing proposals. Registered here in the SAME commit the store shipped so
    # it is never silently uncovered (the 2026-09-01 QuoxPlan-DB gap lesson).
    if [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "inboxq_db" "$collector_ctr" "/var/lib/quox/inboxq.db" "collector"
    else
        warn "Skipping inboxq_db — collector container not found"
        record_store "inboxq_db" "sqlite" "databases/inboxq.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/inboxq.db\""
    fi

    # 9b2. LUCID DBs (container SQLite, inside collector). RECOVERABLE dimension:
    # lucid.db is LUCID's awareness journal (subjects, cursors, lessons, herald,
    # witnessed briefings). It moved out of aee.db on 2026-10-11 and was never
    # added here, so it had no app-level backup (found 2026-11-08, LUCID-INTELLIGENCE
    # LI-1). lucid-world.db is the World Model (the owner's goals, initiatives,
    # decisions and their correction history), registered in the SAME commit the
    # store shipped (the 2026-09-01 QuoxPlan-DB gap lesson).
    local lucid_store
    # proposals.db (QUOXPROPOSALS P0, 2026-11-12) holds decision receipts, which are permanent records; registered in
    # the same change the store ships. intel.db (QINTEL-R3, 2026-11-17) holds the watch-target intelligence model with
    # its append-only states and hypothesis evidence; registered in the same change too.
    # the same change the store ships. outcomes.db (QINTEL-R4, 2026-11-17) holds outcome measurements, their
    # append-only readings and single verdicts; registered in the same change the store ships. lens-library.db (QINTEL
    # phase 1, 2026-11-20) holds each org's own lenses and their append-only version history; registered in the same change.
    for lucid_store in "lucid_db|lucid.db" "lucid_world_db|lucid-world.db" "proposals_db|proposals.db" "intel_db|intel.db" "outcomes_db|outcomes.db" "lens_library_db|lens-library.db"; do
        local lname=${lucid_store%%|*} lfile=${lucid_store#*|}
        if [ -n "${collector_ctr:-}" ]; then
            backup_sqlite "$lname" "$collector_ctr" "/var/lib/quox/${lfile}" "collector"
        else
            warn "Skipping ${lname} — collector container not found"
            record_store "$lname" "sqlite" "databases/${lfile}" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/${lfile}\""
        fi
    done

    # 9b3. QuoxReports DB (container SQLite, inside collector). RECOVERABLE dimension: reports.db (QINTEL-R4,
    # 2026-11-18) holds generated reports, which are immutable and cannot be regenerated identically once their
    # sources move on; registered in the same change the store ships.
    if [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "reports_db" "$collector_ctr" "/var/lib/quox/reports.db" "collector"
    else
        warn "Skipping reports_db — collector container not found"
        record_store "reports_db" "sqlite" "databases/reports.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/reports.db\""
    fi

    # 9c. Calendar-Q DB (container SQLite — inside collector). RECOVERABLE
    # dimension: holds connections, generations/occurrences, layers,
    # proposals/operations and receipts. Registered here in the SAME commit
    # the store shipped so it is never silently uncovered (the 2026-09-01
    # QuoxPlan-DB gap lesson), same pattern as inboxq_db above.
    if [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "calendarq_db" "$collector_ctr" "/var/lib/quox/calendarq.db" "collector"
    else
        warn "Skipping calendarq_db — collector container not found"
        record_store "calendarq_db" "sqlite" "databases/calendarq.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/calendarq.db\""
    fi

    # 9d. ContactsQ DB (container SQLite — inside collector). RECOVERABLE
    # dimension: encrypted contacts, blind-indexed identifiers, provenance and
    # suppressions. Ciphertext is useless without MASTER_ENCRYPTION_KEY, which
    # the secrets backup must cover. Registered in the SAME commit the store
    # shipped so it is never silently uncovered, same pattern as calendarq_db.
    if [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "contactsq_db" "$collector_ctr" "/var/lib/quox/contactsq.db" "collector"
    else
        warn "Skipping contactsq_db — collector container not found"
        record_store "contactsq_db" "sqlite" "databases/contactsq.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/contactsq.db\""
    fi

    # 9e. Commitments DB (container SQLite, inside collector). RECOVERABLE dimension
    # (AQ-9H LADON P1a, plan v6.2 section 3.11): the person's promises with their verbatim
    # source lines and transition history. REQUIRED once the bundle sells. Registered in the
    # SAME commit the store shipped so it is never silently uncovered, same pattern as
    # calendarq_db; test/commitmentsBackupCoverage.test.js pins file, count and manifest.
    if [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "commitments_db" "$collector_ctr" "/var/lib/quox/commitments.db" "collector"
    else
        warn "Skipping commitments_db, collector container not found"
        record_store "commitments_db" "sqlite" "databases/commitments.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/commitments.db\""
    fi

    # 9f. ContentQ DB (container SQLite, inside collector). RECOVERABLE dimension (stream CO,
    # P3): on-brand drafts, every revision (generated text plus human edits) and the brand
    # receipt for each. Registered in the SAME commit the store shipped so it is never
    # silently uncovered, same pattern as contactsq_db.
    if [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "contentq_db" "$collector_ctr" "/var/lib/quox/contentq.db" "collector"
    else
        warn "Skipping contentq_db, collector container not found"
        record_store "contentq_db" "sqlite" "databases/contentq.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/contentq.db\""
    fi

    # 10. Wazuh DB (container SQLite — inside collector)
    if [ -n "${collector_ctr:-}" ]; then
        backup_sqlite "wazuh_db" "$collector_ctr" "/var/lib/quox/wazuh.db" "collector"
    else
        warn "Skipping wazuh_db — collector container not found"
        record_store "wazuh_db" "sqlite" "databases/wazuh.db" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/wazuh.db\""
    fi

    # 10b. Quox Spatial backend DB (SQLite in the plugin-spatial container).
    #
    # Holds published waypoints, spatial EVENTS and their hash chain, issuer
    # keys, and per-org registry snapshots: the event history W5's attestation
    # proves. Not in auth.db, which carries the plugin's api.durable
    # entities/zones; this is the Tier-2 backend's own store.
    #
    # RESTORED HERE 2026-08-19. This component was written against
    # /opt/quoxcore/bin/backup-quox.sh, which the scheduler does NOT execute -
    # it runs /app/project/scripts/backup-quox.sh, a bind mount of THIS file.
    # So an audit spotted the gap, someone wrote the fix, and it sat in a copy
    # nothing ran: the coverage gap was open the whole time and the commit
    # made it look closed. Worth remembering before trusting any backup
    # component you have not watched run.
    local spatial_ctr
    # NOTE: needs `|| true` — under `set -euo pipefail`, a `grep` no-match here
    # (the common case: plugin-spatial is optional and most installs don't run
    # it) makes the whole pipeline non-zero, and this plain assignment isn't
    # inside a conditional, so errexit killed the ENTIRE backup silently right
    # here with no error line (get_container() above already guards the same
    # docker-ps-pipe pattern this way; this call site didn't). Found running
    # --full on a fresh trimmed install (host-01, 2026-09-03): the backup
    # always exited 1 immediately after wazuh_db, before git-bundles/manifest.
    # Matches the prefixed name too, so a second stack backs up ITS spatial
    # container rather than the default install's.
    spatial_ctr=$(docker ps --format '{{.Names}}' | grep -E "^(${CONTAINER_PREFIX}-plugin-spatial|plugin-spatial)$" | head -1) || true
    if [ -n "${spatial_ctr:-}" ]; then
        local sdest="${BACKUP_DIR}/databases"
        mkdir -p "$sdest"
        info "Backing up spatial_backend_db (better-sqlite3 .backup, WAL-safe)"
        # The alpine image has no sqlite3 CLI, but it has better-sqlite3 whose
        # .backup() is WAL-safe. A plain docker cp could miss the -wal file and
        # produce a torn copy that restores to a slightly older state.
        if docker exec "$spatial_ctr" node -e "require('better-sqlite3')('/data/spatial.db',{readonly:true}).backup('/tmp/spatial.db.bak').then(()=>process.exit(0)).catch(e=>{console.error(e.message);process.exit(1)})" 2>/dev/null; then
            docker cp "$spatial_ctr:/tmp/spatial.db.bak" "$sdest/spatial.db"
            docker exec "$spatial_ctr" rm -f /tmp/spatial.db.bak 2>/dev/null || true
            record_store "spatial_backend_db" "sqlite" "databases/spatial.db" "ok" "\"service\":\"plugin-spatial\",\"container\":\"${spatial_ctr}\",\"path\":\"/data/spatial.db\",\"verified\":true"
            success "Backed up spatial_backend_db ($(du -sh "$sdest/spatial.db" | cut -f1))"
        else
            warn "spatial_backend_db - better-sqlite3 .backup failed, trying docker cp"
            if docker cp "$spatial_ctr:/data/spatial.db" "$sdest/spatial.db" 2>/dev/null; then
                record_store "spatial_backend_db" "sqlite" "databases/spatial.db" "ok" "\"service\":\"plugin-spatial\",\"container\":\"${spatial_ctr}\",\"path\":\"/data/spatial.db\",\"verified\":false"
            else
                warn "Skipping spatial_backend_db - all methods failed"
                record_store "spatial_backend_db" "sqlite" "databases/spatial.db" "failed" "\"service\":\"plugin-spatial\",\"container\":\"${spatial_ctr}\",\"path\":\"/data/spatial.db\""
            fi
        fi
    else
        info "Skipping spatial_backend_db - plugin-spatial container not running (plugin may be uninstalled)"
        record_store "spatial_backend_db" "sqlite" "databases/spatial.db" "skipped" "\"service\":\"plugin-spatial\",\"path\":\"/data/spatial.db\""
    fi

    # 10c. QuoxPlan roadmap store DB (SQLite, container "quoxplan" — optional,
    # profile with-quoxplan/full).
    #
    # gh#462: quoxplan.db had NO app-level coverage in THIS proven daily
    # manifest. Its only app-level backup was a separate 6-hourly crontab
    # writing to ~/quoxplan/backups/, which stopped completing ~2 months
    # before this was found (newest file 2026-07-25 vs a live db that changed
    # 2026-09-23). Only VM-level PBS covered it. This closes that gap the same
    # way every other DB here is covered: inside the daily run that is actually
    # proven to complete.
    #
    # Same WAL-safe idea as backup_sqlite() above (VACUUM INTO to a scratch
    # copy, PRAGMA quick_check on that copy before trusting it, only THEN
    # export) — but the quoxplan image (Alpine, built from
    # /opt/quoxcore/quoxplan/server) has no sqlite3 CLI baked in, only
    # better-sqlite3 as a node dependency. Run the identical two steps through
    # node instead of the CLI; the live db path inside the container is
    # /data/quoxplan.db (see docker-compose.yml quoxplan service volume mount).
    local quoxplan_ctr
    quoxplan_ctr=$(get_container "quoxplan") || quoxplan_ctr=""
    if [ -n "${quoxplan_ctr:-}" ]; then
        local qdest="${BACKUP_DIR}/databases"
        local quoxplan_timeout="${SQLITE_BACKUP_TIMEOUT:-180}"
        mkdir -p "$qdest"
        info "Backing up quoxplan_db (VACUUM INTO via node/better-sqlite3, WAL-safe)"
        docker exec "$quoxplan_ctr" rm -f /tmp/quoxplan.db.bak 2>/dev/null || true
        lowprio_probe "$quoxplan_ctr"
        # shellcheck disable=SC2086
        if docker exec "$quoxplan_ctr" timeout "$quoxplan_timeout" $(lowprio_prefix "$quoxplan_ctr") node -e "
const Database = require('better-sqlite3');
const db = new Database('/data/quoxplan.db', { readonly: true, fileMustExist: true });
db.exec(\"VACUUM INTO '/tmp/quoxplan.db.bak'\");
db.close();
" 2>/dev/null \
           && docker exec "$quoxplan_ctr" timeout 300 $(lowprio_prefix "$quoxplan_ctr") node -e "
const Database = require('better-sqlite3');
const db = new Database('/tmp/quoxplan.db.bak', { readonly: true, fileMustExist: true });
const r = db.pragma('quick_check');
db.close();
if (!(r.length === 1 && r[0].quick_check === 'ok')) process.exit(1);
" 2>/dev/null; then
            docker cp "$quoxplan_ctr:/tmp/quoxplan.db.bak" "$qdest/quoxplan.db"
            docker exec "$quoxplan_ctr" rm -f /tmp/quoxplan.db.bak 2>/dev/null || true
            record_store "quoxplan_db" "sqlite" "databases/quoxplan.db" "ok" "\"service\":\"quoxplan\",\"path\":\"/data/quoxplan.db\",\"verified\":true"
            success "Backed up quoxplan_db (VACUUM INTO, quick_check ok, $(du -sh "$qdest/quoxplan.db" | cut -f1))"
        else
            docker exec "$quoxplan_ctr" rm -f /tmp/quoxplan.db.bak 2>/dev/null || true
            warn "quoxplan_db - VACUUM INTO/quick_check did not complete within ${quoxplan_timeout}s; falling back to raw file+WAL copy, CONSISTENCY NOT VERIFIED"
            if docker cp "$quoxplan_ctr:/data/quoxplan.db" "$qdest/quoxplan.db" 2>/dev/null; then
                docker cp "$quoxplan_ctr:/data/quoxplan.db-wal" "$qdest/quoxplan.db-wal" 2>/dev/null || true
                docker cp "$quoxplan_ctr:/data/quoxplan.db-shm" "$qdest/quoxplan.db-shm" 2>/dev/null || true
                record_store "quoxplan_db" "sqlite" "databases/quoxplan.db" "ok" "\"service\":\"quoxplan\",\"path\":\"/data/quoxplan.db\",\"verified\":false"
                warn "Backed up quoxplan_db via UNVERIFIED file copy with WAL ($(du -sh "$qdest/quoxplan.db" | cut -f1)) - integrity_check before trusting a restore"
            else
                warn "Skipping quoxplan_db - both VACUUM INTO and docker cp failed"
                record_store "quoxplan_db" "sqlite" "databases/quoxplan.db" "failed" "\"service\":\"quoxplan\",\"path\":\"/data/quoxplan.db\""
            fi
        fi
    else
        info "Skipping quoxplan_db - quoxplan container not running (optional, profile with-quoxplan/full)"
        record_store "quoxplan_db" "sqlite" "databases/quoxplan.db" "skipped" "\"service\":\"quoxplan\",\"path\":\"/data/quoxplan.db\""
    fi

    # 11. Action-Q config (from collector container)
    if [ -n "${collector_ctr:-}" ]; then
        backup_docker_path "action-q-data" "$collector_ctr" "/var/lib/quox/actions/" "collector" || \
            warn "Skipping action-q-data — path not found in collector"
    else
        record_store "action-q-data" "dir" "action-q-data/actions" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/actions/\""
    fi

    # 12. WARD signing keys (from collector container)
    if [ -n "${collector_ctr:-}" ]; then
        backup_docker_path "ward-keys" "$collector_ctr" "/var/lib/quox/ward-keys/" "collector" || \
            warn "Skipping ward-keys — path not found in collector"
    else
        record_store "ward-keys" "dir" "ward-keys/ward-keys" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/ward-keys/\""
    fi

    # 11. n8n data (docker_cp) — optional, behind --profile with-n8n
    local n8n_ctr
    n8n_ctr=$(get_container "n8n") && \
        backup_docker_path "n8n-data" "$n8n_ctr" "/home/node/.n8n/" "n8n" || {
        warn "Skipping n8n-data — container not found (optional)"
        record_store "n8n-data" "dir" "n8n-data/.n8n" "skipped" "\"service\":\"n8n\",\"path\":\"/home/node/.n8n/\""
    }
}

# ============================================================================
# GIT REPOS (full only)
# ============================================================================

backup_git_repos() {
    info "Backing up git repositories..."

    local git_backup="${BACKUP_DIR}/git-bundles"
    mkdir -p "$git_backup"

    # Overridable for deploys where sibling repos aren't checked out under
    # /opt/quoxcore (e.g. /opt/quoxcore on public boxes) — see
    # docs/PUBLIC_DEPLOY_RUNBOOK.md.
    local repos_root="${QUOX_REPOS_ROOT:-/opt/quoxcore}"

    local repos=(
        "quox-dashboard"
        "quoxagent"
        "quox-website"
        "quoxflow"
        "QuoxBastion"
        "quoxmcp"
    )

    for repo in "${repos[@]}"; do
        if [ -d "${repos_root}/${repo}/.git" ]; then
            bundle_git_repo "$repos_root" "$repo" "$git_backup"
        fi
    done
}

# >>> git-bundles (extracted verbatim by scripts/tests/backup-resilience.test.sh)
# bundle_git_repo <repos_root> <repo> <dest_dir>
# The script runs as the auth container's user (uid 1001), not the repo owner,
# so git refuses every repo as "dubious ownership" unless the path is trusted
# for this one call. That failed silently every night from at least
# 2026-09-27 because stderr went to /dev/null (quox#738). Trust is scoped to
# the exact repo path, and git's own error is logged on failure.
bundle_git_repo() {
    local root=$1 repo=$2 dest=$3 path err
    path="${root}/${repo}"
    mkdir -p "$dest"
    if err=$(cd "$path" && git -c safe.directory="$path" bundle create "$dest/${repo}.bundle" --all 2>&1 >/dev/null); then
        record_component "git-${repo}" "ok" ""
        success "Created git bundle for $repo"
    else
        err=$(printf '%s' "$err" | grep -v '^warning:' | tail -2 | tr '\n' ' ')
        record_component "git-${repo}" "failed" "$err"
        warn "Git bundle failed for $repo: ${err:-no error output}"
    fi
}
# <<< git-bundles

# ============================================================================
# CREATE MANIFEST
# ============================================================================

create_manifest() {
    local manifest="${BACKUP_DIR}/MANIFEST.txt"

    {
        echo "Quox Backup Manifest"
        echo "======================="
        echo "Timestamp: $TIMESTAMP"
        echo "Date: $(date)"
        echo "Hostname: $(hostname)"
        echo "User: $(whoami)"
        echo "Version: D.1b (26 components)"
        echo ""
        echo "Contents:"
        echo "---------"
        # One find, not one du per file: since GRIPE-710 (de962e853) the
        # quoxflow evidence component adds ~190k files, and a du fork per file
        # took the manifest from ~2 min to 30+ min, pushing every run past its
        # timeout (#727/#728). Sizes are apparent bytes in B/K/M/G/T.
        find "$BACKUP_DIR" -type f -printf '%s %P\n' | LC_ALL=C sort -k2 | awk '{
            s = $1; p = substr($0, length($1) + 2); split("B K M G T", u, " "); i = 1
            while (s >= 1024 && i < 5) { s /= 1024; i++ }
            printf "  %s  %s\n", (i == 1 ? sprintf("%d%s", s, u[i]) : sprintf("%.1f%s", s, u[i])), p
        }'
        echo ""
        echo "Total Size: $(du -sh "$BACKUP_DIR" | cut -f1)"
    } > "$manifest"

    info "Created manifest: $manifest"

    # JSON manifest with database counts and checksums
    create_json_manifest
}

# build_stores_json — render the store ledger as manifest.json .stores[], and
# cache each store file's sha256 in STORE_SHA so the legacy per-component
# checksums below reuse it instead of hashing multi-GB databases twice.
# Sets STORES_JSON (a global: command substitution would drop STORE_SHA).
declare -A STORE_SHA=()
STORES_JSON=""
build_stores_json() {
    local rec name kind file status extra sha abs bytes entry
    local out=""
    for rec in ${STORE_RECORDS[@]+"${STORE_RECORDS[@]}"}; do
        IFS='|' read -r name kind file status extra <<< "$rec"
        sha=""
        bytes=0
        abs="${BACKUP_DIR}/${file}"
        if [ "$status" = "ok" ] && [ -f "$abs" ]; then
            sha=$(sha256sum "$abs" 2>/dev/null | cut -d' ' -f1)
            bytes=$(stat -c %s "$abs" 2>/dev/null || echo 0)
            STORE_SHA["$file"]="$sha"
        elif [ "$status" = "ok" ] && [ -d "$abs" ]; then
            # Directories and the qdrant volume tree are size-accounted only:
            # a tree-wide hash on a multi-GB store would cost more than it is
            # worth here, and the restore verifies those by presence + count.
            bytes=$(du -sb "$abs" 2>/dev/null | cut -f1)
        fi
        entry="    { \"name\": \"${name}\", \"kind\": \"${kind}\", \"file\": \"${file}\", \"status\": \"${status}\", \"sha256\": \"${sha}\", \"size_bytes\": ${bytes:-0}"
        [ -n "$extra" ] && entry="${entry}, ${extra}"
        entry="${entry} }"
        if [ -z "$out" ]; then
            out="$entry"
        else
            out="${out},
${entry}"
        fi
    done
    STORES_JSON="$out"
}

# sha_for — checksum of a run-dir-relative file, reusing build_stores_json's
# work when the file was recorded as a store.
sha_for() {
    local rel=$1
    if [ -n "${STORE_SHA[$rel]:-}" ]; then
        echo "${STORE_SHA[$rel]}"
    elif [ -f "${BACKUP_DIR}/${rel}" ]; then
        sha256sum "${BACKUP_DIR}/${rel}" 2>/dev/null | cut -d' ' -f1
    fi
}

create_json_manifest() {
    local json_manifest="${BACKUP_DIR}/manifest.json"
    classify_degraded
    local total_size
    total_size=$(du -sb "$BACKUP_DIR" 2>/dev/null | cut -f1)

    # Count records via containers (more reliable than host sqlite3)
    local users=0 memories=0 objectives=0 tasks=0 envelopes=0 volt_entries=0 ward_entries=0 lucid_rows=0 world_rows=0 commitment_rows=0

    local auth_ctr collector_ctr memory_ctr tasks_ctr
    auth_ctr=$(get_container "auth" 2>/dev/null) || true
    collector_ctr=$(get_container "collector" 2>/dev/null) || true
    memory_ctr=$(get_container "memory" 2>/dev/null) || true
    tasks_ctr=$(get_container "tasks" 2>/dev/null) || true

    [ -n "$auth_ctr" ] && users=$(docker exec "$auth_ctr" sqlite3 /var/lib/quox/auth.db "SELECT COUNT(*) FROM users" 2>/dev/null || echo 0)
    [ -n "$memory_ctr" ] && memories=$(docker exec "$memory_ctr" sqlite3 /var/lib/quox/memory.db "SELECT COUNT(*) FROM memories" 2>/dev/null || echo 0)
    [ -n "$tasks_ctr" ] && objectives=$(docker exec "$tasks_ctr" sqlite3 /var/lib/quox/tasks.db "SELECT COUNT(*) FROM objectives" 2>/dev/null || echo 0)
    [ -n "$tasks_ctr" ] && tasks=$(docker exec "$tasks_ctr" sqlite3 /var/lib/quox/tasks.db "SELECT COUNT(*) FROM tasks" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && envelopes=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/aee.db "SELECT COUNT(*) FROM envelopes" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && lucid_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/lucid.db "SELECT COUNT(*) FROM aware_journal" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && world_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/lucid-world.db "SELECT COUNT(*) FROM world_entities" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && proposals_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/proposals.db "SELECT COUNT(*) FROM decision_receipts" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && intel_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/intel.db "SELECT COUNT(*) FROM intel_targets" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && outcomes_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/outcomes.db "SELECT COUNT(*) FROM outcome_measurements" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && lens_library_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/lens-library.db "SELECT COUNT(*) FROM lens_library" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && commitment_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/commitments.db "SELECT COUNT(*) FROM commitments" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && contentq_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/contentq.db "SELECT COUNT(*) FROM content_drafts" 2>/dev/null || echo 0)
    [ "$BACKUP_MODE" != "quick" ] && [ -n "$collector_ctr" ] && volt_entries=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/volt.db "SELECT COUNT(*) FROM volt_events" 2>/dev/null || echo 0)
    [ "$BACKUP_MODE" != "quick" ] && [ -n "$collector_ctr" ] && ward_entries=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/ward.db "SELECT COUNT(*) FROM ward_entries" 2>/dev/null || echo 0)
    [ -n "$collector_ctr" ] && reports_rows=$(docker exec "$collector_ctr" sqlite3 /var/lib/quox/reports.db "SELECT COUNT(*) FROM reports" 2>/dev/null || echo 0)

    # Render the store ledger first: it hashes every captured store file and
    # caches the result, so the per-component checksums below are lookups.
    build_stores_json

    # Compute SHA-256 for each database file
    local auth_sha="" mem_sha="" tasks_sha="" aee_sha="" volt_sha="" ward_sha="" fb_sha="" lucid_sha="" world_sha="" commitments_sha="" contentq_sha=""
    auth_sha=$(sha_for "databases/auth.db")
    mem_sha=$(sha_for "databases/memory.db")
    tasks_sha=$(sha_for "databases/tasks.db")
    aee_sha=$(sha_for "databases/aee.db")
    volt_sha=$(sha_for "databases/volt.db")
    ward_sha=$(sha_for "databases/ward.db")
    fb_sha=$(sha_for "databases/feedback.db")
    lucid_sha=$(sha_for "databases/lucid.db")
    world_sha=$(sha_for "databases/lucid-world.db")
    reports_sha=$(sha_for "databases/reports.db")
    commitments_sha=$(sha_for "databases/commitments.db")
    contentq_sha=$(sha_for "databases/contentq.db")
    proposals_sha=$(sha_for "databases/proposals.db")
    intel_sha=$(sha_for "databases/intel.db")
    outcomes_sha=$(sha_for "databases/outcomes.db")
    lens_library_sha=$(sha_for "databases/lens-library.db")

    cat > "$json_manifest" <<MANIFEST_EOF
{
  "version": "1.0",
  "schema_version": 1,
  "created": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "timestamp": "$TIMESTAMP",
  "source_instance": "$(hostname)",
  "backup_script_version": "D.1b",
  "container_prefix": "${CONTAINER_PREFIX}",
  "total_size_bytes": ${total_size:-0},
  "mode": "${BACKUP_MODE}",
  "deferred_to_full": $(json_str_array ${DEFERRED_TO_FULL[@]+"${DEFERRED_TO_FULL[@]}"}),
  "degraded": ${DEGRADED},
  "skipped_required": $(json_str_array ${SKIPPED_REQUIRED[@]+"${SKIPPED_REQUIRED[@]}"}),
  "degraded_reasons": $(json_str_array ${DEGRADED_REASONS[@]+"${DEGRADED_REASONS[@]}"}),
  "stores": [
${STORES_JSON}
  ],
  "components": {
    "auth_db": { "file": "databases/auth.db", "users": $users, "checksum": "$auth_sha" },
    "memory_db": { "file": "databases/memory.db", "memories": $memories, "checksum": "$mem_sha" },
    "tasks_db": { "file": "databases/tasks.db", "objectives": $objectives, "tasks": $tasks, "checksum": "$tasks_sha" },
    "aee_db": { "file": "databases/aee.db", "envelopes": $envelopes, "checksum": "$aee_sha" },
    "volt_db": { "file": "databases/volt.db", "entries": $volt_entries, "checksum": "$volt_sha", "skipped_bytes": ${VOLT_SKIPPED_BYTES:-0} },
    "ward_db": { "file": "databases/ward.db", "receipts": $ward_entries, "checksum": "$ward_sha" },
    "feedback_db": { "file": "databases/feedback.db", "checksum": "$fb_sha" },
    "lucid_db": { "file": "databases/lucid.db", "rows": ${lucid_rows:-0}, "checksum": "$lucid_sha" },
    "lucid_world_db": { "file": "databases/lucid-world.db", "rows": ${world_rows:-0}, "checksum": "$world_sha" },
    "reports_db": { "file": "databases/reports.db", "rows": ${reports_rows:-0}, "checksum": "$reports_sha" },
    "proposals_db": { "file": "databases/proposals.db", "rows": ${proposals_rows:-0}, "checksum": "$proposals_sha" },
    "intel_db": { "file": "databases/intel.db", "rows": ${intel_rows:-0}, "checksum": "$intel_sha" },
    "outcomes_db": { "file": "databases/outcomes.db", "rows": ${outcomes_rows:-0}, "checksum": "$outcomes_sha" },
    "lens_library_db": { "file": "databases/lens-library.db", "rows": ${lens_library_rows:-0}, "checksum": "$lens_library_sha" },
    "commitments_db": { "file": "databases/commitments.db", "rows": ${commitment_rows:-0}, "checksum": "$commitments_sha" },
    "contentq_db": { "file": "databases/contentq.db", "rows": ${contentq_rows:-0}, "checksum": "$contentq_sha" }
  }
}
MANIFEST_EOF

    success "Created JSON manifest with record counts and checksums"
}

# ============================================================================
# CLEANUP / COMPRESS
# ============================================================================

# Reap ABANDONED run directories: a run dir with no matching .tar.gz never
# finished, so nothing will ever use it.
#
# 2026-08-19: 60 of these were holding 60GB. They accumulate because
# cleanup_old_backups runs at the END of a successful run, so a backup that
# dies partway never cleans up — and once backups start failing, every
# subsequent failure adds another directory that nothing will ever remove. The
# disk pressure that was degrading builds all week was substantially this.
#
# Runs at the START (see main), not the end, precisely because the end is the
# part that was never reached. Same age policy as retention, so this only ever
# removes what retention would have removed had it run.
# Delete one backup path. A plain rm cannot remove root-owned files that a
# throwaway container wrote (qdrant-data); fall back to a root container on the
# same bind mount. Returns non-zero if the path still exists afterwards, so the
# callers COUNT failures instead of swallowing them (2>/dev/null || true hid a
# 37 GB leak on prod until the disk filled, 2026-10-11).
remove_backup_path() {
    local target="$1"
    rm -rf "$target" 2>/dev/null
    if [ -e "$target" ] && command -v docker >/dev/null 2>&1; then
        local parent base
        parent=$(dirname "$target"); base=$(basename "$target")
        docker run --rm -v "$parent":/b alpine rm -rf "/b/$base" >/dev/null 2>&1
    fi
    [ ! -e "$target" ]
}

# >>> retention
# KEEP_MIN_BACKUPS (2026-11-04): retention never deletes the newest N backups (by timestamp name),
# whatever their age, so a long outage or a clock jump cannot prune the only restore points.
KEEP_MIN_BACKUPS="${KEEP_MIN_BACKUPS:-7}"

# Stems (20YYMMDD_HHMMSS) of the newest KEEP_MIN_BACKUPS backups, dir or archive.
protected_backup_stems() {
    find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 \( -type d -name '20*' -o -type f -name '20*.tar.gz' -o -type f -name '20*.tar.gz.age' \) -printf '%f\n' 2>/dev/null \
        | sed -E 's/\.tar\.gz(\.age)?$//' | sort -ur | head -n "$KEEP_MIN_BACKUPS"
}

# Age by the TIMESTAMP IN THE NAME (YYYYMMDD_HHMMSS), not mtime: a move/copy of the backup root
# (2026-10-09) reset mtimes and retention then removed 0 of 54 dirs older than 30 days. Names that do
# not parse fall back to mtime. Usage: backups_older_than <find-type: d|f> <name glob>
backups_older_than() {
    local cutoff_epoch p base stamp e
    cutoff_epoch=$(( $(date +%s) - RETENTION_DAYS * 86400 ))
    while IFS= read -r p; do
        [ -n "$p" ] || continue
        base=$(basename "$p"); stamp=${base:0:15}
        if [[ "$stamp" =~ ^[0-9]{8}_[0-9]{6}$ ]] && e=$(date -d "${stamp:0:8} ${stamp:9:2}:${stamp:11:2}:${stamp:13:2}" +%s 2>/dev/null); then :
        else e=$(stat -c %Y "$p" 2>/dev/null) || continue; fi
        [ "$e" -lt "$cutoff_epoch" ] && echo "$p"
    done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type "$1" -name "$2" 2>/dev/null)
}

reap_abandoned_runs() {
    info "Reaping abandoned run directories (no archive, older than $RETENTION_DAYS days)..."
    local reaped=0 reap_failed=0 prot
    prot=$(protected_backup_stems)
    while IFS= read -r dir; do
        [ -n "$dir" ] || continue
        local base
        base=$(basename "$dir")
        grep -qxF "$base" <<<"$prot" && continue
        # A dir WITH an archive is a completed run; leave it to retention.
        [ -f "${BACKUP_ROOT}/${base}.tar.gz" ] && continue
        [ -f "${BACKUP_ROOT}/${base}.tar.gz.age" ] && continue
        if remove_backup_path "$dir"; then reaped=$((reaped + 1)); else reap_failed=$((reap_failed + 1)); fi
    done < <(backups_older_than d '20*')
    if [ "$reaped" -gt 0 ]; then
        success "Reaped $reaped abandoned run directory(ies)"
    else
        info "No abandoned run directories to reap"
    fi
    if [ "$reap_failed" -gt 0 ]; then
        error "Could NOT reap $reap_failed abandoned run directory(ies) under $BACKUP_ROOT: disk will keep filling"
    fi
}

cleanup_old_backups() {
    info "Cleaning up backups older than $RETENTION_DAYS days (keeping the newest $KEEP_MIN_BACKUPS regardless of age)..."
    local removed=0 failed=0 arch_removed=0 prot base
    prot=$(protected_backup_stems)
    while IFS= read -r dir; do
        [ -n "$dir" ] || continue
        base=$(basename "$dir")
        grep -qxF "$base" <<<"$prot" && continue
        if remove_backup_path "$dir"; then removed=$((removed + 1)); else failed=$((failed + 1)); fi
    done < <(backups_older_than d '20*')
    # Delete each aged archive WITH its .sha256 sidecar: a sidecar left behind
    # is an integrity record for an archive that no longer exists, which reads
    # as "we have a verified backup" when we do not. Failures are counted, not swallowed.
    # Encrypted (.tar.gz.age) and legacy plaintext (.tar.gz) archives age out alike.
    while IFS= read -r f; do
        [ -n "$f" ] || continue
        base=$(basename "$f"); base=${base%.age}; base=${base%.tar.gz}
        grep -qxF "$base" <<<"$prot" && continue
        if rm -f "$f" "$f.sha256" 2>/dev/null && [ ! -e "$f" ]; then arch_removed=$((arch_removed + 1)); else failed=$((failed + 1)); fi
    done < <(backups_older_than f '20*.tar.gz'; backups_older_than f '20*.tar.gz.age')
    if [ "$failed" -gt 0 ]; then
        error "Retention could NOT delete $failed backup item(s) older than $RETENTION_DAYS days under $BACKUP_ROOT (removed $removed dir(s), $arch_removed archive(s)): disk will keep filling"
    else
        success "Cleanup complete (removed $removed old backup dir(s), $arch_removed archive(s))"
    fi
}

# Retention BEFORE the free-space precheck, in every mode (quick and full): a full disk must be able
# to free itself. Before 2026-11-04 cleanup only ran after a successful backup, and the precheck
# refused to start on a full disk, so the two deadlocked (52G free, need 55G, 146 dirs back to August).
ensure_space_for_backup() {
    reap_abandoned_runs
    cleanup_old_backups
    preflight_free_space
}
# <<< retention

# >>> encryption
# Sets BACKUP_ENCRYPT (1/0), AGE_RECIPIENT_ARGS (-r age1... pairs) and
# BACKUP_ENCRYPT_REASON (why not encrypted). Returns non-zero ONLY when a
# recipients file is configured but cannot be honoured; a missing file is a
# plaintext run with a warning, never a failed backup.
resolve_backup_encryption() {
    local f="${BACKUP_AGE_RECIPIENTS:-/opt/quoxcore/.config/quox/backup-age-recipients.txt}" line n=0 other=0
    AGE_RECIPIENT_ARGS=(); BACKUP_ENCRYPT=0; BACKUP_ENCRYPT_REASON=""; BACKUP_AGE_RECIPIENT_COUNT=0
    if [ ! -e "$f" ]; then
        BACKUP_ENCRYPT_REASON="no age recipients file at $f"
        return 0
    fi
    if [ ! -r "$f" ]; then
        error "Archive encryption is configured ($f exists) but uid $(id -u) cannot read it, so this run would be plaintext. Refusing. Fix: chmod 644 $f (it holds PUBLIC keys only)."
        return 1
    fi
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%%#*}"; line="${line//[[:space:]]/}"
        [ -n "$line" ] || continue
        if [[ "$line" =~ ^age1[0-9a-z]{58}$ ]]; then
            AGE_RECIPIENT_ARGS+=(-r "$line"); n=$((n + 1))
        else
            other=$((other + 1))
        fi
    done < "$f"
    if [ "$other" -gt 0 ]; then
        warn "Ignoring $other line(s) in $f that are not age1 public keys. Only the public age1... line belongs there; a private AGE-SECRET-KEY must never be on this server."
    fi
    if [ "$n" -eq 0 ]; then
        BACKUP_ENCRYPT_REASON="$f holds no age1 recipient"
        return 0
    fi
    if ! command -v age >/dev/null 2>&1; then
        error "Archive encryption is configured ($n recipient(s) in $f) but the age binary is not installed here, so this run would be plaintext. Refusing. Fix: rebuild the auth image (services/auth/Dockerfile installs age)."
        return 1
    fi
    BACKUP_ENCRYPT=1
    BACKUP_AGE_RECIPIENT_COUNT=$n
    return 0
}
# <<< encryption

compress_backup() {
    info "Compressing backup..."
    if ! resolve_backup_encryption; then
        # Never fall back to plaintext when encryption was asked for. The staged
        # copy holds the same secrets, so it goes too: this run is failed anyway.
        remove_backup_path "$BACKUP_DIR" || error "Could NOT remove staging dir $BACKUP_DIR"
        error "Backup NOT archived: archive encryption is configured but cannot be honoured (see above)."
        return 1
    fi
    local archive="${BACKUP_ROOT}/${TIMESTAMP}.tar.gz"
    [ "$BACKUP_ENCRYPT" = 1 ] && archive="${archive}.age"
    # Parallel gzip (daily-backup creep 2026-10-29): single-threaded gzip took 60m+ of
    # the 3h window. pigz emits standard gzip, so restore-quox.sh's `tar -xzf` and
    # the sha256 sidecar are unchanged. Falls back to tar -czf when pigz is absent.
    local n=0
    if command -v pigz >/dev/null 2>&1; then
        n=$(nproc 2>/dev/null || echo 2)
        [ "$n" -gt 8 ] && n=8
        [ "$n" -lt 1 ] && n=1
        info "Compressing with pigz -1 -p $n"
    else
        info "pigz not found, compressing with single-threaded tar -czf"
    fi
    if [ "$BACKUP_ENCRYPT" = 1 ]; then
        # Streamed straight into age: no plaintext archive ever touches disk.
        info "Encrypting archive with age to ${BACKUP_AGE_RECIPIENT_COUNT} recipient(s)"
        local ok=1
        if [ "$n" -gt 0 ]; then
            tar -cf - -C "$BACKUP_ROOT" "$TIMESTAMP" | pigz -1 -p "$n" | age "${AGE_RECIPIENT_ARGS[@]}" -o "$archive" || ok=0
        else
            tar -czf - -C "$BACKUP_ROOT" "$TIMESTAMP" | age "${AGE_RECIPIENT_ARGS[@]}" -o "$archive" || ok=0
        fi
        if [ "$ok" = 0 ]; then
            rm -f "$archive"
            error "Encrypted archive FAILED (tar, gzip or age exited non-zero); no archive written"
            return 1
        fi
        rm -f "${BACKUP_ROOT}/.backup-unencrypted" 2>/dev/null || true
    elif [ "$n" -gt 0 ]; then
        # pipefail (set above) makes a failed tar OR pigz fail this step.
        tar -cf - -C "$BACKUP_ROOT" "$TIMESTAMP" | pigz -1 -p "$n" > "$archive"
    else
        tar -czf "$archive" -C "$BACKUP_ROOT" "$TIMESTAMP"
    fi
    # Staging cleanup must never fail the backup: some staged data is docker-cp'd
    # from containers running as other uids (e.g. qdrant as root), so this uid
    # can't rm those files. The archive is already built above — a cleanup rm
    # failure is not a backup failure. (Leaves foreign-owned staging behind; a
    # proper fix — chown-before-rm via a privileged helper, or streaming qdrant
    # straight into tar — is BR-stream work. See docs/PHASE4_DEMO_FINDINGS.md.)
    if ! remove_backup_path "$BACKUP_DIR"; then
        error "Could NOT remove staging dir $BACKUP_DIR after archiving: disk will keep filling"
    fi

    # Integrity sidecar (G2d): restore-quox.sh verifies the archive against this
    # BEFORE extracting (and before decrypting), and refuses to run without it
    # unless --no-verify is passed. Written with the bare filename (cwd = BACKUP_ROOT)
    # so a plain `sha256sum -c 20260917_020000.tar.gz.age.sha256` works after a copy elsewhere.
    local name
    name=$(basename "$archive")
    if (cd "$BACKUP_ROOT" && sha256sum "$name" > "${name}.sha256"); then
        info "Wrote checksum sidecar: ${archive}.sha256"
    else
        warn "Could not write checksum sidecar for $archive — restore will need --no-verify"
    fi

    if [ "$BACKUP_ENCRYPT" != 1 ]; then
        # Loud on EVERY run until fixed. The marker lets a status surface show it.
        warn "UNENCRYPTED BACKUP: $archive is plaintext and contains .env (MASTER_ENCRYPTION_KEY) and SSH keys. Reason: ${BACKUP_ENCRYPT_REASON}. Fix: on your OWN machine run 'age-keygen -o quox-backup.key', keep that key offline, and put only its public age1... line in ${BACKUP_AGE_RECIPIENTS:-/opt/quoxcore/.config/quox/backup-age-recipients.txt} (chmod 644). See docs/RESTORE_RUNBOOK.md."
        echo "UNENCRYPTED: ${BACKUP_ENCRYPT_REASON}"
        printf '%s UNENCRYPTED %s (%s)\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" "$BACKUP_ENCRYPT_REASON" > "${BACKUP_ROOT}/.backup-unencrypted" 2>/dev/null || true
    fi

    BACKUP_DIR="$archive"
    success "Created archive: $archive ($(du -h "$archive" | cut -f1))"
}

# ============================================================================
# MAIN BACKUP
# ============================================================================

# preflight_free_space (2026-10-09): never START a backup the disk cannot hold.
# A run writes the raw copy AND the compressed archive before the raw copy is
# removed, so it needs roughly 2.5x the last archive. On 2026-10-08/09 failed
# runs and a full root disk took down transcript writes and a CLI config; a run
# that refuses up front leaves the box usable and says exactly why.
# estimate_backup_data_bytes (quox#1023): bytes of docker volume data a first
# backup will copy, measured in a one-shot root container (the auth container
# runs as uid 1001 but has the docker socket). Prints nothing if it cannot
# measure, and the caller then keeps the conservative floor.
estimate_backup_data_bytes() {
    local droot
    droot=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null | awk 'NF==1{print $1}')
    droot="${droot:-/var/lib/docker}"
    # quick mode: also du the deferred stores (QUICK_DEFERRED_STORES) and subtract them; a path that
    # cannot be measured prints nothing, so the estimate stays at the conservative full total.
    local ex="" e
    if [ "${BACKUP_MODE:-full}" = "quick" ]; then
        for e in "${QUICK_DEFERRED_STORES[@]}"; do
            IFS='|' read -r _ vol rel <<<"$e"
            ex="$ex /v/${vol}/${rel}"
        done
    fi
    docker run --rm -v "$droot/volumes:/v:ro" alpine:3 sh -c 'du -sb /v; for p in "$@"; do du -sb $p; done' _ $ex 2>/dev/null \
        | awk '$1 ~ /^[0-9]+$/ { if (n++ == 0) t=$1; else x+=$1 } END { if (n) printf "%.0f\n", t - x }'
}

preflight_free_space() {
    local last_bytes need_bytes avail_bytes min_bytes data_bytes basis archive_need
    last_bytes=$(find "$BACKUP_ROOT" -maxdepth 1 \( -name '*.tar.gz' -o -name '*.tar.gz.age' \) -printf '%T@ %s\n' 2>/dev/null | sort -n | tail -1 | awk '{print $2}')
    # quox#1023: size the need from the data actually being archived (2x data for the raw copy + archive,
    # + 1G margin, never under 2G), and from the last archive when there is one (raw copy + compressed
    # archive ~ 2.5x it). A flat 20G floor refused every small install, first backup and every one after.
    data_bytes=$(estimate_backup_data_bytes)
    archive_need=$(( ${last_bytes:-0} * 5 / 2 ))
    if [ -n "$data_bytes" ]; then
        min_bytes=$(( ${BACKUP_MIN_FREE_GB:-2} * 1073741824 ))
        need_bytes=$(( data_bytes * 2 + 1073741824 ))
        basis="2x $((data_bytes / 1048576))M of data + 1G"
        if [ "$archive_need" -gt "$need_bytes" ]; then need_bytes=$archive_need; basis="2.5x last archive"; fi
        basis="${basis}, min ${BACKUP_MIN_FREE_GB:-2}G"
    else
        # data size unknown: keep the conservative floor rather than guess
        min_bytes=$(( ${BACKUP_MIN_FREE_GB:-20} * 1073741824 ))
        need_bytes=$archive_need
        basis="2.5x last archive, data size unknown, min ${BACKUP_MIN_FREE_GB:-20}G"
    fi
    [ "$need_bytes" -lt "$min_bytes" ] && need_bytes=$min_bytes
    avail_bytes=$(( $(df -Pk "$BACKUP_ROOT" | awk 'NR==2{print $4}') * 1024 ))
    if [ "$avail_bytes" -lt "$need_bytes" ]; then
        echo "[FAIL] Not starting backup: $((avail_bytes / 1073741824))G free on $(df -P "$BACKUP_ROOT" | awk 'NR==2{print $6}'), need about $(( (need_bytes + 1073741823) / 1073741824 ))G (${basis}). Free space, move BACKUP_ROOT to a larger disk, or set BACKUP_MIN_FREE_GB." >&2
        exit 3
    fi
    info "Free space OK: $((avail_bytes / 1073741824))G free, need about $(( (need_bytes + 1073741823) / 1073741824 ))G (${basis})"
}

run_backup() {
    local mode=${1:-full}
    BACKUP_MODE="$mode"

    info "Starting $mode backup (D.1b — 26 components)..."

    # Encryption config is checked BEFORE the work: a configured recipients file
    # this run cannot honour fails now, not after hours of staging plaintext.
    resolve_backup_encryption || { error "Backup NOT started: archive encryption is configured but cannot be honoured (see above)."; exit 1; }

    # Reap FIRST, not last. cleanup_old_backups sits at the end of this
    # function, which is exactly the part a failing run never reaches, so
    # abandoned directories accumulated until they held 60GB. Reclaiming space
    # before writing more of it is also the right order on a box under disk
    # pressure.
    ensure_space_for_backup

    mkdir -p "$BACKUP_DIR"

    # ---- Core databases ----
    backup_databases

    # Path roots — env-overridable so /opt/quoxcore (and other non-/opt/quoxcore
    # layouts) back up their real dirs instead of silently skipping. repos_root
    # holds sibling repos; dash_dir is this dashboard checkout (== QUOX_COMPOSE_DIR).
    local repos_root="${QUOX_REPOS_ROOT:-/opt/quoxcore}"
    local dash_dir="${QUOX_COMPOSE_DIR:-/opt/quoxcore}"

    # ---- Memory system (directory rsync) ----
    backup_component "quox-memory" "${repos_root}/quox-memory"

    # ---- User uploads ----
    backup_component "user-uploads" "${QUOX_UPLOADS_DIR:-${repos_root}/uploads}"

    # ---- Organization logos (in auth container uploads dir) ----
    local auth_ctr
    auth_ctr=$(get_container "auth") && \
        backup_docker_path "org-logos" "$auth_ctr" "/var/lib/quox/uploads/" "auth" || {
        warn "Skipping org-logos — auth container not found"
        record_store "org-logos" "dir" "org-logos/uploads" "skipped" "\"service\":\"auth\",\"path\":\"/var/lib/quox/uploads/\""
    }

    # ---- File objects (content-addressed blobs; NotesQ attachments etc.) ----
    # AUTH_FILES_ROOT default. Rows live in auth.db; blobs live only here.
    local auth_files_ctr
    auth_files_ctr=$(get_container "auth") && \
        backup_docker_path "file_objects" "$auth_files_ctr" "/var/lib/quox/file-objects/" "auth" || {
        warn "Skipping file_objects — auth container not found"
        record_store "file_objects" "dir" "file_objects/file-objects" "skipped" "\"service\":\"auth\",\"path\":\"/var/lib/quox/file-objects/\""
    }

    # ---- AI-generated images (from collector container) ----
    local collector_imgs_ctr
    collector_imgs_ctr=$(get_container "collector") && \
        backup_docker_path "collector-images" "$collector_imgs_ctr" "/var/lib/quox/images/" "collector" || {
        warn "Skipping collector-images — collector container not found or no images"
        record_store "collector-images" "dir" "collector-images/images" "skipped" "\"service\":\"collector\",\"path\":\"/var/lib/quox/images/\""
    }

    # ---- QuoxFlow evidence (docker_cp from quoxflow container) ----
    local flow_ctr
    # The real path is the container's EVIDENCE_PATH (docker-compose sets
    # /var/lib/quoxflow/evidence); /app/evidence/ never existed. Read the env
    # from the container, fall back to the compose default.
    flow_ctr=$(get_container "quoxflow") || flow_ctr=""
    local flow_evidence_path=""
    if [ -n "$flow_ctr" ]; then
        flow_evidence_path=$(docker exec "$flow_ctr" printenv EVIDENCE_PATH 2>/dev/null || true)
    fi
    flow_evidence_path=${flow_evidence_path:-/var/lib/quoxflow/evidence}
    flow_evidence_path="${flow_evidence_path%/}/"
    if [ "$BACKUP_MODE" = "quick" ]; then
        defer_to_full "quoxflow-evidence" "dir" "quoxflow-evidence/$(basename "${flow_evidence_path%/}")" "\"service\":\"quoxflow\",\"path\":\"${flow_evidence_path}\""
    else
    [ -n "$flow_ctr" ] && \
        backup_docker_path "quoxflow-evidence" "$flow_ctr" "$flow_evidence_path" "quoxflow" || {
        warn "Skipping quoxflow-evidence — quoxflow container not found"
        record_store "quoxflow-evidence" "dir" "quoxflow-evidence/$(basename "${flow_evidence_path%/}")" "skipped" "\"service\":\"quoxflow\",\"path\":\"${flow_evidence_path}\""
    }
    fi

    # ---- QuoxAgent playbooks & configs (fixed paths) ----
    backup_component "quoxagent-playbooks" "${repos_root}/quoxagent/playbooks"
    backup_component "quoxagent-configs" "${repos_root}/quoxagent/configs"

    # ---- QuoxSEO URL warehouse (org-scoped SQLite, witnessed SEO history) ----
    backup_component "quox-seo-data" "${repos_root}/quox-seo/data"

    # ---- Dashboard config & data ----
    backup_component "dashboard-data" "${dash_dir}/data" info
    backup_component "dashboard-public" "${dash_dir}/public"
    backup_component "plugin-configs" "${dash_dir}/src/config/plugins"
    backup_component "agent-definitions" "${dash_dir}/src/config/entities/assistants"
    backup_component "tool-definitions" "${dash_dir}/src/config/entities/tools"

    # ---- Environment secrets (copy) ----
    local env_dest="${BACKUP_DIR}/env-secrets"
    mkdir -p "$env_dest"
    for envf in \
        "${dash_dir}/services/auth/.env" \
        "${dash_dir}/.env" \
        "${dash_dir}/.env.local"; do
        if [ -f "$envf" ]; then
            cp "$envf" "$env_dest/" 2>/dev/null || true
        fi
    done
    success "Backed up environment secrets"

    # ---- Host configs (copy) ----
    if [ -f "${dash_dir}/src/config/hosts.js" ]; then
        mkdir -p "${BACKUP_DIR}/host-configs"
        cp "${dash_dir}/src/config/hosts.js" "${BACKUP_DIR}/host-configs/" 2>/dev/null && \
            success "Backed up host configs" || \
            warn "Skipping host configs — copy failed"
    fi

    # ---- SSL certificates ----
    local ssl_dest="${BACKUP_DIR}/ssl-certs"
    mkdir -p "$ssl_dest"
    [ -d "/etc/ssl/quox" ] && cp -r /etc/ssl/quox/* "$ssl_dest/" 2>/dev/null || true
    [ -d "${dash_dir}/certs" ] && cp -r "${dash_dir}"/certs/* "$ssl_dest/" 2>/dev/null || true
    if [ "$(ls -A "$ssl_dest" 2>/dev/null)" ]; then
        success "Backed up SSL certificates"
    else
        warn "No SSL certificates found"
        rmdir "$ssl_dest" 2>/dev/null || true
    fi

    # ---- SSH keys ----
    local ssh_dest="${BACKUP_DIR}/ssh-keys"
    mkdir -p "$ssh_dest"
    local quox_home="${QUOX_HOME:-/opt/quoxcore}"
    if [ -d "${quox_home}/.ssh" ] && [ -r "${quox_home}/.ssh" ]; then
        # Copy keys but exclude known_hosts and sockets
        rsync -a --exclude='known_hosts*' --exclude='*.sock' --exclude='sockets/' \
              "${quox_home}/.ssh/" "$ssh_dest/" 2>/dev/null && \
            success "Backed up SSH keys" || \
            warn "Skipping SSH keys — permission denied (expected inside container)"
    else
        warn "Skipping SSH keys — not found or not readable"
    fi

    # ---- Bastion fleet registry ----
    local bastion_dest="${BACKUP_DIR}/bastion-fleet"
    mkdir -p "$bastion_dest"
    [ -f "${repos_root}/QuoxBastion/data/fleet.json" ] && \
        cp "${repos_root}/QuoxBastion/data/fleet.json" "$bastion_dest/" 2>/dev/null || true
    [ -d "${repos_root}/QuoxBastion/data/hosts" ] && \
        cp -r "${repos_root}/QuoxBastion/data/hosts" "$bastion_dest/" 2>/dev/null || true
    if [ "$(ls -A "$bastion_dest" 2>/dev/null)" ]; then
        success "Backed up bastion fleet registry"
    else
        warn "No bastion fleet data found"
        rmdir "$bastion_dest" 2>/dev/null || true
    fi

    # ---- Bastion audit logs (rsync from bastion if reachable) ----
    local bastion_audit_dest="${BACKUP_DIR}/bastion-audit-logs"
    mkdir -p "$bastion_audit_dest"
    if ssh -o ConnectTimeout=5 -o StrictHostKeyChecking=no ubuntu@192.0.2.247 true 2>/dev/null; then
        rsync -a --timeout=30 ubuntu@192.0.2.247:/var/log/quoxbastion/ "$bastion_audit_dest/" 2>/dev/null && \
            success "Backed up bastion audit logs" || \
            warn "Bastion audit log rsync failed"
    else
        warn "Skipping bastion audit logs — bastion unreachable"
    fi

    # ---- Claude config ----
    backup_component "claude-config" "${quox_home}/.claude.json"
    backup_component "claude-plans" "${quox_home}/.claude/plans"
    backup_component "claude-settings" "${quox_home}/.claude/settings.json"

    # ---- Full backup includes git repos ----
    if [ "$mode" == "full" ]; then
        backup_git_repos
    fi

    # Create manifest and compress
    create_manifest
    compress_backup

    # Cleanup old backups
    cleanup_old_backups

    echo ""
    if [ "$DEGRADED" = true ]; then
        warn "Backup is DEGRADED: required components NOT in this archive: ${SKIPPED_REQUIRED[*]}"
        local r
        for r in "${DEGRADED_REASONS[@]}"; do warn "  - $r"; done
        # Machine-readable line for backups.js / backupScheduler.js.
        echo "DEGRADED: skipped_required=$(IFS=,; echo "${SKIPPED_REQUIRED[*]}")"
        echo ""
        return $EXIT_DEGRADED
    fi
    success "Backup complete: $BACKUP_DIR"
    echo ""
}

# Parse arguments
case "${1:-full}" in
    --list|-l)
        list_backups
        ;;
    --quick|-q)
        run_backup "quick"
        ;;
    --full|-f|*)
        run_backup "full"
        ;;
esac
