/**
 * In-process LUCID emitter for collector code paths (the HITL hook). Never
 * throws into the caller: awareness must not be able to break an approval.
 * A failure is logged loudly, not swallowed silently.
 */

function emit(ev) {
  try {
    const journal = require('./journal.js');
    if (!journal.isReady() || !ev || !ev.org_id) return null;
    return journal.append({ ...ev, source: { surface: 'collector', feed: 'hitl', ...(ev.source || {}) } });
  } catch (err) {
    console.error('[LUCID] emit failed:', ev && ev.subject, err && err.message);
    return null;
  }
}

const TERMINAL_APPROVAL = new Set(['approved', 'denied', 'withdrawn', 'expired', 'error', 'expire_close_failed']);

/** Approval lifecycle -> one subject per approval, approval:<id>. */
function approvalEvent(row, status) {
  if (!row || !row.org_id || !row.approval_id) return null;
  const subject = `approval:${row.approval_id}`;
  const tool = row.tool_name || 'tool';
  const who = row.agent_id ? ` for ${row.agent_id}` : '';
  if (status === 'pending') {
    return emit({ org_id: row.org_id, ledger: 'social', subject, kind: 'ask', state: { status: 'pending', tool_name: tool, ...(row.agent_id ? { agent_id: String(row.agent_id) } : {}) },
      summary: `${tool} needs approval${who}`, salience: { needs: 'owner', gates: [`tool:${tool}`] } });
  }
  if (TERMINAL_APPROVAL.has(status)) {
    // No summary: the subject keeps the human title it already has (who asked, for what).
    return emit({ org_id: row.org_id, ledger: 'social', subject, kind: 'retract', state: { status: status === 'expire_close_failed' ? 'expired' : status, tool_name: tool } });
  }
  return emit({ org_id: row.org_id, ledger: 'social', subject, kind: 'state', state: { status, tool_name: tool },
    salience: { needs: 'agent', gates: [`tool:${tool}`] } });
}


// ---------------------------------------------------------------------------
// LUCID v2 live hooks. Every helper goes through emit() so none can throw into
// the store that calls it. `feed` overrides the default 'hitl' feed name.
// ---------------------------------------------------------------------------

function safe(fn, label) {
  try { return fn(); } catch (err) {
    console.error(`[LUCID] ${label} hook failed:`, err && err.message);
    return null;
  }
}

function clip(v, n = 160) { return v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, n); }

/** Never put a raw phone number in LUCID. Digit-heavy labels become "number ending 123". */
function maskCaller(label) {
  const raw = clip(label, 80);
  if (!raw) return 'an unknown caller';
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 6 && digits.length >= raw.replace(/[\s()+\-.]/g, '').length - 1) return `number ending ${digits.slice(-3)}`;
  return raw;
}

const ISO_MS = (v) => { const t = Date.parse(v); return Number.isNaN(t) ? undefined : t; };

/**
 * Governed call object (callStore.js). row = calls row after the change.
 * ended/cancelled -> retract; blocked/failed -> ask (owner); else a state.
 */
function callEvent(row) {
  return safe(() => {
    if (!row || !row.org_id || !row.call_ref) return null;
    const subject = `call:${row.call_ref}`;
    const who = maskCaller(row.recipient);
    const facts = { caller: who, direction: row.direction || 'outbound', channel: row.channel || null, purpose: clip(row.purpose, 120) || null };
    const actor = { type: 'system', id: 'telephony', name: 'Telephony' };
    const src = { feed: 'voice' };
    switch (row.state) {
      case 'ended': case 'cancelled':
        return emit({ org_id: row.org_id, ledger: 'social', subject, kind: 'retract', source: src, state: { status: row.state, outcome: row.state === 'ended' ? 'answered' : 'cancelled', ...facts, actor } });
      case 'failed': case 'blocked':
        return emit({ org_id: row.org_id, ledger: 'social', subject, kind: 'ask', source: src, state: { status: row.state, outcome: row.state, reason: clip(row.block_reason, 120) || null, since: ISO_MS(row.updated_at), ...facts, actor },
          summary: row.state === 'failed' ? `Call to ${who} failed` : `Call to ${who} was held back`, salience: { needs: 'owner', gates: [] } });
      case 'connected':
        return emit({ org_id: row.org_id, ledger: 'social', subject, kind: 'state', source: src, state: { status: 'in_progress', since: ISO_MS(row.updated_at), ...facts, actor },
          summary: `On a call with ${who}`, salience: { needs: 'none', gates: [] } });
      default:
        return emit({ org_id: row.org_id, ledger: 'social', subject, kind: 'state', source: src, state: { status: 'ringing', since: ISO_MS(row.created_at), ...facts, actor },
          summary: `Calling ${who}`, salience: { needs: 'none', gates: [] } });
    }
  }, 'call');
}

