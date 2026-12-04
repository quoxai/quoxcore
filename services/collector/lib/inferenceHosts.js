'use strict';
/**
 * QLLAMA-P1c: local inference hosts, stored in the org's QuoxVault.
 *
 * A "host" is a vault credential of type ollama | lmstudio | vllm
 * (services/auth/config/integrationTypeRegistry.js). This replaced
 * lib/localInferenceSourcesStore.js, an in-memory Map that lost every host on a
 * collector restart and held auth tokens in plaintext.
 *
 *   list / register / delete  -> the auth vault REST API with the CALLER's session
 *                                (auth enforces org membership + secrets.write, runs
 *                                the private-origin gate, and audits the write)
 *   chat-time getForOrg       -> resolveCredentialById(id, orgId), org-verified
 *
 * Rules:
 *   - the org is always the verified caller's; anything org-shaped in the input is ignored;
 *   - a missing org fails closed BEFORE the vault is asked (resolve-by-id only checks the
 *     org when one is sent);
 *   - only the three host types count: a same-org Anthropic/OpenAI key id is not a host,
 *     cannot be listed, resolved or deleted through here;
 *   - responses carry id, name, engine, base_url (origin only) and default_model, never a
 *     token or any credential field;
 *   - egress at chat time is lib/ollamaProvider.js assertOllamaEgress, unchanged: loopback
 *     and link-local always blocked, a private address only for the origin written as
 *     allow_private_origin. A blocked host comes back marked `blocked` (token dropped) so the
 *     chat path refuses it instead of quietly picking another provider.
 */

const { parseOllamaBase, assertOllamaEgress } = require('./ollamaProvider.js');
const { classifyIp, normaliseOrigin } = require('./quoxchatCompatLlm.js');
const net = require('node:net');

const HOST_TYPES = Object.freeze(['ollama', 'lmstudio', 'vllm']);
// Only vLLM has a secret field (api_key); the other two have none in the registry.
const TOKEN_FIELD = Object.freeze({ vllm: 'api_key' });

class InferenceHostError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const isHostType = (t) => HOST_TYPES.includes(t);

function requireOrg(orgId) {
  if (!orgId) throw new InferenceHostError('org_id_required', 'Could not resolve the caller org', 400);
}
function requireSession(token) {
  if (!token) throw new InferenceHostError('user_session_required', 'Local inference hosts are stored in the vault, which needs a signed-in user session', 403);
}

function originOf(baseUrl) {
  const p = parseOllamaBase(baseUrl);
  return p.ok ? p.origin : null;
}

/** True when the URL's host is a literal private (RFC1918 / CGNAT / ULA) address. */
function isLiteralPrivate(origin) {
  try {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, '');
    return net.isIP(host) ? classifyIp(host) === 'private' : false;
  } catch { return false; }
}

function hostView(id, type, label, fields) {
  const f = fields && typeof fields === 'object' ? fields : {};
  return {
    id,
    name: typeof label === 'string' ? label : '',
    engine: type,
    base_url: originOf(f.base_url),
    default_model: typeof f.default_model === 'string' && f.default_model.trim() ? f.default_model.trim().slice(0, 120) : null,
  };
}

/**
 * @param {object} deps
 * @param {{ list(orgId, token), create(orgId, token, payload), remove(orgId, token, id) }} deps.vault
 * @param {(id: string, orgId: string) => Promise<object|null>} deps.resolveCredentialById
 * @param {object} [deps.egress] passed to assertOllamaEgress (resolver/classify/isLoopback; tests only)
 * @param {(orgId: string) => Promise<Array<{id, integration_type, label}>>} [deps.listHostRefs]
 *   QLLAMA-AWARE: the service-side listing (auth POST /api/setup/internal/inference-hosts, credential-scoped
 *   service key, metadata only). Only listForService uses it; without it listForService fails closed.
 */
