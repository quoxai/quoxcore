/**
 * GRIPE-710: backup exit-code to status mapping, shared by routes/backups.js
 * (manual runs) and services/backupScheduler.js (the nightly path).
 *
 * scripts/backup-quox.sh exits:
 *   0  archive built, every REQUIRED component captured     -> 'completed'
 *   2  archive built, but a REQUIRED component was skipped  -> 'degraded'
 *   *  anything else                                        -> 'failed'
 * and on exit 2 prints `DEGRADED: skipped_required=a,b,c` to stdout.
 */
export const EXIT_DEGRADED = 2;

export function classifyBackupExit(code) {
    if (code === 0) return 'completed';
    if (code === EXIT_DEGRADED) return 'degraded';
    return 'failed';
}

export function parseSkippedRequired(stdout) {
    const m = /^DEGRADED: skipped_required=(.*)$/m.exec(String(stdout || ''));
    if (!m) return [];
    return m[1].split(',').map((s) => s.trim()).filter(Boolean);
}

export function degradedMessage(skippedRequired) {
    const list = skippedRequired && skippedRequired.length ? skippedRequired.join(', ') : 'unknown';
    return `INCOMPLETE: required components NOT backed up: ${list}`;
}

/**
 * HYP-BACKUP-DEFERRED (owner card 01M9RE9S46BZXDKY5FJHE10AT1): on exit 2 backup-quox.sh also prints
 * `DEFERRED: <reason>` when the ONLY missing required component is collector_aee_db, skipped by the
 * aee size guard and covered by a fresh (<= AEE_WEEKLY_MAX_AGE_H) verified weekly aee copy. Such a run
 * is recorded as status 'deferred' (error_message = deferredMessage(reason)) instead of 'degraded'.
 * The archive is still incomplete: manifest.degraded stays true and restore/verify treat 'deferred'
 * exactly like 'degraded'. Without the line (stale or missing weekly copy, any other missing
 * component) the run stays 'degraded'.
 */
export function parseDeferred(stdout) {
    const m = /^DEFERRED: (.+)$/m.exec(String(stdout || ''));
    return m ? m[1].trim() : null;
}

export function deferredMessage(reason) {
    return `DEFERRED: ${reason || 'collector_aee_db is in the verified weekly aee copy'}`;
}

/** The status an intact but incomplete archive keeps: 'deferred' when its manifest says so, else 'degraded'. */
export function incompleteStatus(manifest) {
    return manifest && manifest.deferred === true ? 'deferred' : 'degraded';
}

/** Statuses a restore may start from (deferred is restorable exactly like degraded). */
export const RESTORABLE_STATUSES = Object.freeze(['completed', 'verified', 'degraded', 'deferred']);
/** Statuses a verify may start from. */
export const VERIFIABLE_STATUSES = RESTORABLE_STATUSES;

export function isRestorableStatus(status) {
    return RESTORABLE_STATUSES.includes(status);
}

export function isVerifiableStatus(status) {
    return VERIFIABLE_STATUSES.includes(status);
}

/** A degraded backup is only ever "valid" for the archive hash, never complete. */
export function isBackupComplete(manifest) {
    return !(manifest && manifest.degraded === true);
}

/**
 * QUOXON-PROOF (quox#823): a run that produced no archive (missing, or 0 bytes) backed
 * nothing up, whatever its exit code. On 2026-10-11 the weekly full found the daily quick
 * holding the lock, backup-quox.sh exited 0 without archiving, and the row read
 * 'completed' with 0 bytes. Callers treat such a run as 'failed' with this message.
 */
export const LOCK_SKIP_MARKER = 'another backup is already running';

export function emptyArchiveMessage(code, stdout, stderr) {
    const out = `${stdout || ''}\n${stderr || ''}`;
    if (out.includes(LOCK_SKIP_MARKER)) {
        return 'SKIPPED: another backup held the lock, so this run backed up nothing (0 bytes). Recorded as failed, not completed.';
    }
    return `NO ARCHIVE: the backup script exited ${code} but produced no archive (0 bytes). Recorded as failed, not completed.`;
}

/** True when a finished run left a real, non-empty archive. */
export function hasArchive(sizeBytes) {
    return Number.isFinite(Number(sizeBytes)) && Number(sizeBytes) > 0;
}

/**
 * ENQRYPT-SEC (FND_01M6XXGZ337BJ4T0GMBJ050M1P): the archive backup-quox.sh reports on its
 * `Created archive: <path>` line. With age recipients configured that path ends .tar.gz.age;
 * matching only .tar.gz would record the plaintext name of a file that does not exist.
 */
export const ARCHIVE_LINE_RE = /Created archive: (\S+\.tar\.gz(?:\.age)?)(?!\S)/;

