/**
 * brain_update / brain_delete executors (BRAIN2-W5 125). Cortex could save a
 * brain document but not correct or forget it, and was told to use
 * memory_update (a different store). These edit the CALLER'S OWN private
 * NotesQ note through the existing NotesQ routes (quoxbrain /notesq/notes/:id),
 * which already enforce revisions and optimistic concurrency (base_hash ->
 * 409 conflict). Identity comes only from the tool context, never model input.
 * Private notes: the caller's own, written directly. Org (team) notes of the
 * caller's own org (BRAIN2-FABLE12): the AUTHOR (rev 1) updates/restores
 * directly; anyone else, and every org-note delete, files an Approvals card
 * through the existing NotesQ propose path (ctx._notesqPropose + the line-diff
 * card in approvalGate) and runs only when a human approves, with the original
 * expectedHash (a note that moved on is an honest conflict, never overwritten).
 * Another user's private note is never proposable (the brain hides it). Never throws.
 */

const { emitNotes } = require('../notesq/evidence');

const { brainUrl } = require('../brainAddress.js');
const brainBase = () => brainUrl(); // CX-1 single registry-aware address
const SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || '';
const TIMEOUT_MS = 20000;

function headersFor(ctx, extra = {}) {
  return {
    'Content-Type': 'application/json',
    'X-Service-Key': SERVICE_KEY,
    'X-Org-Id': String(ctx.orgId),
    'X-User-Id': String(ctx.userId),
    'X-User-Is-Admin': 'false',
    ...extra,
  };
}

const REVISION_REQUIRED = 'Missing required parameter: expectedHash. Call quoxbrain_read on this note first and pass the "revision" value it returned as expectedHash, so the edit is checked against the version you actually read.';
const CONFLICT = 'The note changed since it was read (revision conflict). Nothing was changed. Re-read it with quoxbrain_read and retry on the latest version.';

function revisionOf(input) {
  return typeof input?.expectedHash === 'string' ? input.expectedHash.trim() : '';
}

function preflight(input, ctx) {
  const noteId = typeof input?.noteId === 'string' ? input.noteId.trim() : '';
  if (!noteId) return { success: false, error: 'noteId_required', output: 'Missing required parameter: noteId' };
  if (!ctx?.orgId) return { success: false, error: 'no_org_context', output: 'No org context for the knowledge brain.' };
  if (!ctx?.userId) return { success: false, error: 'no_user_context', output: 'No user identity, so a private note cannot be edited.' };
  if (!revisionOf(input)) return { success: false, error: 'revision_required', output: REVISION_REQUIRED };
  return null;
}

async function call(fetchImpl, url, opts) {
  let res;
  try {
    res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return { unavailable: true };
  }
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { res, json };
}

const UNCONFIRMED = 'Knowledge brain did not confirm the change (network failure or timeout). It is unconfirmed: it may or may not have been applied, so re-read the note before retrying.';

// allowOrg (update/restore only): an org-scope note of the caller's OWN org is
// editable, mirroring quoxbrain store.canWriteVault (org vault: vault.org_id ===
// orgId, any member; admin only gates shared vaults). The brain's GET already
// hides other orgs and other users' private notes (scopeClause) and the PUT /
// restore re-check canWriteVault server-side. Delete keeps private-only.
async function fetchOwnNote(noteId, ctx, fetchImpl, { allowOrg = false } = {}) {
  const r = await call(fetchImpl, `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}`, { method: 'GET', headers: headersFor(ctx) });
  if (r.unavailable) return { fail: { success: false, error: 'knowledge_brain_unavailable', output: 'Knowledge brain unavailable, could not read the note.' } };
  if (r.res.status === 404) return { fail: { success: false, error: 'not_found', output: 'No such note in your own knowledge brain.' } };
  if (!r.res.ok) return { fail: { success: false, error: (r.json && r.json.error) || `http_${r.res.status}`, output: `Knowledge brain refused the read (${(r.json && r.json.error) || r.res.status}).` } };
  const note = r.json && r.json.note;
  const orgOk = allowOrg && note && note.scope === 'org' && (note.org_id === undefined || String(note.org_id) === String(ctx.orgId));
  if (!note || (note.scope !== 'user' && !orgOk)) {
    return { fail: { success: false, error: 'not_own_note', output: allowOrg ? 'That note is neither your own private note nor a team note in your org; edit it in NotesQ.' : 'That note is not one of your own private notes; edit shared notes in NotesQ.' } };
  }
  return { note };
}

