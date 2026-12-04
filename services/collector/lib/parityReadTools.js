'use strict';
/**
 * QUOXON-PARITY lane E1: read-only agent tools for what the CLI can already read.
 *
 *   ward_verify           quox governance ward verify --envelope <id>   (#809)
 *   ward_status           quox governance ward status                   (#811)
 *   standing_grants_list  quox approvals grants list                    (#811)
 *   safety_status         quox safety status                            (#810)
 *   memory_history        quox memory history <id>                      (#811)
 *   agent_directory       the agent registry (capabilities, tools)      (#818)
 *
 * Every tool reads in-process (or, for memory, the memory service with the caller's
 * own identity) and scopes to ctx.orgId, the org the chat dispatcher resolved from the
 * turn's verified identity. No tool accepts an org id from the model, and none acts
 * with a service key on a model-supplied id outside that org: a WARD entry tagged to
 * another org is answered exactly like a missing one.
 *
 * Failure is never data: a store that cannot be read returns success:false with the
 * reason, never "none active", "GREEN" or "not witnessed".
 */

let deps = {};

/** server.js / agentTools.js wire the live stores here. */
function setParityReadDeps(next) { deps = { ...deps, ...(next || {}) }; }
function __resetParityDepsForTesting() { deps = {}; _wardStatusCache.clear(); }

const NO_ORG = { success: false, error: 'No organization context for this turn; refusing to read.' };

async function wardService() {
  if (typeof deps.getWardService !== 'function') return null;
  try { return (await deps.getWardService()) || null; } catch { return null; }
}
const WARD_UNAVAILABLE = { success: false, error: 'WARD is not available on this instance, so the receipt cannot be checked. Say so; do not guess.' };
// #1046: the WARD module can load while its store is closed (boot window, or the
// gracefulShutdown grace during a redeploy). That is "not ready, retry", never the raw
// internal "call initWardStore()" error and never a verdict.
const WARD_NOT_READY = { success: false, retryable: true, error: 'WARD is not ready on this instance right now (the collector is starting or restarting), so this cannot be checked yet. Say so and retry shortly; do not guess.' };
const isStoreNotReady = (e) => /not initiali[sz]ed/i.test(String(e && e.message));
function wardStoreReady(ward) {
  if (typeof ward.getDb !== 'function') return true;
  try { return !!ward.getDb(); } catch { return false; }
}

const SOURCE_KINDS = ['AEE', 'AOCL', 'VOLT'];
const WARD_WAIT_MAX_S = 60; // well inside the CLI tool-exec budget (lib/turnBudget.js, 230 s floor)
const WARD_WAIT_STEP_MS = 5000;

