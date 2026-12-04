/**
 * QCX-8b — Outbound webhook delivery.
 *
 * Fire-and-forget contract: never throws, always resolves with a status
 * envelope. Caller (also fire-and-forget) doesn't need try/catch.
 *
 * Headers:
 *   Content-Type: application/json
 *   X-Quox-Event: <event-name>
 *   X-Quox-Signature: t=<unix>,v1=<hmac>
 */

'use strict';

const { signWebhookPayload } = require('./quoxchatWebhookSigner');
const { validateOutboundUrlResolved } = require('./channels/baseDriver');

function _isSafeUrl(url) {
  if (typeof url !== 'string') return false;
  return /^https?:\/\//i.test(url);
}

async function deliverWebhook({ url, secret, payload, timeoutMs = 5000 } = {}) {
  if (!_isSafeUrl(url)) {
    return { ok: false, error: 'unsafe or invalid URL scheme' };
  }
  // SSRF guard: the webhook URL is org-admin-configured, so it must not be
  // steerable at the cloud metadata endpoint, loopback, link-local, or any
  // internal/non-routable address. DNS-resolving check, same posture as the
  // sibling governanceWebhookDispatcher. redirect:'error' below stops a
  // public URL 302-ing the delivery onto an internal host.
  const egress = await validateOutboundUrlResolved(url);
  if (!egress.valid) {
    return { ok: false, error: `ssrf_blocked: ${egress.error}` };
  }
  const body = JSON.stringify(payload || {});
  const signed = signWebhookPayload({ secret: secret || '', body });
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Quox-Signature': signed.header,
        'X-Quox-Event': payload?.event || 'unknown',
        'User-Agent': 'QuoxChat-Webhook/1.0',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: resp.ok, status: resp.status };
  } catch (err) {
    return { ok: false, error: err?.message || 'network error' };
  }
}

module.exports = { deliverWebhook };
