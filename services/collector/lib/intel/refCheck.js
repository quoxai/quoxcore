'use strict';

/**
 * QINTEL-R3: confirms an intel evidence ref points at a real row in an EXISTING store, in the caller's org.
 * The intel model keeps refs, never copies of the evidence.
 *   research_read  research_reads in aee.db (lib/researchProvenanceStore.js, the governed web_read record)
 *   aee_envelope   envelopes in aee.db (org_id column, migrations/aee/002); an untagged (NULL org) envelope has no
 *                  tenant, so no tenant may cite it
 *   opportunity    opportunities in proposals.db (lib/proposals/store.js), read only
 *   finding        security_findings in security.db (lib/securityFindings.js, FND_...)
 *   note           a NotesQ note, read through the ONE governed notesqCall (licence, visibility): async, so it is
 *                  createNoteRefCheck below, run before the write (store.preverifyRefs)
 * Other kinds return undefined (format-checked only). A store that is unavailable throws, so the write fails closed
 * (503) instead of accepting a ref nobody could check.
 */

const NOTE_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;

function createRefCheck({ getAeeDb, getProposalsDb, getSecurityDb }) {
  const one = (db, sql, args, what) => {
    if (!db) throw new Error(`${what} store unavailable`);
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(what);
    if (!exists) return false;
    return !!db.prepare(sql).get(...args);
  };
  const securityDb = () => (typeof getSecurityDb === 'function' ? getSecurityDb() : null);
  return function refCheck(orgId, kind, ref) {
    if (kind === 'research_read') return one(getAeeDb(), 'SELECT 1 FROM research_reads WHERE org_id = ? AND id = ?', [orgId, ref], 'research_reads');
    if (kind === 'aee_envelope') return one(getAeeDb(), 'SELECT 1 FROM envelopes WHERE org_id = ? AND id = ?', [orgId, ref], 'envelopes');
    if (kind === 'opportunity') return one(getProposalsDb(), 'SELECT 1 FROM opportunities WHERE org_id = ? AND id = ?', [orgId, ref], 'opportunities');
    if (kind === 'finding') return one(securityDb(), 'SELECT 1 FROM security_findings WHERE org_id = ? AND id = ?', [orgId, ref], 'security_findings');
    return undefined;
  };
}

/**
 * The note check: GET /notesq/notes/:id through notesqCall as the caller (org, person, never admin), so a note the
 * caller cannot see in their own org is "no such note". 200 yes, 404 no; anything else (not licensed, brain down,
 * an error) throws, so the write is a 503 rather than a guess. ctx is the intel route ctx (orgId, actorKind, userId,
 * actorId). Kinds other than note return undefined.
 */
function createNoteRefCheck({ getNotesqCall }) {
  return async function noteRefCheck(ctx, kind, ref) {
    if (kind !== 'note') return undefined;
    if (typeof ref !== 'string' || !NOTE_ID_RE.test(ref)) return false;
    const call = typeof getNotesqCall === 'function' ? getNotesqCall() : null;
    if (typeof call !== 'function') throw new Error('notes store unavailable');
    const human = ctx && ctx.actorKind === 'human';
    const res = await call({
      ctx: { orgId: ctx && ctx.orgId, userId: (ctx && ctx.userId) || null, isAdmin: false, actor: human ? 'human' : 'agent', agentId: human ? null : String((ctx && ctx.actorId) || 'intel') },
      method: 'GET',
      path: `/notesq/notes/${encodeURIComponent(ref)}`,
      noteId: ref,
    });
    const status = res && res.status;
    if (status === 200) return true;
    if (status === 404) return false;
    throw new Error(`notes store could not be read (${status})`);
  };
}

module.exports = { createRefCheck, createNoteRefCheck };
