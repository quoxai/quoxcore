/**
 * `quox waiting`: CLI-QUOXON-13 (Tier B plan 1, "one decision queue", P1). Everything waiting for YOU, as one numbered
 * list with one id space (apv:/dec:/run:, later prm:/wake:/call:), built by the shared pure read model
 * (../quoxon/waitingQueue.cjs, a byte-identical copy of services/shared/waitingQueue.cjs).
 *   waiting [--kind apv,dec,run]  the list, oldest first, numbered 1..N over the whole list
 *   waiting show <id|N>           one item: who, what, where, when it expires, how it is answered
 * Read only. It reads the SAME endpoints the quox TUI reads (inbox approvals open; run requests pending, matched to you
 * with pendingRunsForMe; the owner queue when you are an owner) and excludes your own requests with the same selectors
 * (approvalsForMe, pendingRunsForMe). A source that could not be read is said ("could not check approvals: ...") and
 * exits 1; it is never shown as nothing waiting. Answering stays on each kind's own verb (approvals approve/deny,
 * run-request decide, the TUI), so every server gate is unchanged.
 */
import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxUserError } from '../core/errors.js';
import { announce } from '../core/announce.js';
import { resolveOrgId } from './helpers.js';
import { approvalsForMe, pendingRunsForMe } from '../quoxon/waiting.js';
import { inertChars } from '../quoxon/hiddenChars.js';
import wq from '../quoxon/waitingQueue.cjs';

const errText = (e) => String(`${e?.status ? `HTTP ${e.status} ` : ''}${e?.message || e || 'failed'}`).replace(/\s+/g, ' ').trim().slice(0, 160);

/**
 * Read every source and build the list. Exported for the later TUI/collector phases' parity tests.
 * -> { items, coverage } (see waitingQueue.cjs buildWaiting).
 */
export async function readWaiting({ client, orgId, userId = null, me = [], now = Date.now() }) {
  const approvals = await (async () => {
    try {
      const ep = resolveEndpoint('inbox.approvals.open', { orgId });
      const d = await client.get(ep.path, { service: ep.service, retries: 0 });
      if (!Array.isArray(d?.approvals)) return { error: 'unexpected response' };
      return { rows: approvalsForMe(d.approvals.map((a) => a && a.item).filter(Boolean), { userId }) || [] };
    } catch (e) { return { error: errText(e) }; }
  })();
  const runs = await (async () => {
    if (!me.length) return { error: 'the signed-in identity is not known, so no run request can be matched to you' };
    try {
      const ep = resolveEndpoint('v1.runRequests.list');
      const d = await client.get(ep.path, { service: ep.service, retries: 0, query: { org_id: orgId, status: 'pending', limit: 200 } });
      if (!Array.isArray(d?.run_requests)) return { error: 'unexpected response' };
      return { rows: pendingRunsForMe(d.run_requests, { me, now }) };
    } catch (e) { return { error: errText(e) }; }
  })();
  // The owner queue (run requests sent to a slot nobody holds): only an org owner may read it. Its own coverage line
  // (VULCAN): 403 = not checked, you are not an owner; 404 = not checked, the server is too old; anything else an error.
  const ownerQueue = await (async () => {
    const mine = new Set(me.map((x) => String(x).toLowerCase()));
    try {
      const ep = resolveEndpoint('v1.runRequests.pending');
      const d = await client.get(ep.path, { service: ep.service, retries: 0, query: { org_id: orgId } });
      if (!Array.isArray(d?.run_requests)) return { error: 'unexpected response' };
      return { rows: d.run_requests.filter((r) => r && !mine.has(String(r.requester_identity || '').toLowerCase())) };
    } catch (e) {
      if (e?.status === 403) return { notChecked: 'only an org owner can read it' };
      if (e?.status === 404) return { notChecked: 'server too old' };
      return { error: errText(e) };
    }
  })();
  return wq.buildWaiting({ approvals, runs, ownerQueue }, { now, org: orgId });
}

