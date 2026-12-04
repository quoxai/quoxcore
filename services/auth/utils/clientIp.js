/**
 * The ONE way to derive a client IP for consent and audit records.
 *
 * VULCAN consent-ip: consent records stored the docker bridge gateway
 * (172.21.0.1) as the client, and logAudit trusted the LEFT-most
 * X-Forwarded-For entry, which the client itself controls. Rules:
 *
 *   1. Forwarding headers (X-Forwarded-For, then X-Real-IP) are read ONLY when
 *      the immediate socket peer is a trusted reverse proxy (loopback or the
 *      docker bridge range). A direct client is recorded as itself, whatever
 *      headers it sends.
 *   2. The chain is walked right to left, skipping trusted proxy hops; the
 *      first untrusted hop is the client. Left-most entries are client-written
 *      and never win over a hop a proxy appended.
 *   3. If every hop is internal (or an entry is not an IP), the result is
 *      null: an honest "unknown" beats recording a proxy's address.
 */

import net from 'node:net';

// Loopback plus the docker bridge pool (172.16.0.0/12 covers the default
// docker networks, incl. the 172.21.0.0/16 compose bridge).
const DEFAULT_TRUSTED_PROXY_CIDRS = Object.freeze([
    '127.0.0.0/8',
    '::1/128',
    '172.16.0.0/12',
]);

function normalizeIp(value) {
    if (typeof value !== 'string') return null;
    let ip = value.trim();
    if (!ip) return null;
    // "[2001:db8::1]:443" or "203.0.113.9:5678" forms some proxies emit.
    const bracketed = ip.match(/^\[([^\]]+)\](?::\d+)?$/);
    if (bracketed) ip = bracketed[1];
    else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(':'));
    if (/^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/i.test(ip)) ip = ip.slice(7);
    return net.isIP(ip) ? ip : null;
}

function buildBlockList(cidrs) {
    const list = new net.BlockList();
    for (const cidr of cidrs) {
        const [addr, bits] = String(cidr).split('/');
        const type = net.isIP(addr) === 6 ? 'ipv6' : 'ipv4';
        if (!net.isIP(addr)) continue;
        list.addSubnet(addr, Number(bits ?? (type === 'ipv6' ? 128 : 32)), type);
    }
    return list;
}

const DEFAULT_TRUSTED = buildBlockList(DEFAULT_TRUSTED_PROXY_CIDRS);

function isTrusted(list, ip) {
    return list.check(ip, net.isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

function headerValue(headers, name) {
    if (!headers) return '';
    const v = typeof headers.get === 'function' ? headers.get(name) : headers[name];
    return Array.isArray(v) ? v.join(',') : (v || '');
}

/**
 * @param {object} req Express/Node request (needs req.socket.remoteAddress).
 * @param {object} [opts]
 * @param {string[]} [opts.trustedProxyCidrs] override the trusted proxy set.
 * @returns {string|null} the client IP, or null when no real client IP is known.
 */
export function resolveClientIp(req, opts = {}) {
    if (!req) return null;
    const trusted = opts.trustedProxyCidrs ? buildBlockList(opts.trustedProxyCidrs) : DEFAULT_TRUSTED;
    const peer = normalizeIp(req.socket?.remoteAddress ?? req.connection?.remoteAddress);
    if (!peer) return null;
    if (!isTrusted(trusted, peer)) return peer;

    const xff = String(headerValue(req.headers, 'x-forwarded-for'));
    let hops = xff.split(',').map((h) => h.trim()).filter(Boolean);
    if (hops.length === 0) {
        const realIp = String(headerValue(req.headers, 'x-real-ip')).trim();
        if (realIp) hops = [realIp];
    }
    for (let i = hops.length - 1; i >= 0; i -= 1) {
        const hop = normalizeIp(hops[i]);
        if (!hop) return null; // unparseable entry: nothing left of it can be trusted
        if (!isTrusted(trusted, hop)) return hop;
    }
    return null;
}

export { DEFAULT_TRUSTED_PROXY_CIDRS };
export default resolveClientIp;
