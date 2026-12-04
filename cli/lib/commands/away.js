/**
 * `quox away`: AWAY MODE slice 1 (owner card 01K7JFEGU7THVMC24W0JK06NN9 = a; plan away-mode-plan-2026-11-17).
 *
 *   quox away on --until <HH:MM|ISO> [--lanes l1,l5] [--note text]   a person records an away window + the lanes they sign
 *   quox away off                                                     ends it
 *   quox away status [--json]                                         window, lanes, who set it, time left, the never-list
 *   quox away digest [--since <time>] [--json]                        what queued for you, grouped decide / approve / run / FYI
 *
 * Server-side and org scoped (collector /api/v1/away/mode, /api/v1/away/digest). On and off are a PERSON's act: an
 * agent, resident, attach lease or service key is refused by the server. In this slice lanes are RECORDED and SHOWN
 * only; nothing is allowed because a lane is signed.
 */
import { resolveEndpoint } from '../api/endpoints.js';
import { resolveOrgId } from './helpers.js';
import { hiddenCharsRe } from '../quoxon/hiddenChars.js';

const GROUP_LABELS = [['decide', 'Decide'], ['approve', 'Approve with PIN'], ['run', 'Run'], ['fyi', 'FYI']];

/** Server text for a terminal: control, C1 and bidi characters out, one line. */
export function inert(s, max = 200) {
  const t = String(s == null ? '' : s)
    .replace(hiddenCharsRe(), ' ') // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: the one shared class (quoxon/hiddenChars.js)
    .replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : t;
}