const age = (iso, now) => {
  const t = Date.parse(iso); if (!Number.isFinite(t)) return '';
  const m = Math.max(0, Math.round((now - t) / 60000));
  return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
const left = (iso, now) => {
  const t = Date.parse(iso); if (!Number.isFinite(t)) return '';
  const m = Math.round((t - now) / 60000);
  return m <= 0 ? 'expiring' : m < 120 ? `${m}m left` : `${Math.round(m / 60)}h left`;
};
const clip = (s, n) => { const t = inertChars(String(s ?? '')); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

function coverageLines(w) {
  return [
    ...wq.coverageErrors(w).map((c) => `⚠ could not check ${c.source === 'owner_queue' ? 'the owner queue' : c.label}: ${c.message}`),
    ...wq.coverageNotChecked(w).map((c) => `◐ ${c.label}: not checked (${c.reason})`),
  ];
}
const errorLines = (w) => coverageLines(w).filter((l) => l.startsWith('⚠ '));

export function registerWaitingCommands(program, { client, auth, config = null, now = () => Date.now() }) {
  const who = () => {
    try { const a = config?.getAuth?.() || {}; return { userId: a.user_id || null, me: [a.email || null, a.user_id ? `user:${a.user_id}` : null].filter(Boolean) }; } catch { return { userId: null, me: [] }; }
  };
  const wantsJson = () => Boolean(program.opts().json || program.opts().output === 'json');
  const load = async () => {
    auth.requireAuth();
    const orgId = resolveOrgId(auth, program);
    const { userId, me } = who();
    return readWaiting({ client, orgId, userId, me, now: now() });
  };

  const waiting = program
    .command('waiting')
    .description('Everything you are asked to answer, as one numbered list: approvals (apv:), decisions (dec:) and commands someone asks you to run (run:). Read only; a source that could not be read is said, never shown as an all-clear')
    .option('--kind <kinds>', `only these kinds, comma separated: ${wq.KINDS.join(', ')}`)
    .addHelpText('after', '\nExamples:\n  quox waiting\n  quox waiting --kind apv,dec\n  quox waiting show 2\n  quox waiting show run:slotmsg_...\n  quox --json waiting\n')
    .action(async (opts) => {
      let kinds;
      try { kinds = wq.parseKinds(opts.kind); } catch (e) { throw new QuoxUserError(e.message, { exitCode: 2, code: 'usage', next: 'quox waiting --kind apv,dec' }); }
      const w = wq.filterKinds(await load(), kinds);
      const errs = wq.coverageErrors(w);
      if (errs.length) process.exitCode = 1;
      if (wantsJson()) { console.log(JSON.stringify({ items: w.items, coverage: w.coverage }, null, 2)); return; }
      const t = now();
      announce('approvals', 'waiting', { result: `${w.items.length} waiting${errs.length ? `, ${errs.length} source${errs.length === 1 ? '' : 's'} not checked` : ''}`, ...(errs.length ? { status: 'warn' } : {}) });
      if (w.items.length) {
        const rows = w.items.map((it) => [String(it.n), it.id, wq.KIND_LABEL[it.kind], clip(it.who || '', 24), clip(it.title, 60), age(it.created_at, t), left(it.expires_at, t)]);
        const head = ['N', 'ID', 'KIND', 'FROM', 'WHAT', 'AGE', 'EXPIRES'];
        const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
        const line = (r) => r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
        console.log(line(head));
        for (const r of rows) console.log(line(r));
      } else if (wq.allClear(w)) {
        console.log(`✔ Nothing waiting for you (checked ${wq.checkedSources(w).join(', ')}).`);
      }
      for (const l of coverageLines(w)) console.log(l);
      if (w.items.length) console.log('`quox waiting show <N>` shows one item and how to answer it.');
    });

  waiting
    .command('show')
    .description('Show one waiting item by its number in `quox waiting` or its typed id (apv:, dec:, run:): who asks, what, where, when it expires, and how it is answered')
    .argument('<ref>', 'the number from `quox waiting`, or a typed id such as run:slotmsg_...')
    .action(async (ref) => {
      const w = await load();
      const it = wq.findItem(w, ref);
      if (!it) {
        const errs = errorLines(w);
        throw new QuoxUserError(`${ref} is not waiting for you (answered, expired, yours, or not a number or typed id from \`quox waiting\`)${errs.length ? `; and ${errs.map((l) => l.replace(/^⚠ /, '')).join('; ')}` : ''}.`, { exitCode: 5, code: 'not_waiting', next: 'quox waiting' });
      }
      if (wantsJson()) { console.log(JSON.stringify(it, null, 2)); return; }
      const t = now();
      const rows = [
        ['item', `[${it.n}] ${it.id}`],
        ['kind', wq.KIND_LABEL[it.kind]],
        ['what', inertChars(it.title)],
        ['from', it.who ? inertChars(it.who) : null],
        ['command', it.cmd ? inertChars(it.cmd) : null],
        ['where', [it.where.slot && `slot ${it.where.slot}`, it.where.session && `session ${it.where.session}`, it.where.org && `org ${it.where.org}`].filter(Boolean).join(', ') || null],
        ['opened', it.created_at ? `${it.created_at} (${age(it.created_at, t)} ago)` : null],
        ['expires', it.expires_at ? `${it.expires_at} (${left(it.expires_at, t)})` : null],
        ['needs', [it.needs.pin && 'your step-up PIN', it.needs.terminal && 'a terminal (it runs where you answer)'].filter(Boolean).join(', ') || null],
        ['options', it.resolve.options && it.resolve.options.length ? it.resolve.options.map((o) => `${o.key}: ${inertChars(o.label)}${o.key === it.resolve.recommend ? ' (recommended)' : ''}`).join(' · ') : null],
        ['answer', it.resolve.cli ? `${it.resolve.cli}${it.resolve.deny_cli ? `  (no: ${it.resolve.deny_cli})` : ''}` : `in the quox TUI: ${it.resolve.slash}`],
      ].filter(([, v]) => v);
      const pad = Math.max(...rows.map(([k]) => k.length));
      for (const [k, v] of rows) console.log(`${k.padEnd(pad)}  ${v}`);
      for (const l of coverageLines(w)) console.log(l);
    });
}