// ---- BRAIN2-FABLE12: shared-note corrections go through the approval gate ----
const { lineDiff, fenced } = require('../notesq/diff.js');
let defaultGate = (...a) => require('../approvalGate').withApprovalGate(...a);
const CONTROL = ['_approvalId', '_resumeToken'];
const mdEsc = (v) => String(v == null ? '' : v).replace(/[\\`*_~#[\]>|]/g, (c) => `\\${c}`).replace(/\r?\n/g, ' ').slice(0, 160);

// Rev-1 author of the note. Unreadable history means unknown, and unknown is
// treated as non-author (fails closed into a proposal, never into a write).
async function isAuthorOf(noteId, ctx, fetchImpl) {
  const r = await call(fetchImpl, `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}/revisions`, { method: 'GET', headers: headersFor(ctx) });
  if (r.unavailable || !r.res.ok || !Array.isArray(r.json && r.json.revisions)) return false;
  const first = r.json.revisions.find((v) => v && v.rev === 1);
  return Boolean(first && first.author_user_id && String(first.author_user_id) === String(ctx.userId));
}

// SITE-CLI 2026-10-15: an approved write lends quoxbrain the admin flag ONLY when the human who
// approved is an org owner/admin, or the note's author. A plain member's (or an unknown) approval
// lends nothing, so quoxbrain's own author/admin check still refuses it.
async function approvalLendsAdmin(noteId, ctx, fetchImpl) {
  if (['owner', 'admin'].includes(String(ctx?.approverRole || '').toLowerCase())) return true;
  if (!ctx?.approverId) return false;
  return isAuthorOf(noteId, { ...ctx, userId: ctx.approverId }, fetchImpl);
}

function proposalCard(toolName, input, note) {
  const title = String(note.title || input.noteId).slice(0, 80);
  const head = (verb) => `**CORTEX** wants to ${verb} the shared note "${mdEsc(title)}". [Open the note](/notes?note=${input.noteId})\n\nBase revision: \`${revisionOf(input)}\`. Nothing changes until you approve; if the note changes before then, the approval is refused as a conflict. Every change is a revision you can undo.`;
  if (toolName === 'brain_update') {
    const d = lineDiff(note.markdown || '', String(input.text || ''));
    return { targetId: input.noteId, reason: `edit shared note ${title}`, title: `NotesQ: edit shared note "${title}" (+${d.added} / -${d.removed})`, bodyMd: `${head('edit')}\n\n${d.changed ? fenced(d.text, 'diff') : '_No change to the text._'}` };
  }
  return { targetId: input.noteId, reason: `delete shared note ${title}`, title: `NotesQ: delete shared note "${title}"`, bodyMd: `${head('delete')}\n\nA delete is soft: the note and its history can be restored.` };
}

// Returns null when the caller may write directly; otherwise the gate result.
async function proposeIfShared(toolName, input, ctx, fetchImpl, note, gate, run) {
  if (note.scope !== 'org') return null;
  if (toolName !== 'brain_delete' && await isAuthorOf(input.noteId.trim(), ctx, fetchImpl)) return null;
  const gateInput = { noteId: input.noteId.trim(), expectedHash: revisionOf(input) };
  if (toolName === 'brain_update') gateInput.text = input.text;
  for (const k of CONTROL) if (input[k]) gateInput[k] = input[k];
  const resuming = Boolean(input._approvalId);
  const card = resuming ? null : proposalCard(toolName, gateInput, note);
  let r;
  try {
    r = await (gate || defaultGate)(toolName, gateInput, async () => run({ approved: true, lendAdmin: await approvalLendsAdmin(gateInput.noteId, ctx, fetchImpl) }), { ...ctx, _notesqPropose: true, _notesqProposal: card });
  } catch (err) {
    return { success: false, error: 'approval_gate_error', output: `Could not file the proposal (${(err && err.message) || 'gate error'}). Nothing was changed.` };
  }
  if (r && r.pending) {
    return { ...r, output: `Proposed, not applied: this is a shared team note and you are not its author, so a human must approve the change in Approvals (approval ${r.approvalId}). Nothing has been changed yet.` };
  }
  return r;
}

