'use strict';

/**
 * QUOXON-LATENCY + parity: the per-turn tool offer for the Claude subscription CLI path.
 *
 * That path lists its tools in the system prompt and calls them through
 * `quox tool exec`. It used to list EVERY eligible tool with its description
 * (167 or 247 of 247, ~50k chars, ~63k-char prompts) while the API paths offered the
 * D3 selection (5-16). That was a parity gap and the largest prompt on any path.
 *
 * Now: the SAME selection the API paths offer (selectTurnTools, same cap), listed in
 * full, plus a compact index (name + argument names, no descriptions) of the remaining
 * eligible tools. The index is this path's more_tools: an API offer can widen to any
 * eligible tool, and so can this one, so reach and the write rule are unchanged.
 */

const {
  selectTurnTools, selectCatalogueTools, capForProvider,
  utteranceLeadLeaf,
} = require('./turnToolSelection.js');
const { OPERATOR_ONLY_PROMETHEUS_TOOLS } = require('./operatorOnlyTools.js');

// An argument with a fixed set of values carries them: the API paths send the enum in the
// schema, this path only had the name, so the model guessed (quoxlens_read action "list").
const ENUM_SHOWN = 12;
function argNames(t) {
  const schema = (t && (t.input_schema || t.inputSchema || t.parameters)) || {};
  const req = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(schema.properties || {}).map(([k, p]) => {
    const notes = [];
    if (req.has(k)) notes.push('required');
    const values = p && Array.isArray(p.enum) ? p.enum : null;
    if (values && values.length) {
      const shown = values.slice(0, ENUM_SHOWN).join('|');
      notes.push(`one of: ${shown}${values.length > ENUM_SHOWN ? ` +${values.length - ENUM_SHOWN} more` : ''}`);
    }
    // PRAXIS 2026-11-23: an object argument carries its field names (required starred). Names only, the model sent
    // proposals_draft's stream as a string and every retry was refused; the API paths send the nested schema.
    const fields = p && p.type === 'object' && p.properties && typeof p.properties === 'object' ? Object.keys(p.properties) : [];
    if (fields.length) {
      const freq = new Set(Array.isArray(p.required) ? p.required : []);
      notes.push(`object: ${fields.slice(0, ENUM_SHOWN).map((f) => (freq.has(f) ? `${f}*` : f)).join(', ')}${fields.length > ENUM_SHOWN ? ` +${fields.length - ENUM_SHOWN} more` : ''}`);
    }
    return notes.length ? `${k} (${notes.join(', ')})` : k;
  });
}

/** Section headers for the cli-tools prompt: state the one invocation form for EVERY listed name, so none reads as a native tool. */
const CLI_CATALOGUE_HEADER = "Available tools (each name below is run only as: quox tool exec <name> --args '<json>'; these names are not native tools, so never call one directly):";
const CLI_INDEX_HEADER = "Other tools you can call the same way (run as: quox tool exec <name> --args '<json>'; not native tools; name and argument names only; the tools above fit this request best):";

/** The index lines: `- name | args: a (required), b` (never a description). */
function renderToolIndex(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((t) => t && t.name)
    .map((t) => { const a = argNames(t); return `- ${t.name}${a.length ? ` | args: ${a.join(', ')}` : ''}`; })
    .join('\n');
}

/** The offered catalogue lines: `- name | args: ... | description`, or `- name: description`. */
function renderToolCatalogue(tools) {
  return (Array.isArray(tools) ? tools : [])
    .filter((t) => t && t.name)
    .map((t) => { const a = argNames(t); return `- ${t.name}${a.length ? ` | args: ${a.join(', ')} |` : ':'} ${t.description || '(no description)'}`; })
    .join('\n');
}

// QORTEX (chatgen10-research-domains-list): a read leaf the utterance ranker leads with makes quox_cli reachable through
// the turn INDEX on this hop (never the up-front offer), so the lookup's run_with can run. A governed withhold or plan
// mode still holds, and an agent without quox_cli in its pool gains nothing.
function readLeadIndexTool({ pool, message, plan, governedWithheld, listed }) {
  if (plan || listed.has('quox_cli') || governedWithheld.has('quox_cli')) return null;
  const t = pool.find((x) => x && x.name === 'quox_cli');
  if (!t || !utteranceLeadLeaf(message)) return null;
  return t;
}

