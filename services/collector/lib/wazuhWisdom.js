'use strict';

/**
 * WAZ-10: Wazuh -> QuoxMind. Mirrors lib/contactsq/wisdom.js (outcomes ride the evidence intents, one hook) and
 * lib/notesqWisdom.js (outcome counts read back as an approval-card advisory). Same sink: the tasks wisdom store.
 *
 * Outcomes: a governed write's result (deploy / agent remove / active response, success or Wazuh's own failure
 * verdict) and a judged incident event (human close, escalation, diagnosis). CODES AND COUNTS ONLY: every pattern
 * name is built here from allowlisted codes (command allowlist, agent id, host name, rule id, status), so no IP,
 * reason, close note, diagnosis text or manager payload can reach QuoxMind. Pattern names carry three colons, so
 * the tasks store treats them as event keys and never feeds them to the planning advisor as lessons.
 *
 * Advisory: advisoryFor() asks the same store (org-scoped, include_events=1) how often the SAME action failed on the
 * SAME target and returns one plain-English line, or null. Everything is fail-soft: it never throws, failures are
 * counted and logged rate-limited, and a failed lookup is simply no line.
 */

const FETCH_TIMEOUT_MS = 5000;
const ADVISORY_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 60000;
const LOG_EVERY_MS = 60000;
const MAX_AGENTS = 50;

const TASKS_URL = () => `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`;
const KEY = () => process.env.INTERNAL_SERVICE_KEY || '';

const AGENT_RE = /^[a-zA-Z0-9]{1,8}$/;
const HOST_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const RULE_RE = /^[0-9]{1,10}$/;
const STATUS_RE = /^[a-z_]{1,24}$/;
const ERR_RE = /^[a-z0-9_]{1,48}$/;
const AR_COMMANDS = ['firewall-block', 'host-isolate', 'restart-wazuh-agent'];
const AR_WORDS = {
  'firewall-block': 'blocking an IP address at the firewall',
  'host-isolate': 'isolating the host',
  'restart-wazuh-agent': 'restarting the Wazuh agent',
};

const agentCode = (v) => (AGENT_RE.test(String(v == null ? '' : v)) ? String(v) : 'unknown');
const hostCode = (v) => { const s = String(v == null ? '' : v).toLowerCase(); return HOST_RE.test(s) ? s : 'unknown'; };
const ruleCode = (v) => (RULE_RE.test(String(v == null ? '' : v)) ? String(v) : 'unknown');
const statusCode = (v) => (STATUS_RE.test(String(v == null ? '' : v)) ? String(v) : 'unknown');
const commandCode = (v) => (AR_COMMANDS.includes(v) ? v : 'unknown');
const errTag = (v) => (ERR_RE.test(String(v == null ? '' : v)) ? [String(v)] : []);
const agentIds = (v) => (Array.isArray(v) ? v.slice(0, MAX_AGENTS).map(agentCode) : []);

const WRITE_INTENTS = {
  'quox.wazuh.active-response.success': ['active_response', 'ok'],
  'quox.wazuh.active-response.failed': ['active_response', 'failed'],
  'quox.wazuh.agents.remove.success': ['agent_remove', 'ok'],
  'quox.wazuh.agents.remove.failed': ['agent_remove', 'failed'],
  'quox.wazuh.agents.deploy.success': ['deploy', 'ok'],
  'quox.wazuh.agents.deploy.failed': ['deploy', 'failed'],
};

const writeLesson = (what, outcome, target) => `A governed Wazuh ${what} ${outcome === 'ok' ? 'succeeded' : 'failed'} on ${target}.`;

