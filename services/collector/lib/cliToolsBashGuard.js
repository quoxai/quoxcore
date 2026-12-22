'use strict';
// #970: on the collector's Claude CLI-TOOLS path the model may run NOTHING in the
// container except one `quox tool exec <name> [flags]`. --allowedTools only
// auto-approves; read-only commands (cat, jq, ls, pipes) still ran. A PreToolUse
// Bash hook (this grammar) denies everything else.
//
// Grammar (whole command, anchored, no other characters allowed):
//   quox tool exec <name> ( --json | --summary | --limit <digits> | (--args|--input|--reason|--select) <quoted> )*
//   <name>   = [A-Za-z0-9_.:-]+
//   <quoted> = '...' (anything but ') or "..." (no " $ ` \)
// Shell metacharacters are only possible inside the quoted values, where they are inert.

// A tool name never starts with a dash (VULCAN 2026-11-13: `quox tool exec --help` is not a tool).
const NAME = "[A-Za-z0-9_][A-Za-z0-9_.:-]*";
// quox#1090: '...' may contain a quote escape, so an English task ("the user's monitors") fits in
// single-quoted --args: the POSIX '\'' or the form the model actually writes, '"'"' (close, a double-
// quoted lone quote, reopen; seen in 3 of 3 live denials). Nothing else is ever outside quotes.
const QUOTED = `(?:'[^']*(?:(?:'\\\\''|'"'"')[^']*)*'|"[^"$\`\\\\]*")`;
// #970: --summary, --limit <digits> and --select <quoted> shape a large result inside the governed call.
const FLAG = `(?:--json|--summary|--limit[ =][0-9]{1,5}|--(?:args|input|reason|select)[ =]${QUOTED})`;
const ALLOWED = new RegExp(`^quox tool exec ${NAME}(?: ${FLAG})*$`);

// QORTEX 2026-11-13: arguments on stdin through ONE quoted heredoc, so an apostrophe in a task ("the user's brain
// view") cannot break the shell quoting. Shape (whole command, exact):
//   quox tool exec <name> [shaping flags] --args-stdin [shaping flags] <<'JSON'
//   <body: any lines, none of them exactly JSON>
//   JSON
// The delimiter must be exactly 'JSON' in single quotes (the shell then expands nothing in the body), nothing may follow
// the marker on the first line or the closing JSON line, and --args/--input may not appear beside it (one source).
const SHAPE_FLAG = `(?:--json|--summary|--limit[ =][0-9]{1,5}|--(?:reason|select)[ =]${QUOTED})`;
const HEREDOC_HEAD = new RegExp(`^quox tool exec ${NAME}(?: ${SHAPE_FLAG})* --args-stdin(?: ${SHAPE_FLAG})* <<'JSON'$`);

