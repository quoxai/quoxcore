# Build policy for setup.sh, sourced (functions only, no side effects). Tested by src/test/buildPolicy.test.js.

# Parallel image builds on a small box fail at random: concurrent npm ci downloads reset (Z2H-R2 on 2 cores;
# proving VM 9203 on 4 cores, 2026-10-16). Prints the COMPOSE_PARALLEL_LIMIT to use, or nothing for no limit.
build_parallel_limit() {
    local cores=${1:-4}
    if [ "$cores" -le 2 ]; then echo 1; elif [ "$cores" -le 4 ]; then echo 2; fi
}

# Network or buildkit errors worth a retry. A collapsed "npm ci did not complete" counts too (the real npm error
# is often not in the tail), unless the log shows a deterministic npm usage/lockfile error, which a retry cannot fix.
BUILD_TRANSIENT_RE='ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|ENOTFOUND|TLS handshake timeout|50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)|unexpected HTTP status: 50[234]|error reading from server: EOF|failed to extract layer|rpc error: code = Unavailable|connection reset by peer|failed to solve:.*EOF|process "/bin/sh -c npm ci" did not complete successfully'
BUILD_DETERMINISTIC_RE='npm error code (EUSAGE|ELOCKVERIFY|EJSONPARSE|ERESOLVE)|npm ci. command can only install'
is_transient_build_failure() {
    local log=$1
    local tail200
    tail200=$(tail -200 "$log" 2>/dev/null) || return 1
    printf '%s\n' "$tail200" | grep -qE "$BUILD_DETERMINISTIC_RE" && return 1
    printf '%s\n' "$tail200" | grep -qE "$BUILD_TRANSIENT_RE"
}

# OPERATION-STRIPE: a buyer install sat ~20 minutes in "Step 6/7" with nothing on screen, because the image pull and
# the local build pipe into `tail -3` and print only when they finish. progress_start prints a short heartbeat every
# QUOX_PROGRESS_INTERVAL seconds (default 20) counting the images already present locally (`docker image inspect`
# on the resolved refs, never the progress bars). Usage: progress_start <label> <compose file, or "" for the ambient
# COMPOSE_FILE> [services...]. The refs are resolved inside the heartbeat at its first tick, so an attempt that ends
# before the first interval makes no extra docker calls at all. Call progress_stop right after reading PIPESTATUS on
# EVERY path. The heartbeat also exits on its own if setup.sh dies, so it can never outlive the install.
PROGRESS_PID=
progress_elapsed() {
    local s=$1
    if [ "$s" -ge 60 ]; then echo "$((s / 60))m $((s % 60))s"; else echo "${s}s"; fi
}
progress_ready_count() {
    local n=0 ref
    for ref in "$@"; do docker image inspect "$ref" >/dev/null 2>&1 && n=$((n + 1)); done
    echo "$n"
}
progress_refs() {
    local file=$1; shift
    if [ -n "$file" ]; then COMPOSE_FILE="$file" docker compose config --images "$@" 2>/dev/null
    else docker compose config --images "$@" 2>/dev/null; fi
}
progress_start() {
    local label=$1 file=${2:-}; shift; [ "$#" -gt 0 ] && shift
    progress_stop
    local interval=${QUOX_PROGRESS_INTERVAL:-20} start owner=$$
    start=$(date +%s)
    (
        set +e
        sp= resolved= refs=
        trap '[ -n "$sp" ] && kill "$sp" 2>/dev/null; exit 0' TERM INT HUP
        while kill -0 "$owner" 2>/dev/null; do
            sleep "$interval" & sp=$!
            wait "$sp"; sp=
            kill -0 "$owner" 2>/dev/null || break
            if [ -z "$resolved" ]; then refs=$(progress_refs "$file" "$@" || true); resolved=1; fi
            elapsed=$(progress_elapsed $(( $(date +%s) - start )))
            # shellcheck disable=SC2086 # refs is a newline list of image refs, split on purpose
            set -- $refs
            if [ "$#" -gt 0 ]; then msg="$label: $(progress_ready_count "$@") of $# ready ($elapsed elapsed)"; else msg="$label ($elapsed elapsed)"; fi
            if declare -F info >/dev/null; then info "  $msg"; else echo "  $msg"; fi
        done
    ) &
    PROGRESS_PID=$!
}
progress_stop() {
    if [ -n "$PROGRESS_PID" ]; then
        kill "$PROGRESS_PID" 2>/dev/null || true
        wait "$PROGRESS_PID" 2>/dev/null || true
        PROGRESS_PID=
    fi
    return 0
}
