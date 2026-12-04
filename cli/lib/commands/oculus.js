/**
 * `quox oculus`: QUOXIDENTITY AS-12 slice 1 (docs/OCULUS_AGENT_CONTRACT.md). OCULUS watches the sessions you run and
 * tells you what is waiting on you. It acts only for a person (a person-held attach or your own chat turn), reads as
 * that person, raises capped inbox items and posts only into the oculus slot or the hitl room; the server enforces it.
 *
 *   quox oculus status            the attach lease (who holds OCULUS, until when) and the tools OCULUS holds
 *   quox oculus watch             what OCULUS watches on this machine (the local watch file)
 *   quox oculus ask "<question>"  one governed chat turn to the oculus agent ("what's waiting on me?")
 *   quox oculus feed              rows only, no model (AS-13): needs-owner items, stalls, answers, run requests + a cursor
 *   quox oculus on [names...]     turn the OCULUS watcher on for this host's sessions (none named: every session)
 *   quox oculus off               turn it off
 *
 * Reads: auth GET /api/agent-attach/oculus/status and collector GET /api/v1/tools/list?agent_id=oculus. An error body
 * is not data: a non-2xx is reported with its status (exit 1), never printed as "not attached" or "no tools".
 * on|off write the switch the watcher tick reads (lib/core/oculusWatch.js; the tick is `quox sessions watch --oculus`).
 * Contract rule 7: on needs a person's login and an active OCULUS attach lease held by a person; off is always allowed.
 */
import { resolveEndpoint } from '../api/endpoints.js';
import { OCULUS_WATCH_PATH, readOculusWatch, watchStatusLine, oculusOn, oculusOff } from '../core/oculusWatch.js';
import { sessionsAgentLogin } from '../core/sessionVerbs.js';
import { resolveActing } from '../core/actingAs.js';
import { RESUMABLE_NAME } from '../core/savedConversations.js';

const AGENT = 'oculus';

function failed(err, what) {
  const status = err && (err.status || err.statusCode);
  if (!status) throw err;
  console.error(`${what} failed: HTTP ${status}${err.message ? ` ${err.message}` : ''}`);
  process.exitCode = 1;
  return null;
}

const FEED_MAX_LIMIT = 500;

/** One plain line per feed row, then what could not be seen, then the next cursor. */
export function feedLines(body) {
  const rows = Array.isArray(body && body.rows) ? body.rows : [];
  const lines = [];
  if (!rows.length) lines.push('Nothing new.');
  for (const r of rows) {
    const detail = r.detail ? ` (${r.detail})` : '';
    lines.push(`${r.at}  ${String(r.kind).padEnd(11)}  ${r.title}${detail}  [${r.source} ${r.ref}]`);
  }
  for (const c of Array.isArray(body && body.cannot_see) ? body.cannot_see : []) {
    lines.push(`Could not see ${c.source}: ${c.error || 'no answer'}`);
  }
  if (body && body.more) lines.push('More rows are waiting: run again with --since <next cursor>.');
  lines.push(`next cursor: ${body && body.cursor ? body.cursor : '(none)'}`);
  return lines;
}

/** Plain lines for the status view. `attach` is the attach-status body, `tools` the tools/list body. */
export function statusLines(attach, tools) {
  const lines = [];
  const lease = attach && attach.active_lease ? attach.active_lease : null;
  if (lease) {
    const holder = lease.holder_user_id || 'a person';
    const where = lease.session_label ? ` in ${lease.session_label}` : '';
    const beat = lease.last_heartbeat_at ? `, last heartbeat ${lease.last_heartbeat_at}` : '';
    lines.push(`OCULUS is attached, held by ${holder}${where} (lease ${lease.id || '?'}, ${lease.state || 'state unknown'}${beat}).`);
  } else {
    lines.push('OCULUS is not attached. It still answers your own chat turns (quox oculus ask); to hold it in a session: quox agent attach oculus.');
  }
  lines.push(`You ${attach && attach.my_grant ? 'may' : 'may not'} attach OCULUS in this org.`);
  const names = Array.isArray(tools && tools.tools) ? tools.tools.map((t) => t && t.name).filter(Boolean) : [];
  if (names.length) {
    lines.push(`Tools OCULUS holds (${names.length}): ${[...names].sort().join(', ')}`);
  } else {
    lines.push('Tools OCULUS holds: none reported.');
  }
  lines.push('Writes are capped by the server: slot_say only to oculus or hitl; create_inbox_item notify, fyi or question at normal priority, plain text, rate-capped and deduped.');
  return lines;
}

