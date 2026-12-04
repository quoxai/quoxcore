/**
 * brain_tags_apply (QORTEX-VNEXT P7). Adds the proposed topic tags to the
 * user's own untagged private NotesQ notes, as a normal NotesQ revision
 * (frontmatter `tags`, base_hash optimistic concurrency, author 'agent').
 * Tags are only ever ADDED: an existing tag is never removed or replaced.
 *
 * This file holds only the EFFECT. The approval boundary is the caller
 * (agentTools.js wraps this in withApprovalGate); this module must never be
 * reachable except through that wrapper. Same shape as brainGarden.js.
 *
 * Per note: re-read it; skip (and report) a note that vanished, is not the
 * user's own private note, already has tags, or changed since the proposal
 * (content_hash differs from the hash recorded when the proposal was filed).
 * A 409 on write is a skip. Never throws.
 */

const { brainUrl } = require('../brainAddress.js');
const { tagsOf, MAX_TAGS_PER_NOTE, MAX_NOTES_PER_BATCH } = require('../brainTagProposals.js');

const brainBase = () => brainUrl();
const SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || '';
const TIMEOUT_MS = 20000;
const MAX_NOTES = MAX_NOTES_PER_BATCH;
const ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N}_\-/ +.#]{0,63}$/u;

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

/** Existing tags first, untouched; new ones appended once (case-insensitive). Add only. */
function mergeTags(existing, add) {
  const out = Array.isArray(existing) ? existing.slice() : (typeof existing === 'string' && existing ? [existing] : []);
  const have = new Set(out.map((t) => String(t).toLowerCase()));
  for (const t of Array.isArray(add) ? add : []) {
    const k = String(t).toLowerCase();
    if (have.has(k)) continue;
    have.add(k);
    out.push(t);
  }
  return out;
}

/** Shape check run BEFORE the approval gate so a malformed call never files a card. */
function validateTagsInput(input, ctx) {
  if (!ctx || !ctx.orgId) return { success: false, error: 'no_org_context', output: 'No org context for the knowledge brain.' };
  if (!ctx.userId) return { success: false, error: 'no_user_context', output: 'No user identity, so a private note cannot be tagged.' };
  const ids = input && input.noteIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_NOTES || !ids.every((x) => typeof x === 'string' && ID_RE.test(x))) {
    return { success: false, error: 'invalid_note_ids', output: `noteIds must be 1 to ${MAX_NOTES} note ids.` };
  }
  if (new Set(ids).size !== ids.length) return { success: false, error: 'invalid_note_ids', output: 'noteIds must be unique.' };
  const tags = input.tags;
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) return { success: false, error: 'invalid_tags', output: 'tags must map each noteId to its proposed tags.' };
  for (const id of ids) {
    const t = tags[id];
    if (!Array.isArray(t) || t.length < 1 || t.length > MAX_TAGS_PER_NOTE || !t.every((x) => typeof x === 'string' && TAG_RE.test(x))) {
      return { success: false, error: 'invalid_tags', output: `Each note needs 1 to ${MAX_TAGS_PER_NOTE} tags.` };
    }
  }
  const hashes = input.expectedHashes;
  if (!hashes || typeof hashes !== 'object' || !ids.every((id) => typeof hashes[id] === 'string' && hashes[id])) {
    return { success: false, error: 'expected_hashes_required', output: 'expectedHashes must give the content hash seen for every note.' };
  }
  return null;
}

async function tagOne(noteId, add, expectedHash, ctx, fetchImpl) {
  const url = `${brainBase()}/notesq/notes/${encodeURIComponent(noteId)}`;
  const got = await call(fetchImpl, url, { method: 'GET', headers: headersFor(ctx) });
  if (got.unavailable) return { status: 'failed', reason: 'knowledge_brain_unavailable' };
  if (got.res.status === 404) return { status: 'skipped', reason: 'vanished' };
  if (!got.res.ok) return { status: 'failed', reason: (got.json && got.json.error) || `http_${got.res.status}` };
  const note = got.json && got.json.note;
  if (!note) return { status: 'failed', reason: 'bad_response' };
  if (note.scope !== 'user') return { status: 'skipped', reason: 'not_own_private_note' };
  if (tagsOf(note).length > 0) return { status: 'skipped', reason: 'already_tagged' };
  if (note.content_hash !== expectedHash) return { status: 'skipped', reason: 'changed_since_proposal' };
  const props = note.properties || note.frontmatter || {};
  const put = await call(fetchImpl, url, {
    method: 'PUT',
    headers: headersFor(ctx),
    body: JSON.stringify({
      markdown: typeof note.markdown === 'string' ? note.markdown : String(note.body || ''),
      properties: { ...props, tags: mergeTags(props.tags, add) },
      base_hash: note.content_hash,
      author_kind: 'agent',
    }),
  });
  if (put.unavailable) return { status: 'failed', reason: 'unconfirmed_network' };
  if (put.res.status === 409) return { status: 'skipped', reason: 'changed_during_apply' };
  if (!put.res.ok) return { status: 'failed', reason: (put.json && put.json.error) || `http_${put.res.status}` };
  return { status: 'tagged', content_hash: put.json && put.json.note && put.json.note.content_hash };
}

async function brainTagsApply(input, ctx, { fetchImpl = fetch, emit } = {}) {
  const bad = validateTagsInput(input, ctx);
  if (bad) return bad;
  const tagged = [];
  const skipped = [];
  const failed = [];
  for (const id of input.noteIds) {
    let r;
    try {
      r = await tagOne(id, input.tags[id], input.expectedHashes[id], ctx, fetchImpl);
    } catch (err) {
      r = { status: 'failed', reason: `error: ${String(err && err.message).slice(0, 80)}` };
    }
    if (r.status === 'tagged') {
      tagged.push(id);
      if (typeof emit === 'function') {
        try { emit('quox.notes.update', ctx, id, { content_hash: r.content_hash, via: 'brain_tags_apply' }); } catch { /* evidence is best effort here, as in brainGarden */ }
      }
    } else if (r.status === 'skipped') skipped.push({ noteId: id, reason: r.reason });
    else failed.push({ noteId: id, reason: r.reason });
  }
  const parts = [`Tagged ${tagged.length} of ${input.noteIds.length} note(s).`];
  if (skipped.length) parts.push(`Skipped ${skipped.length}: ${skipped.map((s) => `${s.noteId.slice(0, 8)} ${s.reason}`).join(', ')}.`);
  if (failed.length) parts.push(`Failed ${failed.length}: ${failed.map((s) => `${s.noteId.slice(0, 8)} ${s.reason}`).join(', ')}.`);
  parts.push('Tags were only added, never removed; each note has a revision restorable in NotesQ.');
  return { success: failed.length === 0 && (tagged.length > 0 || skipped.length > 0), tagged, skipped, failed, output: parts.join(' ') };
}

module.exports = { brainTagsApply, validateTagsInput, mergeTags, MAX_NOTES };