async function brainUpdate(input, ctx, { fetchImpl = fetch, gate } = {}) {
  const bad = preflight(input, ctx);
  if (bad) return bad;
  const text = typeof input?.text === 'string' ? input.text : '';
  if (!text.trim()) return { success: false, error: 'text_required', output: 'Missing required parameter: text (the full corrected note markdown).' };
  const noteId = input.noteId.trim();
  const got = await fetchOwnNote(noteId, ctx, fetchImpl, { allowOrg: true });
  if (got.fail) return got.fail;
  const proposed = await proposeIfShared('brain_update', input, ctx, fetchImpl, got.note, gate, (o) => doUpdate(input, ctx, fetchImpl, o));
  if (proposed) return proposed;
  return doUpdate(input, ctx, fetchImpl, {});
}

// ENQRYPT-NOTES: the sealed-note guard lives once, in the NotesQ write path (423 sealed_note); pass its plain refusal through.
function sealedRefusal(r) {
  if (r.res && r.res.status === 423 && r.json && r.json.error === 'sealed_note') {
    return { success: false, error: 'sealed_note', output: r.json.message || 'This note is sealed with ENQRYPT; Quox cannot change it.' };
  }
  return null;
}

async function doUpdate(input, ctx, fetchImpl, { approved = false, lendAdmin = false } = {}) {
  const text = input.text;
  const noteId = input.noteId.trim();
  const baseHash = revisionOf(input);
  const r = await call(fetchImpl, `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}`, {
    method: 'PUT',
    headers: headersFor(ctx, approved && lendAdmin ? { 'X-User-Is-Admin': 'true' } : {}),
    body: JSON.stringify({ markdown: text, base_hash: baseHash, author_kind: 'agent' }),
  });
  if (r.unavailable) return { success: false, error: 'knowledge_brain_unavailable', unconfirmed: true, output: UNCONFIRMED };
  if (r.res.status === 409) {
    return { success: false, error: 'conflict', output: CONFLICT };
  }
  const sealedU = sealedRefusal(r);
  if (sealedU) return sealedU;
  if (!r.res.ok) return { success: false, error: (r.json && r.json.error) || `http_${r.res.status}`, output: `Knowledge brain refused the update (${(r.json && r.json.error) || r.res.status}).` };
  const unchanged = r.json && r.json.unchanged;
  if (!unchanged) emitNotes('quox.notes.update', ctx, noteId, { content_hash: r.json && r.json.note && r.json.note.content_hash, via: 'brain_update' });
  return { success: true, output: unchanged ? `Note ${noteId.slice(0, 8)} already had that text; nothing changed.` : `Updated note ${noteId.slice(0, 8)} in the knowledge brain (a revision was recorded; it can be restored in NotesQ).` };
}

async function brainDelete(input, ctx, { fetchImpl = fetch, gate } = {}) {
  const bad = preflight(input, ctx);
  if (bad) return bad;
  const noteId = input.noteId.trim();
  const got = await fetchOwnNote(noteId, ctx, fetchImpl, { allowOrg: true });
  if (got.fail) return got.fail;
  const proposed = await proposeIfShared('brain_delete', input, ctx, fetchImpl, got.note, gate, (o) => doDelete(input, ctx, fetchImpl, got.note, o));
  if (proposed) return proposed;
  return doDelete(input, ctx, fetchImpl, got.note, {});
}

async function doDelete(input, ctx, fetchImpl, note, { approved = false, lendAdmin = false } = {}) {
  const noteId = input.noteId.trim();
  if (approved) {
    const live = await fetchOwnNote(noteId, ctx, fetchImpl, { allowOrg: true });
    if (live.fail) return live.fail;
    note = live.note;
  }
  if (note.content_hash !== revisionOf(input)) return { success: false, error: 'conflict', output: CONFLICT };
  const r = await call(fetchImpl, `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}`, {
    method: 'DELETE',
    headers: headersFor(ctx, { ...(approved && lendAdmin ? { 'X-User-Is-Admin': 'true' } : {}), 'X-Author-Kind': 'agent', 'If-Match': `"${revisionOf(input)}"` }),
  });
  if (r.unavailable) return { success: false, error: 'knowledge_brain_unavailable', unconfirmed: true, output: UNCONFIRMED };
  if (r.res.status === 409) return { success: false, error: 'conflict', output: CONFLICT };
  const sealedD = sealedRefusal(r);
  if (sealedD) return sealedD;
  if (!r.res.ok) return { success: false, error: (r.json && r.json.error) || `http_${r.res.status}`, output: `Knowledge brain refused the delete (${(r.json && r.json.error) || r.res.status}).` };
  emitNotes('quox.notes.delete', ctx, noteId, { via: 'brain_delete' });
  return { success: true, output: `Deleted note ${noteId.slice(0, 8)} from the knowledge brain (the delete is recorded as a revision and can be restored in NotesQ).` };
}

