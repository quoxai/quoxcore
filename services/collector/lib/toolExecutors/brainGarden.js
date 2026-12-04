/**
 * brain_garden_apply (ONE-BRAIN CX6 gardener). Archives the user's own private
 * NotesQ notes that the brain proposed tidying (duplicates, stale notes). The
 * archive is the notebook's own reversible convention: frontmatter
 * `archived: true`, written as a normal revision (restorable in NotesQ).
 * Nothing is ever deleted.
 *
 * This file holds only the EFFECT. The approval boundary is the caller
 * (agentTools.js wraps this in withApprovalGate); this module must never be
 * reachable except through that wrapper.
 *
 * Per note: re-read it; skip (and report) a note that vanished, is not the
 * user's own private note, is already archived, or changed since the proposal
 * (content_hash differs from the hash recorded when the proposal was filed).
 * Never throws.
 *
 * QORTEX-VNEXT P7 merge: a duplicate proposal that names a keeperId MERGES.
 * For each duplicate, both notes are re-read and guarded as above; then the
 * duplicate's body is appended to the keeper under "## Merged from <title>
 * (<date>)" as a normal revision (skipped when the keeper already holds that
 * text, e.g. an exact duplicate), and only then is the duplicate archived. A
 * 409 on either write is a skip, never an overwrite. If the append landed but
 * the archive did not, that is reported plainly (merged_but_not_archived).
 * A duplicate proposal with no keeperId (cards filed before P7) stays
 * archive-only, as its card said. Stale and broken_link are archive-only.
 */

const { brainUrl } = require('../brainAddress.js');
const brainBase = () => brainUrl(); // CX-1 single registry-aware address
const SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || '';
const TIMEOUT_MS = 20000;
const MAX_NOTES = 20;
const KINDS = ['duplicate', 'stale', 'broken_link'];

function headersFor(ctx) {
  return {
    'Content-Type': 'application/json',
    'X-Service-Key': SERVICE_KEY,
    'X-Org-Id': String(ctx.orgId),
    'X-User-Id': String(ctx.userId),
    'X-User-Is-Admin': 'false',
  };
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

/** Shape check run BEFORE the approval gate so a malformed call never files a card. */
function validateGardenInput(input, ctx) {
  if (!ctx || !ctx.orgId) return { success: false, error: 'no_org_context', output: 'No org context for the knowledge brain.' };
  if (!ctx.userId) return { success: false, error: 'no_user_context', output: 'No user identity, so a private note cannot be archived.' };
  if (!input || input.action !== 'archive') return { success: false, error: 'invalid_action', output: "action must be 'archive'." };
  if (!KINDS.includes(input.proposalKind)) return { success: false, error: 'invalid_proposal_kind', output: `proposalKind must be one of ${KINDS.join(', ')}.` };
  const ids = input.noteIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_NOTES || !ids.every((x) => typeof x === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(x))) {
    return { success: false, error: 'invalid_note_ids', output: `noteIds must be 1 to ${MAX_NOTES} note ids.` };
  }
  if (new Set(ids).size !== ids.length) return { success: false, error: 'invalid_note_ids', output: 'noteIds must be unique.' };
  if (input.keeperId !== undefined && input.keeperId !== null) {
    const k = input.keeperId;
    // VULCAN on abb4e26d7: a keeper listed among the duplicates would be merged into itself and then archived,
    // the note the card says stays. Refuse it by name before anything is read or written.
    if (typeof k === 'string' && ids.includes(k)) {
      return { success: false, error: 'invalid_keeper', output: 'The note to keep is also listed as a duplicate to archive, so nothing was changed.' };
    }
    if (input.proposalKind !== 'duplicate' || typeof k !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(k)) {
      return { success: false, error: 'invalid_keeper', output: 'keeperId is only for duplicate proposals, must be a note id, and must not be one of the notes to archive.' };
    }
  }
  if (typeof input.reason !== 'string' || !input.reason.trim()) return { success: false, error: 'reason_required', output: 'reason is required so the approver knows why.' };
  return null;
}

