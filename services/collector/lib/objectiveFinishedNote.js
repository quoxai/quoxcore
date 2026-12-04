'use strict';
/**
 * OBJECTIVES-CHAT: a chat-created objective stamps metadata.chat.conversation_id (agentTools orchestrate_objective).
 * On the NEXT turn of that conversation this builds a short authoritative note naming every such objective that
 * finished since the previous reply, so the answer can say so unprompted. "Since the previous reply" (the same
 * clock outOfBandApprovals uses) makes it idempotent without a marker: a finish is mentioned on exactly the first
 * turn after it. Org-scoped list, read as the caller; a failed read is returned as an error (the caller logs it),
 * never as "nothing finished".
 */

const FINISHED = new Set(['completed', 'completed_with_errors', 'failed', 'cancelled', 'aborted']);
const tasksUrl = () => `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`;

/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC) or ISO -> epoch ms, NaN when absent/unparseable. */
function toMs(v) {
  if (!v || typeof v !== 'string') return NaN;
  return Date.parse(/Z|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(' ', 'T')}Z`);
}

function defaultFetchObjectives({ orgId, userId }) {
  return async () => {
    const res = await fetch(`${tasksUrl()}/api/objectives?limit=100`, {
      headers: { 'X-Org-Id': orgId, 'X-User-Id': userId || '', 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`objectives list HTTP ${res.status}`);
    const body = await res.json();
    return Array.isArray(body) ? body : (Array.isArray(body && body.objectives) ? body.objectives : []);
  };
}

async function buildFinishedObjectivesNote({ orgId, userId, conversationId, sinceMs = 0, fetchObjectives } = {}) {
  if (!orgId || !conversationId) return { note: '' };
  try {
    const list = await (fetchObjectives || defaultFetchObjectives({ orgId, userId }))();
    const hits = (Array.isArray(list) ? list : []).filter((o) => {
      if (!o || !FINISHED.has(o.status)) return false;
      const meta = typeof o.metadata === 'string' ? (() => { try { return JSON.parse(o.metadata); } catch { return null; } })() : o.metadata;
      if (!meta || !meta.chat || meta.chat.conversation_id !== conversationId) return false;
      const at = toMs(o.completed_at || o.updated_at);
      return Number.isFinite(at) && at > sinceMs;
    }).slice(0, 5);
    if (!hits.length) return { note: '' };
    const lines = hits.map((o) => `- "${String(o.title || o.id).replace(/\s+/g, ' ').slice(0, 80)}" (${o.id}): ${o.status}, ${Number(o.tasks_completed) || 0}/${Number(o.task_count) || 0} steps${o.error_message ? `; ${String(o.error_message).replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
    return {
      note: `## Objectives from this conversation that finished since your last reply (authoritative, from the objective record)\n${lines.join('\n')}\nSay so at the start of your answer, in one plain sentence each, using exactly these states and counts. Do not claim success for anything not completed.`,
    };
  } catch (e) {
    return { note: '', error: (e && e.message) || String(e) };
  }
}

module.exports = { buildFinishedObjectivesNote };