/**
 * -> { offered, index, poolSize, writeIntent }
 * offered: the D3 selection (what every API path offers this turn).
 * index: every other eligible tool (same eligibility rule as the API offer's more_tools).
 */
function buildCliToolOffer({ provider = 'anthropic', pool, message = '', history = [], agent = '', trace, turnId, log = console, slotNames = [], terminal = false, plan = false, agentScope = null, unlicensedAgents = null, fetchAllowlisted = null, instanceAdmin = false, instanceOperator = false } = {}) {
  const list = Array.isArray(pool) ? pool : [];
  const sel = selectTurnTools({ pool: list, message, history, agent, cap: capForProvider(provider), slotNames, terminal, plan, agentScope, unlicensedAgents, fetchAllowlisted, instanceAdmin, instanceOperator });
  const cat = selectCatalogueTools({ pool: list, message, agent, slotNames, terminal, plan, fetchAllowlisted, instanceOperator });
  const offeredNames = new Set(sel.offered.map((t) => t.name));
  const index = cat.offered.filter((t) => !offeredNames.has(t.name));
  const lead = readLeadIndexTool({ pool: list, message, plan, governedWithheld: new Set(sel.governedWithheld || []), listed: new Set([...offeredNames, ...index.map((t) => t.name)]) });
  if (lead) index.push(lead);
  if (typeof trace === 'function') {
    try { trace({ protocol: 'volt', label: `tools offered: ${sel.offered.length} of ${sel.poolSize}`, ref: null, detail: sel.offered.map((t) => t.name).join(', ') }); } catch { /* telemetry only */ }
  }
  log.log?.(`[ToolOffer] turn=${turnId || '-'} agent=${agent} provider=${provider} path=cli offered=${sel.offered.length}/${sel.poolSize} index=${index.length} write_intent=${sel.writeIntent} tools=${sel.offered.map((t) => t.name).join(',')}`);
  return { offered: sel.offered, index, routeSteer: sel.routeSteer || '', poolSize: sel.poolSize, writeIntent: sel.writeIntent, delegationHints: sel.delegationHints || [] };
}

/**
 * Turn-gate recovery (2026-10-19): the non-stream CLI hop (/chat/claude: delegate hops, `quox -p`) lists the enforced
 * hat's PRESENTATION and ran no per-turn selection, so "Add an action item ..." never listed action_add and the turn
 * gate refused it although the hat authorized it. Here: the same D3 selection the other paths offer, over the
 * hat-AUTHORIZED pool, contributes the picks the presentation lacks as index lines; the rest of the authorized pool
 * stays reachable through more_tools (widen), under the selector's eligibility rule.
 * -> { presented, index: tool[], widen: { pool, message, agent, slotNames, terminal, plan } | null, routeSteer: string }
 */