// ONE-BRAIN CX2: related / history / restore over the existing NotesQ routes.
const HISTORY_MAX_CHARS = 20000;

function readPreflight(input, ctx) {
  const noteId = typeof input?.noteId === 'string' ? input.noteId.trim() : '';
  if (!noteId) return { success: false, error: 'noteId_required', output: 'Missing required parameter: noteId' };
  if (!ctx?.orgId) return { success: false, error: 'no_org_context', output: 'No org context for the knowledge brain.' };
  if (!ctx?.userId) return { success: false, error: 'no_user_context', output: 'No user identity, so note visibility cannot be resolved.' };
  return null;
}

function refusal(r, what) {
  if (r.unavailable) return { success: false, error: 'knowledge_brain_unavailable', output: 'Knowledge brain unavailable, could not complete the request.' };
  if (r.res.status === 404) return { success: false, error: 'not_found', output: 'No such note or revision among your NotesQ notes. Related notes and revision history exist only for NotesQ notes (written by the user or saved with brain_save), not for notes imported from sources.' };
  if (!r.res.ok) return { success: false, error: (r.json && r.json.error) || `http_${r.res.status}`, output: `Knowledge brain refused the ${what} (${(r.json && r.json.error) || r.res.status}).` };
  return null;
}

async function brainRelated(input, ctx, { fetchImpl = fetch } = {}) {
  const bad = readPreflight(input, ctx);
  if (bad) return bad;
  const noteId = input.noteId.trim();
  const limit = Math.min(Math.max(Math.trunc(Number(input.limit)) || 8, 1), 20);
  const r = await call(fetchImpl, `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}/related?limit=${limit}`, { method: 'GET', headers: headersFor(ctx) });
  const fail = refusal(r, 'related-notes lookup');
  if (fail) return fail;
  const related = Array.isArray(r.json?.related) ? r.json.related : [];
  const mode = r.json?.mode || 'lexical';
  if (!related.length) return { success: true, related: [], mode, output: 'No related notes found for that note.' };
  const lines = [`Notes related to ${noteId.slice(0, 8)} (${related.length}, ranked by ${mode} similarity):`];
  related.forEach((n, i) => {
    lines.push(`${i + 1}. ${n.title || '(untitled)'} [${n.scope || 'unknown'}] score ${n.score}`);
    if (n.excerpt) lines.push(`   ${String(n.excerpt).replace(/\s+/g, ' ').slice(0, 240)}`);
    lines.push(`   (noteId: ${n.id})`);
  });
  return { success: true, related: related.map((n) => ({ noteId: n.id, title: n.title, scope: n.scope, score: n.score })), mode, output: lines.join('\n') };
}

// QORTEX-VNEXT P3 (proof ev_mwkwtgfh_206778): chat passed a Qortex brain note id (an imported source note) to
// brain_history to answer "who said it first". NotesQ and brain note ids share one shape, so on a NotesQ 404 ask the
// brain's own scoped read (same caller headers) whether the id is a note the caller can see. If so, it is not a
// NotesQ note: say brain_history covers NotesQ only and point at brain_first. Otherwise the plain not_found stands.
async function notNotesqNote(noteId, ctx, fetchImpl) {
  const p = await call(fetchImpl, `${brainBase()}/notes/${encodeURIComponent(noteId)}?range=0:1`, { method: 'GET', headers: headersFor(ctx) });
  if (p.unavailable || !p.res.ok) return null;
  return { success: false, error: 'not_notesq_note', output: 'That note is in the knowledge brain but is not a NotesQ note, so it has no revision history: brain_history covers NotesQ notes only (written by the user or saved with brain_save). To find who first said, proposed or came up with an idea, and whether a person or the AI said it, use brain_first with the idea instead.' };
}