/**
 * Completed bridge call (voiceCallStore.upsertCall). The record is only pushed
 * at call end: an inbound call with no conversation at all is a missed call.
 */
function voiceCallEvent(rec) {
  return safe(() => {
    if (!rec || !rec.org_id || !rec.call_sid) return null;
    const subject = `call:${rec.call_sid}`;
    const who = maskCaller(rec.peer);
    const inbound = !String(rec.direction || '').toLowerCase().startsWith('out');
    const turns = Array.isArray(rec.transcript) ? rec.transcript.length : 0;
    const facts = { caller: who, direction: inbound ? 'inbound' : 'outbound', turns, call_summary: clip(rec.summary, 200) || null };
    const actor = { type: 'system', id: 'telephony', name: 'Telephony' };
    const src = { feed: 'voice' };
    if (inbound && turns === 0 && !rec.summary) {
      return emit({ org_id: rec.org_id, ledger: 'social', subject, kind: 'ask', source: src,
        state: { status: 'missed', outcome: 'missed', since: rec.ended_at || rec.started_at || undefined, ...facts, actor },
        summary: `Missed call from ${who}`, salience: { needs: 'owner', gates: [] } });
    }
    return emit({ org_id: rec.org_id, ledger: 'social', subject, kind: 'retract', source: src,
      state: { status: 'answered', outcome: 'answered', ...facts, actor } });
  }, 'voice call');
}

const HIGH_SEV = new Set(['high', 'critical']);
const FIX_STATES = new Set(['landed', 'deployed']);

// A target under a reserved test name (RFC 2606/6761) or an RFC 5737 documentation address cannot
// exist on the internet, so a finding against it is fixture data, never an owner alarm (live
// 2026-11-07: a demo engagement's edge.northwind-demo.example cert led the owner's needs-you).
const RESERVED_TLDS = new Set(['example', 'test', 'invalid', 'localhost']);
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];
const DOC_NETS = ['192.0.2.', '198.51.100.', '203.0.113.'];
function isReservedTarget(target) {
  if (!target || typeof target !== 'string') return false;
  let host = target.trim().toLowerCase();
  const scheme = host.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/);
  if (scheme) host = scheme[1];
  host = host.replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (!host || host.includes('/')) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return DOC_NETS.some((n) => host.startsWith(n));
  if (RESERVED_TLDS.has(host.split('.').pop())) return true;
  return RESERVED_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

// SCRATCH EXCEPTION (VULCAN-reviewed 2026-11-14). The 2026-11-07 rule above stops fixture findings from paging the owner
// in real and demo orgs. In an org an INSTANCE ADMIN marked scratch (lib/scratchOrgsStore.js, `quox admin scratch-orgs
// mark`), fixtures are meant to behave like real data so proofs can drive LUCID insights on clearly fictional findings, so
// there a reserved-target finding is treated like any other. The mark is read server-side from the finding's own org_id,
// never from the event payload; LUCID's situation is per org, so a scratch alarm cannot reach another org's needs-you.
// A failing check fails closed (the 11-07 rule applies).
let _scratchCheck = null;
// TEST-ONLY seam (VULCAN 2026-11-14): nothing in lib/ may call this; production always uses scratchOrgsStore.isScratchOrg.
function setScratchCheck(fn) { _scratchCheck = typeof fn === 'function' ? fn : null; }
function isScratchOrgSafe(orgId) {
  try {
    const check = _scratchCheck || require('../scratchOrgsStore').isScratchOrg;
    return check(orgId) === true;
  } catch { return false; }
}

