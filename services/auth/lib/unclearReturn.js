/**
 * READ-COLD (owner 2026-11-18: "sometimes i dont like the explanations in requests"): a person hands a card a SESSION or
 * AGENT filed back as unclear, with a short note. The card becomes status 'returned': never approved, never denied,
 * never read as either by any caller. The filer is told in its slot to rewrite it so it reads cold, and a per-session
 * clarity tally (filed / returned) is kept in decision_clarity_tally (migration 141).
 *
 * Which cards: a `quox ask` decision (always session-filed), or a plain approval card a session or agent filed. Never a
 * platform tool approval, a Bastion grant, a credential lease, an objective checkpoint, a QuoxPlan/callback card or a
 * run-linked card: those resume held work and keep their own approve / deny keys.
 */
import { isDecisionRow } from './openApprovals.js';
import { userRowIsNonHuman } from '../utils/principal.js';
import { isProposalSubjectItem } from './proposalSubject.js';

export const UNCLEAR_NOTE_MAX = 500;
export const UNCLEAR_ACTION = 'unclear';
export const RETURNED_STATUS = 'returned';
export const UNCLEAR_NEEDS_HUMAN = Object.freeze({ error: 'decision_needs_human', message: 'Only a person can return a card as unclear; an agent cannot' });
export const UNCLEAR_NOTE_REQUIRED = Object.freeze({ error: 'unclear_note_required', message: `Say what was unclear, in 1 to ${UNCLEAR_NOTE_MAX} characters` });
export const NOT_RETURNABLE = Object.freeze({
    error: 'not_returnable',
    message: 'Only a question or approval a session or agent filed can be returned as unclear. Platform tool approvals, Bastion, checkpoint and callback cards keep their own keys.',
});

// VULCAN: text that reaches a slot (Discord, Telegram, terminals) is inert: escape sequences (CSI, OSC), control,
// bidi-override and zero-width characters go before anything else; all patterns are linear.
const inert = (v) => String(v ?? '')
  .replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '')
  .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
  .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');
const oneLine = (v, n) => inert(v).replace(/\s+/g, ' ').trim().slice(0, n);
const parse = (json) => { try { return json ? JSON.parse(json) : null; } catch { return null; } };

/** The note, trimmed, or null when it is missing, blank or too long (never silently clipped: the person rewrites it). */
export function unclearNote(raw) {
    if (typeof raw !== 'string') return null;
    const t = raw.trim();
    if (!t || t.length > UNCLEAR_NOTE_MAX) return null;
    return t;
}

const PLATFORM_TYPES = new Set(['native_tool_approval', 'bastion_approval', 'credential_lease']);

/**
 * Can this card be returned as unclear? `creatorIsNonHuman` is whether the users row that created it is an agent.
 * An unreadable payload is refused (the strict case).
 */
export function isReturnableCard(item, { creatorIsNonHuman = false } = {}) {
    if (!item) return false;
    if (isDecisionRow(item)) return true;
    if (item.kind !== 'approval') return false;
    const p = item.payload_json ? parse(item.payload_json) : {};
    if (!p || typeof p !== 'object') return false;
    if (PLATFORM_TYPES.has(p.type)) return false;
    if (Object.prototype.hasOwnProperty.call(p, 'callback_url') || p.source === 'quoxplan' || p.source === 'objective_checkpoint') return false;
    if (p.approval_id || item.aee_correlation_id || item.run_id || item.quoxflow_execution_id || item.tasks_objective_id) return false;
    if (isProposalSubjectItem(item)) return false;
    return Boolean(oneLine(p.session, 60) || oneLine(p.agent, 60) || creatorIsNonHuman);
}

/** The tally key for a card: the filing session label, else the agent name, else agent:<creator id>. Lowercase. */
export function filerKeyOf(item, { creatorIsNonHuman = false } = {}) {
    const p = parse(item?.payload_json) || {};
    const label = oneLine(p.session, 60) || oneLine(p.agent, 60) || (creatorIsNonHuman && item?.created_by ? `agent:${item.created_by}` : '');
    return label ? label.toLowerCase() : null;
}

/** Is the users row that created this card an agent? false when unknown. */
export function creatorIsNonHuman(prepareFn, createdBy) {
    if (!createdBy) return false;
    try {
        const u = prepareFn(`SELECT actor_type, metadata_json FROM users WHERE id = ?`).get(createdBy);
        return u ? userRowIsNonHuman(u) : false;
    } catch { return false; }
}

/** Add one to the filed or returned count for a filer in an org. Best effort: a tally write never fails the card. */
export function bumpClarity(prepareFn, orgId, filer, field) {
    if (!orgId || !filer || (field !== 'filed' && field !== 'returned')) return false;
    const col = field === 'filed' ? 'filed_count' : 'returned_count';
    try {
        prepareFn(`
            INSERT INTO decision_clarity_tally (org_id, filer, ${col}, updated_at) VALUES (?, ?, 1, datetime('now'))
            ON CONFLICT(org_id, filer) DO UPDATE SET ${col} = ${col} + 1, updated_at = datetime('now')
        `).run(orgId, filer);
        return true;
    } catch (err) {
        console.error(`[Clarity] tally ${field} for ${filer} failed: ${err.message}`);
        return false;
    }
}

/** The org's tally, optionally for one session (case-insensitive). */
export function readClarity(prepareFn, orgId, session = null) {
    const want = session ? oneLine(session, 60).toLowerCase() : null;
    const rows = want
        ? prepareFn(`SELECT filer, filed_count, returned_count FROM decision_clarity_tally WHERE org_id = ? AND filer = ?`).all(orgId, want)
        : prepareFn(`SELECT filer, filed_count, returned_count FROM decision_clarity_tally WHERE org_id = ? ORDER BY returned_count DESC, filed_count DESC, filer ASC LIMIT 500`).all(orgId);
    return rows.map((r) => ({
        session: r.filer,
        filed: r.filed_count,
        returned: r.returned_count,
        returned_share: r.filed_count > 0 ? r.returned_count / r.filed_count : (r.returned_count > 0 ? 1 : 0),
    }));
}

/**
 * The slot post for a returned card, or null (no slot, not returned, not a person). Goes through the same collector
 * route as a decision answer, so the text must end with the status command and stay within 600 characters.
 */
export function decisionReturnedNotice(row, { isHuman = false, byName = null } = {}) {
    if (!row || isHuman !== true || row.status !== RETURNED_STATUS) return null;
    const p = parse(row.payload_json);
    if (!p) return null;
    const slot = oneLine(p.slot, 60).toLowerCase();
    if (!slot) return null;
    const r = parse(row.response_json) || {};
    const who = oneLine(byName || r.responded_by_name || 'a person', 60);
    const note = oneLine(r.comment, 300).replace(/[.!?\s]+$/, '');
    const title = oneLine(row.title, 80);
    const text = `Returned as unclear by ${who}: ${note}. Rewrite it so it reads cold and file it again. Question: "${title}". Read it with: quox ask status ${row.id}`;
    return { org_id: row.org_id, slot, decision_id: row.id, text };
}