// Ambient unlicensed agents for one synchronous reach build (withUnlicensedAgents); an explicit param still wins.
// VULCAN 2026-11-23: safe only while buildPresentedCliReach stays synchronous; if it ever awaits, pass the set explicitly.
// quox#2174: the optional third arg scopes the hop's instance-operator answer the same way ({ instanceOperator }), so the
// hop call site keeps its single reach call; only true offers the operator-only Prometheus tools.
let _ambientUnlicensed = null;
let _ambientInstanceOperator = false;
function withUnlicensedAgents(set, fn, { instanceOperator } = {}) {
  const prev = _ambientUnlicensed;
  const prevOp = _ambientInstanceOperator;
  _ambientUnlicensed = set || null;
  _ambientInstanceOperator = instanceOperator === true;
  try {
    try { return fn(); } finally { _ambientUnlicensed = prev; }
  } finally { _ambientInstanceOperator = prevOp; }
}
function buildPresentedCliReach({ presented = [], authorizedPool = [], message = '', agent = '', provider = 'anthropic', slotNames = [], terminal = false, plan = false, fetchAllowlisted = null, fetchProbeMessage = null, instanceAdmin = false, instanceOperator = _ambientInstanceOperator, unlicensedAgents = _ambientUnlicensed } = {}) {
  const pool = (Array.isArray(authorizedPool) ? authorizedPool : []).filter((t) => t && t.name);
  const shown = (Array.isArray(presented) ? presented : []).filter((t) => t && t.name);
  if (!pool.length) return { presented: shown, index: [], widen: null, routeSteer: '' };
  const sel = selectTurnTools({ pool, message, agent, cap: capForProvider(provider), slotNames, terminal, plan, fetchAllowlisted, fetchProbeMessage, instanceAdmin, instanceOperator, unlicensedAgents });
  // Proof run_mvriye2q (2026-10-28): a governed withhold (a route's wrongStore / raw for this ask) also leaves the
  // hat presentation this hop lists, or a presented sibling (quoxbrain_search on a cert read) stays listed and runnable.
  const governedWithheld = new Set(sel.governedWithheld || []);
  // A caller-dependent hint on a selected tool (turnToolSelection nonAdminHints) also rides its presented copy.
  const hinted = new Map(sel.offered.filter((t) => t.adminHint).map((t) => [t.name, t]));
  // quox#2174: the instance Prometheus tools leave the hat presentation too unless the caller is the operator org.
  const promWithheld = instanceOperator !== true;
  const listed = shown.filter((t) => !governedWithheld.has(t.name) && !(promWithheld && OPERATOR_ONLY_PROMETHEUS_TOOLS.has(t.name))).map((t) => (hinted.has(t.name) ? { ...t, description: hinted.get(t.name).description, adminHint: hinted.get(t.name).adminHint } : t));
  const have = new Set(listed.map((t) => t.name));
  const index = sel.offered.filter((t) => !have.has(t.name) && !governedWithheld.has(t.name));
  const lead = readLeadIndexTool({ pool, message, plan, governedWithheld, listed: new Set([...have, ...index.map((t) => t.name)]) });
  if (lead) index.push(lead);
  return {
    presented: listed,
    index,
    widen: { pool, message, agent, slotNames, terminal, plan, fetchAllowlisted, fetchProbeMessage, instanceAdmin: instanceAdmin === true, instanceOperator: instanceOperator === true },
    // QINTEL 1b: the route steer rides this hop too (it was built here and dropped, so no route steer reached /chat/claude).
    routeSteer: sel.routeSteer || '',
  };
}

/**
 * The hop's authorized candidate pool, by the stream path's rule (lib/streamToolSet.js offerBounded):
 * no hat or a preview hat = the grant; an enforced 'members' hat = its presentation only; an enforced hat =
 * presentation first, then the grant tools its authz set names (fail-closed manifests have an empty one).
 */
function authorizedHopPool({ grant = [], presented = [], hat = null } = {}) {
  const g = (Array.isArray(grant) ? grant : []).filter((t) => t && t.name);
  const p = (Array.isArray(presented) ? presented : []).filter((t) => t && t.name);
  if (!hat || hat.enforced !== true) return g;
  if (hat.offerMembersOnly) return p;
  if (!(hat.authzToolNames instanceof Set)) return p;
  const shown = new Set(p.map((t) => t.name));
  return [...p, ...g.filter((t) => !shown.has(t.name) && hat.authzToolNames.has(t.name))];
}

/** The route steer as its own line at the end of a system prompt ('' leaves the prompt untouched). */
function appendRouteSteer(prompt, routeSteer) {
  return routeSteer ? `${prompt}\n\n${routeSteer}` : prompt;
}

module.exports = { appendRouteSteer, buildCliToolOffer, buildPresentedCliReach, withUnlicensedAgents, authorizedHopPool, renderToolIndex, renderToolCatalogue, argNames, CLI_CATALOGUE_HEADER, CLI_INDEX_HEADER };
