/**
 * VAULT-OAUTH P1: one-time, person-only connect tickets ("connect my Gmail" by chat).
 *
 * Chat (or `quox vault connect`) mints a ticket for one person; the link opens a form for an
 * app password / token, or a provider consent. Properties (pattern of loginLinkTicket.js, plus
 * VULCAN's design conditions 2026-11-16):
 *   - 32 bytes of CSPRNG, base64url, only SHA-256 at rest, 10 minute TTL.
 *   - Bound to org + user + provider + kind. Minting is rate-limited per person.          (V6)
 *   - Open needs the bound person's session and swaps the ticket ONCE for a form token,
 *     so the ticket leaves the URL after the first load.                                  (V3)
 *   - Submit re-checks expiry, consumption, the session person and their membership in ONE
 *     transaction, and spends the ticket with a guarded UPDATE.                          (V2)
 *   - Every refusal is `public: 'invalid_or_expired'` (no oracle); `reason` is for the audit log.
 *
 * Times are stored as ISO strings and compared as epoch ms in JS, so `now` is injectable.
 */
import { createHash, randomBytes } from 'crypto';
import { ulid } from '../utils/helpers.js';

export const CONNECT_TICKET_TTL_MS = 10 * 60 * 1000;
export const CONNECT_MINT_LIMIT = 5;
const KINDS = new Set(['secret_form', 'oauth']);
const RESULT_STATUSES = new Set(['connected', 'failed']);
const PUBLIC_REFUSAL = 'invalid_or_expired';

const hash = (v) => createHash('sha256').update(v).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const iso = (ms) => new Date(ms).toISOString();
const refuse = (reason) => ({ ok: false, reason, public: PUBLIC_REFUSAL });