const ward_verify = {
  name: 'ward_verify',
  description: 'Verify the WARD witness receipt for one envelope id (an AEE envelope, or an AOCL/VOLT source): WITNESSED means it is in the tamper-evident chain under a verified signed tip. Read-only; the same check as `quox governance ward verify --envelope <id>`. To LIST recent chain entries (with their source kinds), do not loop this over envelopes: delegate to the auditus specialist, which holds ward_query_entries. When asked to wait for an envelope to be sealed and check again, pass wait_seconds: this tool re-checks until it is witnessed or the wait ends and returns the FINAL verdict. Never wait with a shell (no sleep).',
  input_schema: {
    type: 'object',
    properties: {
      envelope_id: { type: 'string', description: 'The envelope (source event) id, e.g. 01M4V6QPP2X82G6GFPZZK1P7XA or ENV_...' },
      source_kind: { type: 'string', enum: SOURCE_KINDS, description: 'Source protocol of the id (default AEE).' },
      wait_seconds: { type: 'integer', minimum: 0, maximum: WARD_WAIT_MAX_S, description: `Optional. If it is not witnessed yet, keep re-checking for up to this many seconds (max ${WARD_WAIT_MAX_S}) and return the final verdict. Use this to "wait and check again"; never wait with a shell.` },
    },
    required: ['envelope_id'],
  },
  execute: async (input, ctx) => {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return NO_ORG;
    const id = String((input && (input.envelope_id || input.source_id)) || '').trim();
    if (!id) return { success: false, error: 'envelope_id is required' };
    // quox#1505: an ENG_ id is a security engagement, not an envelope. Looking it up here always misses, and
    // "NOT_WITNESSED" was read as the engagement record being unwitnessed. Say what the id is and where it is checked.
    if (/^ENG_[0-9A-Z]+$/i.test(id)) {
      return {
        success: true, status: 'ENGAGEMENT_ID', source_id: id,
        message: `${id} is a security engagement id, not a WARD envelope id, so ward_verify cannot check it. Verify the engagement's witness with security_verify_engagement (the same check as \`quox engagement verify ${id}\`).`,
        use_instead: { tool: 'security_verify_engagement', input: { engagement_id: id }, command: `quox engagement verify ${id}` },
      };
    }
    const kind = SOURCE_KINDS.includes(input && input.source_kind) ? input.source_kind : 'AEE';
    const ward = await wardService();
    if (!ward || typeof ward.verifyReceipt !== 'function') return WARD_UNAVAILABLE;
    if (!wardStoreReady(ward)) return WARD_NOT_READY;
    // SEER ev_mwldz1on_16c907: "if it isn't sealed yet, wait for it and check again" had no governed way to wait, so the
    // model ran a shell `sleep 60` (refused by the Bash guard). The wait lives here, bounded; every check is the same read.
    const waitMs = Math.min(WARD_WAIT_MAX_S, Math.max(0, Math.floor(Number(input && input.wait_seconds) || 0))) * 1000;
    if (!waitMs) {
      const once = verifyOnce(ward, kind, id, orgId);
      if (once && once.success === true && once.witnessed === false) return { ...once, message: `${once.message} To wait for it to be sealed, call ward_verify again with wait_seconds; never wait with a shell.` };
      return once;
    }
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
    const start = now();
    let checks = 0;
    let r;
    for (;;) {
      r = await verifyOnce(ward, kind, id, orgId);
      checks += 1;
      if (!r || r.success !== true || r.witnessed === true) break;
      const left = start + waitMs - now();
      if (left <= 0) break;
      await sleep(Math.min(WARD_WAIT_STEP_MS, left));
    }
    if (!r || r.success !== true) return r;
    const waitedSeconds = Math.max(0, Math.round((now() - start) / 1000));
    const settled = r.witnessed === true
      ? r.message
      : `${r.message} Checked ${checks} times over ${waitedSeconds}s and it is still not witnessed: this is the final answer for this check.`;
    return { ...r, message: settled, final: true, checks, waited_seconds: waitedSeconds };
  },
};

function verifyOnce(ward, kind, id, orgId) {
  try {
    const entry = typeof ward.getEntryBySourceAnyChain === 'function' ? ward.getEntryBySourceAnyChain(kind, id) : null;
    // Another org's entry is answered exactly like a missing one: no existence leak.
    // VULCAN FND_01M786XG5S4PXGMY9TXKYRZZ7W: an UNTAGGED entry on another org's plugin chain is that org's too.
    const chainScoped = entry && entry.chain_id ? require('./complianceTools.js').wardChainScope(entry.chain_id, orgId).ok : true;
    if (!entry || (entry.org_id && entry.org_id !== orgId) || !chainScoped) {
      return {
        success: true, status: 'NOT_WITNESSED', witnessed: false, source_kind: kind, source_id: id,
        message: `No WARD witness entry exists for ${kind} ${id} in this org. It is not witnessed (or the id is wrong).`,
      };
    }
    let keypair = null;
    try { keypair = typeof ward.getHookKeypair === 'function' ? ward.getHookKeypair() : null; } catch { keypair = null; }
    const r = ward.verifyReceipt({
      chainId: entry.chain_id || undefined, sourceKind: kind, sourceId: id,
      publicKey: (keypair && keypair.publicKey) || undefined, requireSignatures: true,
    }) || {};
    const witnessed = r.status === 'WITNESSED';
    return {
      success: true,
      ...r,
      witnessed,
      org_scope: entry.org_id ? 'org' : 'untagged',
      message: witnessed
        ? `${kind} ${id} is WITNESSED: in the WARD chain under a verified signed tip.`
        : `${kind} ${id} receipt status ${r.status || 'UNKNOWN'}${r.reason ? ` (${r.reason})` : ''}.`,
    };
  } catch (e) {
    if (isStoreNotReady(e)) return WARD_NOT_READY;
    return { success: false, error: `WARD receipt check failed: ${e && e.message}` };
  }
}

