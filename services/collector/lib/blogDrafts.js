'use strict';

/**
 * blogDrafts.js: BLOG-DRAFT. Put a blog draft into the blog publisher's hands, and never publish.
 *
 * A draft is a NotesQ note in the `blog-drafts` collection (revisioned, org-scoped, written through
 * the ONE notesqCall boundary, so the NotesQ licence, identity headers and AEE evidence all apply).
 * Submitting also files a HAND-OFF: one line in the publisher's slot (`getPublisherSlot(orgId)`, default
 * `seer`; slots are per org, so a test org's own `seer` slot is not the real one) and one inbox item "Blog draft ready for review: <title>" naming the note.
 *
 * What this module deliberately cannot do: publish, merge, touch the website repo or any website
 * path. It only ever writes NotesQ notes, posts a slot line and mints an inbox item. Publishing is
 * the publisher's governed pipeline after the owner's yes; the publisher then runs
 * `quox blog draft mark-published <id> --url ...`, which records the URL on the note and tells the
 * originating conversation and objective.
 *
 * Every dependency is injected (server.js wires the real ones), so this is testable without a
 * brain, a slot service or an inbox.
 */

const COLLECTION = 'blog-drafts';
const DEFAULT_SLOT = 'seer';
const MAX_BODY = 200000;
const MAX_TAGS = 10;
const ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const SLOT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STATUSES = ['draft', 'published'];

const link = (id) => `/notes?note=${id}`;

function oneLine(s, n) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
}

/** An error body is not data: map a non-2xx notes reply to a clear failure. */
function noteFailure(res, what) {
  const s = res && res.status;
  const e = (res && res.json && res.json.error) || `request failed (${s})`;
  if (s === 402) return { success: false, notLicensed: true, error: 'NotesQ is not licensed for this org, so a blog draft cannot be saved. Nothing was changed.' };
  if (s === 403) return { success: false, forbidden: true, error: `You are not allowed to ${what}.` };
  if (s === 404) return { success: false, notFound: true, error: 'Blog draft not found (or not visible to you).' };
  if (s === 409) return { success: false, conflict: true, error: 'The draft changed while it was being updated. Nothing was written; show it again and retry.' };
  return { success: false, error: `${what} failed: ${e}` };
}

// quox#2082: the published-drafts note is read in every later chat turn's prompt build; same order as the
// finished-objectives note's 8 s cap, so a slow Brain2 costs a turn seconds, never minutes.
const NOTE_READ_TIMEOUT_MS = 5000;