function createInferenceHosts({ vault, resolveCredentialById, egress = {}, listHostRefs } = {}) {
  async function hostRows(orgId, token) {
    const rows = await vault.list(orgId, token);
    return (Array.isArray(rows) ? rows : []).filter((r) => r && isHostType(r.integration_type) && (!r.org_id || r.org_id === orgId));
  }

  async function listForOrg(orgId, token) {
    requireOrg(orgId);
    requireSession(token);
    const out = [];
    for (const r of await hostRows(orgId, token)) {
      const c = await resolveCredentialById(r.id, orgId);
      if (!c || !isHostType(c.provider)) continue;
      out.push(hostView(r.id, r.integration_type, r.label, c.fields));
    }
    return out;
  }

  /**
   * QLLAMA-AWARE: the same secret-free host views as listForOrg, for a server-side caller with no user
   * session (the host watcher). The org is the caller's argument, never input; ids come from auth's
   * org-scoped metadata listing and each is re-checked through the org-verified resolveCredentialById,
   * so an id the vault does not return for THIS org is dropped. Never returns a token or credential field.
   */
  async function listForService(orgId) {
    requireOrg(orgId);
    if (typeof listHostRefs !== 'function') {
      throw new InferenceHostError('service_listing_unavailable', 'No service-side host listing is wired', 503);
    }
    const refs = await listHostRefs(orgId);
    const out = [];
    for (const r of Array.isArray(refs) ? refs : []) {
      if (!r || !r.id || !isHostType(r.integration_type)) continue;
      const c = await resolveCredentialById(r.id, orgId);
      if (!c || !isHostType(c.provider)) continue;
      out.push(hostView(r.id, c.provider, typeof r.label === 'string' ? r.label : c.label, c.fields));
    }
    return out;
  }

  async function register(input, orgId, token) {
    requireOrg(orgId);
    requireSession(token);
    const i = input && typeof input === 'object' ? input : {};
    const name = typeof i.name === 'string' ? i.name.trim().slice(0, 120) : '';
    if (!name) throw new InferenceHostError('name_required', 'name is required');
    const engine = String(i.engine || i.backendType || '').trim().toLowerCase();
    if (!isHostType(engine)) {
      throw new InferenceHostError('unsupported_engine', `engine must be one of ${HOST_TYPES.join(', ')}`);
    }
    const parsed = parseOllamaBase(i.baseUrl || i.base_url);
    if (!parsed.ok) throw new InferenceHostError(parsed.error, `baseUrl is not usable (${parsed.error})`);
    const token_ = typeof i.authToken === 'string' && i.authToken ? i.authToken : null;
    if (token_ && !TOKEN_FIELD[engine]) {
      throw new InferenceHostError('auth_token_unsupported', `${engine} hosts have no token field in the vault; only vllm takes one`);
    }
    const defaultModel = typeof i.defaultChatModel === 'string' && i.defaultChatModel.trim() ? i.defaultChatModel.trim().slice(0, 120) : null;

    const credentials = {
      base_url: parsed.baseUrl,
      ...(defaultModel ? { default_model: defaultModel } : {}),
      ...(token_ ? { [TOKEN_FIELD[engine]]: token_ } : {}),
      // Same as the CLI connect flow: a literal private address names its own origin as the
      // allowance; the vault's private-origin gate decides whether the caller may grant it.
      ...(isLiteralPrivate(parsed.origin) ? { allow_private_origin: parsed.origin } : {}),
    };
    const confirm = normaliseOrigin(i.confirmPrivateOrigin || i.confirm_private_origin);
    const created = await vault.create(orgId, token, {
      integration_type: engine,
      label: name,
      credentials,
      ...(confirm ? { confirm_private_origin: confirm } : {}),
    });
    const id = created && created.id;
    if (!id) throw new InferenceHostError('vault_rejected', 'The vault did not return a credential id', 502);
    return hostView(id, engine, name, credentials);
  }

  async function deleteForOrg(id, orgId, token) {
    requireOrg(orgId);
    requireSession(token);
    if (!id) return false;
    const row = (await hostRows(orgId, token)).find((r) => r.id === id);
    if (!row) return false;
    return !!(await vault.remove(orgId, token, id));
  }

  /** Chat-time: -> source | source with `blocked` | null. Never throws for a vault miss. */
  async function getForOrg(id, orgId) {
    if (!orgId || !id) return null;
    const c = await resolveCredentialById(id, orgId);
    if (!c || !isHostType(c.provider)) return null;
    const f = c.fields && typeof c.fields === 'object' ? c.fields : {};
    const parsed = parseOllamaBase(f.base_url);
    if (!parsed.ok) return null;
    const tokenField = TOKEN_FIELD[c.provider];
    const source = {
      id,
      name: typeof c.label === 'string' ? c.label : '',
      baseUrl: parsed.baseUrl,
      backendType: c.provider,
      authToken: tokenField && typeof f[tokenField] === 'string' && f[tokenField] ? f[tokenField] : null,
      defaultChatModel: typeof f.default_model === 'string' && f.default_model.trim() ? f.default_model.trim().slice(0, 120) : null,
      dataResidencyTag: 'local',
    };
    try {
      await assertOllamaEgress(parsed.baseUrl, { allowPrivateOrigin: normaliseOrigin(f.allow_private_origin), ...egress });
    } catch (e) {
      return { ...source, authToken: null, blocked: { error: 'blocked_egress', message: `Local inference host ${parsed.host} is not allowed: ${e.message}` } };
    }
    return source;
  }

  return { listForOrg, listForService, register, deleteForOrg, getForOrg };
}

/** The auth vault REST client (caller's bearer), same shape as lib/proxmoxOnboard.js createVaultClient. */
function createAuthVaultClient({ authBaseUrl, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  async function call(method, path, token, body) {
    let resp;
    try {
      resp = await fetchImpl(`${authBaseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new InferenceHostError('vault_unreachable', 'The vault service did not answer', 502);
    }
    let data = null;
    try { data = await resp.json(); } catch { data = null; }
    return { ok: resp.ok, status: resp.status, data };
  }
  const fail = (what, r) => {
    const msg = r.data && (r.data.message || r.data.error);
    const status = [400, 401, 403, 409, 422].includes(r.status) ? r.status : 502;
    const err = new InferenceHostError((r.data && typeof r.data.error === 'string' && r.data.error) || 'vault_rejected', `${what}: ${typeof msg === 'string' ? msg : `HTTP ${r.status}`}`, status);
    if (r.data && r.data.confirmable) { err.confirmable = true; err.origin = r.data.origin; }
    return err;
  };
  const orgPath = (orgId) => `/orgs/${encodeURIComponent(orgId)}/integrations`;
  return {
    async list(orgId, token) {
      const r = await call('GET', orgPath(orgId), token);
      if (!r.ok) throw fail('Could not list vault credentials', r);
      return (r.data && r.data.credentials) || [];
    },
    async create(orgId, token, payload) {
      const r = await call('POST', orgPath(orgId), token, payload);
      if (!r.ok) throw fail('The vault refused the host', r);
      return r.data;
    },
    async remove(orgId, token, id) {
      const r = await call('DELETE', `${orgPath(orgId)}/${encodeURIComponent(id)}`, token);
      if (r.status === 404) return false;
      if (!r.ok) throw fail('The vault refused the delete', r);
      return true;
    },
  };
}

module.exports = { createInferenceHosts, createAuthVaultClient, HOST_TYPES, InferenceHostError };
