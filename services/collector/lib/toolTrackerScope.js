'use strict';
/**
 * quox#1547: agent scope for the per-session tool tracker (server.js trackToolExecution and friends).
 *
 * A delegated hop runs under the PARENT's session id, so one tracker entry holds the parent's calls and every
 * specialist's. The Claude CLI path read and cleared the whole entry, so a specialist reported the parent's calls as its
 * own (the replay of ev_mw3ouqkm_f52be5 showed a refused delegation as "delegate_to_agent ok"). Each tracked item is
 * tagged with the agent that made it (parallel `<field>Agents` arrays), and a read or clear that names an agent sees
 * only that agent's items. A read or clear with no agent is unchanged.
 */

const FIELDS = ['tools', 'outcomes', 'quoxEvents'];

/** The agent id the gateway resolves to (display alias applied), lowercased. '' when none. */
function scopeKey(agentId) {
  if (agentId === undefined || agentId === null || agentId === '') return '';
  let id = String(agentId);
  try { id = require('./agentTools.js').aliasAgentId(id) || id; } catch { /* alias map unavailable: the raw id */ }
  return String(id).toLowerCase();
}

function sizes(entry) {
  const out = {};
  for (const f of FIELDS) out[f] = Array.isArray(entry && entry[f]) ? entry[f].length : 0;
  return out;
}

/** Tag the items one tracked call appended (entry sizes taken just before it) with the calling agent. */
function tagTracked(entry, agentId, before) {
  if (!entry) return;
  const k = scopeKey(agentId);
  for (const f of FIELDS) {
    const arr = Array.isArray(entry[f]) ? entry[f] : [];
    const tags = Array.isArray(entry[`${f}Agents`]) ? entry[`${f}Agents`] : (entry[`${f}Agents`] = []);
    const from = before && typeof before[f] === 'number' ? before[f] : tags.length;
    while (tags.length < from) tags.push('');
    tags.length = from;
    for (let i = from; i < arr.length; i++) tags.push(k);
  }
}

/** entry[field], or only the named agent's items when agentId is given. */
function scoped(entry, field, agentId) {
  const arr = entry && Array.isArray(entry[field]) ? entry[field] : [];
  if (agentId === undefined || agentId === null) return arr;
  const k = scopeKey(agentId);
  const tags = (entry && entry[`${field}Agents`]) || [];
  return arr.filter((_, i) => (tags[i] || '') === k);
}

/** Remove the named agent's items. Returns true when the entry holds nothing any more. */
function clearScoped(entry, agentId) {
  if (!entry) return true;
  const k = scopeKey(agentId);
  let left = 0;
  for (const f of FIELDS) {
    const arr = Array.isArray(entry[f]) ? entry[f] : [];
    const tags = (entry[`${f}Agents`]) || [];
    const keep = []; const keepTags = [];
    arr.forEach((v, i) => { const t = tags[i] || ''; if (t !== k) { keep.push(v); keepTags.push(t); } });
    entry[f] = keep; entry[`${f}Agents`] = keepTags;
    left += keep.length;
  }
  return left === 0;
}

module.exports = { scopeKey, sizes, tagTracked, scoped, clearScoped };
