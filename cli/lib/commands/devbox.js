/**
 * `quox devbox repobrain-feed|usage|mail`: DEVSUITE-TERMINAL P12. Read verbs for the dev-box mirrors the dashboard
 * shows (RepoBrain query feed on /nucleus, the usage card and session-mail panel in Dev Suite). Owner of the instance
 * operator org only: anyone else gets the collector's 403 (owner_only or not_operator), never an empty list.
 * Collector routes GET /api/v1/devbox/{repobrain-feed,usage,session-mail}.
 */
import { resolveEndpoint } from '../api/endpoints.js';

function stamp(iso) {
  const d = new Date(iso);
  return iso && !Number.isNaN(d.getTime()) ? `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC` : '-';
}

function hhmm(iso) {
  const d = new Date(iso);
  return iso && !Number.isNaN(d.getTime()) ? `${d.toISOString().slice(11, 16)} UTC` : '-';
}

/** Plain lines for GET /api/v1/devbox/repobrain-feed. */
export function repobrainFeedLines(d) {
  if (!d || d.present === false) return ['No RepoBrain feed on this box yet (the repobrain-feed inbox does not exist).'];
  const entries = Array.isArray(d.entries) ? d.entries : [];
  if (!entries.length) return ['No RepoBrain queries in the feed for this window.'];
  const lines = entries.map((e) => {
    const parts = [stamp(e.ts), e.target || '-'];
    if (e.query) parts.push(`"${e.query}"`);
    if (e.hits != null) parts.push(`${e.hits} hits`);
    if (e.cache_hit != null) parts.push(e.cache_hit ? 'cache hit' : 'cache miss');
    if (e.ms != null) parts.push(`${e.ms}ms`);
    parts.push(e.error ? `error ${e.error}` : (e.status != null ? `HTTP ${e.status}` : '-'));
    return parts.join('  ');
  });
  if (d.note) lines.push(`Note: ${d.note}`);
  return lines;
}

/** Plain lines for GET /api/v1/devbox/usage. */
export function usageLines(d) {
  const lines = [];
  const m = d && d.metron;
  if (!m || m.present === false) lines.push('Metron: no state on this box (metron has not run).');
  else if (m.error) lines.push(`Metron: state could not be read (${m.error}).`);
  else {
    const b = m.block || {};
    const usage = b.calibrated
      ? `${b.pct}% of the last observed limit${b.limit_is_lower_bound ? ' (a lower bound)' : ''}`
      : 'uncalibrated (no limit observed yet)';
    lines.push(`Metron: 5h block ${usage}, resets ${hhmm(b.resets_at)}${b.ended ? ' (block over, refreshes on the next scan)' : ''}.`);
    const sb = m.subagent_block || {};
    lines.push(sb.on
      ? `Subagents: BLOCKED (${sb.reason === 'limit_hit' ? 'a live limit hit' : 'cooldown'}) until ${hhmm(sb.until)}.`
      : 'Subagents: allowed.');
  }
  const p = d && d.precompacticus;
  if (!p || p.present === false) lines.push('Precompacticus: no session state on this box.');
  else {
    const sessions = Array.isArray(p.sessions) ? p.sessions : [];
    lines.push(`Precompacticus: ${sessions.length} recent session${sessions.length === 1 ? '' : 's'} (warn ${p.warn_pct}%, snapshot ${p.snap_pct}%).`);
    for (const s of sessions) {
      const flag = s.pct == null ? '' : s.pct >= p.snap_pct ? '  SNAPSHOT' : s.pct >= p.warn_pct ? '  WARN' : '';
      lines.push(`  ${s.session}  ctx ${s.pct == null ? '?' : `${s.pct}%`}${flag}${s.snapshotted ? '  snapshotted' : ''}  updated ${stamp(s.updated_at)}`);
    }
  }
  return lines;
}

/** Plain lines for GET /api/v1/devbox/session-mail. */
export function mailLines(d) {
  if (!d || d.present === false) return ['No session-mail directory on this box.'];
  const inboxes = Array.isArray(d.inboxes) ? d.inboxes : [];
  const lines = [`${d.total_unread} unread across ${inboxes.length} inbox${inboxes.length === 1 ? '' : 'es'} (unread = open threads with no reply yet).`];
  for (const i of inboxes) {
    lines.push(`${i.inbox}  ${i.unread} unread  last ${stamp(i.last_ts)}`);
    for (const h of i.latest || []) lines.push(`  ${stamp(h.ts)}  ${h.from || '-'}  ${h.type}  ${h.subject || ''}`);
  }
  return lines;
}

function intOpt(v, name, min, max) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

export function registerDevboxCommands(program, { client, auth }) {
  const devbox = program
    .command('devbox')
    .description('Dev box mirrors (owner of the instance operator org only): the RepoBrain query feed, Metron and Precompacticus usage, session-mail inboxes');

  const show = async (name, query, lines) => {
    auth.requireAuth();
    const ep = resolveEndpoint(name);
    const d = await client.get(ep.path, { service: ep.service, ...(query && Object.keys(query).length ? { query } : {}) });
    if (program.opts().output === 'json') { console.log(JSON.stringify(d, null, 2)); return; }
    for (const l of lines(d)) console.log(l);
  };

  devbox
    .command('repobrain-feed')
    .description('Recent RepoBrain queries this box served: time, target, query, hits, cache, ms, errors (newest first)')
    .option('--since <iso>', 'only queries after this ISO time')
    .option('--limit <n>', 'how many (1 to 200, default 50)')
    .action(async (options) => {
      if (options.since !== undefined && Number.isNaN(new Date(options.since).getTime())) throw new Error('--since must be an ISO time');
      const limit = intOpt(options.limit, '--limit', 1, 200);
      const query = {};
      if (options.since) query.since = options.since;
      if (limit !== undefined) query.limit = limit;
      await show('devbox.repobrain-feed', query, repobrainFeedLines);
    });

  devbox
    .command('usage')
    .description('Metron 5h block usage and whether subagents are blocked, plus Precompacticus context pressure per session')
    .action(async () => show('devbox.usage', null, usageLines));

  devbox
    .command('mail')
    .description('Session-mail inboxes: unread (open threads) per inbox and the latest message headers')
    .option('--latest <n>', 'headers per inbox (1 to 20, default 5)')
    .action(async (options) => {
      const latest = intOpt(options.latest, '--latest', 1, 20);
      await show('devbox.session-mail', latest !== undefined ? { latest } : null, mailLines);
    });
}
