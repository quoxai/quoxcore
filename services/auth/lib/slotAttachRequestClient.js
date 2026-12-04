/**
 * QUOXIDENTITY AS-13 (VULCAN): the lease mint's view of a person's typed attach request. The request is a slot
 * message the COLLECTOR holds, so the auth service asks it, over the internal service-key routes
 * /api/internal/slot-attach-requests/:id/verify and /consume (collector lib/slotAttachRequests.js). Fails closed:
 * an unreachable collector or an unreadable answer is 503, never a pass.
 *
 * -> { ok: true, request } | { ok: false, status, error }.
 */

const COLLECTOR_URL = process.env.COLLECTOR_URL || process.env.QUOX_COLLECTOR_URL || 'http://collector:9848';
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || '';

export const ATTACH_REQUEST_ID_RE = /^slotmsg_[0-9a-f]{24}$/;

async function callCollector(step, id, body) {
    let res;
    try {
        res = await fetch(`${COLLECTOR_URL}/api/internal/slot-attach-requests/${encodeURIComponent(id)}/${step}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(INTERNAL_SERVICE_KEY ? { 'x-service-key': INTERNAL_SERVICE_KEY } : {}) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
        });
    } catch (err) {
        console.warn(`[agent-attach] attach request ${step} unreachable: ${err.message}`);
        return { ok: false, status: 503, error: 'attach_request_check_unavailable' };
    }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (res.status === 200 && data && data.request && typeof data.request === 'object') return { ok: true, request: data.request };
    if ([400, 403, 404, 409, 410].includes(res.status)) {
        return { ok: false, status: res.status, error: (data && typeof data.error === 'string' && data.error) || 'attach_request_refused' };
    }
    return { ok: false, status: 503, error: 'attach_request_check_unavailable' };
}

export function verifyAttachRequest(id, body) { return callCollector('verify', id, body); }
export function consumeAttachRequest(id, body) { return callCollector('consume', id, body); }