function createBlogDrafts({ notesCall, say, mintInbox, getPublisherSlot, audit }) {
  if (typeof notesCall !== 'function') throw new Error('createBlogDrafts requires notesCall');
  if (typeof say !== 'function') throw new Error('createBlogDrafts requires say');
  if (typeof mintInbox !== 'function') throw new Error('createBlogDrafts requires mintInbox');

  const call = (ctx, spec) => notesCall({ ctx, ...spec });

  function emit(ctx, intent, noteId, extra) {
    if (typeof audit !== 'function') return;
    try {
      // ids only, never the draft body or title (same rule as quox.notes.* evidence)
      audit({ from: `agent.${(ctx && ctx.agentId) || 'unknown'}`, type: 'action', intent, corr: noteId || null, payload: { orgId: ctx && ctx.orgId, userId: (ctx && ctx.userId) || null, noteId: noteId || null, ...(extra || {}) } });
    } catch (e) {
      console.error('[blog-draft] evidence emit failed:', e && e.message);
    }
  }

  function publisherSlot(ctx) {
    let v = null;
    try { v = getPublisherSlot ? getPublisherSlot(ctx.orgId) : null; } catch { v = null; }
    const slot = (typeof v === 'string' && v.trim()) || DEFAULT_SLOT;
    return SLOT_RE.test(slot) ? { slot } : { error: 'The blog publisher slot is not a valid slot name. Nothing was written.' };
  }

  function draftOf(n) {
    const p = n.properties || {};
    return {
      id: n.id,
      title: n.title,
      status: p.blog_status === 'published' ? 'published' : 'draft',
      url: p.blog_url || null,
      tags: Array.isArray(p.tags) ? p.tags : [],
      hero: p.blog_hero || null,
      slot: p.blog_slot || null,
      handoff_id: p.blog_handoff_id || null,
      origin_conversation: p.blog_origin_conversation || null,
      origin_objective: p.blog_origin_objective || null,
      published_at: p.blog_published_at || null,
      updated: n.updated_at || null,
      link: link(n.id),
    };
  }

  async function readDraft(ctx, id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return { fail: { success: false, error: 'a valid draft id is required' } };
    const res = await call(ctx, { method: 'GET', path: `/notesq/notes/${encodeURIComponent(id)}`, noteId: id });
    if (res.status !== 200) return { fail: noteFailure(res, 'read the draft') };
    const note = res.json && res.json.note;
    if (!note || !note.properties || note.properties.collection !== COLLECTION) {
      return { fail: { success: false, error: `Note ${id} is not a blog draft (it is not in the ${COLLECTION} collection).` } };
    }
    return { note };
  }

  async function writeProps(ctx, note, props) {
    return call(ctx, {
      method: 'PUT', path: `/notesq/notes/${encodeURIComponent(note.id)}`, intent: 'quox.notes.update', noteId: note.id, authored: true,
      body: { markdown: note.markdown || '', properties: props, base_hash: note.content_hash },
    });
  }

  async function submit(ctx, input) {
    const { title, markdown, hero, tags, origin } = input || {};
    const t = oneLine(title, 200);
    if (!t) return { success: false, error: 'title is required' };
    if (typeof markdown !== 'string' || !markdown.trim()) return { success: false, error: 'markdown is required (the draft body is empty)' };
    if (markdown.length > MAX_BODY) return { success: false, error: `draft too large: ${markdown.length} characters, the limit is ${MAX_BODY}` };
    if (hero !== undefined && hero !== null && (typeof hero !== 'string' || hero.length > 500)) return { success: false, error: 'hero must be a short string (an image path or URL)' };
    if (tags !== undefined && tags !== null && !Array.isArray(tags)) return { success: false, error: 'tags must be a list' };
    const tagList = [...new Set((tags || []).map((x) => oneLine(x, 40)).filter(Boolean))].slice(0, MAX_TAGS);
    const target = publisherSlot(ctx);
    if (target.error) return { success: false, error: target.error };
    const { slot } = target;

    const properties = { collection: COLLECTION, blog_status: 'draft' };
    if (tagList.length) properties.tags = tagList;
    if (hero) properties.blog_hero = hero;
    if (origin && typeof origin.conversationId === 'string' && origin.conversationId) properties.blog_origin_conversation = origin.conversationId.slice(0, 200);
    if (origin && typeof origin.objectiveId === 'string' && origin.objectiveId) properties.blog_origin_objective = origin.objectiveId.slice(0, 200);
    const md = /^\s*#\s+/.test(markdown) ? markdown : `# ${t}\n\n${markdown}`;

    const created = await call(ctx, {
      method: 'POST', path: '/notesq/notes', intent: 'quox.notes.create', scope: 'org', authored: true,
      body: { scope: 'org', markdown: md, properties },
    });
    if (created.status !== 201 && created.status !== 200) return noteFailure(created, 'save the blog draft');
    const note = (created.json && created.json.note) || {};
    if (!note.id) return { success: false, error: 'save the blog draft failed: the notes service returned no note id' };
    const noteTitle = note.title || t;
    emit(ctx, 'quox.blog.draft.submit', note.id, { slot });

    // The hand-off: a slot line AND an inbox item. Each is attempted and each failure is named.
    const handoff = { slot, slot_posted: false, slot_message_id: null, inbox_item_id: null };
    const failures = [];
    const text = [
      `Blog draft ready for review: ${noteTitle}`,
      `Note ${note.id} (${link(note.id)}), collection ${COLLECTION}. Submitted through Quox.`,
      tagList.length ? `Tags: ${tagList.join(', ')}.` : '',
      hero ? `Hero image: ${hero}.` : '',
      'This is a DRAFT only. Do not publish until the owner approves it. After the owner says yes, publish through the governed blog pipeline, then run:',
      `quox blog draft mark-published ${note.id} --url <published url>`,
    ].filter(Boolean).join('\n');
    try {
      const said = await say(ctx.orgId, slot, text, ctx);
      handoff.slot_posted = true;
      handoff.slot_message_id = (said && said.message && said.message.id) || null;
    } catch (e) {
      failures.push(`the slot post to ${slot} failed (${(e && e.message) || e})`);
    }
    const minted = await mintInbox({
      orgId: ctx.orgId,
      title: `Blog draft ready for review: ${noteTitle}`,
      bodyMd: `A blog draft was submitted for the publisher (slot \`${slot}\`).\n\n- Note: ${note.id} (${link(note.id)})\n- Collection: ${COLLECTION}\n\nIt is a draft. Nothing is published until you approve it and the publisher runs the governed pipeline.`,
      kind: 'info',
      priority: 'normal',
      payload: { type: 'blog_draft', note_id: note.id, slot, collection: COLLECTION },
    });
    if (minted && minted.ok) handoff.inbox_item_id = minted.itemId || null;
    else failures.push(`the inbox item was not filed (${(minted && minted.error) || 'unknown error'})`);

    const handoffId = handoff.inbox_item_id || handoff.slot_message_id || null;
    let recorded = false;
    if (handoffId) {
      try {
        const upd = await writeProps(ctx, { ...note, markdown: note.markdown || md }, { ...(note.properties || properties), blog_handoff_id: handoffId, blog_slot: slot });
        recorded = upd.status === 200;
        if (!recorded) failures.push('the hand-off id could not be recorded on the note');
      } catch (e) {
        failures.push(`the hand-off id could not be recorded on the note (${(e && e.message) || e})`);
      }
    }

    const base = { note_id: note.id, handoff_id: handoffId, slot, link: link(note.id), collection: COLLECTION, published: false, handoff, handoff_recorded: recorded };
    if (failures.length) {
      return { success: false, ...base, error: `The draft was saved as note ${note.id}, but ${failures.join('; and ')}. The hand-off is incomplete; nothing is published.` };
    }
    return { success: true, ...base };
  }

  async function list(ctx, { status, timeoutMs } = {}) {
    if (status && !STATUSES.includes(status)) return { success: false, error: `status must be one of ${STATUSES.join(', ')}` };
    const res = await call(ctx, { method: 'GET', path: '/notesq/notes', query: { collection: COLLECTION, scope: 'org', limit: 50 }, scope: 'org', ...(timeoutMs ? { timeoutMs } : {}) });
    if (res.status !== 200) return noteFailure(res, 'list blog drafts');
    let drafts = ((res.json && res.json.notes) || []).filter((n) => n.properties && n.properties.collection === COLLECTION).map(draftOf);
    if (status) drafts = drafts.filter((d) => d.status === status);
    return { success: true, count: drafts.length, drafts };
  }

  async function show(ctx, id) {
    const r = await readDraft(ctx, id);
    if (r.fail) return r.fail;
    return { success: true, draft: { ...draftOf(r.note), markdown: r.note.markdown || '' } };
  }

  async function markPublished(ctx, id, { url } = {}) {
    let u = null;
    try { u = new URL(String(url || '')); } catch { u = null; }
    if (!u || u.protocol !== 'https:') return { success: false, error: 'url must be the published https URL' };
    const r = await readDraft(ctx, id);
    if (r.fail) return r.fail;
    const p = r.note.properties || {};
    if (p.blog_status === 'published') {
      if (p.blog_url === u.href || p.blog_url === String(url)) return { success: true, already: true, url: p.blog_url };
      return { success: false, error: `Draft ${id} is already published at ${p.blog_url}. Nothing was changed.` };
    }
    const props = { ...p, blog_status: 'published', blog_url: String(url), blog_published_at: new Date().toISOString() };
    const upd = await writeProps(ctx, r.note, props);
    if (upd.status !== 200) return noteFailure(upd, 'record the published URL');
    emit(ctx, 'quox.blog.draft.published', id, { url: String(url) });
    const title = (upd.json && upd.json.note && upd.json.note.title) || r.note.title || id;
    const minted = await mintInbox({
      orgId: ctx.orgId,
      title: `Blog post published: ${title}`,
      bodyMd: `The blog draft "${title}" was published.\n\n- URL: ${url}\n- Note: ${id} (${link(id)})`,
      kind: 'info',
      priority: 'normal',
      payload: { type: 'blog_published', note_id: id, url: String(url), conversation_id: p.blog_origin_conversation || null, objective_id: p.blog_origin_objective || null },
    });
    const notified = { conversation_id: p.blog_origin_conversation || null, objective_id: p.blog_origin_objective || null, inbox_item_id: (minted && minted.ok && minted.itemId) || null };
    const out = { success: true, note_id: id, url: String(url), notified };
    if (!(minted && minted.ok)) out.warning = `Recorded as published, but the inbox notice was not filed (${(minted && minted.error) || 'unknown error'}).`;
    return out;
  }

  /**
   * The next turn of the originating conversation hears about drafts published since its last reply.
   * Pull, not push: idempotent without a marker (the same clock the finished-objectives note uses).
   * A failed read is returned as { error }, never as "nothing published".
   */
  async function publishedNoteFor(ctx, { conversationId, sinceMs = 0 } = {}) {
    if (!ctx || !ctx.orgId || !conversationId) return { note: '' };
    // quox#2082: this runs inside every later chat turn's prompt build, so the Brain2 read is bounded.
    const l = await list(ctx, { status: 'published', timeoutMs: NOTE_READ_TIMEOUT_MS });
    if (!l.success) return { note: '', error: l.error };
    const hits = l.drafts.filter((d) => d.origin_conversation === conversationId && Date.parse(d.published_at || '') > sinceMs).slice(0, 5);
    if (!hits.length) return { note: '' };
    const lines = hits.map((d) => `- "${oneLine(d.title, 80)}" is published: ${d.url}`);
    return { note: `## Blog drafts from this conversation that the publisher has published since your last reply (authoritative, from the draft record)\n${lines.join('\n')}\nSay so at the start of your answer, with the URL, in one plain sentence each.` };
  }

  return { submit, list, show, markPublished, publishedNoteFor };
}

module.exports = { createBlogDrafts, COLLECTION, DEFAULT_SLOT, MAX_BODY, NOTE_READ_TIMEOUT_MS };
