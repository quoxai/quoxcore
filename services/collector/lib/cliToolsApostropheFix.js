'use strict';
// AQ-9H LADON (journey-ladon-morning run_mwghfn2o_463590f35126, 2026-11-14): a bare apostrophe inside single-quoted
// --args JSON ("I'd") closes the quotes and the guard refuses the call; general advice in the refusal was not enough for
// the model to retry correctly, so the person's promise was lost. This builds the ONE corrected command (each apostrophe
// inside the JSON written as ') for the refusal to hand back. It only suggests: the corrected command must itself
// pass isAllowedToolExec and its --args must parse as JSON, else no suggestion. Nothing here allows anything.
const { isAllowedToolExec, TEXT_ARG_KEYS, TEXT_ARG_PARENTS, CLI_WRITE_TOOL } = require('./cliToolsBashGuard.js');

// quox tool exec <name> --args '<json with apostrophes>' [shaping flags]; the JSON runs from the first ' after --args to
// the last ' before the optional trailing flags.
const SHAPE = /^((?:\s+(?:--summary|--select\s+'[^']*'|--limit\s+\d+))*)\s*$/;

// Split the mistaken command into head, the JSON as the person meant it (apostrophes restored), and the shaping tail.
function parseMistake(cmd) {
  if (typeof cmd !== 'string' || cmd.length > 32768) return null;
  const m = /^(quox tool exec [A-Za-z0-9_.:-]+ --args ')/.exec(cmd);
  if (!m) return null;
  const rest = cmd.slice(m[1].length);
  // find the closing quote of the JSON: the last ' such that what follows is only shaping flags
  for (let end = rest.lastIndexOf("'"); end > 0; end = rest.lastIndexOf("'", end - 1)) {
    const tail = rest.slice(end + 1);
    if (!SHAPE.test(tail)) continue;
    // quox#1949: inside single quotes a backslash is literal, so customer\'s meant customer's; keep the person's text.
    const inner = rest.slice(0, end).split("\\'").join("'");
    if (!inner.includes("'")) return null; // not this mistake
    const fixedInner = inner.split("'").join('\\u0027');
    let args;
    try { args = JSON.parse(fixedInner); } catch { return null; }
    return { head: m[1], inner, fixedInner, tail, args };
  }
  return null;
}

function suggestApostropheFix(cmd) {
  const p = parseMistake(cmd);
  if (!p) return null;
  const fixed = `${p.head}${p.fixedInner}'${p.tail}`;
  return isAllowedToolExec(fixed) ? fixed : null;
}

// CONTENT-OPS 2026-12-08 (ev_mxeq63q0_242797): Claude Code decodes a \u0027 escape in the Bash tool input back to a bare
// apostrophe before this hook sees the command, so the \u0027 one-liner is refused again as the same mistake (BRANDO's
// brand_record quote, one level down in entries[], reached by no --text-arg form). The shell's own quote form ('"'"',
// close, a double-quoted apostrophe, reopen) is not an escape, survives that decoding, and the guard already allows it.
// Same JSON, same person's words. Suggests only.
function suggestShellQuoteFix(cmd) {
  const p = parseMistake(cmd);
  if (!p) return null;
  const fixed = `${p.head}${p.inner.split("'").join(`'"'"'`)}'${p.tail}`;
  return isAllowedToolExec(fixed) ? fixed : null;
}

// QINTEL quox#1949 (ev_mwtcjbxj_e78e89): the \u0027 rewrite failed live twice and the model then dropped the apostrophe
// from the person's text. The preferred correction carries that ONE text field on stdin (--text-arg, quoted heredoc with
// the given random delimiter) byte for byte, the other keys staying in single-quoted --args. Only when exactly one string
// holds an apostrophe and its key may come from stdin (a text key, or artifact.<text key>); else null. Suggests only.
function suggestTextArgFix(cmd, delim) {
  if (typeof delim !== 'string' || !/^QX_EOF_[0-9a-f]{16}$/.test(delim)) return null;
  const p = parseMistake(cmd);
  if (!p || p.args === null || typeof p.args !== 'object' || Array.isArray(p.args)) return null;
  const hits = [];
  const walk = (obj, trail) => {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string') { if (v.includes("'")) hits.push([...trail, k]); }
      else if (v && typeof v === 'object') walk(v, [...trail, k]);
    }
  };
  walk(p.args, []);
  if (hits.length !== 1) return null;
  const at = hits[0];
  const name = p.head.slice('quox tool exec '.length, -" --args '".length);
  // QINTEL scratch 2026-11-27 (qi-investigate-close-held-scratch): quox_cli_write's text is a flag value (args.<text key>)
  // or one positional (positional.<n>); path, the leaf words, never comes from stdin.
  const cliWrite = name === CLI_WRITE_TOOL && at.length === 2 && (
    (at[0] === 'args' && TEXT_ARG_KEYS.includes(at[1]) && !Array.isArray(p.args.args))
    || (at[0] === 'positional' && Array.isArray(p.args.positional) && /^(?:1[0-9]|[0-9])$/.test(at[1])));
  const ok = (at.length === 1 && TEXT_ARG_KEYS.includes(at[0]))
    || (at.length === 2 && TEXT_ARG_PARENTS.includes(at[0]) && TEXT_ARG_KEYS.includes(at[1]) && !Array.isArray(p.args[at[0]]))
    || cliWrite;
  if (!ok) return null;
  const rest = JSON.parse(JSON.stringify(p.args));
  const holder = at.length === 1 ? rest : rest[at[0]];
  const text = holder[at[at.length - 1]];
  if (Array.isArray(holder)) holder.splice(Number(at[1]), 1);
  else delete holder[at[at.length - 1]];
  if (text.includes(delim)) return null;
  const restJson = JSON.stringify(rest);
  if (restJson.includes("'")) return null;
  const argsPart = restJson === '{}' ? '' : ` --args '${restJson}'`;
  const fixed = `quox tool exec ${name}${argsPart}${p.tail.replace(/\s+$/, '')} --text-arg ${at.join('.')} <<'${delim}'\n${text}\n${delim}`;
  return isAllowedToolExec(fixed) ? fixed : null;
}

module.exports = { suggestApostropheFix, suggestShellQuoteFix, suggestTextArgFix };
