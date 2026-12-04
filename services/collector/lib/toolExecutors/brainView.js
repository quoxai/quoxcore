/**
 * brain_view (QORTEX-VNEXT P5): read or steer what the caller's brain view shows (quoxbrain GET/PUT /brain/view).
 * Display state only: highlights, selection, filters, time window and camera. It never reads note bodies or changes
 * a note; quoxbrain keeps only note ids visible to the caller. Org and user come only from the tool context, never
 * from model input. Never throws.
 */
const { brainUrl } = require('../brainAddress.js');

const SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || '';
const TIMEOUT_MS = 15000;
const OPS = ['show', 'highlight', 'focus', 'set', 'at', 'clear'];
const SET_FIELDS = ['mode', 'layout', 'lens', 'filters', 'timeRange', 'cameraPreset'];

function bodyFor(input) {
  const op = input.op;
  if (op === 'highlight') {
    if (typeof input.query === 'string' && input.query.trim()) return { highlightQuery: input.query.trim().slice(0, 300) };
    if (Array.isArray(input.noteIds) && input.noteIds.length) return { state: { highlight: input.noteIds.slice(0, 200).map(String) } };
    return { error: 'highlight needs query (words to find notes by) or noteIds' };
  }
  if (op === 'focus') {
    const id = typeof input.noteId === 'string' ? input.noteId.trim() : '';
    if (!id) return { error: 'focus needs noteId' };
    return { state: { selection: id, highlight: [id], cameraPreset: 'fit' } };
  }
  if (op === 'at') {
    if (typeof input.date !== 'string' || !input.date.trim()) return { error: 'at needs date (ISO, e.g. 2026-06-30)' };
    return { state: { timeRange: { from: null, to: input.date.trim() } } };
  }
  if (op === 'clear') return { state: {}, replace: true };
  if (op === 'set') {
    const state = {};
    for (const k of SET_FIELDS) if (input[k] !== undefined) state[k] = input[k];
    if (!Object.keys(state).length) return { error: `set needs at least one of: ${SET_FIELDS.join(', ')}` };
    return { state };
  }
  return null;
}

function summary(v) {
  const st = (v && v.state) || {};
  const hl = st.highlight || [];
  const lines = [`Brain view "${v.session}" (version ${v.version}): mode ${st.mode}, layout ${st.layout}, lens ${st.lens}.`];
  lines.push(`Highlighted ${hl.length} note(s)${hl.length ? `: ${hl.slice(0, 20).join(', ')}${hl.length > 20 ? ', ...' : ''}` : ''}.`);
  if (st.selection) lines.push(`Selected note: ${st.selection}.`);
  if (st.timeRange) lines.push(`Time window: ${st.timeRange.from || 'start'} to ${st.timeRange.to || 'now'}.`);
  if (st.query) lines.push(`Search words: ${st.query}.`);
  if (v.matched !== undefined) lines.push(`${v.matched} of your notes matched.`);
  if (v.dropped) lines.push(`${v.dropped} id(s) left out (not found or not visible to you).`);
  return lines.join(' ');
}

async function brainView(input, ctx, { fetchImpl = fetch } = {}) {
  const op = typeof input?.op === 'string' ? input.op : '';
  if (!OPS.includes(op)) return { success: false, error: 'bad_op', output: `op must be one of: ${OPS.join(', ')}` };
  if (!ctx?.orgId) return { success: false, error: 'no_org_context', output: 'No org context for the knowledge brain.' };
  if (!ctx?.userId) return { success: false, error: 'no_user_context', output: 'No user identity, so there is no brain view to show.' };
  const headers = { 'Content-Type': 'application/json', 'X-Service-Key': SERVICE_KEY, 'X-Org-Id': String(ctx.orgId), 'X-User-Id': String(ctx.userId), 'X-Quox-Source': 'agent' };
  const session = typeof input.session === 'string' && input.session.trim() ? input.session.trim() : null;
  let url = `${brainUrl()}/brain/view`;
  let opts = { method: 'GET', headers };
  if (op === 'show') {
    if (session) url += `?session=${encodeURIComponent(session)}`;
  } else {
    const b = bodyFor(input);
    if (b && b.error) return { success: false, error: 'bad_input', output: b.error };
    opts = { method: 'PUT', headers, body: JSON.stringify({ ...(session ? { session } : {}), ...b }) };
  }
  let res; let json = null;
  try {
    res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return { success: false, error: 'knowledge_brain_unavailable', output: 'Knowledge brain unavailable, the view was not changed.' };
  }
  try { json = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) {
    const why = (json && json.error) || `http_${res.status}`;
    return { success: false, error: res.status === 400 ? 'bad_input' : why, output: `The brain refused the view ${op === 'show' ? 'read' : 'change'}: ${why}` };
  }
  if (!json || typeof json !== 'object' || !json.state) return { success: false, error: 'bad_response', output: 'Knowledge brain returned an unreadable view.' };
  return { success: true, op, session: json.session, version: json.version, state: json.state, matched: json.matched, dropped: json.dropped || 0, output: summary(json) };
}

module.exports = { brainView, BRAIN_VIEW_OPS: OPS };
