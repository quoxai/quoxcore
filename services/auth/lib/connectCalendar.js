/**
 * VAULT-OAUTH P6: after a Google Calendar credential is in the vault, register the Calendar-Q connection
 * for the person (owner = them). Calendar-Q lives in the collector; its service-key route creates the
 * connection on the person's primary calendar. Only ids and the address Google named are sent.
 *
 * -> { ok: true, connection } | { ok: false, reason } (plain words, no secret)
 */
export async function registerCalendarConnection({ orgId, ownerUserId, credentialId, accountLabel }, {
    fetchImpl = fetch,
    collectorUrl = process.env.COLLECTOR_URL || process.env.QUOX_COLLECTOR_URL || 'http://collector:9848',
    serviceKey = process.env.INTERNAL_SERVICE_KEY,
} = {}) {
    let res;
    try {
        res = await fetchImpl(`${collectorUrl}/api/internal/calendarq/connect/connection`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey || '' },
            body: JSON.stringify({ org_id: orgId, owner_user_id: ownerUserId, credential_id: credentialId, account_label: accountLabel || null }),
            signal: AbortSignal.timeout(30000),
        });
    } catch {
        return { ok: false, reason: 'Quox could not reach Calendar-Q to add the calendar.' };
    }
    const body = await res.json().catch(() => null);
    if (res.ok && body && body.connection) return { ok: true, connection: body.connection };
    if (res.status === 402) return { ok: false, reason: 'Calendar-Q is not licensed for this organisation.' };
    return { ok: false, reason: 'Calendar-Q could not add the calendar just now.' };
}

export default { registerCalendarConnection };