/** Map one Wazuh evidence intent to zero or more outcome records. Pure. */
function toOutcomes(intent, extra = {}) {
  const e = extra || {};
  const w = WRITE_INTENTS[intent];
  if (w) {
    const [action, outcome] = w;
    const severity = outcome === 'failed' ? 'low' : 'info';
    if (action === 'active_response') {
      const cmd = commandCode(e.command);
      const listed = agentIds(e.agent_ids);
      const failed = agentIds(e.failed_agents);
      const targets = outcome === 'failed' && failed.length ? failed : listed;
      return targets.map((id) => ({
        pattern_name: `wazuh:ar.${cmd}:${outcome}:${id}`, lesson: writeLesson(`active response ${cmd}`, outcome, `agent ${id}`),
        severity, tags: ['wazuh', 'active_response', cmd, outcome, ...(outcome === 'failed' ? errTag(e.error) : [])],
      }));
    }
    if (action === 'agent_remove') {
      const id = agentCode(e.agent_id);
      return [{ pattern_name: `wazuh:agent_remove:${outcome}:${id}`, lesson: writeLesson('agent removal', outcome, `agent ${id}`), severity, tags: ['wazuh', 'agent_remove', outcome, ...(outcome === 'failed' ? errTag(e.error) : [])] }];
    }
    const host = hostCode(e.hostname);
    return [{ pattern_name: `wazuh:deploy:${outcome}:${host}`, lesson: writeLesson('agent install', outcome, `host ${host}`), severity, tags: ['wazuh', 'deploy', outcome, ...(outcome === 'failed' ? errTag(e.error) : [])] }];
  }
  switch (intent) {
    case 'quox.wazuh.alert.closed': {
      const rule = ruleCode(e.rule_id);
      return [{ pattern_name: `wazuh:incident:closed:${rule}`, lesson: `A human closed a Wazuh incident for rule ${rule}.`, severity: 'info', tags: ['wazuh', 'incident', 'closed', rule] }];
    }
    case 'quox.wazuh.alert.escalated': {
      const rule = ruleCode(e.rule_id);
      return [{ pattern_name: `wazuh:incident:escalated:${rule}`, lesson: `A Wazuh incident for rule ${rule} was escalated to QuoxSecurity as a finding.`, severity: 'low', tags: ['wazuh', 'incident', 'escalated', rule] }];
    }
    case 'quox.wazuh.alert.diagnose': {
      const rule = ruleCode(e.rule_id);
      const status = statusCode(e.status);
      return [{ pattern_name: `wazuh:diagnosis:${status}:${rule}`, lesson: `A read-only diagnosis of a Wazuh incident for rule ${rule} ended ${status}.`, severity: 'info', tags: ['wazuh', 'diagnosis', status, rule] }];
    }
    default:
      return [];
  }
}

let failures = 0;
let lastLogAt = 0;
function noteFailure(what, err) {
  failures += 1;
  const now = Date.now();
  if (now - lastLogAt >= LOG_EVERY_MS) {
    lastLogAt = now;
    console.warn(`[wazuh] QuoxMind ${what} failed (non-fatal, ${failures} total): ${err && err.message ? err.message : 'error'}`);
  }
}

const headers = (orgId) => ({ 'Content-Type': 'application/json', 'X-Service-Key': KEY(), 'X-Org-Id': orgId || 'default' });

