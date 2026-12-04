'use strict';
/**
 * What did this agent report? (SITE-CLI / SEER 2026-10-19, journey #3 ev_mvflp65z_bcc833): asked "what did my assay
 * agent report?", chat searched session history and the audit trail, found nothing (a scheduled agent run is in
 * neither), and read the board itself; the number matched by coincidence. An agent's reports are its workflow runs
 * (the output it returned) and the lines it posted to its bound slot (author service:agent:<id>). This reads both,
 * org-scoped, newest first, the agent's own words quoted, never re-derived. A source that cannot be read says so
 * (runs_error / posts_error); an empty list means nothing was found.
 */
const RUNS_MAX = 5;
const RUNS_PER_WORKFLOW = 3;
const WORKFLOWS_MAX = 5;
const POSTS_MAX = 3;
const OUTPUT_MAX = 1200;
// quoxflow list routes take limit 1..100 (400 above); an org can have more workflows than one page (dev: 123).
const PAGE = 100;
const PAGES_MAX = 5;

// HYPERION #28: keep the head AND the tail, so a headline that sits late in a long report is still quoted.
function clip(text) {
  const s = typeof text === 'string' ? text : (text == null ? '' : JSON.stringify(text));
  if (s.length <= OUTPUT_MAX) return { output: s, output_clipped: false };
  const mark = ` … [${s.length} chars, middle omitted] … `; // the marker counts toward the same budget
  const room = OUTPUT_MAX - mark.length, head = Math.floor(room * 0.6), tail = room - head;
  return { output: `${s.slice(0, head)}${mark}${s.slice(s.length - tail)}`, output_clipped: true };
}

const invokesAgent = (wf, agentId) => {
  const nodes = (wf && wf.definition && Array.isArray(wf.definition.nodes)) ? wf.definition.nodes : (Array.isArray(wf && wf.nodes) ? wf.nodes : []);
  return nodes.some((n) => n && n.type === 'agent:invoke' && n.config && String(n.config.agent_id || '').toLowerCase() === agentId);
};

async function readBody(fetchImpl, url, headers) {
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(8000) });
  if (!res || !res.ok) throw new Error(`quoxflow ${new URL(url).pathname} returned ${res ? res.status : 'no response'}`);
  const body = await res.json();
  const rows = Array.isArray(body) ? body : (body && (body.data || body.executions || body.workflows)) || [];
  const total = body && body.pagination && Number.isFinite(Number(body.pagination.total)) ? Number(body.pagination.total) : null;
  return { rows, total };
}
async function readJson(fetchImpl, url, headers) { return (await readBody(fetchImpl, url, headers)).rows; }

/** Every workflow in the org, PAGE at a time, at most PAGES_MAX pages. -> { workflows, scanned, total, truncated } */
async function listWorkflowsPaged(fetchImpl, quoxflowUrl, headers) {
  const workflows = []; let total = null; let truncated = false;
  for (let page = 0; page < PAGES_MAX; page++) {
    const { rows, total: t } = await readBody(fetchImpl, `${quoxflowUrl}/api/workflows?limit=${PAGE}&offset=${page * PAGE}`, headers);
    if (t !== null) total = t;
    workflows.push(...rows);
    if (rows.length < PAGE || (total !== null && workflows.length >= total)) break;
    if (page === PAGES_MAX - 1) truncated = true;
  }
  if (total !== null && workflows.length < total) truncated = true;
  return { workflows, scanned: workflows.length, total, truncated };
}

/**
 * -> { runs: [...] | null, runs_error?, posts: [...] | null, posts_error?, slot?, note? }
 * readSlotPosts(orgId, agentId) -> { slot, posts } (the agent's bound slot and its recent messages), optional.
 */
async function agentRecentReports({ orgId, agentId, quoxflowUrl, serviceKey, fetchImpl = globalThis.fetch, readSlotPosts = null } = {}) {
  const id = String(agentId || '').toLowerCase();
  const out = { runs: null, posts: null };
  const headers = { 'Content-Type': 'application/json', ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}), 'X-Org-ID': orgId };
  try {
    const scan = await listWorkflowsPaged(fetchImpl, quoxflowUrl, headers);
    out.workflows_scanned = scan.scanned;
    out.workflows_truncated = scan.truncated;
    const matched = scan.workflows.filter((w) => invokesAgent(w, id));
    out.workflows_matched = matched.length; // runs below come from the first WORKFLOWS_MAX of these
    const workflows = matched.slice(0, WORKFLOWS_MAX);
    const runs = [];
    for (const wf of workflows) {
      const rows = await readJson(fetchImpl, `${quoxflowUrl}/api/executions?workflowId=${encodeURIComponent(wf.id)}&limit=${RUNS_PER_WORKFLOW}`, headers);
      for (const r of rows) {
        if (!r || (r.workflowId && r.workflowId !== wf.id)) continue;
        runs.push({
          run_id: r.id, workflow_id: wf.id, workflow_name: r.workflowName || wf.name || null, status: r.status || null,
          triggered_by: r.triggeredBy || r.triggered_by || null, started_at: r.startedAt || r.started_at || null,
          completed_at: r.completedAt || r.completed_at || null,
          ...clip(r.output && (r.output.result ?? r.output)),
        });
      }
    }
    runs.sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')));
    out.runs = runs.slice(0, RUNS_MAX);
    if (!workflows.length && scan.truncated) out.note = `No workflow that runs this agent was found in the first ${scan.scanned} of ${scan.total ?? 'more'} workflows; the rest were not checked, so this is not a "none".`;
    else if (!workflows.length) out.note = 'No workflow runs this agent, so it has no scheduled reports; it answers only when asked or delegated to.';
  } catch (e) {
    out.runs = null;
    out.runs_error = String((e && e.message) || e);
  }
  if (typeof readSlotPosts === 'function') {
    try {
      const got = (await readSlotPosts(orgId, id)) || {};
      const all = Array.isArray(got.posts) ? got.posts : [];
      out.posts_scanned = all.length; // "none" means none in these lines, not ever
      const mine = all.filter((p) => p && p.author_identity === `service:agent:${id}`);
      mine.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      out.slot = got.slot || null;
      out.posts = mine.slice(0, POSTS_MAX).map((p) => ({ slot: p.slot_name || got.slot || null, at: p.created_at || null, seq: p._seq ?? p.seq ?? null, text: clip(p.text).output }));
    } catch (e) {
      out.posts = null;
      out.posts_error = String((e && e.message) || e);
    }
  }
  return out;
}

module.exports = { agentRecentReports, invokesAgent };