/** Security finding lifecycle. status: candidate|confirmed|refuted|resolved (finding row after change). */
function findingEvent(f) {
  return safe(() => {
    if (!f || !f.org_id || !f.id) return null;
    const subject = `security:${f.id}`;
    const facts = { severity: f.severity, target: clip(f.target_value, 120), finding_title: clip(f.title, 160), engagement: f.engagement_id || null,
      category: clip(f.category || f.finding_type || f.type, 60) || null,
      // AQ-9H: when the finding was opened (the store row's created_at). The age is derived at render time, never stored.
      ...(f.created_at ? { opened_at: String(f.created_at) } : {}) };
    const actor = { type: 'system', id: 'quoxsecurity', name: f.reported_by || 'QuoxSecurity' };
    const src = { feed: 'security' };
    if (f.status === 'resolved' || f.status === 'refuted') {
      return emit({ org_id: f.org_id, ledger: 'security', subject, kind: 'retract', source: src, state: { status: f.status, outcome: f.status, ...facts, actor } });
    }
    // SITREP-FINDINGS: a finding whose fix has landed or is deployed, still awaiting verification,
    // is not an alarm. It leaves "needs you" and says so (registry variant fix_pending), with the
    // fix commit and the age of its last verification. A finding with no fix evidence is unchanged.
    if (FIX_STATES.has(f.fix_state)) {
      const fixFacts = { fix_state: f.fix_state, fix_commit: f.fix_commit || null, issue_ref: f.issue_ref || null, issue_state: f.issue_state || null,
        last_verified_at: f.last_verified_at || null };
      return emit({ org_id: f.org_id, ledger: 'security', subject, kind: 'state', source: src,
        state: { status: f.status || 'candidate', ...facts, ...fixFacts, actor },
        summary: `${f.severity} finding (fix ${f.fix_state}, awaiting verification): ${clip(f.title, 120)}`,
        salience: { needs: 'none', gates: [] } });
    }
    const high = HIGH_SEV.has(f.severity) && (!isReservedTarget(f.target_value) || isScratchOrgSafe(f.org_id));
    return emit({ org_id: f.org_id, ledger: 'security', subject, kind: high ? 'ask' : 'state', source: src,
      state: { status: f.status || 'candidate', ...facts, fix_state: null, actor },
      summary: `${f.severity} finding: ${clip(f.title, 120)}`,
      salience: { needs: high ? 'owner' : 'none', gates: [] } });
  }, 'finding');
}

/** Build receipt (buildReceiptsStore.recordBuildReceipt result record). One subject per target: build:last:<target>. */
function buildEvent(rec) {
  return safe(() => {
    if (!rec || !rec.target) return null;
    const orgId = rec.org_id || rec.orgId || 'default';
    const res = String(rec.result || '').toLowerCase();
    const ok = /^(ok|pass|passed|success|succeeded|done|built)$/.test(res);
    const status = ok ? 'succeeded' : 'failed';
    return emit({ org_id: orgId, ledger: 'operational', subject: `build:last:${rec.target}`, kind: 'state', source: { feed: 'build' },
      state: { status, target: rec.target, outcome: status, duration_seconds: rec.duration_seconds ?? null, stream: rec.stream || null, host: rec.host || null,
        build_message: clip(rec.message, 160) || null, actor: { type: 'session', id: clip(rec.terminal, 60) || 'build-daemon', name: clip(rec.terminal, 60) || 'Build daemon' } },
      summary: ok ? `${rec.target} built` : `${rec.target} build failed${rec.message ? `: ${clip(rec.message, 100)}` : ''}`,
      salience: { needs: 'none', gates: [] } });
  }, 'build');
}

/** VOLT run lifecycle: run.started / run.completed / run.failed ONLY. */
// A run "family" is the thing that runs repeatedly: a workflow (named in its run id) or an agent.
function runFamily(subject, actor) {
  const wf = String(subject).match(/^run:VR_wf-(.+)-[A-Z0-9]{8}_\d+$/);
  if (wf) return `wf:${wf[1]}`;
  const id = actor && actor.id;
  return id && id !== 'unknown' ? `agent:${id}` : null;
}

