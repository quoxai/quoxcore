/**
 * Read the one-time connect ticket from a /connect#t=<ticket> fragment (VAULT-OAUTH P5).
 * Tolerant of how links get bent in transit (trailing punctuation, percent-encoding, extra fragment
 * params), strict about what counts as a ticket: base64url characters only, at least the length the
 * auth service mints. Anything that is not a ticket stays out of the request.
 * Returns { ticket, problem }: problem is null, 'missing' (no ticket at all) or 'truncated' (cut short).
 */

/** 32 random bytes as base64url (services/auth/lib/connectTicket.js). */
export const TICKET_LENGTH = 43;

function decode(s) {
    try { return decodeURIComponent(s); } catch { return s; }
}

export function extractTicket(hash) {
    const raw = String(hash || '').replace(/^#/, '');
    const text = decode(raw);
    let run = '';
    for (const part of text.split('&')) {
        const m = /^\s*t=([A-Za-z0-9_-]*)/.exec(part);
        if (m) { run = m[1]; break; }
    }
    if (!run) return { ticket: null, problem: 'missing' };
    if (run.length < TICKET_LENGTH) return { ticket: null, problem: 'truncated' };
    return { ticket: run, problem: null };
}
