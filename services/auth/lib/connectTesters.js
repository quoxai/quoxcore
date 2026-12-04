/**
 * VAULT-OAUTH P2: the LIVE test a connect form runs BEFORE anything is stored (VULCAN V8).
 *
 *   mail (gmail, icloud, outlook, fastmail): IMAP LOGIN + LIST. Auth has no IMAP client, so the
 *     collector's InboxQ engine runs it (POST /api/internal/inboxq/connect/probe, service key);
 *     nothing is stored there either.
 *   slack: POST https://slack.com/api/auth.test (Slack answers 200 with ok:false on a bad token).
 *   github: GET https://api.github.com/user.
 *
 * Each tester -> { ok: true, ...facts } | { ok: false, reason }. The reason is plain words for the
 * person, scrubbed of every submitted field value; it is never logged with the fields.
 */

const TIMEOUT_MS = 20000;
const MAIL_PROVIDERS = ['gmail', 'icloud', 'outlook', 'fastmail'];

function signal() {
    try { return AbortSignal.timeout(TIMEOUT_MS); } catch { return undefined; }
}

/** Replace any submitted value (of 4+ chars) in a message with [hidden]. */
export function scrubSecrets(text, fields = {}) {
    let out = String(text ?? '');
    for (const v of Object.values(fields || {})) {
        if (typeof v !== 'string' || v.length < 4) continue;
        out = out.split(v).join('[hidden]');
    }
    return out;
}

const fail = (reason, fields) => ({ ok: false, reason: scrubSecrets(reason, fields) });

export async function testMail(fields, { fetchImpl = fetch, collectorUrl, serviceKey, orgId = null } = {}) {
    const host = fields?.imap_host;
    if (!host || !fields?.username || !fields?.password) return fail('The mail server address, email address and app password are all needed.', fields);
    let res;
    try {
        res = await fetchImpl(`${collectorUrl}/api/internal/inboxq/connect/probe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey || '' },
            body: JSON.stringify({ org_id: orgId, host, port: Number(fields.imap_port) || 993, user: fields.username, pass: fields.password }),
            signal: signal(),
        });
    } catch {
        return fail('Quox could not reach its mail engine to test the sign-in. Nothing was saved; try again in a minute.', fields);
    }
    const body = await res.json().catch(() => null);
    if (res.status === 402) return fail('InboxQ is not licensed for this organisation, so Quox cannot hold a mailbox here.', fields);
    if (!res.ok || !body) return fail('Quox could not test the sign-in just now. Nothing was saved; try again in a minute.', fields);
    if (!body.ok) return fail(body.reason || 'The mail server did not accept that sign-in.', fields);
    return { ok: true, folders: Number(body.folders) || 0 };
}

export async function testSlack(fields, { fetchImpl = fetch } = {}) {
    let res;
    try {
        res = await fetchImpl('https://slack.com/api/auth.test', {
            method: 'POST',
            headers: { Authorization: `Bearer ${fields?.bot_token || ''}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            signal: signal(),
        });
    } catch {
        return fail('Quox could not reach Slack to test the token. Nothing was saved.', fields);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok !== true) {
        const code = body && typeof body.error === 'string' ? ` (Slack said ${body.error.replace(/[^a-z_]/gi, '')})` : '';
        return fail(`Slack did not accept that bot token${code}. Nothing was saved.`, fields);
    }
    return { ok: true, team: typeof body.team === 'string' ? body.team : null };
}

export async function testGithub(fields, { fetchImpl = fetch } = {}) {
    let res;
    try {
        res = await fetchImpl('https://api.github.com/user', {
            method: 'GET',
            headers: { Authorization: `Bearer ${fields?.token || ''}`, Accept: 'application/vnd.github+json', 'User-Agent': 'quox-connect' },
            signal: signal(),
        });
    } catch {
        return fail('Quox could not reach GitHub to test the token. Nothing was saved.', fields);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || typeof body.login !== 'string') return fail(`GitHub did not accept that token (status ${res.status}). Nothing was saved.`, fields);
    return { ok: true, login: body.login };
}

/**
 * VAULT-OAUTH P6: Gmail after Google consent. XOAUTH2 IMAP LOGIN + LIST with the fresh access token,
 * through the same InboxQ probe (it takes access_token instead of pass). Host pinned to Gmail.
 */
export async function testGoogleMail(facts, { fetchImpl = fetch, collectorUrl, serviceKey, orgId = null } = {}) {
    const hidden = { access_token: facts?.access_token };
    if (!facts?.username || !facts?.access_token) return fail('Google did not name the mailbox.', hidden);
    let res;
    try {
        res = await fetchImpl(`${collectorUrl}/api/internal/inboxq/connect/probe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey || '' },
            body: JSON.stringify({ org_id: orgId, host: 'imap.gmail.com', port: 993, user: facts.username, access_token: facts.access_token }),
            signal: signal(),
        });
    } catch {
        return fail('Quox could not reach its mail engine to test the sign-in. Try again in a minute.', hidden);
    }
    const body = await res.json().catch(() => null);
    if (res.status === 402) return fail('InboxQ is not licensed for this organisation, so Quox cannot hold a mailbox here.', hidden);
    if (!res.ok || !body) return fail('Quox could not test the sign-in just now. Try again in a minute.', hidden);
    if (!body.ok) return fail(body.reason || 'Google refused the sign-in for this mailbox.', hidden);
    return { ok: true, folders: Number(body.folders) || 0 };
}

/** VAULT-OAUTH P6: Google Calendar after consent: list the calendars the person can read. */
export async function testGoogleCalendar(facts, { fetchImpl = fetch } = {}) {
    const hidden = { access_token: facts?.access_token };
    if (!facts?.access_token) return fail('Google did not give Quox access.', hidden);
    let res;
    try {
        res = await fetchImpl('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250&minAccessRole=reader', {
            method: 'GET',
            headers: { Authorization: `Bearer ${facts.access_token}`, Accept: 'application/json' },
            signal: signal(),
        });
    } catch {
        return fail('Quox could not reach Google Calendar to test the access.', hidden);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || !Array.isArray(body.items)) return fail(`Google Calendar did not accept the access (status ${res.status}).`, hidden);
    return { ok: true, calendars: body.items.length };
}

/** provider id -> tester(fields, { orgId }) with its family ('mail' | 'slack' | 'github' | 'calendar'). */
export function buildConnectTesters({
    fetchImpl = fetch,
    collectorUrl = process.env.COLLECTOR_URL || process.env.QUOX_COLLECTOR_URL || 'http://collector:9848',
    serviceKey = process.env.INTERNAL_SERVICE_KEY,
} = {}) {
    const mail = Object.assign((f, { orgId } = {}) => testMail(f, { fetchImpl, collectorUrl, serviceKey, orgId }), { family: 'mail' });
    const out = {};
    for (const p of MAIL_PROVIDERS) out[p] = mail;
    out.slack = Object.assign((f) => testSlack(f, { fetchImpl }), { family: 'slack' });
    out.github = Object.assign((f) => testGithub(f, { fetchImpl }), { family: 'github' });
    out.google_mail = Object.assign((f, { orgId } = {}) => testGoogleMail(f, { fetchImpl, collectorUrl, serviceKey, orgId }), { family: 'mail' });
    out.google_calendar = Object.assign((f) => testGoogleCalendar(f, { fetchImpl }), { family: 'calendar' });
    return out;
}

export default { testMail, testSlack, testGithub, testGoogleMail, testGoogleCalendar, buildConnectTesters, scrubSecrets };