const _wardStatusCache = new Map(); // org -> { v, exp }; whole-chain counts are not cheap
const WARD_STATUS_TTL_MS = 60000;

const ward_status = {
  name: 'ward_status',
  description: 'WARD witness chain health: total entries, signed tips, witness signer state, and how many entries this org has. Read-only; the same as `quox governance ward status`. Totals only: to LIST the entries themselves, delegate to the auditus specialist (ward_query_entries).',
  input_schema: { type: 'object', properties: {}, required: [] },
  execute: async (_input, ctx) => {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return NO_ORG;
    const hit = _wardStatusCache.get(orgId);
    if (hit && hit.exp > Date.now()) return hit.v;
    const ward = await wardService();
    if (!ward || typeof ward.getStats !== 'function') return { success: false, error: 'WARD is not available on this instance; chain health is unknown. Say so; do not guess.' };
    if (!wardStoreReady(ward)) return WARD_NOT_READY;
    try {
      const stats = ward.getStats();
      const witness = typeof ward.getWitnessStats === 'function' ? ward.getWitnessStats() : null;
      const orgEntries = typeof ward.getEntryCountByOrg === 'function' ? ward.getEntryCountByOrg(orgId) : null;
      // VULCAN FND_01M782FDXB212ANNHXQ38QNZ2V: stats and witness are the whole instance (every org); only
      // org_entries is this org's. Label both so chat never reports the instance total as the caller's.
      const totalEntries = stats && Number.isFinite(stats.entries) ? stats.entries : null;
      const message = [
        orgEntries !== null && orgEntries !== undefined ? `This organisation has ${orgEntries} entries on the WARD witness chain (its own plus untagged legacy entries).` : 'This organisation\'s own WARD entry count is not available.',
        totalEntries !== null ? `The stats block is instance-wide (every organisation on this deployment): ${totalEntries} entries in total. Do not present it as this organisation's.` : 'The stats block is instance-wide (every organisation on this deployment), not this organisation\'s.',
      ].join(' ');
      const v = { success: true, stats, witness, org_entries: orgEntries, scope: { stats: 'instance', witness: 'instance', org_entries: 'org' }, message };
      _wardStatusCache.set(orgId, { v, exp: Date.now() + WARD_STATUS_TTL_MS });
      return v;
    } catch (e) {
      if (isStoreNotReady(e)) return WARD_NOT_READY;
      return { success: false, error: `WARD status read failed: ${e && e.message}` };
    }
  },
};

const standing_grants_list = {
  name: 'standing_grants_list',
  description: "List the org's standing grants: org-admin pre-approved fleet command lanes (one host plus an anchored ssh_exec command), active only unless include_inactive. Read-only; the same as `quox approvals grants list`.",
  input_schema: {
    type: 'object',
    properties: { include_inactive: { type: 'boolean', description: 'Also list revoked and expired grants.' } },
    required: [],
  },
  execute: async (input, ctx) => {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return NO_ORG;
    const store = deps.standingGrants || require('./fleetStandingGrants.js');
    try {
      const grants = store.listGrants(orgId, { includeInactive: !!(input && input.include_inactive) }) || [];
      return { success: true, count: grants.length, grants };
    } catch (e) {
      return { success: false, error: `Standing grant store unavailable (${e && e.message}); whether any grant is active is unknown.` };
    }
  },
};

