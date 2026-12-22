/**
 * NQ-KUMA-4 (quox#2217): register an existing Quox Kuma alert hook INSIDE Uptime Kuma as a webhook notification.
 *
 *   connect : kuma_hook_connect  -> addNotification {type webhook, the hook URL, X-Quox-Kuma-Secret header,
 *                                   isDefault true, applyExisting false}                (MEDIUM, quox.kuma.hook.connect)
 *
 * `quox kuma hooks create` mints a hook and shows its secret once; the collector keeps only a HASH. So the effect
 * cannot reuse that secret: after a human approves, it rotates the hook secret just in time and hands the new one
 * straight to Kuma over the admin socket (the same shape as WAZ-6 `quox wazuh hooks install`). If Kuma refuses, the
 * previous hash is put back. If a Kuma webhook already posts to this hook path, it is reported and NOTHING changes
 * (no second notification, no rotation). The secret is never in the approval input or card, a result, a log line
 * or the AEE envelope.
 *
 * Same boundary as the other Kuma writes (kumaGated.runGated -> withApprovalGate; kuma_hook_connect is in
 * AGENT_ALWAYS_PROPOSE_TOOLS). The hook is looked up in the caller's org BEFORE any approval is filed, so another
 * org's hook id is not_found and no card is raised for it; the effect re-checks the org when it rotates.
 *
 * Existing monitors are not touched (applyExisting false): `quox kuma monitors wire-alerts <id>` attaches the new
 * default notification per monitor, one approval each; monitors added later get it as a default.
 */

'use strict';

const { KumaAdminError } = require('./adminClient');
const gated = require('./kumaGated');
const alertsStore = require('./kumaAlerts');

const HOOK_OPS = Object.freeze({
  connect: { tool: 'kuma_hook_connect', intent: 'quox.kuma.hook.connect', risk: 'MEDIUM', corr: 'KUMA_HOOK_CONNECT' },
});
const HOOK_ID_RE = /^kh_[0-9a-f]{16}$/;
const hookPathOf = (id) => `/api/v1/kuma/hooks/${id}`;

const invalid = (m) => new KumaAdminError('invalid_input', m);

/** The collector base URL Kuma posts to: the given one, else COLLECTOR_LAN_URL / COLLECTOR_PUBLIC_URL. */
function collectorBase(a, deps) {
  const allowHttp = a.allow_http === true || a.allow_http === 'true';
  let raw = typeof a.collector_url === 'string' ? a.collector_url.trim() : '';
  if (!raw) {
    const { resolveCollectorEventUrl } = require('../collectorUrls');
    raw = String(resolveCollectorEventUrl({ env: deps.env || process.env }) || '').trim().replace(/\/+$/, '');
  }
  if (!raw) throw invalid('collector_url is required: the base URL Uptime Kuma reaches Quox on (for example https://quox.example:9848). This collector has no COLLECTOR_LAN_URL or COLLECTOR_PUBLIC_URL to default to.');
  const { normaliseCollectorUrl } = require('../wazuhHookInstall');
  const base = normaliseCollectorUrl(raw.replace(/\/+$/, ''), { allowHttp });
  if (!base) {
    if (/^\s*http:/i.test(raw)) throw invalid('plain http sends the hook secret unencrypted: it needs allow_http (--allow-http) and a private LAN IP address, otherwise use https');
    throw invalid('collector_url must be an https base URL (or LAN http with allow_http) with no credentials, path, query or fragment, for example https://quox.example:9848');
  }
  return { base, allowHttp: base.startsWith('http:') };
}

function findHook(a, orgId, hookId) {
  let list;
  try { list = a.listHooks(orgId); } catch { throw new KumaAdminError('store_unavailable', 'The Kuma alert hook store is unavailable'); }
  const h = (list || []).find((x) => x.hookId === hookId);
  if (!h) throw new KumaAdminError('not_found', `hook ${hookId} not found in this organisation (list them with quox kuma hooks list)`);
  return h;
}

const SPEC = {
  ops: HOOK_OPS,
  key: 'notification',
  async buildInput(op, args, ctx, deps) {
    const a = args || {};
    const hookId = typeof a.hook_id === 'string' ? a.hook_id.trim() : '';
    if (!HOOK_ID_RE.test(hookId)) throw invalid('hook_id must be a Kuma alert hook id (kh_ and 16 hex characters) from quox kuma hooks list');
    const hook = findHook(deps.alerts || alertsStore, ctx.orgId, hookId);
    const { base, allowHttp } = collectorBase(a, deps);
    const name = `Quox alerts (${hook.label || hook.hookId})`.slice(0, 80);
    return { hook_id: hookId, collector_url: base, ...(allowHttp ? { allow_http: true } : {}), name };
  },
  perform: async (op, input, client, deps = {}, eCtx = {}) => {
    const a = deps.alerts || alertsStore;
    const hookPath = hookPathOf(input.hook_id);
    const url = `${input.collector_url}${hookPath}`;
    let rot = null;
    let r;
    try {
      r = await client.addQuoxHookNotification({
        name: input.name,
        url,
        hookPath,
        // Called only when Kuma has no notification for this hook yet, inside the approved effect.
        mintSecret: () => {
          rot = a.rotateHookSecretWithUndo(eCtx.orgId, input.hook_id);
          if (!rot) throw new KumaAdminError('not_found', `hook ${input.hook_id} not found in this organisation`);
          const s = rot.secret;
          rot.secret = null;
          return s;
        },
      });
    } catch (err) {
      // A timeout may mean Kuma saved it: keep the new secret (re-running connect then finds the notification).
      // Anything else means Kuma does not hold it: the previous secret keeps working.
      if (rot && !(err instanceof KumaAdminError && err.code === 'timeout')) { try { rot.undo(); } catch { /* reported below */ } }
      throw err;
    }
    return {
      hook_id: input.hook_id,
      notification_id: r.id ?? null,
      notification_name: r.name ?? null,
      created: !!r.created,
      is_default: !!r.isDefault,
      secret_rotated: !!r.created,
      hook_url: url,
      message: r.created
        ? `Uptime Kuma now posts alerts to ${url} (notification ${r.id ?? '?'}, default on for new monitors). The hook secret was rotated into Kuma; the one shown at create no longer works. Attach it to existing monitors with quox kuma monitors wire-alerts <id>.`
        : `Uptime Kuma already has notification ${r.id ?? '?'} posting to this hook; nothing was added and the secret was not changed.${r.isDefault ? '' : ' It is not default enabled, so wire-alerts will not attach it until it is.'}`,
    };
  },
  payload: (input, result) => ({
    hook_id: input.hook_id,
    collector_url: input.collector_url,
    notification_id: (result && result.notification_id) ?? null,
    created: !!(result && result.created),
    is_default: !!(result && result.is_default),
    secret_rotated: !!(result && result.secret_rotated),
  }),
};

/** Gated write. op: 'connect'. Returns withApprovalGate's result (pending until a human approves). */
function hookConnectWrite(op, args, ctx, deps = {}) { return gated.runGated(SPEC, op, args, ctx, deps); }

module.exports = { hookConnectWrite, HOOK_OPS };