async function brainHistory(input, ctx, { fetchImpl = fetch } = {}) {
  const bad = readPreflight(input, ctx);
  if (bad) return bad;
  const noteId = input.noteId.trim();
  const base = `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}/revisions`;
  if (input.rev !== undefined && input.rev !== null && input.rev !== '') {
    const rev = Number(input.rev);
    if (!Number.isInteger(rev) || rev < 1) return { success: false, error: 'invalid_rev', output: 'rev must be a positive whole number from the revision list.' };
    const r = await call(fetchImpl, `${base}/${rev}`, { method: 'GET', headers: headersFor(ctx) });
    if (!r.unavailable && r.res.status === 404) {
      // A missing rev on a real NotesQ note stays not_found: only an id with no revision list is probed.
      const list = await call(fetchImpl, base, { method: 'GET', headers: headersFor(ctx) });
      const other = !list.unavailable && list.res.status === 404 ? await notNotesqNote(noteId, ctx, fetchImpl) : null;
      if (other) return other;
    }
    const fail = refusal(r, 'revision read');
    if (fail) return fail;
    const md = String(r.json?.markdown || '');
    const body = md.slice(0, HISTORY_MAX_CHARS);
    const note = md.length > body.length ? `\n[truncated at ${HISTORY_MAX_CHARS} of ${md.length} chars]` : '';
    return { success: true, rev: r.json?.rev ?? rev, action: r.json?.action, output: `Revision ${r.json?.rev ?? rev} of ${noteId.slice(0, 8)} (${r.json?.action || 'unknown'} by ${r.json?.author_kind || 'unknown'}, ${r.json?.created_at || 'unknown date'}):\n\n${body}${note}` };
  }
  const r = await call(fetchImpl, base, { method: 'GET', headers: headersFor(ctx) });
  if (!r.unavailable && r.res.status === 404) {
    const other = await notNotesqNote(noteId, ctx, fetchImpl);
    if (other) return other;
  }
  const fail = refusal(r, 'history lookup');
  if (fail) return fail;
  const revisions = Array.isArray(r.json?.revisions) ? r.json.revisions : [];
  if (!revisions.length) return { success: true, revisions: [], output: 'No revisions recorded for that note.' };
  const lines = [`Revision history for ${noteId.slice(0, 8)} (${revisions.length}, oldest first):`];
  for (const v of revisions) lines.push(`- rev ${v.rev}: ${v.action} by ${v.author_kind || 'unknown'} at ${v.created_at} (hash ${v.content_hash})`);
  return { success: true, revisions, output: lines.join('\n') };
}

// QORTEX-VNEXT (VULCAN design): restore never pre-reads the live note, so a soft-deleted note restores like the CLI.
// The quoxbrain restore route's own scope + ownership check (revisionAccess, canWriteVault) is the only one, and its
// expected_hash check (against the delete revision's hash for a deleted note) is the conflict check. The revision list,
// read with the same caller identity, only routes a non-author to an Approvals card (FABLE12); its 404 is the server's.
function restoreCard(input) {
  const id = String(input.noteId);
  const rev = Number(input.rev);
  return {
    targetId: id,
    reason: `restore note ${id} to revision ${rev}`,
    title: `NotesQ: restore note ${id} to revision ${rev}`,
    bodyMd: `**CORTEX** wants to restore the note \`${mdEsc(id)}\` to revision ${rev}. [Open the note](/notes?note=${encodeURIComponent(id)})\n\nBase revision: \`${mdEsc(revisionOf(input))}\`. Nothing changes until you approve; if the note changes before then, the approval is refused as a conflict. Every change is a revision you can undo, and a deleted note comes back with its history.`,
  };
}

function restoreRefusal(r, noteId) {
  if (r.res.status === 404) return { success: false, error: (r.json && r.json.error === 'revision_not_found') ? 'revision_not_found' : 'not_found', output: (r.json && r.json.error === 'revision_not_found') ? `Note ${noteId.slice(0, 8)} has no such revision; list them with brain_history. Nothing was restored.` : 'No such note among the notes you can restore (the knowledge brain found none in your org). Nothing was restored.' };
  if (r.res.status === 403) return { success: false, error: 'not_own_note', output: 'The knowledge brain refused: that note is not one you can restore (neither your own private note nor a team note you may change). Nothing was restored; change it in NotesQ.' };
  if (r.res.status === 409) return { success: false, error: 'conflict', output: CONFLICT };
  return null;
}