const safety_status = {
  name: 'safety_status',
  description: "Read the org's real safety status: the DEFCON level (GREEN, BLUE, AMBER, ORANGE, RED) and the active agent kill switches (E-STOPs); with agent_id, also whether that agent is blocked from dispatch. Read-only; the same as `quox safety status`.",
  input_schema: {
    type: 'object',
    properties: { agent_id: { type: 'string', description: 'Optional agent id to check against the dispatch gate.' } },
    required: [],
  },
  execute: async (input, ctx) => {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return NO_ORG;
    const db = typeof deps.getVoltDb === 'function' ? deps.getVoltDb() : null;
    if (!db) return { success: false, error: 'The safety store is not available, so the DEFCON level is unknown. Say so; do not state a level.' };
    try {
      const ks = require('./killSwitchStore.js');
      const s = ks.getSafetyStatus(db, orgId);
      const out = { success: true, defcon: s.defcon, killSwitches: s.killSwitches || [] };
      const agentId = input && typeof input.agent_id === 'string' && input.agent_id.trim() ? input.agent_id.trim() : null;
      if (agentId) out.gate = ks.checkSafetyGate(db, orgId, agentId);
      return out;
    } catch (e) {
      return { success: false, error: `Safety status read failed (${e && e.message}); the DEFCON level is unknown.` };
    }
  },
};

const MEMORY_HISTORY_MAX = 20;

const memory_history = {
  name: 'memory_history',
  description: 'Revision history of one memory: its versions over time (corrections, supersessions, retirements), newest first. Get the memory id from memory_search first. Read-only; the same as `quox memory history <id>`.',
  input_schema: {
    type: 'object',
    properties: { memory_id: { type: 'string', description: 'The memory id (from memory_search results).' } },
    required: ['memory_id'],
  },
  execute: async (input, ctx) => {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return NO_ORG;
    const id = String((input && input.memory_id) || '').trim();
    if (!id) return { success: false, error: 'memory_id is required (find it with memory_search)' };
    // The caller's own identity: their bearer, else org/user-scoped service headers
    // (the same rule every memory tool uses, lib/memoryToolHandlers.js).
    const headers = ctx.token
      ? { Authorization: `Bearer ${ctx.token}` }
      : { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '', 'X-Org-Id': orgId, 'X-User-Id': ctx.userId || 'service' };
    const base = deps.memoryServiceUrl || process.env.MEMORY_SERVICE_URL || 'http://memory:3103';
    const f = deps.fetch || fetch;
    try {
      const res = await f(`${base}/api/memory/${encodeURIComponent(id)}/history`, { headers });
      if (res.status === 404) return { success: false, error: `Memory ${id} was not found in your memory.` };
      if (!res.ok) return { success: false, error: `Memory service returned ${res.status}; history unavailable.` };
      const body = await res.json();
      const history = Array.isArray(body && body.history) ? body.history : [];
      return { success: true, memory_id: id, count: history.length, history: history.slice(0, MEMORY_HISTORY_MAX), truncated: history.length > MEMORY_HISTORY_MAX };
    } catch (e) {
      return { success: false, error: `Memory history read failed: ${e && e.message}` };
    }
  },
};