function isAllowedHeredoc(command) {
  // The closing line must be exactly JSON as sent, checked before any trimming: a trailing space ('JSON ') does not close
  // the heredoc, and bash would read on to the end of input (VULCAN 2026-11-13).
  const lines = command.split('\n');
  if (lines.length < 3) return false; // head, at least one body line, the closing line
  if (!HEREDOC_HEAD.test(lines[0])) return false;
  if (lines[lines.length - 1] !== 'JSON') return false;
  const body = lines.slice(1, -1);
  if (body.some((l) => l === 'JSON')) return false; // a body line ending the heredoc early would leave commands after it
  // HYPERION 2026-11-24 (VULCAN-asked tightening): a { followed by a " anywhere in the body is refused by Claude Code's own
  // Bash check before it runs (ev_mwfvsfnv_22d453, ev_mwuz5wg1_0e84fb), so this shape can never run: deny it here, where
  // the hook's reason names the --text-arg form, instead of letting the model meet Claude Code's opaque refusal.
  if (/\{\s*"/.test(body.join('\n'))) return false;
  return body.join('\n').trim().length > 0;
}

// QORTEX 2026-11-14 (live ev_mwfvsfnv_22d453): JSON on stdin put {" outside quotes, and Claude Code's own Bash check
// refuses that ("brace with quote character"). Free text now goes on stdin as PLAIN text for ONE field:
//   quox tool exec <name> [--args '<json>'] [shaping flags] --text-arg <key> [shaping flags] <<'QX_EOF_<16 hex>'
//   <text: any lines, none containing the delimiter>
//   QX_EOF_<16 hex>
// VULCAN conditions (2026-11-14): a random per-call delimiter (16 lowercase hex), quoted so nothing in the text expands;
// text containing the delimiter refused (it could close the heredoc early); exactly one --text-arg from an allowlist of
// non-privileged string keys (identity, org, scope and approval keys can never come from stdin); --args, if present,
// single-quoted JSON only; no --args-stdin or --input beside it.
const TEXT_ARG_KEYS = ['task', 'message', 'note', 'text', 'title', 'query', 'body', 'description', 'markdown', 'content', 'prompt', 'question', 'comment', 'source_quote',
  // QINTEL 2026-11-24 (ev_mwuufbg7_28f1ee): the intel and lens write tools carry the person's words in these keys.
  'statement', 'reason', 'why', 'falsifier', 'excerpt', 'value', 'name', 'notes',
  // CONTENT-OPS 2026-12-07 (wp-co-content-draft): content_draft and content_brief carry the person's words in these keys.
  'brief', 'ingredient', 'topic'];
// QINTEL quox#1949 (ev_mwtcjbxj_e78e89): the person's text is sometimes one level down (quoxlens_panel and
// quoxlens_apply take it as artifact.content), so --text-arg may also name <parent>.<text key> for an allowlisted parent.
// One level only; the leaf is still a non-privileged text key.
const TEXT_ARG_PARENTS = ['artifact'];
const TEXT_DELIM = "QX_EOF_[0-9a-f]{16}";
const SINGLE_QUOTED = "'[^']*'";
// QINTEL scratch 2026-11-27 (qi-investigate-close-held-scratch): quox_cli_write carries the person's words as a flag VALUE
// (args.reason, args.why, args.text) or as ONE positional (decide <id> <what>), never as a top-level key, so no
// --text-arg key reached them and the refusal could only offer the \u0027 one-liner. For quox_cli_write ONLY, --text-arg
// may also name args.<text key> (a value, never a flag name: the key is from the same non-privileged allowlist) or
// positional.<n> (0 to 19). path (the leaf words) can never come from stdin. The text is delivered byte for byte and the
// CLI sends the identical request the inline form would, so the leaf's validation and approval gate see the same input.
const CLI_WRITE_TOOL = 'quox_cli_write';
const CLI_WRITE_TEXT_ARG = `(?:args\\.(?:${TEXT_ARG_KEYS.join('|')})|positional\\.(?:1[0-9]|[0-9]))`;
const TEXT_TOKEN = `(?:${SHAPE_FLAG}|--args[ =]${SINGLE_QUOTED}|--text-arg[ =](?:(?:(?:${TEXT_ARG_PARENTS.join('|')})\\.)?(?:${TEXT_ARG_KEYS.join('|')})|${CLI_WRITE_TEXT_ARG}))`;
const CLI_WRITE_TEXT_ARG_RE = new RegExp(` --text-arg[ =]${CLI_WRITE_TEXT_ARG}(?= |$)`);
const TEXT_HEAD = new RegExp(`^quox tool exec ${NAME}((?: ${TEXT_TOKEN})*) <<'(${TEXT_DELIM})'$`);

function isAllowedTextArg(command) {
  const lines = command.split('\n');
  if (lines.length < 3) return false; // head, at least one text line, the closing line
  const m = lines[0].match(TEXT_HEAD);
  if (!m) return false;
  const flags = m[1], delim = m[2];
  if ((flags.match(/ --text-arg[ =]/g) || []).length !== 1) return false; // exactly one text field
  if (CLI_WRITE_TEXT_ARG_RE.test(flags) && !lines[0].startsWith(`quox tool exec ${CLI_WRITE_TOOL} `)) return false; // args./positional. are quox_cli_write's only
  if ((flags.match(/ --args[ =]/g) || []).length > 1) return false;
  if (lines[lines.length - 1] !== delim) return false; // exact, before any trimming
  const body = lines.slice(1, -1);
  if (body.some((l) => l.includes(delim))) return false; // the delimiter may not appear in the text at all
  return body.join('\n').trim().length > 0;
}

const DENY_REASON = "Only `quox tool exec <name> --args '<json>'` (optionally with --select '<path>', --summary, --limit N) may run here, exactly that: no pipes, redirects, chained or other commands. Never wait with a shell (no sleep): to wait for something to settle, run the tool again, or pass its own wait argument where it has one (ward_verify takes wait_seconds). Answer straight from the tool's JSON and never post-process it with a shell (no jq, grep, python, cat, sed, awk or pipes). If a result was saved to a file because it was too large, do not read the file: run the same quox tool exec again with --select '<path>' or --summary. Free text (a task, message, note, title, query) goes on stdin as plain text for ONE field, with the other keys in single-quoted --args, exactly: quox tool exec <name> --args '{\"agent_id\":\"cortex\"}' --text-arg task <<'QX_EOF_<16 random lowercase hex>' then the text on the next lines then a line that is just that same QX_EOF_ delimiter. Inside the --text-arg text, never write a { followed by a \" either (the shell permission gate reads the text too): write a tool input in words, for example 'Run proxmox_read with the input view set to backups and per_vm set to true', never as JSON. Text inside the artifact (quoxlens_panel, quoxlens_apply) is --text-arg artifact.content, with --args '{\"artifact\":{\"kind\":\"text\"}}'. For quox_cli_write the text is a flag value or a positional: --text-arg args.reason (or args.why, args.text, any text key) or --text-arg positional.<n> (its index in positional), with path and the other keys in --args. Pass the person's text exactly as they wrote it: never change or drop an apostrophe to make the command fit. Never put JSON in a heredoc: the older --args-stdin <<'JSON' form with JSON on stdin is refused by the shell permission gate (an unquoted { followed by a quote), so do not use it. Or write the apostrophe in the JSON as \\u0027, for example --args '{\"q\":\"I\\u0027d send it\"}': never \\' inside the single quotes.";

function isAllowedToolExec(command) {
  if (typeof command !== 'string') return false;
  // Trim only what bash itself ignores around a command (space, tab, newline). JS trim() also strips Unicode spaces such
  // as NBSP that bash keeps as part of a word, so a command could pass here and run differently (VULCAN 2026-11-13).
  const c = command.replace(/\r\n/g, '\n').replace(/^[ \t\n]+|[ \t\n]+$/g, '');
  // A heredoc only when the first line ends with the exact marker; a newline inside a quoted --args value (allowed
  // before this change) still goes through the single-command grammar unchanged.
  const raw0 = command.replace(/\r\n/g, '\n').replace(/^[ \t\n]+/, '').replace(/\n+$/, '');
  if (/ <<'QX_EOF_[0-9a-f]{16}'$/.test(c.split('\n', 1)[0])) return isAllowedTextArg(raw0);
  if (c.split('\n', 1)[0].endsWith(" <<'JSON'")) {
    const raw = command.replace(/\r\n/g, '\n').replace(/^[ \t\n]+/, '').replace(/\n+$/, '');
    return isAllowedHeredoc(raw);
  }
  return ALLOWED.test(c);
}

function hookSettings(scriptPath) {
  return {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: `node ${JSON.stringify(scriptPath)}` }] },
      ],
    },
  };
}

module.exports = { isAllowedToolExec, hookSettings, DENY_REASON, TEXT_ARG_KEYS, TEXT_ARG_PARENTS, CLI_WRITE_TOOL };