async function brainRestore(input, ctx, { fetchImpl = fetch, gate } = {}) {
  const bad = preflight(input, ctx);
  if (bad) return bad;
  const rev = Number(input.rev);
  if (!Number.isInteger(rev) || rev < 1) return { success: false, error: 'invalid_rev', output: 'Missing or invalid parameter: rev (a positive whole number from brain_history).' };
  const noteId = input.noteId.trim();
  const list = await call(fetchImpl, `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}/revisions`, { method: 'GET', headers: headersFor(ctx) });
  if (list.unavailable) return { success: false, error: 'knowledge_brain_unavailable', output: 'Knowledge brain unavailable, could not read the note history. Nothing was restored.' };
  const refused = restoreRefusal(list, noteId);
  if (refused) return refused;
  // VULCAN option 3: quoxbrain's revisions read names the note's scope (server-decided, and only for a note this
  // caller can read). A USER-scope note is the requester's own private note: restore it directly as them, no card.
  // The restore POST keeps its own server authorization. Any other or missing scope falls through to the checks below.
  const scoped = list.res.ok && list.json && list.json.note;
  if (scoped && scoped.scope === 'user' && String(scoped.id) === noteId) return doRestore(input, ctx, fetchImpl);
  const first = list.res.ok && Array.isArray(list.json && list.json.revisions) ? list.json.revisions.find((v) => v && v.rev === 1) : null;
  // Unknown author is treated as non-author: it fails closed into a proposal, never into a write.
  const isAuthor = Boolean(first && first.author_user_id && String(first.author_user_id) === String(ctx.userId));
  if (isAuthor) return doRestore(input, ctx, fetchImpl);
  const gateInput = { noteId, expectedHash: revisionOf(input), rev: input.rev };
  for (const k of CONTROL) if (input[k]) gateInput[k] = input[k];
  const card = input._approvalId ? null : restoreCard(gateInput);
  // VULCAN: an approval confirms what the requester could do anyway. The server's own revisions read says whether the
  // requester may restore this note as themselves (never in a shared vault); anything but writable:true is refused
  // inside the gate before a card is filed, and the approved restore runs as the requester with no admin lent.
  const preCardRefusal = () => (list.json && list.json.writable === true) ? null : { success: false, error: 'not_own_note', output: 'The knowledge brain says you cannot restore that note yourself (it is in a shared vault, or not one you may change), so no approval can be filed for it. Nothing was restored.' };
  let r;
  try {
    r = await (gate || defaultGate)('brain_restore', gateInput, async () => doRestore(gateInput, ctx, fetchImpl), { ...ctx, _notesqPropose: true, _notesqProposal: card }, { preCardRefusal });
  } catch (err) {
    return { success: false, error: 'approval_gate_error', output: `Could not file the proposal (${(err && err.message) || 'gate error'}). Nothing was changed.` };
  }
  if (r && r.pending) {
    return { ...r, output: `Proposed, not applied: you are not this note's author, so a human must approve restoring note ${noteId} to revision ${rev} in Approvals (approval ${r.approvalId}). Nothing has been changed yet.` };
  }
  return r;
}

async function doRestore(input, ctx, fetchImpl) {
  const rev = Number(input.rev);
  const noteId = input.noteId.trim();
  // No client pre-check: the service checks expected_hash atomically with the restore (409 = conflict).
  const r = await call(fetchImpl, `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}/restore`, {
    method: 'POST',
    headers: headersFor(ctx),
    body: JSON.stringify({ rev, author_kind: 'agent', expected_hash: revisionOf(input) }),
  });
  if (r.unavailable) return { success: false, error: 'knowledge_brain_unavailable', unconfirmed: true, output: UNCONFIRMED };
  const refused = restoreRefusal(r, noteId);
  if (refused) return refused;
  const sealedR = sealedRefusal(r);
  if (sealedR) return sealedR;
  if (!r.res.ok) return { success: false, error: (r.json && r.json.error) || `http_${r.res.status}`, output: `Knowledge brain refused the restore (${(r.json && r.json.error) || r.res.status}).` };
  if (r.json && r.json.unchanged) return { success: true, output: `Note ${noteId.slice(0, 8)} already matches revision ${rev}; nothing changed.` };
  emitNotes('quox.notes.update', ctx, noteId, { content_hash: r.json && r.json.note && r.json.note.content_hash, rev: r.json && r.json.revision && r.json.revision.rev, via: 'brain_restore' });
  return { success: true, output: `Restored note ${noteId.slice(0, 8)} to revision ${rev} (recorded as a new revision, so this can be undone).` };
}

