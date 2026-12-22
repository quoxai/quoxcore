/**
 * `quox browser` Act plane verbs: BROWSERQ Phase 1 slice S3 (PHASE1_DESIGN.md sections 2.3, 3 and 7 S3).
 *
 *   session open <url> | session list | session close <id>, state, click, type, fill, select, extract --kind, pdf
 *
 * Each verb is ONE governed tool call (lib/browser/actTool.js: the person-only POST /api/v1/browser/act/execute for
 * the route's tools, POST /api/v1/tools/execute for session open and extract --kind text) answered as one
 * `quox.browser/v1` envelope. Tool, effect and engine come from lib/browser/registry.js, so a verb cannot claim a
 * different effect from what `quox browser describe` prints.
 *
 * Rules pinned by test/commands/browserAct.test.js:
 *   - the tool input carries session_id and the verb's fields only, never an org field (the collector owns org scope);
 *   - usage errors (missing selector, bad JSON, --ref) exit 2 before any HTTP call;
 *   - --dry-run on the write verbs resolves and prints the call and makes zero HTTP calls;
 *   - held -> exit 10 with the approval id; success:false -> exit 1; a lost answer on a write
 *     (screencap_timeout, client timeout) -> exit 11 outcome unknown, and the CLI never retries it;
 *   - --ref eN is reserved for Phase 2 refs and exits 2 `refs_not_available`.
 * Inline verbs keep the house HTTP budget (toolExecTimeoutMs, 120 s, or QUOX_TOOL_EXEC_TIMEOUT_MS). Multi-step work
 * belongs to `quox browser run start` (browserRun.js, S4), never to a long inline call.
 */

import fs from 'node:fs';
import { browserGroup } from './browser.js';
import { emit } from '../browser/contract.js';
import { entryFor } from '../browser/registry.js';
import { runActTool, dryRunEnvelope, usageFailure } from '../browser/actTool.js';
import {
  readActSessions, writeActSessions, newActSessionId, isValidSessionName, liveActSessionIds, listedSessionId,
  recordedForOrigin, findReusableActSessionId, dropStaleForOrigin, recordActSession, forgetActSession,
} from '../browser/actSessions.js';

const EXTRACT_KINDS = ['text', 'links', 'table', 'metadata', 'template'];
const REF_MESSAGE = '--ref is reserved for page refs, which arrive in Phase 2; target the element with --selector or --text for now';

function spec(verb) {
  const e = entryFor(verb);
  if (!e) throw new Error(`browser registry has no entry for ${verb}`);
  return e;
}

function oneLine(v) {
  return String(v ?? '').split('\n')[0];
}

function humanFor(env) {
  if (!env.ok) return null;
  const x = env.execution || {};
  const where = x.session_id ? ` in session ${x.session_id}` : '';
  if (env.data && env.data.dry_run) {
    return `Dry run, nothing sent: ${env.data.tool} ${JSON.stringify(env.data.input)}${env.data.reason ? ` (reason: ${env.data.reason})` : ''}`;
  }
  const lines = [`${env.verb}: done${where}${x.final_url ? `, now at ${x.final_url}` : ''}${x.elapsed_ms != null ? ` (${x.elapsed_ms} ms)` : ''}`];
  if (env.data !== null && env.data !== undefined) {
    lines.push(typeof env.data === 'string' ? env.data : JSON.stringify(env.data, null, 2));
  }
  return lines.join('\n');
}

function sessionListHuman(local) {
  return (env) => {
    if (!env.ok) return null;
    const ids = liveActSessionIds(env.data);
    const list = Array.isArray(env.data) ? env.data : (env.data && Array.isArray(env.data.sessions) ? env.data.sessions : null);
    if (!ids || !list) return humanFor(env);
    if (!list.length) return 'No open browser sessions for this org.';
    return list.map((s) => {
      const id = listedSessionId(s);
      const url = s && typeof s === 'object' && s.url ? `  ${s.url}` : '';
      return `  ${String(id).padEnd(20)}${local[id] ? ' (opened here)' : '              '}${url}`;
    }).join('\n');
  };
}