/** Default sink: POST to the tasks wisdom store. Throws on failure (the recorder counts it). */
async function postWisdom(orgId, o) {
  if (!KEY()) return false;
  const res = await fetch(`${TASKS_URL()}/api/wisdom`, {
    method: 'POST',
    headers: headers(orgId),
    body: JSON.stringify({
      org_id: orgId || 'default', pattern_name: o.pattern_name, category: 'wazuh', lesson: o.lesson,
      directive: 'Check how often this Wazuh action failed on this target before proposing it again.',
      severity: o.severity, tags: o.tags,
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return true;
}

let record = postWisdom;
const cache = new Map();

/** Fire-and-forget. Never throws, never returns a rejecting promise. */
function observe(intent, ctx, extra) {
  try {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return;
    for (const o of toOutcomes(intent, extra)) {
      Promise.resolve().then(() => record(orgId, o)).then(() => cache.clear()).catch((err) => noteFailure('outcome record', err));
    }
  } catch (err) { noteFailure('outcome record', err); }
}

const dayOf = (v) => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v || '')); return m ? m[1] : null; };
const nameOf = (id, names) => {
  const n = names && names[id];
  const clean = n ? String(n).replace(/[\r\n`'*_[\]<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  return clean ? `'${clean}' (id ${id})` : `agent id ${id}`;
};

/** What to ask and how to word it, per governed op. null when there is nothing to look up. */
function lookupPlan(op, input) {
  const i = input || {};
  if (op === 'active_response') {
    if (!AR_COMMANDS.includes(i.command)) return null;
    const ids = (Array.isArray(i.agentList) ? i.agentList : []).filter((x) => AGENT_RE.test(String(x))).map(String);
    if (!ids.length) return null;
    const prefix = `wazuh:ar.${i.command}:failed:`;
    return { prefix, words: AR_WORDS[i.command], targets: ids.map((id) => ({ pattern: prefix + id, label: (names) => nameOf(id, names) })) };
  }
  if (op === 'remove') {
    const id = String(i.agentId ?? i.agent_id ?? '');
    if (!AGENT_RE.test(id)) return null;
    const prefix = 'wazuh:agent_remove:failed:';
    return { prefix: prefix + id, words: 'removing this agent', targets: [{ pattern: prefix + id, label: (names) => nameOf(id, names) }] };
  }
  if (op === 'deploy') {
    const host = hostCode(i.hostname);
    if (host === 'unknown') return null;
    const prefix = 'wazuh:deploy:failed:';
    return { prefix: prefix + host, words: 'installing the Wazuh agent', targets: [{ pattern: prefix + host, label: () => host }] };
  }
  return null;
}

/**
 * One advisory line for the approval card, or null. Never throws.
 * @param {string} orgId
 * @param {'deploy'|'remove'|'active_response'} op
 * @param {object} input the validated write input (lib/wazuhGated.js buildInput)
 * @param {{agentNames?: object}} [facts] trusted card facts (names from the manager)
 */
async function advisoryFor(orgId, op, input, facts = {}) {
  try {
    if (!orgId || !KEY()) return null;
    const plan = lookupPlan(op, input);
    if (!plan) return null;
    const key = `${orgId}|${plan.prefix}`;
    const hit = cache.get(key);
    let entries;
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) entries = hit.value;
    else {
      const res = await fetch(`${TASKS_URL()}/api/wisdom?q=${encodeURIComponent(plan.prefix)}&limit=${MAX_AGENTS}&include_events=1`, {
        headers: headers(orgId), signal: AbortSignal.timeout(ADVISORY_TIMEOUT_MS),
      });
      if (!res.ok) { noteFailure('advisory lookup', new Error(`HTTP ${res.status}`)); return null; }
      const data = await res.json().catch(() => null);
      entries = Array.isArray(data && data.wisdom) ? data.wisdom : [];
      cache.set(key, { at: Date.now(), value: entries });
    }
    const names = (facts && facts.agentNames) || {};
    const parts = [];
    for (const t of plan.targets) {
      const e = entries.find((w) => w && w.pattern_name === t.pattern);
      const n = e ? Math.floor(Number(e.occurrence_count) || 0) : 0;
      if (n < 1) continue;
      const day = dayOf(e.last_seen_at);
      parts.push(`${t.label(names)}, ${n} time${n === 1 ? '' : 's'}${day ? `, most recently ${day}` : ''}`);
    }
    if (!parts.length) return null;
    const shown = parts.length > 3 ? `${parts.slice(0, 3).join('; ')}; and ${parts.length - 3} more agents` : parts.join('; ');
    return `QuoxMind: ${plan.words} has failed before on ${shown}.`;
  } catch (err) {
    noteFailure('advisory lookup', err);
    return null;
  }
}

function failureCount() { return failures; }
function _setRecordForTests(fn) { record = typeof fn === 'function' ? fn : postWisdom; }
function _resetAdvisoryCache() { cache.clear(); }
function _noteFailure(what, err) { noteFailure(what, err); }

module.exports = { toOutcomes, observe, advisoryFor, postWisdom, failureCount, _setRecordForTests, _resetAdvisoryCache, _noteFailure };