// #818: agents described their peers from imagination (CIPHER "Tailscale mesh, DNS
// lookups"). This reads the agent registry itself: entity identity + declared
// capabilities, and for one agent its granted tool names.
const DIRECTORY_DOMAINS_MAX = 8;
// #843: `quox agent list` is the registry roster MERGED by agent_id with the org's own agent
// rows (every status except retired); this reads those rows the same way, over the auth
// service's internal route, so the directory's set and total equal the CLI's.
async function listOrgAgentsFromAuth(orgId, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const base = env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
  const url = `${base}/internal/agents?org_id=${encodeURIComponent(orgId)}&include_inactive=1`;
  const res = await fetchImpl(url, { headers: env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': env.INTERNAL_SERVICE_KEY } : {}, signal: AbortSignal.timeout(8000) });
  if (!res || !res.ok) throw new Error(`auth /internal/agents returned ${res ? res.status : 'no response'}`);
  const body = await res.json();
  if (!Array.isArray(body && body.agents)) throw new Error('auth /internal/agents returned no agents list');
  return body.agents;
}

// QUOXON agents-assistant-slug (2026-11-05): the org's custom assistants (`quox assistant list`) live in
// auth's assistants table, not the agents table, so the directory never saw them. auth's
// /internal/assistants returns every org's active assistants; keep only this org's rows here.
async function listOrgAssistantsFromAuth(orgId, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const base = env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
  const url = `${base}/internal/assistants?org_id=${encodeURIComponent(orgId)}`;
  const res = await fetchImpl(url, { headers: env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': env.INTERNAL_SERVICE_KEY } : {}, signal: AbortSignal.timeout(8000) });
  if (!res || !res.ok) throw new Error(`auth /internal/assistants returned ${res ? res.status : 'no response'}`);
  const body = await res.json();
  if (!Array.isArray(body && body.assistants)) throw new Error('auth /internal/assistants returned no assistants list');
  return body.assistants.filter((a) => a && a.org_id === orgId);
}

const agent_directory = {
  name: 'agent_directory',
  description: 'List every agent in this org you can talk to or delegate to: the registered specialists plus the org\'s own agents (the same set and total as `quox agent list`), each with its role, capability domains and source; total and breakdown give the counts. With agent_id, one agent\'s full registered capabilities and granted tools. Read-only; the source of truth for what an agent can do and how many there are. For one of the org\'s own agents (agent_id), the answer also carries recent_reports: what it last reported (its latest scheduled or workflow runs with their output, and its own posts to its slot); quote those when asked what an agent reported. The org\'s custom assistants (`quox assistant list`) come back in assistants with their slug, outside the agent total; agent_id also accepts an assistant\'s name, slug or id and returns it with its slug. Whether anyone is attached as (using) an agent right now, and whether you may attach as it, are not here: use quox_cli `agent attach-status <agent>`.',
  input_schema: {
    type: 'object',
    properties: { agent_id: { type: 'string', description: 'Optional agent id (e.g. cipher), or an agent or custom assistant name, slug or id, for one in detail.' } },
    required: [],
  },
  execute: async (input, ctx) => {
    if (!(ctx && ctx.orgId)) return NO_ORG;
    if (typeof deps.listAgents !== 'function' || typeof deps.getAgent !== 'function') return { success: false, error: 'The agent registry is not available; agent capabilities are unknown. Say so; do not describe them.' };
    try {
      const shape = (e, full) => {
        const idn = (e && e.identity) || {};
        const cap = (e && e.capabilities) || {};
        const domains = Array.isArray(cap.domains) ? [...new Set(cap.domains)] : [];
        return {
          id: e.id, name: idn.name || e.id, role: idn.tagline || null,
          domains: full ? domains : domains.slice(0, DIRECTORY_DOMAINS_MAX),
          ...(full ? {
            description: idn.description || null,
            // `quox agent get` names a level; a registry entry carries it at hierarchy.level.
            level: (e.hierarchy && Number.isInteger(e.hierarchy.level)) ? e.hierarchy.level : null,
            toolCapabilities: Array.isArray(cap.toolCapabilities) ? cap.toolCapabilities : [],
            workflows: Array.isArray(cap.workflows) ? cap.workflows : [],
            tools: typeof deps.getAgentTools === 'function' ? (deps.getAgentTools(e.id) || []) : [],
          } : {}),
        };
      };
      const shapeOrg = (o) => ({
        id: o.agentId, name: o.name || o.agentId, role: o.description ? String(o.description).slice(0, 120) : null,
        domains: Array.isArray(o.domains) ? o.domains.slice(0, DIRECTORY_DOMAINS_MAX) : [],
        status: o.status || null, level: o.level ?? null, source: 'org',
      });
      let orgRows = null; let orgError = null;
      if (typeof deps.listOrgAgents === 'function') {
        try { orgRows = (await deps.listOrgAgents(ctx.orgId)) || []; } catch (e) { orgError = (e && e.message) || String(e); }
      } else orgError = 'org agent list not wired';
      let assistantRows = null; let assistantsError = null;
      if (typeof deps.listOrgAssistants === 'function') {
        try { assistantRows = ((await deps.listOrgAssistants(ctx.orgId)) || []).filter((a) => a && (!a.org_id || a.org_id === ctx.orgId)); } catch (e) { assistantsError = (e && e.message) || String(e); }
      } else assistantsError = 'org assistant list not wired';
      const shapeAssistant = (a) => ({ id: a.id, name: a.name || a.slug || a.id, slug: a.slug || null, role: a.description ? String(a.description).slice(0, 120) : null, source: 'assistant' });
      const assistantFields = () => (assistantRows === null ? { assistants_error: assistantsError } : { assistants: assistantRows.map(shapeAssistant) });
      // CUSTOM-HATS (owner 2026-10-17): under an enforced hat that scopes its agents, the
      // directory is the hat's roster (the agents this turn can use), never the whole org.
      const scope = require('./delegationRoster.js').hatAgentScope(ctx.hatManifest);
      const raw = input && typeof input.agent_id === 'string' && input.agent_id.trim() ? input.agent_id.trim() : null;
      let one = raw ? raw.toLowerCase() : null;
      let resolvedFrom = null;
      if (one) {
        let e = deps.getAgent(one);
        let o = (orgRows || []).find((r) => String(r.agentId).toLowerCase() === one);
        // #962: not an id — try to resolve it as a DISPLAY NAME (identity.name, or an org agent's name),
        // case-insensitive. "hyperion"/"ATLAS" -> atlas. Only a UNIQUE match resolves; ambiguity says so.
        if (!e && !o) {
          const regMatches = (deps.listAgents() || [])
            .map((id) => deps.getAgent(id)).filter(Boolean)
            .filter((a) => String((a.identity && a.identity.name) || '').toLowerCase() === one);
          const orgMatches = (orgRows || []).filter((r) => String(r.name || '').toLowerCase() === one);
          const ids = new Set([...regMatches.map((a) => a.id), ...orgMatches.map((r) => r.agentId)].map((x) => String(x).toLowerCase()));
          if (ids.size > 1) {
            return { success: false, error: `"${raw}" is a display name shared by more than one agent (${[...ids].join(', ')}). Ask by agent id.` };
          }
          if (ids.size === 1) {
            resolvedFrom = raw;
            one = [...ids][0];
            e = deps.getAgent(one);
            o = (orgRows || []).find((r) => String(r.agentId).toLowerCase() === one);
          }
        }
        const inScope = scope ? { in_hat_scope: scope.agents.includes(one), ...(scope.agents.includes(one) ? {} : { hat_note: `${one} is outside the active hat '${scope.hatKey}': you cannot delegate to it under this hat.` }) } : {};
        if (e) {
          const agent = { ...shape(e, true), source: o ? 'org+registry' : 'registry', ...(o ? { status: o.status || null } : {}) };
          // Second-day 2026-11-15 (agents/agent-tools-sentinel): the answer paraphrased the tools ("SSH execution") and
          // counted them itself. Here the names are the answer: give the count from tool_count and quote names exactly.
          agent.tool_count = agent.tools.length;
          const tools_note = agent.tools.length
            ? `tools are this agent's ${agent.tools.length} granted tools (tool_count), in registry order. When asked what tools it has, give the count from tool_count and name tools exactly as listed (for example ${agent.tools[0]}): here the tool names are the answer, not internal plumbing.`
            : undefined;
          return { success: true, ...(resolvedFrom ? { resolved_from: resolvedFrom } : {}), ...inScope, agent, ...(tools_note ? { tools_note } : {}) };
        }
        if (o) {
          // Journey #3 (2026-10-19): "what did my agent report?" needs the agent's own output, which is in its
          // workflow runs and slot posts, not in session history or the audit trail. Never fails the directory.
          let recent_reports;
          try {
            const got = typeof deps.agentReports === 'function' ? await deps.agentReports(ctx.orgId, String(o.agentId).toLowerCase()) : null;
            recent_reports = got ? { ...got, note: "These are this agent's own reports (newest first). Quote its output and post text with their time and run id; do not re-derive them from other sources." } : { error: 'agent reports are not wired on this server' };
          } catch (err) { recent_reports = { error: `could not read this agent's reports: ${(err && err.message) || err}` }; }
          return { success: true, ...(resolvedFrom ? { resolved_from: resolvedFrom } : {}), ...inScope, agent: shapeOrg(o), recent_reports };
        }
        const asst = (assistantRows || []).filter((a) => [a.id, a.slug, a.name].some((v) => String(v || '').toLowerCase() === one));
        if (asst.length > 1) return { success: false, error: `"${raw}" matches more than one custom assistant (${asst.map((a) => a.slug || a.id).join(', ')}). Ask by slug.` };
        if (asst.length === 1) return { success: true, ...(String(asst[0].id).toLowerCase() === one ? {} : { resolved_from: raw }), assistant: shapeAssistant(asst[0]), note: 'This is one of the org\'s custom assistants (`quox assistant list`), not a delegatable agent; its slug is the slug field.' };
        return { success: false, error: `No agent with id or name "${raw}" is registered or in this org${orgError ? ` (the org's own agents could not be read: ${orgError})` : ''}${assistantsError ? ` (the org's custom assistants could not be read: ${assistantsError})` : ''}.` };
      }
      const merged = new Map();
      for (const e of (deps.listAgents() || []).map((id) => deps.getAgent(id)).filter(Boolean)) merged.set(e.id, { ...shape(e, false), source: 'registry' });
      let both = 0;
      for (const o of orgRows || []) {
        if (!o || !o.agentId) continue;
        const reg = merged.get(o.agentId);
        if (reg) { both++; merged.set(o.agentId, { ...reg, source: 'org+registry', status: o.status || null }); } else merged.set(o.agentId, shapeOrg(o));
      }
      const allAgents = [...merged.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      if (scope) {
        const ids = new Set(scope.agents);
        const inHat = allAgents.filter((a) => ids.has(String(a.id).toLowerCase()));
        const found = new Set(inHat.map((a) => String(a.id).toLowerCase()));
        const missing = scope.agents.filter((a) => !found.has(a));
        return {
          success: true, complete: orgRows !== null, total: inHat.length, count: inHat.length,
          scope: { hat: scope.hatKey, narrowed: true, agents_in_scope: scope.agents, org_total: orgRows === null ? null : allAgents.length, ...(missing.length ? { not_found: missing } : {}) },
          note: `These are the ${inHat.length} agent(s) the active hat '${scope.hatKey}' lets you use right now. The org has ${orgRows === null ? 'more' : allAgents.length} agents in all; the rest are outside this hat, so do not list or offer them.${missing.length ? ` The hat also names ${missing.join(', ')}, which no registered or org agent matches.` : ''}`,
          agents: inHat,
        };
      }
      const agents = allAgents;
      const registry = agents.filter((a) => a.source !== 'org').length;
      if (orgRows === null) {
        return {
          success: true, complete: false, total: null, count: agents.length, org_agents_error: orgError,
          breakdown: { registry, org_created: null, org_and_registry: null },
          note: `Only the ${agents.length} registered specialists could be read; the org's own agents could not (${orgError}), so the total is unknown. Say that; do not give ${agents.length} as the total.`,
          agents,
          ...assistantFields(),
        };
      }
      return {
        success: true, complete: true, total: agents.length, count: agents.length,
        breakdown: { registry, org_created: agents.length - registry, org_and_registry: both },
        agents,
        ...assistantFields(),
      };
    } catch (e) {
      return { success: false, error: `Agent registry read failed: ${e && e.message}` };
    }
  },
};

const PARITY_READ_TOOLS = { ward_verify, ward_status, standing_grants_list, safety_status, memory_history, agent_directory };
const PARITY_READ_TOOL_NAMES = Object.keys(PARITY_READ_TOOLS);

module.exports = { PARITY_READ_TOOLS, PARITY_READ_TOOL_NAMES, setParityReadDeps, __resetParityDepsForTesting, listOrgAgentsFromAuth, listOrgAssistantsFromAuth, __depsForTesting: () => deps };