export function parseArchivePath(stdout) {
    const m = ARCHIVE_LINE_RE.exec(String(stdout || ''));
    return m ? m[1] : null;
}

/**
 * HYP-WEEKLY-FULL: a scheduled weekly full may stream its staged backup to PBS instead of writing a
 * local archive. backup-quox.sh then prints, after the restore-and-compare check passed:
 *   Off-box archive: pbs:<namespace>:<snapshot> bytes=<n> manifest_sha256=<hex> encrypted=<true|false>
 * Returns {ns, snapshot, bytes, manifestSha256, encrypted, archivePath} or null.
 */
export const OFFBOX_LINE_RE = /^Off-box archive: pbs:([A-Za-z0-9_\/-]+):(\S+) bytes=(\d+) manifest_sha256=([0-9a-f]{64}) encrypted=(true|false)$/m;

export function parseOffboxArchive(stdout) {
    const m = OFFBOX_LINE_RE.exec(String(stdout || ''));
    if (!m) return null;
    return {
        ns: m[1],
        snapshot: m[2],
        bytes: Number(m[3]),
        manifestSha256: m[4],
        encrypted: m[5] === 'true',
        archivePath: `pbs:${m[1]}:${m[2]}`,
    };
}

/** archive_path values that name a PBS snapshot, not a local file (never hashed or unlinked locally). */
export function isOffboxArchivePath(p) {
    return typeof p === 'string' && p.startsWith('pbs:');
}

/**
 * HYP-WEEKLY-FULL: backup-quox.sh prints `COMPONENT_START: <name>` and
 * `COMPONENT_DONE: <name> seconds=<n>` around each phase. Returns the component still running
 * (started, not done) and the completed ones with their seconds, in order.
 */
export function componentTimeline(output) {
    const done = [];
    let running = null;
    const re = /COMPONENT_(START|DONE): ([A-Za-z0-9_.-]+)(?: seconds=(\d+))?/g;
    let m;
    while ((m = re.exec(String(output || '')))) {
        if (m[1] === 'START') running = m[2];
        else {
            done.push({ name: m[2], seconds: Number(m[3] || 0) });
            if (running === m[2]) running = null;
        }
    }
    return { running, done };
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
// ALLOWLIST (VULCAN on 1b97bdc79): only lines backup-quox.sh prints itself reach the database row,
// i.e. its log() form `[YYYY-MM-DD HH:MM:SS] [INFO|WARN|ERROR|OK] ...` and its `[FAIL] ` refusal
// line. Every other line (tool stderr, docker, curl, ssh, rsync output) is dropped, whatever it holds.
const SCRIPT_LINE_RE = /^(?:\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] \[(?:INFO|WARN|ERROR|OK)\] |\[FAIL\] )/;
export function isScriptLogLine(line) {
    return SCRIPT_LINE_RE.test(line);
}
// Defence in depth on the allowed lines: a KEY=value or key: value whose key names a secret is
// still masked, though the script prints no secrets.
const SECRET_KV_RE = /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|APIKEY|API_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi;

/** Last `lines` lines backup-quox.sh itself printed (allowlist), ANSI stripped, each line capped. */
export function sanitizedLogTail(text, lines = 40, maxLine = 300) {
    const all = String(text || '').replace(ANSI_RE, '').split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => isScriptLogLine(l));
    return all.slice(-lines)
        .map((l) => l.replace(SECRET_KV_RE, (_, k, sep) => `${k}${sep}[redacted]`))
        .map((l) => (l.length > maxLine ? `${l.slice(0, maxLine)}...` : l))
        .join('\n');
}

/**
 * The failed row's error_message when the container deadline killed a run: which component was
 * running, the completed components' timings, and the last lines of the container log.
 */
export function timeoutMessage(output, { lines = 40, timeoutMs = null } = {}) {
    const tl = componentTimeline(output);
    const parts = ['Backup timed out and its container was stopped'];
    if (timeoutMs) parts[0] += ` at its ${Math.round(timeoutMs / 60000)} min deadline`;
    if (tl.running) parts[0] += ` while running component ${tl.running}`;
    else if (!tl.done.length) parts[0] += ' (the log has no component markers, so the running component is unknown)';
    parts.push(tl.done.length
        ? `Completed: ${tl.done.map((c) => `${c.name} ${c.seconds}s`).join(', ')}`
        : 'Completed: none');
    const tail = sanitizedLogTail(output, lines);
    if (tail) parts.push(`Last ${Math.min(lines, tail.split('\n').length)} backup-quox.sh log lines (other output omitted):\n${tail}`);
    else parts.push('No backup-quox.sh log lines in the container output (other output omitted).');
    return parts.join('\n');
}
