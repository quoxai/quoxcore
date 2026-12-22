'use strict';
// `qm guest exec` exits 0 whenever Proxmox could hand the command to the guest agent; the guest command's own result
// is only in the JSON it prints ({ exited, exitcode, out-data, err-data }). An ssh_exec that wraps it must take its
// success from that JSON, or a guest failure is recorded as success (OCULUS review 2026-12-21, fp 9d7093f0b919).

const GUEST_EXEC = /\bqm\s+guest\s+exec\b/;

/**
 * @param {string} command the command sent to the host
 * @param {string} stdout the host's stdout
 * @returns {null | { parsed: false } | { parsed: true, exited: boolean, exitcode: number|null }}
 *   null when the command does not wrap `qm guest exec`; parsed:false when it does but no result JSON was found.
 */
function guestExecOutcome(command, stdout) {
  if (!GUEST_EXEC.test(String(command || ''))) return null;
  const text = String(stdout || '');
  // The result object is the LAST top-level JSON object qm prints; earlier lines may be the host script's own output.
  let at = text.length;
  while ((at = text.lastIndexOf('{', at - 1)) !== -1) {
    if (at > 0 && text[at - 1] !== '\n') continue;
    try {
      const o = JSON.parse(text.slice(at));
      if (o && typeof o === 'object' && 'exited' in o) {
        return { parsed: true, exited: o.exited === 1 || o.exited === true, exitcode: Number.isInteger(o.exitcode) ? o.exitcode : null };
      }
    } catch { /* not the start of the trailing object; keep looking */ }
    if (at === 0) break;
  }
  return { parsed: false };
}

/** Applies the guest outcome to a host result that exited 0. Returns the result unchanged otherwise. */
function applyGuestExecOutcome(command, result) {
  if (!result || result.exit_code !== 0) return result;
  const g = guestExecOutcome(command, result.stdout);
  if (!g) return result;
  if (!g.parsed) {
    return { ...result, success: false, wrapper_exit_code: 0, error: 'qm guest exec printed no result JSON, so the command\'s outcome inside the guest is unknown' };
  }
  if (g.exited && g.exitcode === 0) return { ...result, guest_exit_code: 0 };
  if (!g.exited) {
    return { ...result, success: false, wrapper_exit_code: 0, guest_exited: false, error: 'the command had not finished inside the guest when qm guest exec returned (guest timeout)' };
  }
  return { ...result, success: false, exit_code: g.exitcode, wrapper_exit_code: 0, guest_exit_code: g.exitcode, error: `the command failed inside the guest (qm guest exec exitcode ${g.exitcode})` };
}

module.exports = { guestExecOutcome, applyGuestExecOutcome };