/** Run the call (or the dry run) and emit. `before` returns a usage failure or null. */
async function act(ctx, options, { verb, tool, effect, input, sessionId, requestedUrl = null, reason, dryRun = false, human = humanFor, after }) {
  const { program } = ctx;
  if (dryRun) {
    emit(dryRunEnvelope({ verb, tool, effect, input, reason, sessionId }), { program, options, human });
    return null;
  }
  const env = await runActTool(ctx, { verb, tool, effect, input, reason, sessionId, requestedUrl });
  if (after) { try { after(env); } catch { /* local bookkeeping never fails the verb */ } }
  emit(env, { program, options, human });
  return env;
}

function usage(ctx, options, args) {
  emit(usageFailure(args), { program: ctx.program, options, human: () => null });
}

function parseFields(options) {
  let raw = options.fields;
  if (raw === undefined && options.fieldsFile !== undefined) {
    try { raw = fs.readFileSync(options.fieldsFile, 'utf8'); } catch (err) { return { error: `cannot read --fields-file ${options.fieldsFile}: ${oneLine(err.message)}` }; }
  }
  if (raw === undefined) return { error: 'fill needs --fields <json> or --fields-file <path>: a JSON object of selector -> value' };
  let v;
  try { v = JSON.parse(raw); } catch (err) { return { error: `--fields is not valid JSON: ${oneLine(err.message)}` }; }
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.keys(v).length) {
    return { error: '--fields must be a non-empty JSON object of selector -> value' };
  }
  return { fields: v };
}

function parseHttpUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
  } catch { return null; }
}

/** One tool call to read this org's live Act session ids; null when the list cannot be read (never guessed). */
async function liveIds(ctx) {
  const e = spec('browser session list');
  const env = await runActTool(ctx, { verb: 'browser session open', tool: e.tool, effect: e.effect, input: {} });
  return env.ok ? liveActSessionIds(env.data) : null;
}

