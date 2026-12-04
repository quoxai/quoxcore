// QUOXON plan approval card (owner 2026-10-26 18:05: "i would deny based on the fact it's not even presenting a plan"):
// an objective's "approve plan" item must list the plan's steps, and show the org the item really lives in.
// Pure helpers plus one async enrich step; the card renders what this returns and nothing else.

export const PLAN_STEPS_MAX = 8;
/** Verbs that change things. Anything else reads as read-only (inspect, list, audit, report). */
const CHANGES = /\b(upgrad\w*|updat\w*|restart\w*|redeploy\w*|deploy\w*|writ\w*|delet\w*|remov\w*|install\w*|migrat\w*|patch\w*|rollback|roll back|reboot\w*|creat\w*|apply|applies|rotat\w*|scal\w*|provision\w*|stop|start|kill|drop|reset|modify|modifies|change\w*|configur\w*)\b/i;
export const changesThings = (title) => CHANGES.test(String(title || ''));

/** Does this inbox item ask for approval of an objective's plan? */
export const isPlanApproval = (it) => it?.payload?.source === 'objective_checkpoint'
  && it?.payload?.checkpoint_type === 'plan_approval' && typeof it?.payload?.objective_id === 'string';

/** Steps from an objective read: [{ n, title, agent, writes }]. Agent display name from `names` (id -> name), else the id. */
export function stepsOf(objective, names = new Map()) {
  const tasks = Array.isArray(objective?.tasks) ? objective.tasks : [];
  return tasks.filter(t => t && t.title).map((t, i) => ({
    n: i + 1, title: String(t.title), agent: t.agent_id ? String(names.get(t.agent_id) || t.agent_id) : null, writes: changesThings(t.title)
  }));
}

/** Rows for the card: numbered lines plus "+N more" past the cap. Each row is a plain string. */
export function planLines(steps, max = PLAN_STEPS_MAX) {
  const list = Array.isArray(steps) ? steps : [];
  const lines = list.slice(0, max).map(s => `${s.n}. ${s.writes ? '[changes]' : '[read-only]'} ${s.title}${s.agent ? ` · ${s.agent}` : ''}`);
  if (list.length > max) lines.push(`+${list.length - max} more`);
  return lines;
}

/**
 * Attach { steps, orgId, orgName } as item._plan for a plan-approval item. Reads the objective once (cached by objective id
 * in `cache`). Never throws: when the read fails the item is returned as it came and the card says the plan could not be loaded.
 */
export async function enrichPlanItem(item, { objectiveGet, agents = null, orgs = null, cache = new Map() } = {}) {
  if (!isPlanApproval(item) || typeof objectiveGet !== 'function') return item;
  const id = item.payload.objective_id;
  if (!cache.has(id)) {
    cache.set(id, (async () => {
      try {
        const o = await objectiveGet(id);
        let names = new Map();
        try { for (const a of (agents ? await agents() : []) || []) if (a?.agent_id && a.name) names.set(a.agent_id, a.name); } catch { /* ids stand in */ }
        const orgId = item.org_id || o?.org_id || null;
        let orgName = null;
        try { orgName = orgId && orgs ? ((await orgs()) || []).find(x => x?.id === orgId)?.name || null : null; } catch { /* the short id stands in */ }
        return { steps: stepsOf(o, names), orgId, orgName, loaded: true };
      } catch (e) { cache.delete(id); return { steps: [], orgId: item.org_id || null, orgName: null, loaded: false, error: e?.message || 'failed' }; }
    })());
  }
  return { ...item, _plan: await cache.get(id) };
}
