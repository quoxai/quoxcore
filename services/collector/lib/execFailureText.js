'use strict';
// A remote command that ran and exited non-zero must say so: exit code plus a bounded tail of
// stderr/stdout. Before this, an empty stderr made the failure "unknown error" and the incident
// claimed nothing executed (live 2026-10-28, approval 01M604PBBQQWV5VTEHF3FJ340S).
const TAIL = 1500;
const tail = (s) => { const t = String(s == null ? '' : s).trim(); return t.length > TAIL ? '...' + t.slice(-TAIL) : t; };

function describeExecFailure(r) {
  if (!commandRan(r)) return '';
  const parts = [`the command exited ${r.exit_code}`];
  const err = tail(r.stderr), out = tail(r.stdout);
  if (err) parts.push(`last stderr: ${err}`);
  if (out) parts.push(`last stdout: ${out}`);
  if (!err && !out) parts.push('it produced no output');
  return parts.join('; ');
}

// Connect-phase failure patterns: the command never reached the host.
const CONNECT_RE = /handshake failed|unable to authenticate|no supported methods|permission denied \(publickey|connection refused|econnrefused|no route to host|ehostunreach|failed to connect|connect etimedout|etimedout|timed out|i\/o timeout|enotfound|could not resolve/i;

// Unambiguous transport errors in the error field (not the remote command's own stderr).
const STRONG_RE = /handshake failed|unable to authenticate|no supported methods|failed to connect|connection refused|econnrefused|no route to host|connect etimedout/i;

function connectFailureKind(r) {
  if (!r) return null;
  const txt = [r.error, r.stderr, r.message].filter((x) => typeof x === 'string').join(' ');
  if (!CONNECT_RE.test(txt)) return null;
  if (/handshake failed|unable to authenticate|no supported methods|publickey/i.test(txt)) return 'SSH key refused';
  if (/refused/i.test(txt)) return 'connection refused';
  if (/timed? ?out|etimedout/i.test(txt)) return 'timed out';
  if (/no route|unreach/i.test(txt)) return 'no route to host';
  return 'host unreachable';
}

// True only when the command reached the host and exited >= 1. Exit -1/null/undefined or
// connect/auth error text means it never ran (live 2026-10-28, approval BYKQFT on backup-01).
function commandRan(r) {
  return !!r && typeof r.exit_code === 'number' && r.exit_code >= 1 && !STRONG_RE.test([r.error].filter((x) => typeof x === 'string').join(' '));
}

module.exports = { describeExecFailure, commandRan, connectFailureKind };