const noteUrl = (id) => `${brainBase()}/notesq/notes/${encodeURIComponent(id)}`;
const bodyOf = (note) => (typeof note.markdown === 'string' ? note.markdown : String(note.body || ''));
const propsOf = (note) => note.properties || note.frontmatter || {};

/** Re-read one note and apply every guard. Returns { note } or a skip/fail result. */
async function readGuarded(noteId, expectedHash, ctx, fetchImpl) {
  const got = await call(fetchImpl, noteUrl(noteId), { method: 'GET', headers: headersFor(ctx) });
  if (got.unavailable) return { status: 'failed', reason: 'knowledge_brain_unavailable' };
  if (got.res.status === 404) return { status: 'skipped', reason: 'vanished' };
  if (!got.res.ok) return { status: 'failed', reason: (got.json && got.json.error) || `http_${got.res.status}` };
  const note = got.json && got.json.note;
  if (!note) return { status: 'failed', reason: 'bad_response' };
  if (note.scope !== 'user') return { status: 'skipped', reason: 'not_own_private_note' };
  if (propsOf(note).archived === true) return { status: 'skipped', reason: 'already_archived' };
  if (expectedHash && note.content_hash !== expectedHash) return { status: 'skipped', reason: 'changed_since_proposal' };
  return { note };
}

/** Optimistic-concurrency write on the hash just read; a 409 is a skip. */
async function writeNote(noteId, note, markdown, properties, ctx, fetchImpl) {
  const put = await call(fetchImpl, noteUrl(noteId), {
    method: 'PUT',
    headers: headersFor(ctx),
    body: JSON.stringify({ markdown, properties, base_hash: note.content_hash, author_kind: 'agent' }),
  });
  if (put.unavailable) return { status: 'failed', reason: 'unconfirmed_network' };
  if (put.res.status === 409) return { status: 'skipped', reason: 'changed_during_apply' };
  if (!put.res.ok) return { status: 'failed', reason: (put.json && put.json.error) || `http_${put.res.status}` };
  return { status: 'ok', content_hash: put.json && put.json.note && put.json.note.content_hash };
}

async function archiveNote(noteId, note, ctx, fetchImpl) {
  const w = await writeNote(noteId, note, bodyOf(note), { ...propsOf(note), archived: true }, ctx, fetchImpl);
  return w.status === 'ok' ? { status: 'archived', content_hash: w.content_hash } : w;
}

async function archiveOne(noteId, expectedHash, ctx, fetchImpl) {
  const g = await readGuarded(noteId, expectedHash, ctx, fetchImpl);
  if (!g.note) return g;
  return archiveNote(noteId, g.note, ctx, fetchImpl);
}

const norm = (t) => String(t || '').replace(/\r\n/g, '\n').trim();
const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'untitled';

/**
 * Merge one duplicate into the keeper, then archive it. keeperHash is the hash
 * the keeper must still have (recorded at proposal time, or our own last write).
 */
async function mergeOne(dupId, dupHash, keeperId, keeperHash, titles, ctx, fetchImpl, today) {
  const d = await readGuarded(dupId, dupHash, ctx, fetchImpl);
  if (!d.note) return d;
  const k = await readGuarded(keeperId, keeperHash, ctx, fetchImpl);
  if (!k.note) return { status: k.status, reason: k.status === 'skipped' ? `keeper_${k.reason}` : k.reason };
  const dupBody = norm(bodyOf(d.note));
  const keeperBody = bodyOf(k.note);
  let appended = false;
  let keeperNewHash = k.note.content_hash;
  if (dupBody && !norm(keeperBody).includes(dupBody)) {
    const title = oneLine(d.note.title || titles[dupId]);
    const merged = `${keeperBody.replace(/\s+$/, '')}\n\n## Merged from ${title} (${today})\n\n${dupBody}\n`;
    const w = await writeNote(keeperId, k.note, merged, propsOf(k.note), ctx, fetchImpl);
    if (w.status !== 'ok') return { status: w.status, reason: `keeper_${w.reason}` };
    appended = true;
    keeperNewHash = w.content_hash || '';
  }
  const a = await archiveNote(dupId, d.note, ctx, fetchImpl);
  if (a.status !== 'archived') {
    if (appended) return { status: 'failed', reason: `merged_but_not_archived (${a.reason})`, appended, keeperNewHash };
    return a;
  }
  return { status: 'archived', content_hash: a.content_hash, appended, keeperNewHash };
}

