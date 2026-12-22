#!/usr/bin/env node
'use strict';
// #970: PreToolUse hook. Reads the hook JSON on stdin; allows only `quox tool exec`.
// Fails CLOSED: anything unparsable is denied.
const { isAllowedToolExec, DENY_REASON } = require('./cliToolsBashGuard.js');
const { suggestApostropheFix, suggestShellQuoteFix, suggestTextArgFix } = require('./cliToolsApostropheFix.js');
const crypto = require('crypto');

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
// AQ-9H LADON: for the one common mistake (a bare apostrophe inside --args), hand back the exact corrected command.
// QINTEL quox#1949 (ev_mwtcjbxj_e78e89): the \u0027 rewrite alone failed live and the model then changed the person's
// text to drop the apostrophe. Lead with the stdin form (the text on its own, byte for byte) and say plainly the text
// must stay exactly as written; the one-line \u0027 form stays as the fallback, carrying the same text.
const KEEP_TEXT = 'Keep the text exactly as the person wrote it, apostrophes included: never drop, change or reword it to make the command fit.';
function reasonFor(cmd) {
  let fix = null, stdinFix = null, shellFix = null;
  try { fix = suggestApostropheFix(cmd); } catch { fix = null; }
  try { shellFix = suggestShellQuoteFix(cmd); } catch { shellFix = null; }
  try { stdinFix = suggestTextArgFix(cmd, `QX_EOF_${crypto.randomBytes(8).toString('hex')}`); } catch { stdinFix = null; }
  if (stdinFix) {
    return `Your --args JSON contains an apostrophe, which closes the single quotes. ${KEEP_TEXT} It goes on stdin, unchanged. Run exactly this instead:\n${stdinFix}${fix ? `\nOnly if that form is refused, the one-line form carries the same text: ${fix}` : ''}`;
  }
  // CONTENT-OPS 2026-12-08: no stdin form reaches the text (a nested field), so lead with the shell quote form; the \u0027
  // form is decoded back to an apostrophe before this hook runs, so it stays only as the fallback.
  if (shellFix) {
    return `Your --args JSON contains an apostrophe, which closes the single quotes. ${KEEP_TEXT} Run exactly this instead: ${shellFix}${fix ? `\nOnly if that form is refused, the escaped form carries the same text: ${fix}` : ''}`;
  }
  return fix ? `Your --args JSON contains an apostrophe, which closes the single quotes. ${KEEP_TEXT} Run exactly this instead: ${fix}` : DENY_REASON;
}

process.stdin.on('end', () => {
  let allowed = false;
  try {
    const input = JSON.parse(raw);
    allowed = isAllowedToolExec(input && input.tool_input && input.tool_input.command);
  } catch { allowed = false; }
  if (!allowed) {
    // quox#1090: say what was denied (truncated, one line) so a failed governed call is diagnosable.
    let cmd = '';
    try { cmd = String(JSON.parse(raw)?.tool_input?.command ?? ''); } catch { cmd = '<unparsable hook input>'; }
    process.stderr.write(`[cliToolsBashGuard] denied: ${cmd.replace(/\s+/g, ' ').slice(0, 300)}\n`);
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reasonFor(cmd) },
    }));
  }
  process.exit(0);
});