// When the same workflow or agent later succeeds, its earlier failures are history, not a need.
function clearEarlierFailures(orgId, family, exceptSubject) {
  if (!family) return 0;
  try {
    const journal = require('./journal.js');
    let n = 0;
    for (const s of journal.listOpenSubjects(orgId, { ledger: 'operational' })) {
      if (!s.subject.startsWith('run:') || s.subject === exceptSubject || s.status !== 'failed') continue;
      if (runFamily(s.subject, s.state && s.state.actor) !== family) continue;
      emit({ org_id: orgId, ledger: 'operational', subject: s.subject, kind: 'retract', source: { feed: 'runs' },
        state: { status: 'superseded', outcome: 'a later run succeeded' } });
      n += 1;
    }
    return n;
  } catch (err) {
    console.error('[LUCID] clearing earlier run failures failed:', err && err.message);
    return 0;
  }
}

// Workflow ids (wf-<ms>-<rand>) are not names. Resolve the human name once per workflow, remember it
// (a missing name is remembered too, so a failing lookup is never retried per run).
const _wfNames = new Map();
const WF_ID_RE = /^wf-\d+-[a-z0-9]+$/i;
function rememberWorkflowName(orgId, wfId, name) {
  if (_wfNames.size > 2000) _wfNames.clear();
  _wfNames.set(`${orgId}|${wfId}`, name ? clip(name, 80) : '');
}
function workflowIdOf(subject) {
  const m = String(subject).match(/^run:VR_wf-(.+)-[A-Z0-9]{8}_\d+$/);
  return m && WF_ID_RE.test(m[1]) ? m[1] : null;
}
async function fetchWorkflowName(orgId, wfId) {
  const base = process.env.QUOXFLOW_URL || 'http://quoxflow:3200';
  const key = process.env.INTERNAL_SERVICE_KEY || '';
  const res = await fetch(`${base}/api/workflows/${encodeURIComponent(wfId)}`, {
    headers: { ...(key ? { 'X-Service-Key': key } : {}), 'X-Org-ID': orgId },
  });
  if (!res.ok) throw new Error(`QuoxFlow returned ${res.status}`);
  const j = await res.json();
  const w = (j && j.data) || j || {};
  return typeof w.name === 'string' ? w.name : '';
}

function runEvent(eventType, runId, context, payload) {
  return safe(() => {
    if (!runId || !context || !context.org_id) return null;
    const agent = context.agent_id || 'an agent';
    const subject = `run:${runId}`;
    const actor = { type: 'agent', id: context.agent_id || 'unknown', name: agent };
    const wfId = workflowIdOf(subject);
    const wfKey = wfId ? `${context.org_id}|${wfId}` : null;
    const workflow_name = wfKey && _wfNames.has(wfKey) ? _wfNames.get(wfKey) : (context.workflow_name || '');
    if (wfKey && !_wfNames.has(wfKey) && !context.workflow_name && eventType === 'run.failed') {
      // Not known yet: emit with the id fallback now, then re-emit once the name arrives.
      _wfNames.set(wfKey, '');
      fetchWorkflowName(context.org_id, wfId).then((name) => {
        if (!name) return;
        rememberWorkflowName(context.org_id, wfId, name);
        runEvent(eventType, runId, context, payload);
      }).catch(() => {});
    }
    const src = { feed: 'runs' };
    const orgId = context.org_id;
    // Successful runs are not news: scheduled workflows run constantly and recording every start and
    // finish turned the journal into ~8,000 rows a day of "is working: dealt with". Only failures are
    // recorded; a success is used solely to clear earlier failures of the same workflow or agent.
    if (eventType === 'run.started') return null;
    if (eventType === 'run.completed') {
      clearEarlierFailures(orgId, runFamily(subject, actor), subject);
      return null;
    }
    if (eventType === 'run.failed') {
      // A run ended by a collector restart or the orphan sweep is not a failure that needs the owner.
      const err = String((payload && payload.error) || '');
      if (/shutdown|sigterm|sigint|orphan_sweep|no_terminal_envelope|flow\.cancelled|cancelled/i.test(err)) {
        return emit({ org_id: orgId, ledger: 'operational', subject, kind: 'retract', source: src,
          state: { status: 'interrupted', outcome: /cancel/i.test(err) ? 'cancelled' : 'cut off by a restart', run_error: clip(err, 200), actor } });
      }
      return emit({ org_id: orgId, ledger: 'operational', subject, kind: 'ask', source: src,
        state: { status: 'failed', outcome: 'failed', run_error: clip(payload && payload.error, 200) || null, urgency: 'today', actor, ...(workflow_name ? { workflow_name } : {}) },
        summary: `${agent} run failed${payload && payload.error ? `: ${clip(payload.error, 100)}` : ''}`,
        salience: { needs: 'owner', gates: [], hint: 0.8 } });
    }
    return null;
  }, 'run');
}