export function registerBrowserActCommands(program, ctx = {}) {
  const b = browserGroup(program);
  const c = { client: ctx.client, auth: ctx.auth, program };

  // ------------------------------------------------------------------ session open | list | close
  const session = b.command('session').description('Act sessions: open a page, list this org\'s sessions, close one');

  {
    const e = spec('browser session open');
    session.command('open')
      .description(e.summary)
      .argument('<url>', 'the page to open (http or https)')
      .option('--name <id>', 'use this session id instead of a CLI-chosen cli-<8 hex>')
      .option('--json', 'print the quox.browser/v1 envelope')
      .action(async (url, options) => {
        const verb = e.verb;
        const parsed = parseHttpUrl(url);
        if (!parsed) return usage(c, options, { verb, message: `not an http(s) URL: ${url}`, tool: e.tool, effect: e.effect });
        if (options.name !== undefined && !isValidSessionName(options.name)) {
          return usage(c, options, { verb, message: '--name must be 1 to 64 characters of letters, digits, ".", "_" or "-"', tool: e.tool, effect: e.effect });
        }
        const origin = parsed.origin;
        const map = readActSessions();
        let sessionId = options.name || null;
        if (!sessionId && recordedForOrigin(map, origin).length) {
          const live = await liveIds(c);
          sessionId = findReusableActSessionId(map, live, origin);
          if (!sessionId && dropStaleForOrigin(map, live, origin).length) {
            try { writeActSessions(map); } catch { /* local only */ }
          }
        }
        if (!sessionId) sessionId = newActSessionId();
        await act(c, options, {
          verb, tool: e.tool, effect: e.effect, sessionId, requestedUrl: url,
          input: { url, session_id: sessionId },
          after: (env) => {
            if (!env.ok) return;
            const fresh = readActSessions();
            recordActSession(fresh, { sessionId, origin, url: env.execution.final_url || url });
            writeActSessions(fresh);
          },
        });
      });
  }

  {
    const e = spec('browser session list');
    session.command('list')
      .description(e.summary)
      .option('--json', 'print the quox.browser/v1 envelope')
      .action(async (options) => {
        await act(c, options, { verb: e.verb, tool: e.tool, effect: e.effect, input: {}, human: sessionListHuman(readActSessions()) });
      });
  }

  {
    const e = spec('browser session close');
    session.command('close')
      .description(e.summary)
      .argument('<id>', 'the session id (as `quox browser session list` shows it)')
      .option('--json', 'print the quox.browser/v1 envelope')
      .action(async (id, options) => {
        await act(c, options, {
          verb: e.verb, tool: e.tool, effect: e.effect, sessionId: id, input: { session_id: id },
          after: (env) => {
            if (!env.ok) return;
            const map = readActSessions();
            if (forgetActSession(map, id)) writeActSessions(map);
          },
        });
      });
  }

  // ------------------------------------------------------------------ state
  {
    const e = spec('browser state');
    b.command('state')
      .description(e.summary)
      .argument('<session>', 'the Act session id')
      .option('--max-elements <n>', 'cap the elements listed (ScreenCap default 200)')
      .option('--focus <css>', 'only the subtree under this selector')
      .option('--json', 'print the quox.browser/v1 envelope')
      .action(async (sessionId, options) => {
        const input = { session_id: sessionId };
        if (options.maxElements !== undefined) {
          const n = Number(options.maxElements);
          if (!Number.isInteger(n) || n < 1) {
            return usage(c, options, { verb: e.verb, message: '--max-elements must be a positive whole number', tool: e.tool, effect: e.effect, sessionId });
          }
          input.max_elements = n;
        }
        if (options.focus !== undefined) input.focus_selector = options.focus;
        await act(c, options, { verb: e.verb, tool: e.tool, effect: e.effect, sessionId, input });
      });
  }

  // ------------------------------------------------------------------ click | type | select | fill (external_write)
  const writeOptions = (cmd, { ref = true } = {}) => {
    if (ref) cmd.option('--ref <ref>', 'reserved for Phase 2 page refs (rejected for now)');
    return cmd
      .option('--reason <text>', 'why; shown on the approval card if the call is held for a human')
      .option('--dry-run', 'print the resolved tool call and exit; nothing is sent')
      .option('--json', 'print the quox.browser/v1 envelope');
  };

  {
    const e = spec('browser click');
    writeOptions(b.command('click')
      .description(e.summary)
      .argument('<session>', 'the Act session id')
      .option('--selector <css>', 'CSS selector of the element')
      .option('--text <text>', 'visible text of the element'))
      .action(async (sessionId, options) => {
        const base = { verb: e.verb, tool: e.tool, effect: e.effect, sessionId };
        if (options.ref !== undefined) return usage(c, options, { ...base, code: 'refs_not_available', message: REF_MESSAGE });
        if (options.selector === undefined && options.text === undefined) {
          return usage(c, options, { ...base, code: 'selector_required', message: 'click needs --selector <css> or --text <text>' });
        }
        const input = { session_id: sessionId };
        if (options.selector !== undefined) input.selector = options.selector;
        if (options.text !== undefined) input.text = options.text;
        await act(c, options, { ...base, input, reason: options.reason, dryRun: !!options.dryRun });
      });
  }

  {
    const e = spec('browser type');
    writeOptions(b.command('type')
      .description(e.summary)
      .argument('<session>', 'the Act session id')
      .option('--selector <css>', 'CSS selector of the input')
      .option('--text <text>', 'the text to type'))
      .action(async (sessionId, options) => {
        const base = { verb: e.verb, tool: e.tool, effect: e.effect, sessionId };
        if (options.ref !== undefined) return usage(c, options, { ...base, code: 'refs_not_available', message: REF_MESSAGE });
        if (options.selector === undefined) return usage(c, options, { ...base, code: 'selector_required', message: 'type needs --selector <css>' });
        if (options.text === undefined) return usage(c, options, { ...base, message: 'type needs --text <text>' });
        const input = { session_id: sessionId, selector: options.selector, text: options.text };
        await act(c, options, { ...base, input, reason: options.reason, dryRun: !!options.dryRun });
      });
  }

  {
    const e = spec('browser fill');
    writeOptions(b.command('fill')
      .description(e.summary)
      .argument('<session>', 'the Act session id')
      .option('--fields <json>', 'JSON object of selector -> value')
      .option('--fields-file <path>', 'read the fields JSON object from a file'), { ref: false })
      .action(async (sessionId, options) => {
        const base = { verb: e.verb, tool: e.tool, effect: e.effect, sessionId };
        const f = parseFields(options);
        if (f.error) return usage(c, options, { ...base, message: f.error });
        const input = { session_id: sessionId, fields: f.fields };
        await act(c, options, { ...base, input, reason: options.reason, dryRun: !!options.dryRun });
      });
  }

  {
    const e = spec('browser select');
    writeOptions(b.command('select')
      .description(e.summary)
      .argument('<session>', 'the Act session id')
      .option('--selector <css>', 'CSS selector of the <select> element')
      .option('--value <v>', 'the option value to pick'))
      .action(async (sessionId, options) => {
        const base = { verb: e.verb, tool: e.tool, effect: e.effect, sessionId };
        if (options.ref !== undefined) return usage(c, options, { ...base, code: 'refs_not_available', message: REF_MESSAGE });
        if (options.selector === undefined) return usage(c, options, { ...base, code: 'selector_required', message: 'select needs --selector <css>' });
        if (options.value === undefined) return usage(c, options, { ...base, message: 'select needs --value <v>' });
        const input = { session_id: sessionId, selector: options.selector, value: options.value };
        await act(c, options, { ...base, input, reason: options.reason, dryRun: !!options.dryRun });
      });
  }

  // ------------------------------------------------------------------ extract
  {
    const e = spec('browser extract');
    b.command('extract')
      .description(e.summary)
      .argument('<session>', 'the Act session id')
      .option('--kind <kind>', `what to read: ${EXTRACT_KINDS.join(', ')}`, 'text')
      .option('--selector <css>', 'limit to this element (text, links, table)')
      .option('--template <name>', 'template name (with --kind template)')
      .option('--json', 'print the quox.browser/v1 envelope')
      .action(async (sessionId, options) => {
        const kind = options.kind;
        const base = { verb: e.verb, effect: e.effect, sessionId };
        if (!EXTRACT_KINDS.includes(kind)) {
          return usage(c, options, { ...base, tool: null, message: `--kind must be one of ${EXTRACT_KINDS.join(', ')} (got ${kind})` });
        }
        const tool = e.tools_by_kind[kind];
        const input = { session_id: sessionId };
        if (kind === 'text') input.format = 'text';
        if (['metadata', 'template'].includes(kind) && options.selector !== undefined) {
          return usage(c, options, { ...base, tool, message: `--selector does not apply to --kind ${kind}` });
        }
        if (kind === 'template') {
          if (!options.template) return usage(c, options, { ...base, tool, message: '--kind template needs --template <name>' });
          input.template = options.template;
        } else if (options.template !== undefined) {
          return usage(c, options, { ...base, tool, message: '--template only applies to --kind template' });
        }
        if (options.selector !== undefined) input.selector = options.selector;
        await act(c, options, { ...base, tool, input });
      });
  }

  // ------------------------------------------------------------------ pdf
  {
    const e = spec('browser pdf');
    b.command('pdf')
      .description(e.summary)
      .argument('<session>', 'the Act session id')
      .option('--json', 'print the quox.browser/v1 envelope')
      .action(async (sessionId, options) => {
        await act(c, options, { verb: e.verb, tool: e.tool, effect: e.effect, sessionId, input: { session_id: sessionId } });
      });
  }

  return b;
}

export default registerBrowserActCommands;
