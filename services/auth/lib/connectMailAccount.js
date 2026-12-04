/**
 * VAULT-OAUTH P2: after a mail credential is in the vault, register the InboxQ mailbox for the
 * person (owner = them). InboxQ lives in the collector; its internal route runs the same account
 * create handler as `quox mail connect`, including the real IMAP login check, with the person
 * passed as the trusted invocation (service key), never as a body field the handler would accept.
 *
 * -> { ok: true, account } | { ok: false, reason } (reason is plain words, no secret: only ids are sent)
 */
export async function registerMailAccount({ orgId, ownerUserId, credentialId, emailAddress }, {
    fetchImpl = fetch,
    collectorUrl = process.env.COLLECTOR_URL || process.env.QUOX_COLLECTOR_URL || 'http://collector:9848',
    serviceKey = process.env.INTERNAL_SERVICE_KEY,
} = {}) {
    let res;
    try {
        res = await fetchImpl(`${collectorUrl}/api/internal/inboxq/connect/account`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey || '' },
            body: JSON.stringify({ org_id: orgId, owner_user_id: ownerUserId, credential_id: credentialId, email_address: emailAddress || null }),
            signal: AbortSignal.timeout(30000),
        });
    } catch {
        return { ok: false, reason: 'Quox could not reach InboxQ to add the mailbox.' };
    }
    const body = await res.json().catch(() => null);
    if (res.ok && body && body.account) return { ok: true, account: body.account };
    if (res.status === 402) return { ok: false, reason: 'InboxQ is not licensed for this organisation.' };
    if (res.status === 409) return { ok: false, reason: 'That mailbox is already connected by someone else in this organisation.' };
    if (res.status === 422) return { ok: false, reason: 'InboxQ could not sign in to the mailbox with these details.' };
    return { ok: false, reason: 'InboxQ could not add the mailbox just now.' };
}

export default { registerMailAccount };
