/**
 * OCULUS-FOUNDATIONS (quoxai/quox#1830): tell the asking session its question was answered.
 *
 * `quox ask --slot <s>` stores the slot on the decision payload and promises the answer is also posted there. Until
 * now only the quoxon window did that, and only for answers typed in it; a dashboard, CLI or bulk answer left the
 * asker polling. Once a HUMAN resolves a decision that names a slot, the auth service asks the collector (the slot
 * store's owner) to post ONE plain line into that slot, in the decision's own org. The collector refuses an unknown
 * slot and a repeat for the same decision, so a retry never double posts.
 *
 * The line carries the title, the chosen option and its label, and the status command. Never the free-text note or
 * decline reason: those are written for the owner's inbox, not for a shared slot.
 */

const DECISION_ANSWER_PATH = '/api/internal/slots/decision-answer';
const POST_TIMEOUT_MS = 4000;
const oneLine = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

function parse(json) {
    try { return json ? JSON.parse(json) : null; } catch { return null; }
}

/**
 * The slot post for a resolved decision row, or null when nothing should be posted (not a decision, not resolved,
 * no slot, or not resolved by a human). `row` needs id, org_id, kind, status, title, payload_json, response_json.
 * @returns {{org_id:string, slot:string, decision_id:string, text:string}|null}
 */
export function decisionAnswerNotice(row, { isHuman = false } = {}) {
    if (!row || isHuman !== true) return null;
    if (row.kind !== 'question' || row.status !== 'resolved') return null;
    const p = parse(row.payload_json);
    if (!p || p.type !== 'decision') return null;
    const slot = oneLine(p.slot, 60).toLowerCase();
    if (!slot) return null;
    const r = parse(row.response_json) || {};
    const act = String(r.action || '').toLowerCase();
    const title = oneLine(row.title, 200);
    const tail = `Read it with: quox ask status ${row.id}`;
    let text;
    if (act === 'deny' || act === 'denied') {
        text = `Your question "${title}" was declined. ${tail}`;
    } else {
        // A bulk yes on a yes/no card is stored as action 'approved' with no option: that is the y answer.
        const key = r.option ? String(r.option) : ((act === 'approve' || act === 'approved') && p.yn ? 'y' : null);
        if (!key) return null;
        const label = oneLine((p.options || []).find((o) => o && o.key === key)?.label, 120);
        text = `Your question "${title}" was answered: ${key}${label && label.toLowerCase() !== key.toLowerCase() ? ` (${label})` : ''}. ${tail}`;
    }
    return { org_id: row.org_id, slot, decision_id: row.id, text };
}

/**
 * Ask the collector to post the notice. Best effort: never throws, never changes the answer.
 * @returns {Promise<'posted'|'already_posted'|'unknown_slot'|'failed'>}
 */
export async function postDecisionAnswer(notice, { fetchImpl = globalThis.fetch } = {}) {
    const collectorUrl = process.env.COLLECTOR_URL || process.env.QUOX_COLLECTOR_URL || 'http://collector:9848';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
    try {
        const res = await fetchImpl(`${collectorUrl}${DECISION_ANSWER_PATH}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {}),
            },
            body: JSON.stringify(notice),
            signal: controller.signal,
        });
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        if (res.status === 404 && body?.error === 'unknown_slot') {
            console.warn(`[Decisions/SlotPost] ${notice.decision_id}: slot "${notice.slot}" does not exist in org ${notice.org_id}; nothing posted`);
            return 'unknown_slot';
        }
        if (!res.ok) {
            console.error(`[Decisions/SlotPost] ${notice.decision_id}: collector answered ${res.status}`);
            return 'failed';
        }
        return body?.already_posted ? 'already_posted' : 'posted';
    } catch (err) {
        console.error(`[Decisions/SlotPost] ${notice.decision_id}: ${err.message}`);
        return 'failed';
    } finally {
        clearTimeout(timer);
    }
}