// ONE-BRAIN CX2: graph neighbours. Reads the brain's own GET /notes/:id, which
// scope-checks both link directions (an invisible target comes back with id null).
const NEIGHBOUR_CAP = 25;

async function brainNeighbours(input, ctx, { fetchImpl = fetch } = {}) {
  const bad = readPreflight(input, ctx);
  if (bad) return bad;
  const noteId = input.noteId.trim();
  const r = await call(fetchImpl, `${brainBase()}/notes/${encodeURIComponent(noteId)}`, { method: 'GET', headers: headersFor(ctx, { 'X-Quox-Source': 'agent' }) });
  if (r.unavailable) return { success: false, error: 'knowledge_brain_unavailable', output: 'Knowledge brain unavailable, could not complete the request.' };
  if (r.res.status === 404) return { success: false, error: 'not_found', output: `Note not found (or not visible to you): ${noteId}` };
  if (!r.res.ok) return { success: false, error: (r.json && r.json.error) || `http_${r.res.status}`, output: `Knowledge brain refused the neighbours lookup (${(r.json && r.json.error) || r.res.status}).` };
  if (!r.json || typeof r.json !== 'object') return { success: false, error: 'bad_response', output: 'Knowledge brain returned an unreadable response.' };
  const title = r.json.title || '(untitled)';
  const outAll = Array.isArray(r.json.outlinks) ? r.json.outlinks : [];
  const backAll = Array.isArray(r.json.backlinks) ? r.json.backlinks : [];
  const resolved = outAll.filter((l) => l && l.resolved && l.id);
  const dangling = outAll.filter((l) => l && !(l.resolved && l.id));
  const linksOut = resolved.slice(0, NEIGHBOUR_CAP).map((l) => ({ noteId: l.id, title: l.title || '(untitled)', type: l.type }));
  const danglingOut = dangling.slice(0, NEIGHBOUR_CAP).map((l) => ({ name: l.targetRaw || '(unnamed)', type: l.type }));
  const linkedFrom = backAll.slice(0, NEIGHBOUR_CAP).map((l) => ({ noteId: l.id, title: l.title || '(untitled)' }));
  const lines = [`Neighbours of "${title}" (noteId: ${noteId}):`, ''];
  lines.push(`Links out (${resolved.length} resolved, ${dangling.length} dangling):`);
  if (!outAll.length) lines.push('  none');
  linksOut.forEach((l) => lines.push(`  - ${l.title} (noteId: ${l.noteId})`));
  if (resolved.length > NEIGHBOUR_CAP) lines.push(`  [${resolved.length - NEIGHBOUR_CAP} more resolved links not shown]`);
  if (dangling.length) {
    lines.push(`  Dangling (target not found or not visible): ${danglingOut.map((d) => d.name).join(', ')}`);
    if (dangling.length > NEIGHBOUR_CAP) lines.push(`  [${dangling.length - NEIGHBOUR_CAP} more dangling links not shown]`);
  }
  lines.push('', `Linked from (${backAll.length}):`);
  if (!backAll.length) lines.push('  none');
  linkedFrom.forEach((l) => lines.push(`  - ${l.title} (noteId: ${l.noteId})`));
  if (backAll.length > NEIGHBOUR_CAP) lines.push(`  [${backAll.length - NEIGHBOUR_CAP} more backlinks not shown]`);
  return {
    success: true, noteId, title,
    linksOut, dangling: danglingOut, linkedFrom,
    counts: { linksOut: resolved.length, dangling: dangling.length, linkedFrom: backAll.length },
    output: lines.join('\n'),
  };
}

module.exports = { brainUpdate, brainDelete, brainRelated, brainHistory, brainRestore, brainNeighbours };
