// QUOXPROPOSALS P1 (defence in depth): an inbox card that mirrors a QuoxFlow approval gate whose
// subject is a proposal revision is presentation only. The decision is taken on the proposal
// (the collector's POST /api/v1/proposals/:id/decisions, the single receipt writer) and QuoxFlow
// resumes from that receipt. The inbox decision paths refuse such a card BEFORE any side effect.

export const DECIDE_ON_PROPOSAL_PAGE = 'decide_on_proposal_page';

function payloadOf(item) {
    if (!item || typeof item.payload_json !== 'string' || !item.payload_json) return null;
    try {
        const p = JSON.parse(item.payload_json);
        return p && typeof p === 'object' ? p : null;
    } catch {
        return null;
    }
}

/** True when the item (an inbox_items row) is decided on a proposal, never in the inbox. */
export function isProposalSubjectItem(item) {
    if (!item) return false;
    if (item.kind === 'proposal') return true;
    const p = payloadOf(item);
    if (!p) return false;
    if (p.kind === 'proposal') return true;
    return !!(p.subject && typeof p.subject === 'object' && p.subject.type === 'proposal_revision');
}

function proposalIdOf(item) {
    const p = payloadOf(item);
    const id = p && p.subject && typeof p.subject.proposal_id === 'string' ? p.subject.proposal_id : null;
    return id && /^[A-Za-z0-9_.:-]{1,128}$/.test(id) ? id : null;
}

/** The 409 body: where to decide instead. */
export function decideOnProposalBody(item) {
    const id = proposalIdOf(item);
    return {
        error: DECIDE_ON_PROPOSAL_PAGE,
        message: `This card is decided on its proposal, not in the inbox: quox proposals show ${id || '<id>'}, then quox proposals decide.`,
        ...(id ? { proposal_id: id } : {}),
    };
}