function stamp(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? inert(iso, 40) : `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
}

function left(ms) {
  const m = Math.max(0, Math.round((ms || 0) / 60000));
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

/** --until: HH:MM is the next such local time (today, else tomorrow); otherwise an ISO time. */
export function resolveUntil(v, now = new Date()) {
  const s = String(v || '').trim();
  const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (hm) {
    const h = Number(hm[1]); const m = Number(hm[2]);
    if (h > 23 || m > 59) throw new Error('--until is HH:MM (00:00 to 23:59) or an ISO time');
    const d = new Date(now.getTime());
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  if (/^\d{4}-\d\d-\d\d/.test(s) && Number.isFinite(Date.parse(s))) return new Date(Date.parse(s)).toISOString();
  throw new Error('--until is HH:MM (00:00 to 23:59) or an ISO time');
}

function neverLines(never) {
  const list = Array.isArray(never) ? never : [];
  if (!list.length) return [];
  return ['', 'Always waits for you, whatever lanes are signed:', ...list.map((n) => `  - ${inert(n)}`)];
}

export function awayStatusText({ window: w, never } = {}) {
  const lines = [];
  if (!w || !w.active) {
    lines.push(w && w.ended_at
      ? `Away mode is off (the last window, set by ${inert(w.who, 40)}, ended ${stamp(w.ended_at)}).`
      : w ? `Away mode is off (the last window, set by ${inert(w.who, 40)}, ran to ${stamp(w.until)}).` : 'Away mode is off: no away window on record for this org.');
  } else {
    lines.push(`Away until ${stamp(w.until)} (${left(w.ends_in_ms)} left), set by ${inert(w.who, 40)} at ${stamp(w.started_at)}.`);
    if (w.note) lines.push(`Note: ${inert(w.note)}`);
    const lanes = Array.isArray(w.lanes) ? w.lanes : [];
    lines.push(lanes.length ? 'Lanes signed (recorded, not enforced yet):' : 'No lanes signed: everything waits for the morning digest.');
    for (const l of lanes) lines.push(`  ${inert(l.id, 8)} ${inert(l.what)}`);
  }
  lines.push(...neverLines(never));
  return lines.join('\n');
}

export function digestText(d = {}) {
  const lines = [`While you were away: ${stamp(d.since)} to ${stamp(d.until)}`];
  const groups = d.groups || {};
  const total = GROUP_LABELS.reduce((n, [k]) => n + ((groups[k] || []).length), 0);
  for (const [k, label] of GROUP_LABELS) {
    const items = groups[k] || [];
    lines.push('', `${label} (${items.length})`);
    for (const it of items) {
      const detail = it.detail ? ` [${inert(it.detail, 40)}]` : '';
      lines.push(`  ${it.ts ? stamp(it.ts).slice(11, 16) : '--:--'}  ${inert(it.title)}${detail}  (${inert(it.ref, 60)})`);
    }
  }
  if (!total) lines.push('', 'Nothing queued for you in this window.');
  if (d.note) lines.push(inert(d.note));
  for (const b of d.blind || []) lines.push(`Could not read: ${inert(b.source, 40)} (${inert(b.reason, 80)})`);
  return lines.join('\n');
}

export function registerAwayCommands(program, { client, auth, now = () => new Date() }) {
  const json = (o) => Boolean(o && o.json) || program.opts().output === 'json';
  // An error body is not data: report the status and the server's reason, and stop.
  async function call(key, { query, body } = {}) {
    const ep = resolveEndpoint(key);
    const method = { GET: 'get', PUT: 'put', DELETE: 'delete' }[ep.method] || 'get';
    const q = { org_id: resolveOrgId(auth, program), ...(query || {}) };
    try {
      return await client[method](ep.path, { service: ep.service, query: q, ...(body !== undefined ? { body } : {}) });
    } catch (err) {
      const status = err && (err.status || err.statusCode);
      if (!status) throw err;
      const why = (err.body && (err.body.error || err.body.message)) || err.message || '';
      console.error(`Away request failed: HTTP ${status}${why ? ` ${inert(why)}` : ''}`);
      process.exitCode = 1;
      return null;
    }
  }

  const away = program
    .command('away')
    .description('Away mode: say you are away until a time and which overnight lanes you sign; the morning digest shows what queued. A person only');

  away
    .command('on')
    .description('Record an away window (a person only; an agent login is refused). Lanes are recorded and shown, not enforced yet. Example: quox away on --until 08:00 --lanes l1,l5')
    .requiredOption('--until <time>', 'HH:MM (the next such local time) or an ISO time, at most 48 hours ahead')
    .option('--lanes <list>', 'lanes you sign, comma separated: l1 land, l2 additive test changes, l3 scratch held-proof cards, l4 read-only fleet, l5 keep-alive')
    .option('--note <text>', 'a short note sessions will see')
    .option('--json', 'print the server response as JSON')
    .action(async (o) => {
      const until = resolveUntil(o.until, now());
      auth.requireAuth();
      const body = { until };
      if (o.lanes) body.lanes = String(o.lanes).split(',').map((s) => s.trim()).filter(Boolean);
      if (o.note !== undefined) body.note = o.note;
      const d = await call('away.mode.set', { body });
      if (!d) return;
      if (json(o)) { console.log(JSON.stringify(d, null, 2)); return; }
      console.log(awayStatusText(d));
    });

  away
    .command('off')
    .description('End your away window (a person only)')
    .option('--json', 'print the server response as JSON')
    .action(async (o) => {
      auth.requireAuth();
      const d = await call('away.mode.end');
      if (!d) return;
      if (json(o)) { console.log(JSON.stringify(d, null, 2)); return; }
      console.log(d.ended ? `Away mode ended (the window ran from ${stamp(d.window && d.window.started_at)}).` : 'Away mode was already off.');
    });

  away
    .command('status')
    .description('Show the away window: until when, the lanes signed, who set it, time left, and what always waits for you')
    .option('--json', 'print the server response as JSON')
    .action(async (o) => {
      auth.requireAuth();
      const d = await call('away.mode.get');
      if (!d) return;
      if (json(o)) { console.log(JSON.stringify(d, null, 2)); return; }
      console.log(awayStatusText(d));
    });

  away
    .command('digest')
    .description('What queued for you while you were away, grouped decide / approve with PIN / run / FYI, newest first (read only)')
    .option('--since <time>', 'ISO time to start from (default: the away window start, else 12 hours ago)')
    .option('--json', 'print the server response as JSON')
    .action(async (o) => {
      auth.requireAuth();
      const d = await call('away.mode.digest', { query: o.since ? { since: String(o.since) } : {} });
      if (!d) return;
      if (json(o)) { console.log(JSON.stringify(d, null, 2)); return; }
      console.log(digestText(d));
    });
}