/**
 * InboxQ message that earned a place: urgent, watched, or awaiting the owner.
 * Returns null (emits nothing) for everything else. m = parsed message, cls = classification.
 */
/**
 * AQ-1C (LADON Phase 1c): the LUCID journal and situation are ORG-WIDE; nothing in LUCID scopes
 * a journal subject to a person (the situation is built viewer-independently, the viewer only
 * keys the read cursor). A mail's sender and subject belong to the mailbox's owner and readers,
 * so this event carries NEITHER: only the message id, the mailbox (account) id, its state and
 * priority. The person opens the mail through InboxQ, where ownership is enforced.
 */
function emailEvent(orgId, { id, folder, m, cls, watched, account = null }) {
  return safe(() => {
    if (!orgId || !id || !m) return null;
    // A first sync of an old mailbox is history, not news.
    if (m.dateTs && Date.now() - Number(m.dateTs) > 3 * 86400000) return null;
    const flags = (cls && cls.flags) || [];
    const urgentFolder = /urgent/i.test(String(folder || ''));
    const awaiting = (cls && cls.zone === 'focus') && flags.includes('needs_action');
    const urgent = urgentFolder || (awaiting && flags.includes('has_deadline'));
    if (!urgent && !watched && !awaiting) return null;
    const priority = urgent ? 'urgent' : (watched ? 'watched' : 'normal');
    const accountId = account && account.id ? String(account.id) : null;
    const summary = urgent ? 'Urgent mail arrived in a connected mailbox'
      : awaiting ? 'Mail needing a reply arrived in a connected mailbox'
        : 'A watched-for email arrived in a connected mailbox';
    return emit({ org_id: orgId, ledger: 'social', subject: `email:${id}`, kind: 'ask', source: { feed: 'inboxq' },
      state: { status: awaiting ? 'awaiting_reply' : 'new', since: m.dateTs || undefined, priority, watched: Boolean(watched),
        awaiting_reply_by: awaiting ? 'owner' : null, account_id: accountId },
      summary, salience: { needs: awaiting || urgent ? 'owner' : 'none', gates: [] } });
  }, 'email');
}

/** Owner-directed direct message on Telegram/Slack. phase: 'received' | 'answered'. */
function messageEvent(feed, orgId, { chat, msg, from, phase }) {
  return safe(() => {
    if (!orgId || chat == null || msg == null) return null;
    const subject = `message:${chat}:${msg}`;
    const name = clip(from, 60) || 'someone';
    const actor = { type: 'human', id: String(chat), name };
    const src = { feed };
    if (phase === 'answered') {
      return emit({ org_id: orgId, ledger: 'social', subject, kind: 'retract', source: src, state: { status: 'answered', outcome: 'answered', from: name, channel: feed, actor } });
    }
    return emit({ org_id: orgId, ledger: 'social', subject, kind: 'state', source: src, state: { status: 'received', from: name, channel: feed, actor },
      summary: `${name} messaged on ${feed}`, salience: { needs: 'agent', gates: [] } });
  }, 'message');
}