async function brainGardenApply(input, ctx, { fetchImpl = fetch, emit, now = Date.now } = {}) {
  const bad = validateGardenInput(input, ctx);
  if (bad) return bad;
  const hashes = input.expectedHashes && typeof input.expectedHashes === 'object' ? input.expectedHashes : {};
  const titles = input.titles && typeof input.titles === 'object' ? input.titles : {};
  const hashFor = (id) => (typeof hashes[id] === 'string' ? hashes[id] : '');
  const keeperId = input.proposalKind === 'duplicate' && typeof input.keeperId === 'string' ? input.keeperId : null;
  const today = new Date(now()).toISOString().slice(0, 10);
  let keeperHash = keeperId ? hashFor(keeperId) : '';
  const archived = [];
  const merged = [];
  const skipped = [];
  const failed = [];
  const emitNote = (id, hash) => { if (typeof emit === 'function') emit('quox.notes.update', ctx, id, { content_hash: hash, via: 'brain_garden_apply' }); };
  for (const id of input.noteIds) {
    let r;
    try {
      r = keeperId
        ? await mergeOne(id, hashFor(id), keeperId, keeperHash, titles, ctx, fetchImpl, today)
        : await archiveOne(id, hashFor(id), ctx, fetchImpl);
    } catch (err) {
      r = { status: 'failed', reason: `error: ${String((err && err.message) || err).slice(0, 120)}` };
    }
    if (r.appended) {
      // Our own write is the keeper's new expected hash for the next duplicate.
      keeperHash = r.keeperNewHash || '';
      emitNote(keeperId, r.keeperNewHash);
    }
    if (keeperId && (r.status === 'archived' || r.appended)) merged.push({ noteId: id, into: keeperId, appended: !!r.appended });
    if (r.status === 'archived') {
      archived.push(id);
      emitNote(id, r.content_hash);
    } else if (r.status === 'skipped') skipped.push({ noteId: id, reason: r.reason });
    else failed.push({ noteId: id, reason: r.reason });
  }
  const parts = [];
  if (keeperId) {
    const kt = oneLine(titles[keeperId] || keeperId.slice(0, 8));
    const appendedN = merged.filter((m) => m.appended).length;
    parts.push(`Merged ${merged.length} of ${input.noteIds.length} duplicate note(s) into "${kt}" (${appendedN} appended, ${merged.length - appendedN} already in the kept note) and archived ${archived.length}.`);
  } else {
    parts.push(`Archived ${archived.length} of ${input.noteIds.length} note(s) (${input.proposalKind}).`);
  }
  if (skipped.length) parts.push(`Skipped ${skipped.length}: ${skipped.map((s) => `${s.noteId.slice(0, 8)} ${s.reason}`).join(', ')}.`);
  if (failed.length) parts.push(`Failed ${failed.length}: ${failed.map((s) => `${s.noteId.slice(0, 8)} ${s.reason}`).join(', ')}.`);
  const half = failed.filter((f) => /^merged_but_not_archived/.test(f.reason));
  if (half.length) parts.push(`Not finished for ${half.length}: the keeper now holds the merged text, and the duplicate is still live (not archived). Archive it by hand or re-run the tidy-up.`);
  parts.push(keeperId
    ? 'Merging is reversible: the keeper and each duplicate have revisions restorable in NotesQ.'
    : 'Archiving is reversible: each note has a revision restorable in NotesQ.');
  const out = { success: failed.length === 0 && (archived.length > 0 || skipped.length > 0), archived, skipped, failed, output: parts.join(' ') };
  if (keeperId) out.merged = merged;
  return out;
}

module.exports = { brainGardenApply, validateGardenInput, MAX_NOTES, KINDS };