export function registerOculusCommands(program, ctx, over = {}) {
  const { client, auth } = ctx;
  const watchPath = () => over.oculusWatchPath || OCULUS_WATCH_PATH;
  const now = () => (over.now ? over.now() : new Date());
  // Fail CLOSED: a login we cannot classify counts as an agent (the sessions watch --nudge rule).
  const agentLogin = async () => {
    try {
      if (over.agentLogin) return ((await over.agentLogin()) || {}).agent !== false;
      const acting = () => resolveActing({ explicitProfile: Boolean(ctx.config && ctx.config._explicitProfile) });
      return (await sessionsAgentLogin({ config: ctx.config, resolveActing: acting })).agent !== false;
    } catch { return true; }
  };
  const oc = program
    .command('oculus')
    .description("OCULUS: watches your sessions and tells you what is waiting on you (status, ask, feed)");

  oc
    .command('status')
    .description('Who holds OCULUS (its attach lease) and the tools it holds')
    .option('--json', 'print the raw attach status and tool list')
    .action(async (o, cmd) => {
      auth.requireAuth();
      const ep = resolveEndpoint('agent-attach.status', { agentId: AGENT });
      let attach;
      try { attach = await client.get(ep.path, { service: ep.service }); } catch (err) { failed(err, 'OCULUS attach status'); return; }
      const tl = resolveEndpoint('v1.tools.list');
      let tools;
      try { tools = await client.get(tl.path, { service: tl.service, query: { agent_id: AGENT } }); } catch (err) { failed(err, 'OCULUS tool list'); return; }
      const g = cmd && typeof cmd.optsWithGlobals === 'function' ? cmd.optsWithGlobals() : (o || {});
      if (g.json || g.output === 'json' || program.opts().output === 'json') {
        console.log(JSON.stringify({ agent: AGENT, attach: attach || null, tools: Array.isArray(tools && tools.tools) ? tools.tools.map((t) => t.name) : [] }, null, 2));
        return;
      }
      for (const l of statusLines(attach, tools)) console.log(l);
      // quox#1957: the local watch line lives in `oculus watch`, so status is two API reads that chat can run
      console.log('What OCULUS watches on a machine: quox oculus watch (run it on that machine).');
    });

  oc
    .command('watch')
    .description('What OCULUS watches on THIS machine (the local watch file; turn it on or off with on/off)')
    .option('--json', 'print the raw watch state')
    .action((o, cmd) => {
      const st = readOculusWatch(watchPath());
      const g = cmd && typeof cmd.optsWithGlobals === 'function' ? cmd.optsWithGlobals() : (o || {});
      if (g.json || g.output === 'json' || program.opts().output === 'json') { console.log(JSON.stringify(st, null, 2)); return; }
      console.log(watchStatusLine(st));
    });

  oc
    .command('on [names...]')
    .description("Turn the OCULUS watcher on for this host's sessions (none named: every session); needs you to hold OCULUS")
    .action(async (names) => {
      auth.requireAuth();
      const list = (names || []).map(String);
      const bad = list.find((n) => !RESUMABLE_NAME.test(n));
      if (bad) { console.error(`"${bad}" is not a session name here: use letters, digits, - and _ only. Nothing changed.`); process.exitCode = 2; return; }
      const ep = resolveEndpoint('agent-attach.status', { agentId: AGENT });
      const mp = resolveEndpoint('auth.me.list');
      let r;
      try {
        r = await oculusOn({
          names: list, agent: await agentLogin(), path: watchPath(), now: now(),
          readAttach: () => client.get(ep.path, { service: ep.service }),
          readMe: () => client.get(mp.path, { service: mp.service }),
        });
      } catch (err) { failed(err, err && err.what ? err.what : 'OCULUS on'); return; }
      if (!r.ok) { console.error(r.line); process.exitCode = 1; return; }
      console.log(r.line);
      console.log('The watcher tick (quox sessions watch --oculus) alerts once per stall: usage limit, or quiet while busy.');
    });

  oc
    .command('off')
    .description('Turn the OCULUS watcher off on this host')
    .action(async () => {
      console.log(oculusOff({ path: watchPath(), now: now() }).line);
    });

  oc
    .command('ask')
    .description("Ask OCULUS about your sessions in plain words (one governed chat turn to the oculus agent)")
    .argument('<question...>', 'your question, e.g. "what is waiting on me across my sessions?"')
    .option('--conversation <id>', 'continue a conversation')
    .action(async (words, o) => {
      auth.requireAuth();
      const { consumeStream } = await import('./chat.js');
      try {
        await consumeStream(client, { message: words.join(' '), agent: AGENT, sessionId: o.conversation }, { onAgentLabel: () => {} });
      } catch (err) {
        console.error(`OCULUS request failed: ${err.message}`);
        process.exitCode = 1;
      }
    });

  oc
    .command('feed')
    .description('What is waiting on you, as rows (no model): needs-owner items, stalls, answers and run requests, with a cursor')
    .option('--since <cursor>', 'only rows newer than this cursor (from the last feed); "start" pages from the oldest')
    .option('--limit <n>', `rows per page, 1 to ${FEED_MAX_LIMIT}`)
    .option('--json', 'print the raw feed body')
    .action(async (o, cmd) => {
      auth.requireAuth();
      const query = {};
      if (o.since) query.since = String(o.since);
      if (o.limit !== undefined) {
        const n = Number(o.limit);
        if (!Number.isInteger(n) || n < 1 || n > FEED_MAX_LIMIT) {
          console.error(`--limit must be a whole number from 1 to ${FEED_MAX_LIMIT}.`);
          process.exitCode = 1;
          return;
        }
        query.limit = n;
      }
      const ep = resolveEndpoint('oculus.feed');
      let body;
      try { body = await client.get(ep.path, { service: ep.service, query }); } catch (err) { failed(err, 'OCULUS feed'); return; }
      const g = cmd && typeof cmd.optsWithGlobals === 'function' ? cmd.optsWithGlobals() : (o || {});
      if (g.json || g.output === 'json' || program.opts().output === 'json') {
        console.log(JSON.stringify(body, null, 2));
        return;
      }
      for (const l of feedLines(body)) console.log(l);
    });
}