/** -> { ok: true, ticket (plaintext, return once), id, expiresAt } | { ok: false, reason: 'rate_limited' } */
export function mintConnectTicket(db, { orgId, userId, provider, kind, requestedBy = null, corr = null, now = Date.now() } = {}) {
    if (!orgId) throw new Error('mintConnectTicket requires an orgId');
    if (!userId) throw new Error('mintConnectTicket requires a userId');
    if (!provider || typeof provider !== 'string') throw new Error('mintConnectTicket requires a provider');
    if (!KINDS.has(kind)) throw new Error(`mintConnectTicket kind must be one of ${[...KINDS].join(', ')}`);
    return db.transaction(() => {
        const recent = db.prepare('SELECT COUNT(*) AS n FROM connect_tickets WHERE user_id = ? AND created_at > ?')
            .get(userId, iso(now - CONNECT_TICKET_TTL_MS)).n;
        if (recent >= CONNECT_MINT_LIMIT) return { ok: false, reason: 'rate_limited' };
        const ticket = token();
        const id = ulid();
        const expiresAt = iso(now + CONNECT_TICKET_TTL_MS);
        db.prepare(`
            INSERT INTO connect_tickets (id, org_id, user_id, provider, kind, ticket_hash, requested_by, corr, expires_at, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, orgId, userId, provider, kind, hash(ticket), requestedBy, corr, expiresAt, iso(now));
        return { ok: true, ticket, id, expiresAt };
    })();
}

/**
 * First load of the link, by a signed-in person. Swaps the ticket for a form token, once.
 * -> { ok: true, id, orgId, provider, kind, formToken, expiresAt } | refusal
 */
export function openConnectTicket(db, ticket, { sessionUserId, now = Date.now() } = {}) {
    if (!ticket || typeof ticket !== 'string') return refuse('missing');
    if (!sessionUserId) return refuse('no_session');
    const row = db.prepare('SELECT * FROM connect_tickets WHERE ticket_hash = ?').get(hash(ticket));
    if (!row) return refuse('unknown');
    if (row.user_id !== sessionUserId) return refuse('wrong_person');
    if (Date.parse(row.expires_at) <= now) return refuse('expired');
    if (row.consumed_at || row.opened_at) return refuse('already_opened');
    const formToken = token();
    const r = db.prepare(`
        UPDATE connect_tickets SET form_token_hash = ?, opened_at = ?, status = 'opened'
        WHERE id = ? AND opened_at IS NULL AND consumed_at IS NULL
    `).run(hash(formToken), iso(now), row.id);
    if (r.changes !== 1) return refuse('already_opened');
    return { ok: true, id: row.id, orgId: row.org_id, provider: row.provider, kind: row.kind, formToken, expiresAt: row.expires_at };
}

/**
 * The form submit. checkPerson(userId, orgId) -> { ok, reason? } is REQUIRED and runs inside the
 * same transaction as the guarded spend (still active, still human, still a member).
 * -> { ok: true, id, orgId, userId, provider, kind } | refusal
 */
export function submitConnectTicket(db, formToken, { sessionUserId, checkPerson, now = Date.now() } = {}) {
    if (typeof checkPerson !== 'function') throw new Error('submitConnectTicket requires checkPerson');
    if (!formToken || typeof formToken !== 'string') return refuse('missing');
    if (!sessionUserId) return refuse('no_session');
    return db.transaction(() => {
        const row = db.prepare('SELECT * FROM connect_tickets WHERE form_token_hash = ?').get(hash(formToken));
        if (!row) return refuse('unknown');
        if (row.user_id !== sessionUserId) return refuse('wrong_person');
        if (row.consumed_at) return refuse('consumed');
        if (Date.parse(row.expires_at) <= now) return refuse('expired');
        const person = checkPerson(row.user_id, row.org_id) || {};
        if (!person.ok) return refuse(person.reason || 'person_refused');
        const r = db.prepare(`
            UPDATE connect_tickets SET consumed_at = ?, status = 'submitted'
            WHERE id = ? AND consumed_at IS NULL AND user_id = ? AND expires_at > ?
        `).run(iso(now), row.id, sessionUserId, iso(now));
        if (r.changes !== 1) return refuse('consumed');
        return { ok: true, id: row.id, orgId: row.org_id, userId: row.user_id, provider: row.provider, kind: row.kind };
    })();
}

/**
 * Read-only lookup of an opened, unspent ticket by its form token, so the submit route can learn
 * the ticket's org and run the org's own gates (membership, SECRETS_WRITE) BEFORE the spend.
 * Grants nothing: submitConnectTicket re-checks every condition inside its own transaction.
 * -> { id, orgId, userId, provider, kind } | null
 */
export function peekConnectFormToken(db, formToken) {
    if (!formToken || typeof formToken !== 'string') return null;
    const row = db.prepare('SELECT id, org_id, user_id, provider, kind FROM connect_tickets WHERE form_token_hash = ? AND consumed_at IS NULL').get(hash(formToken));
    return row ? { id: row.id, orgId: row.org_id, userId: row.user_id, provider: row.provider, kind: row.kind } : null;
}

/** After the live test: status 'connected' | 'failed', plain-words summary, the vault credential on success only. */
export function recordConnectResult(db, id, { status, summary = null, credentialId = null, now = Date.now() } = {}) {
    if (!RESULT_STATUSES.has(status)) throw new Error(`recordConnectResult status must be one of ${[...RESULT_STATUSES].join(', ')}`);
    return db.prepare(`
        UPDATE connect_tickets SET status = ?, summary = ?, credential_id = ?, finished_at = ?
        WHERE id = ? AND consumed_at IS NOT NULL
    `).run(status, summary, status === 'connected' ? credentialId : null, iso(now), id).changes === 1;
}

/** The ticket's own person only; never ticket material. -> status object | null */
export function getConnectTicketStatus(db, id, { userId, orgId, now = Date.now() } = {}) {
    const row = db.prepare('SELECT * FROM connect_tickets WHERE id = ? AND user_id = ? AND org_id = ?').get(id, userId, orgId);
    if (!row) return null;
    const unspentAndDead = !row.consumed_at && Date.parse(row.expires_at) <= now;
    return {
        id: row.id,
        provider: row.provider,
        kind: row.kind,
        status: unspentAndDead ? 'expired' : row.status,
        summary: row.summary,
        credential_id: row.credential_id,
        expires_at: row.expires_at,
        created_at: row.created_at,
        finished_at: row.finished_at,
    };
}

/**
 * The person's newest ticket for one provider, in this org only (the chat never saw the ticket id, e.g. the
 * person made the link with the CLI). `provider` is one stored name or a list of them (gmail covers gmail and
 * google_mail); the newest across the list wins. Same status object as getConnectTicketStatus, which it reuses.
 * -> object | null
 */
export function getLatestConnectTicketStatus(db, { userId, orgId, provider, now = Date.now() } = {}) {
    const names = (Array.isArray(provider) ? provider : [provider]).filter((p) => typeof p === 'string' && p);
    if (!userId || !orgId || names.length === 0) return null;
    const row = db.prepare(`
        SELECT id FROM connect_tickets WHERE user_id = ? AND org_id = ? AND provider IN (${names.map(() => '?').join(', ')})
        ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(userId, orgId, ...names);
    if (!row) return null;
    return getConnectTicketStatus(db, row.id, { userId, orgId, now });
}

/** Housekeeping: drop tickets dead for more than a day. */
export function pruneConnectTickets(db, { now = Date.now() } = {}) {
    return db.prepare('DELETE FROM connect_tickets WHERE expires_at < ?').run(iso(now - 24 * 60 * 60 * 1000)).changes;
}

export default {
    mintConnectTicket, openConnectTicket, peekConnectFormToken, submitConnectTicket, recordConnectResult,
    getConnectTicketStatus, getLatestConnectTicketStatus, pruneConnectTickets, CONNECT_TICKET_TTL_MS, CONNECT_MINT_LIMIT,
};
