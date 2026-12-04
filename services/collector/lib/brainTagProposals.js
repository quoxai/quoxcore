'use strict';

/**
 * brainTagProposals.js - QORTEX-VNEXT P7 topic tag proposals (pure, no I/O).
 *
 * For the caller's own UNTAGGED private NotesQ notes, suggest tags drawn ONLY
 * from tags that same person already uses on their own private notes. Nothing
 * is invented and no embeddings are used: a tag fits a note when the tag word
 * (case-insensitive, whole word, hyphen / space / underscore variants) appears
 * in the title at least once, or in the title and body together at least twice.
 *
 * Bounds: at most MAX_TAGS_PER_NOTE tags per note, MAX_NOTES_PER_BATCH notes
 * per batch. Deterministic: candidates are taken in note id order and tags are
 * ranked title hit first, then most hits, then alphabetically.
 *
 * The batch becomes ONE brain_tags_apply approval card (filed by the gardener
 * tick, lib/brainGardenerScheduler.js); the write happens only on approve
 * (lib/toolExecutors/brainTags.js).
 */

const MAX_TAGS_PER_NOTE = 3;
const MAX_NOTES_PER_BATCH = 20;
const MIN_TAG_LENGTH = 2;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normTag = (t) => String(t || '').trim().replace(/^#+/, '');
const tagKey = (t) => normTag(t).toLowerCase().split(/[-_\s]+/).filter(Boolean).join(' ');

function tagRegex(tag) {
  const parts = normTag(tag).split(/[-_\s]+/).filter(Boolean).map(escapeRe);
  if (!parts.length) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}_])${parts.join('[-_\\s]+')}(?![\\p{L}\\p{N}_])`, 'giu');
}

/** Whole-word, case-insensitive hits of a tag in text (hyphen/space/underscore variants). */
function countTagHits(tag, text) {
  const re = tagRegex(tag);
  if (!re || !text) return 0;
  const m = String(text).match(re);
  return m ? m.length : 0;
}

/** Tags on a note: the brain's indexed tags plus frontmatter tags. */
function tagsOf(n) {
  const out = [];
  if (Array.isArray(n && n.tags)) out.push(...n.tags);
  const p = (n && (n.properties || n.frontmatter)) || {};
  if (Array.isArray(p.tags)) out.push(...p.tags);
  else if (typeof p.tags === 'string' && p.tags.trim()) out.push(p.tags);
  return out.map(normTag).filter(Boolean);
}

/** The caller's own private note? A note that names another owner is never theirs. */
function isOwnPrivate(n, userId) {
  if (!n || n.scope !== 'user') return false;
  const owner = n.user_id || n.owner_user_id;
  return !(owner && userId && String(owner) !== String(userId));
}

/** The caller's own tag vocabulary, sorted by key. Display form: most used, then alphabetical. */
function buildVocabulary(notes, userId) {
  const forms = new Map(); // key -> Map(form -> count)
  for (const n of Array.isArray(notes) ? notes : []) {
    if (!isOwnPrivate(n, userId)) continue;
    for (const t of new Set(tagsOf(n))) {
      const k = tagKey(t);
      if (k.length < MIN_TAG_LENGTH) continue;
      if (!forms.has(k)) forms.set(k, new Map());
      const f = forms.get(k);
      f.set(t, (f.get(t) || 0) + 1);
    }
  }
  return [...forms.keys()].sort().map((k) => {
    const f = [...forms.get(k).entries()].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
    return f[0][0];
  });
}

const bodyOf = (n) => (typeof n.markdown === 'string' ? n.markdown : String(n.body || ''));

/**
 * Build one bounded batch. notes: the caller's notes (tagged ones feed the
 * vocabulary; untagged ones with a body are candidates). exclude: note ids
 * not to propose (already proposed recently).
 * Returns { noteIds, tags: {id: [tag]}, titles: {id: title}, expectedHashes: {id: hash} }.
 */
function proposeTagBatch({ notes, userId, exclude, maxPerNote = MAX_TAGS_PER_NOTE, maxNotes = MAX_NOTES_PER_BATCH } = {}) {
  const list = Array.isArray(notes) ? notes : [];
  const vocab = buildVocabulary(list, userId);
  const out = { noteIds: [], tags: {}, titles: {}, expectedHashes: {} };
  if (!vocab.length) return out;
  const skip = exclude instanceof Set ? exclude : new Set(exclude || []);
  const seen = new Set();
  const candidates = list
    .filter((n) => isOwnPrivate(n, userId) && n.id && !skip.has(n.id) && tagsOf(n).length === 0)
    .filter((n) => typeof n.markdown === 'string' || typeof n.body === 'string')
    .filter((n) => (seen.has(n.id) ? false : seen.add(n.id)))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const capNotes = Math.min(Math.max(Number(maxNotes) || 0, 0), MAX_NOTES_PER_BATCH);
  const capTags = Math.min(Math.max(Number(maxPerNote) || 0, 0), MAX_TAGS_PER_NOTE);
  for (const n of candidates) {
    if (out.noteIds.length >= capNotes) break;
    const title = String(n.title || '');
    const body = bodyOf(n);
    const fits = [];
    for (const tag of vocab) {
      const inTitle = countTagHits(tag, title);
      const total = inTitle + countTagHits(tag, body);
      if (inTitle >= 1 || total >= 2) fits.push({ tag, inTitle, total });
    }
    if (!fits.length) continue;
    fits.sort((a, b) => ((b.inTitle > 0) - (a.inTitle > 0)) || (b.total - a.total) || tagKey(a.tag).localeCompare(tagKey(b.tag)));
    out.noteIds.push(n.id);
    out.tags[n.id] = fits.slice(0, capTags).map((f) => f.tag);
    out.titles[n.id] = title;
    if (typeof n.content_hash === 'string' && n.content_hash) out.expectedHashes[n.id] = n.content_hash;
  }
  return out;
}

module.exports = {
  proposeTagBatch, countTagHits, buildVocabulary, tagsOf, tagKey, isOwnPrivate,
  MAX_TAGS_PER_NOTE, MAX_NOTES_PER_BATCH,
};
