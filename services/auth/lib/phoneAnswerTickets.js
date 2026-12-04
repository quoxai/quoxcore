/**
 * QUOX-VOICE-OUTBOUND P6 S1: single-use phone-answer tickets for `quox ask` decision cards.
 *
 * The voice bridge mints a ticket for ONE card, the caller proves the org's phone PIN (the Twilio vault credential's
 * telephony_pin field) against it, and only then can the ticket read the card and answer it once. The routes live on
 * internalRouter in routes/inbox.js (they need the shared decision side-effect chain there); this module holds the
 * ticket store, the PIN source and the constant-time checks.
 *
 * Invariants (VULCAN): the ticket secret is returned once and only its sha256 is stored; the digits are never logged,
 * echoed or stored; an absent or empty vault PIN fails closed; an attempt is SPENT before the comparison runs, so
 * parallel guesses cannot get more than MAX_PIN_ATTEMPTS comparisons; at MAX_PIN_ATTEMPTS wrong the ticket is dead.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ulid } from 'ulid';
import { getDb } from '../db/index.js';
import { listCredentials, getDecryptedCredential } from '../db/integrations.js';
import { writeCredentialReleaseAudit } from './credentialReleaseAudit.js';

export const TICKET_TTL_MS = 20 * 60 * 1000;
export const MAX_PIN_ATTEMPTS = 3;
const MAX_DIGITS = 16;

const sha256 = (s) => createHash('sha256').update(String(s), 'utf8').digest();
const sha256hex = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

/** Constant-time equality of two strings (hashed first, so the buffers are always equal length). */
export function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    return timingSafeEqual(sha256(a), sha256(b));
}

/**
 * The org's phone PIN from the vault: the org-level Twilio credential's telephony_pin field. Every read is
 * release-audited (via 'voice-question-pin'); the value is never logged. '' (fail closed) when absent.
 */
export async function vaultTelephonyPin(orgId, { db } = {}) {
    if (!orgId) return '';
    const rows = listCredentials(orgId, { integration_type: 'twilio', scope_id: null });
    const row = rows[0];
    if (!row) return '';
    const cred = getDecryptedCredential(row.id);
    if (!cred || cred.org_id !== orgId || !cred.credentials) return '';
    writeCredentialReleaseAudit({
        db, orgId: cred.org_id, credentialId: cred.id, integrationType: cred.integration_type,
        label: cred.label, authType: cred.auth_type, callerService: 'auth', via: 'voice-question-pin',
    });
    const pin = cred.credentials.telephony_pin;
    return typeof pin === 'string' ? pin : (typeof pin === 'number' ? String(pin) : '');
}

let pinSource = vaultTelephonyPin;
/** Test seam: replace where the PIN comes from. resetPinSource() restores the vault. */
export function setPinSource(fn) { pinSource = typeof fn === 'function' ? fn : vaultTelephonyPin; }
export function resetPinSource() { pinSource = vaultTelephonyPin; }

/** True only when the vault PIN is non-empty and the digits equal it (constant time). Never logs either. */
export async function pinMatches(orgId, digits) {
    if (typeof digits !== 'string' || !/^[0-9]{1,16}$/.test(digits) || digits.length > MAX_DIGITS) return false;
    let expected = '';
    try { expected = await pinSource(orgId); } catch { expected = ''; }
    if (typeof expected !== 'string' || !expected) return false;
    return constantTimeEqual(expected, digits);
}