// ---------------------------------------------------------------------------
// Heartbeats: silence must be detectable. Failures are counted distinctly from
// quiet ticks, a failing tick backs off (capped), and the counts are logged.
// ---------------------------------------------------------------------------
// The collector hosts these sources in-process, so its being alive is their liveness.
// inboxq is deliberately NOT here: a stalled mail sync must read as silent, not live.
const HEARTBEAT_FEEDS = ['voice', 'security', 'runs'];
const HEARTBEAT_EVERY_MS = 60_000;
const HEARTBEAT_TTL_S = 180;
const MAX_BACKOFF_TICKS = 8;

function createHeartbeat(orgIdsFn, opts = {}) {
  const feeds = opts.feeds || HEARTBEAT_FEEDS;
  const st = { ticks: 0, beats: 0, failures: 0, consecutiveFailures: 0, skip: 0 };
  function tick() {
    if (st.skip > 0) { st.skip -= 1; return st; }
    st.ticks += 1;
    let failed = 0;
    try {
      const journal = require('./journal.js');
      if (!journal.isReady()) return st;
      const orgs = orgIdsFn() || [];
      for (const org of orgs) {
        // Only orgs that already have an aware_feeds row: don't invent awareness for strangers.
        if (!journal.listFeeds(org).length) continue;
        for (const feed of feeds) {
          try {
            journal.append({ org_id: org, kind: 'heartbeat', ttl_s: HEARTBEAT_TTL_S, source: { surface: 'collector', feed } });
            st.beats += 1;
          } catch (err) { failed += 1; console.error(`[LUCID] heartbeat ${feed}/${org} failed:`, err && err.message); }
        }
      }
    } catch (err) { failed += 1; console.error('[LUCID] heartbeat tick failed:', err && err.message); }
    if (failed) {
      st.failures += failed; st.consecutiveFailures += 1;
      st.skip = Math.min(2 ** (st.consecutiveFailures - 1), MAX_BACKOFF_TICKS);
      console.error(`[LUCID] heartbeat: ${failed} failed this tick (${st.failures} total), backing off ${st.skip} tick(s)`);
    } else { st.consecutiveFailures = 0; }
    return st;
  }
  return { tick, state: st };
}

/** Start the 60s heartbeat loop. orgIdsFn() -> array of org ids. Returns { stop, tick, state }. */
function startHeartbeats(orgIdsFn) {
  if (typeof orgIdsFn !== 'function') { console.error('[LUCID] startHeartbeats needs an orgIdsFn; not started'); return { stop() {}, tick() {}, state: {} }; }
  const hb = createHeartbeat(orgIdsFn);
  hb.tick();
  const timer = setInterval(hb.tick, HEARTBEAT_EVERY_MS);
  if (timer.unref) timer.unref();
  return { stop: () => clearInterval(timer), tick: hb.tick, state: hb.state };
}

const KUMA_PAST = { add: 'added', edit: 'edited', pause: 'paused', resume: 'resumed', 'wire-alerts': 'wired Quox alerts on', delete: 'deleted' };

/**
 * Uptime Kuma monitor change by VIGIL (NQ-KUMA P3). phase 'proposed' = filed for a human
 * (nothing has changed yet), 'executed' = the approved change ran. One subject per change:
 * kuma:<approvalId> when there is one. A state event, never an ask: the approval itself is
 * already the ask (approval:<id>); this says what the change IS, in plain words.
 */
function kumaEvent(orgId, { phase, op, monitorName, monitorId, approvalId, agentId } = {}) {
  return safe(() => {
    if (!orgId || !KUMA_PAST[op] || (phase !== 'proposed' && phase !== 'executed')) return null;
    const name = clip(monitorName, 80) || (monitorId != null ? `#${monitorId}` : 'a monitor');
    const actor = agentId === 'beacon' || !agentId ? 'VIGIL' : clip(agentId, 40);
    const subject = `kuma:${approvalId ? clip(approvalId, 60) : `${op}:${monitorId != null ? monitorId : name}`}`;
    const proposed = phase === 'proposed';
    return emit({
      org_id: orgId, ledger: 'social', subject, kind: 'state',
      state: { status: phase, op, op_past: KUMA_PAST[op], monitor_name: name, monitor_id: monitorId != null ? monitorId : null, actor_name: actor, ...(approvalId ? { approval_id: String(approvalId) } : {}) },
      summary: proposed ? `${actor} wants to ${op} Kuma monitor ${name}` : `${actor} ${KUMA_PAST[op]} Kuma monitor ${name}`,
      salience: { needs: 'none', gates: [] },
    });
  }, 'kuma');
}

