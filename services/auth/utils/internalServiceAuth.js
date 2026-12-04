import { safeCompare } from './crypto.js';

function getClientIp(req) {
    return req?.ip || req?.connection?.remoteAddress || req?.socket?.remoteAddress || '';
}

export function isLocalInternalAddress(ip = '') {
    const match172 = String(ip).match(/^(?:::ffff:)?172\.(\d{1,3})\./);
    const secondOctet = match172 ? Number(match172[1]) : null;

    return ip === '127.0.0.1'
        || ip === '::1'
        || ip === '::ffff:127.0.0.1'
        || (secondOctet !== null && secondOctet >= 16 && secondOctet <= 31);
}

/**
 * The ONE shared constant-time service-key compare (VULCAN #447, quick win A).
 * Every internal gate that checks an X-Service-Key should call this instead of
 * a plain `!==`, which leaks through response timing how many leading bytes of
 * a guess are right. Delegates to safeCompare (crypto.timingSafeEqual on
 * equal-length buffers; a length mismatch compares the buffer with itself and
 * refuses). Missing, empty or non-string input on either side is refused.
 */
export function serviceKeyMatches(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    if (!provided || !expected) return false;
    return safeCompare(provided, expected);
}

export function hasValidInternalServiceKey(req, expectedKey = process.env.INTERNAL_SERVICE_KEY) {
    const serviceKey = req?.headers?.['x-service-key'];
    if (!expectedKey || !serviceKey) return false;
    return serviceKeyMatches(serviceKey, expectedKey);
}

/**
 * Gate for internal-only routes. Fails CLOSED (VULCAN #447, quick win B): an
 * unset INTERNAL_SERVICE_KEY used to authorise any keyless request from
 * loopback or a 172.16/12 docker bridge address ("local_fallback"), which
 * opened credential decrypt, TOTP, session-state and powers credential-env to
 * every process on the docker network. It now refuses with
 * reason 'service_key_not_configured' and status 503. The old
 * allowLocalFallbackWithoutKey option is accepted but ignored, so no caller can
 * reopen the keyless path.
 */
export function authorizeInternalServiceRequest(req, options = {}) {
    const {
        requireServiceKeyWhenConfigured = true,
    } = options;

    const expectedKey = process.env.INTERNAL_SERVICE_KEY;
    const clientIp = getClientIp(req);

    if (!expectedKey) {
        return { authorized: false, reason: 'service_key_not_configured', status: 503, clientIp };
    }

    if (hasValidInternalServiceKey(req, expectedKey)) {
        return { authorized: true, reason: 'service_key', clientIp };
    }

    if (!requireServiceKeyWhenConfigured && isLocalInternalAddress(clientIp)) {
        return { authorized: true, reason: 'local_with_configured_key', clientIp };
    }

    return { authorized: false, reason: 'missing_or_invalid_service_key', status: 403, clientIp };
}

/**
 * Send the refusal for a failed authorizeInternalServiceRequest() result:
 * 503 service_key_not_configured when the key is unset, otherwise the
 * historical 403 forbidden body.
 */
export function sendInternalAuthDenied(res, auth) {
    if (auth?.reason === 'service_key_not_configured') {
        return res.status(503).json({ error: 'service_key_not_configured', message: 'Service key not configured' });
    }
    return res.status(403).json({ error: 'forbidden', message: 'Internal endpoint only' });
}
