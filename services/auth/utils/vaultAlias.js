// QuoxVault Phase 15: Vault namespace aliasing. /vault/* URLs are rewritten to /integrations/* so both
// prefixes work. Pure so it can be tested without booting the server (server.js applies it to req.url).
export function rewriteVaultAlias(url) {
    // Decode URL once to prevent double-encoding bypass
    const decoded = decodeURIComponent(url);
    // The org lease switch has its own router at /orgs/:orgId/vault/lease-enforcement and is NOT a
    // credential (FND_01M7TZYBYHEN2H8SFWHDV18VD1: aliased, it 404'd as "Integration credential not found").
    if (/\/orgs\/[^/]+\/vault\/lease-enforcement(\?|$)/.test(decoded)) return url;
    // /orgs/:orgId/vault/folders/* → /orgs/:orgId/credential-folders/*
    if (/\/orgs\/[^/]+\/vault\/folders/.test(decoded)) {
        return url.replace(/\/vault\/folders/, '/credential-folders');
    }
    // /orgs/:orgId/vault/* → /orgs/:orgId/integrations/*
    if (/\/orgs\/[^/]+\/vault(\/|$|\?)/.test(decoded)) {
        return url.replace(/\/vault/, '/integrations');
    }
    // /internal/vault/* → /internal/integrations/*
    if (/\/internal\/vault\//.test(decoded)) {
        return url.replace('/internal/vault/', '/internal/integrations/');
    }
    return url;
}