/**
 * Uptime Kuma alert (NQ-KUMA P4). One subject per outage, kuma:incident:<id>; the down and the
 * up share it, so the up replaces the down in the situation view. Plain words, no secrets.
 */
function kumaAlertEvent(orgId, { phase, incidentId, monitorName, target, msg, duration, count, diagnosis, verdict } = {}) {
  return safe(() => {
    if (!orgId || !incidentId || !['down', 'up', 'flapping', 'diagnosed'].includes(phase)) return null;
    const name = clip(monitorName, 80) || 'a monitor';
    const why = clip(msg, 140);
    // NQ-KUMA P5: VIGIL's diagnosis replaces the bare "is down" on the same subject; the card stays a down card.
    const summary = phase === 'diagnosed' ? (clip(diagnosis, 200) || `${name} is down`)
      : phase === 'down' ? `${name} is down${why ? `: ${why}` : ''}`
      : phase === 'up' ? `${name} is back up${duration ? ` after ${clip(duration, 20)}` : ''}`
        : `${name} keeps going up and down`;
    return emit({
      org_id: orgId, ledger: 'social', subject: `kuma:incident:${clip(incidentId, 60)}`, kind: 'state',
      state: { status: phase === 'diagnosed' ? 'down' : phase, ...(phase === 'diagnosed' && verdict ? { verdict: clip(verdict, 60) } : {}), monitor_name: name, target: clip(target, 160), ...(why ? { reason: why } : {}), ...(duration ? { duration: clip(duration, 20) } : {}), ...(count ? { changes: Number(count) || 0 } : {}) },
      summary,
      salience: { needs: phase === 'up' ? 'none' : 'owner', gates: [] },
    });
  }, 'kumaAlert');
}

/**
 * Wazuh alert incident (WAZ P6). One subject per incident, wazuh:incident:<id>; the open and the close
 * share it. Plain words: rule description, agent name, level. Never a log line, never an IP.
 * WAZ-10: on feed `wazuh` (the digest scheduler's heartbeat feed); notifyLevel is the org's WAZUH_ALERT_LEVEL
 * (lib/wazuhSettings.js, default 12) and state.immediate says whether this incident pinged the inbox at once,
 * so the registry kind (registry/kinds/wazuh.json) can say why it does or does not need you now.
 */
const WAZUH_FEED = 'wazuh';
function wazuhAlertEvent(orgId, { phase, incidentId, ruleDescription, agentName, level, count, reason, notifyLevel, inboxItemId } = {}) {
  return safe(() => {
    if (!orgId || !incidentId || !['open', 'closed'].includes(phase)) return null;
    const agent = clip(agentName, 80) || 'an agent';
    const what = clip(ruleDescription, 140) || 'a Wazuh rule fired';
    const lvl = Number(level) || 0;
    const gate = Number.isInteger(Number(notifyLevel)) && Number(notifyLevel) > 0 ? Number(notifyLevel) : 12;
    const immediate = phase === 'open' && lvl >= gate;
    const why = clip(reason, 140);
    const summary = phase === 'open' ? `Wazuh level ${lvl} on ${agent}: ${what}` : `Wazuh incident on ${agent} closed${why ? `: ${why}` : ''}`;
    return emit({
      // WAZ-11: a host security event, so the security ledger (it was 'social', the messages area's ledger).
      org_id: orgId, ledger: 'security', subject: `wazuh:incident:${clip(incidentId, 60)}`, kind: 'state', source: { feed: WAZUH_FEED },
      state: {
        status: phase, level: lvl, alert_level: gate, immediate, agent_name: agent, rule: what, ...(count ? { count: Number(count) || 0 } : {}), ...(why ? { reason: why } : {}),
        // WAZ-11: the open already filed its own Wazuh inbox item; the herald adopts it as L1 instead of minting
        // "LUCID: ..." beside it (one open incident = ONE inbox item). No id (mint failed) = the herald files it.
        // The Wazuh item stays Wazuh's: inbox_item_owned 'source' tells the herald to adopt it but never close it.
        ...(phase === 'open' && inboxItemId ? { inbox_item_id: clip(inboxItemId, 80), inbox_item_owned: 'source' } : {}),
      },
      summary,
      salience: { needs: immediate ? 'owner' : 'none', gates: [] },
    });
  }, 'wazuhAlert');
}