/** Mint one ticket. Returns { ticket_id, ticket_secret, expires_at }; the secret is not stored. */
export function mintTicket({ orgId, itemId, now = Date.now(), db = getDb() }) {
    const id = `pat_${ulid()}`;
    const secret = randomBytes(32).toString('hex');
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + TICKET_TTL_MS).toISOString();
    db.prepare(`
        INSERT INTO phone_answer_tickets (id, org_id, item_id, secret_hash, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, orgId, itemId, sha256hex(secret), createdAt, expiresAt);
    return { ticket_id: id, ticket_secret: secret, expires_at: expiresAt };
}

/**
 * Load a ticket by id + secret and check it is live (not expired, dead or used).
 * Returns { ok:true, ticket } or { ok:false, status, error }. A missing ticket and a wrong secret look the same.
 */
export function loadLiveTicket({ ticketId, ticketSecret, now = Date.now(), db = getDb() }) {
    if (typeof ticketId !== 'string' || !ticketId || typeof ticketSecret !== 'string' || !ticketSecret) {
        return { ok: false, status: 400, error: 'ticket_required' };
    }
    const t = db.prepare('SELECT * FROM phone_answer_tickets WHERE id = ?').get(ticketId);
    const presented = sha256hex(ticketSecret);
    // Compare even when the row is missing so a miss and a mismatch cost the same.
    const match = constantTimeEqual(t ? t.secret_hash : '0'.repeat(64), presented);
    if (!t || !match) return { ok: false, status: 403, error: 'ticket_invalid' };
    if (t.used_at) return { ok: false, status: 409, error: 'ticket_used', ticket: t };
    if (t.dead_at) return { ok: false, status: 403, error: 'ticket_dead', ticket: t };
    if (!(Date.parse(t.expires_at) > now)) return { ok: false, status: 403, error: 'ticket_expired', ticket: t };
    return { ok: true, ticket: t };
}

/**
 * Spend one PIN attempt BEFORE comparing (atomic): refused when the ticket is already verified, dead, used,
 * expired or out of attempts. Returns the attempt count after spending, or null when nothing was spent.
 */
export function spendPinAttempt({ ticketId, now = Date.now(), db = getDb() }) {
    const nowIso = new Date(now).toISOString();
    const info = db.prepare(`
        UPDATE phone_answer_tickets SET pin_attempts = pin_attempts + 1
        WHERE id = ? AND pin_attempts < ? AND pin_verified_at IS NULL AND dead_at IS NULL AND used_at IS NULL AND expires_at > ?
    `).run(ticketId, MAX_PIN_ATTEMPTS, nowIso);
    if (info.changes !== 1) return null;
    return db.prepare('SELECT pin_attempts FROM phone_answer_tickets WHERE id = ?').get(ticketId).pin_attempts;
}

/** A wrong PIN: kill the ticket once the attempts are spent. */
export function recordWrongPin({ ticketId, attempts, now = Date.now(), db = getDb() }) {
    if (attempts >= MAX_PIN_ATTEMPTS) {
        db.prepare('UPDATE phone_answer_tickets SET dead_at = ? WHERE id = ? AND dead_at IS NULL').run(new Date(now).toISOString(), ticketId);
    }
    return Math.max(0, MAX_PIN_ATTEMPTS - attempts);
}

/** A right PIN: mark verified and bind the call. False when the ticket died or changed in the meantime. */
export function recordVerifiedPin({ ticketId, callSid, now = Date.now(), db = getDb() }) {
    const nowIso = new Date(now).toISOString();
    const info = db.prepare(`
        UPDATE phone_answer_tickets SET pin_verified_at = ?, call_sid = ?
        WHERE id = ? AND pin_verified_at IS NULL AND dead_at IS NULL AND used_at IS NULL AND expires_at > ?
    `).run(nowIso, callSid, ticketId, nowIso);
    return info.changes === 1;
}

/** Inside the answer transaction: mark the ticket used. True only for the one call that wins. */
export function consumeTicket({ ticketId, callSid, now = Date.now(), db = getDb() }) {
    const nowIso = new Date(now).toISOString();
    const info = db.prepare(`
        UPDATE phone_answer_tickets SET used_at = ?
        WHERE id = ? AND call_sid = ? AND pin_verified_at IS NOT NULL AND dead_at IS NULL AND used_at IS NULL AND expires_at > ?
    `).run(nowIso, ticketId, callSid, nowIso);
    return info.changes === 1;
}

/** A call sid as the bridge sends it (Twilio CA..., bounded); anything else is refused. */
export function validCallSid(v) {
    return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
}
