// Server cap for POST /orgs/:orgId/inbox/bulk (services/auth/routes/inbox.js).
export const BULK_MAX_ITEMS = 100;

export function chunkIds(ids, size = BULK_MAX_ITEMS) {
    const out = [];
    for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
    return out;
}