/**
 * WAZ P11 slice 2: a high or critical Wazuh-linked governance incident nobody claimed for WAZUH_UNOWNED_ESCALATE_HOURS.
 * ONE ask per governance incident on a stable subject, wazuh:unowned:<governance incident id>, so a repeat raise
 * replaces rather than duplicates. Plain words: rule description, agent name, hours. Never a log line, never an IP.
 */
function wazuhUnownedAsk(orgId, { governanceIncidentId, incidentId, ruleDescription, agentName, hours, severity, inboxItemId } = {}) {
  return safe(() => {
    if (!orgId || !governanceIncidentId) return null;
    const agent = clip(agentName, 80) || 'an agent';
    const what = clip(ruleDescription, 140) || 'a Wazuh rule fired';
    const h = Number(hours) || 0;
    return emit({
      org_id: orgId, ledger: 'operational', subject: `wazuh:unowned:${clip(governanceIncidentId, 80)}`, kind: 'ask', source: { feed: WAZUH_FEED },
      state: {
        status: 'needs_you', issue: 'unowned', hours: h, severity: clip(severity, 20), agent_name: agent, rule: what,
        governance_incident_id: clip(governanceIncidentId, 80), ...(incidentId ? { incident_id: clip(incidentId, 60) } : {}),
        // The escalation already filed this inbox item; the herald adopts it as L1 instead of minting another.
        ...(inboxItemId ? { inbox_item_id: clip(inboxItemId, 80) } : {}),
        actor: { type: 'system', id: 'wazuh', name: 'Wazuh incident escalation' },
      },
      summary: `Unowned Wazuh incident for ${h} hour${h === 1 ? '' : 's'}: ${what} on ${agent}`,
      salience: { needs: 'any-human', gates: [] },
    });
  }, 'wazuhUnownedAsk');
}

/**
 * WAZ-11: the unowned ask is answered once the linked governance incident has an owner or has left 'open' (assigned to a
 * slot or agent, claimed, investigating, resolved, false positive). A retract on wazuh:unowned:<gid> for THIS org only, and only when that
 * subject exists and is still open, so a claim on an incident that was never escalated creates nothing. The herald
 * then closes the inbox item it filed or adopted.
 */
function wazuhUnownedRetract(orgId, { governanceIncidentId, status, assignedTo } = {}) {
  return safe(() => {
    if (!orgId || !governanceIncidentId) return null;
    const journal = require('./journal.js');
    if (!journal.isReady()) return null;
    const subject = `wazuh:unowned:${clip(governanceIncidentId, 80)}`;
    const s = journal.getSubject(orgId, subject);
    if (!s || s.resolved_at) return null;
    return emit({
      org_id: orgId, ledger: 'operational', subject, kind: 'retract', source: { feed: WAZUH_FEED },
      state: { status: 'claimed', outcome: assignedTo ? 'claimed' : clip(status, 30) || 'moved',
        ...(status ? { incident_status: clip(status, 30) } : {}), actor: { type: 'system', id: 'wazuh', name: 'Wazuh incident escalation' } },
    });
  }, 'wazuhUnownedRetract');
}

module.exports = { setScratchCheck,
  kumaEvent, kumaAlertEvent, wazuhAlertEvent, wazuhUnownedAsk, wazuhUnownedRetract,
  rememberWorkflowName, emit, approvalEvent, callEvent, voiceCallEvent, findingEvent, isReservedTarget, buildEvent, runEvent, emailEvent, messageEvent,
  maskCaller, startHeartbeats, createHeartbeat, HEARTBEAT_FEEDS,
};
