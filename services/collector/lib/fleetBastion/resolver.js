'use strict';

/**
 * Per-org Bastion resolver (HYPERION-NEXT P13 S2, quoxbastion#50). `quox fleet bastion test` uses it now; S3 routes the
 * bound org's fleet READS through it.
 *
 *   resolveOrgBastion(ctx)        -> { base_url, tls_fingerprint, token } for the caller org's binding, or null
 *   resolveOrgBastionVerdict(ctx) -> { kind: 'operator' | 'unbound' } | { kind: 'bound', conn, binding }
 *
 * VULCAN conditions:
 *   1. The org comes ONLY from the authenticated ctx: req.user (org_id / orgId) for a route, or the server-built turn
 *      ctx (orgId) for a tool. A body, an input or args are never read. A ctx whose user org and orgId disagree is
 *      refused (never one picked). No org, no binding = null for "unbound"; there is NEVER an instance fallback.
 *   2. 'operator' means the caller's org IS the configured operator org (operatorOnlyTools.operatorOrgVerdict): being an
 *      instance admin never makes a member of a bound org the operator (TRUST-LAYER second review of S2).
 *      The operator org ALWAYS resolves to null (it keeps the instance env Bastion), even if a row exists for it, so
 *      the two paths can never both answer one org. An unconfirmable or unconfigured operator check fails closed.
 *   4. The token is read from the vault server-side (auth resolve-by-id, scoped to the caller's org, so another org's
 *      credential is "not found") at the moment of use. It is put on the result as a NON-enumerable property: code
 *      can hand it to the outbound client (conn.token), but JSON, spreads, Object.keys and util.inspect never show it,
 *      so it cannot drift into a response, a log line, an AEE event or the model's context. No error carries it.
 *   The credential must still say what was checked at bind time: a base_url or pin changed since `set` is refused
 *   (re-run set, which checks TLS and egress again), so a vault edit cannot silently re-aim the binding.
 */

const { parseBastionBaseUrl, validPinOrEmpty } = require('./tlsCheck.js');

class ResolverError extends Error {
  /** aboutBinding: the failure is about this org's binding/credential (a test records it), not about our side. */
  constructor(code, message, { status = 400, aboutBinding = false } = {}) {
    super(message);
    this.name = 'ResolverError';
    this.code = code;
    this.status = status;
    this.aboutBinding = aboutBinding;
  }
}

const REBIND = 'bind it again with quox fleet bastion set --credential <id>';

function orgFromCtx(ctx) {
  if (!ctx || typeof ctx !== 'object') throw new ResolverError('org_required', 'The calling organisation could not be established');
  const ctxOrg = typeof ctx.orgId === 'string' && ctx.orgId ? ctx.orgId : null;
  if (ctx.user) {
    const u = ctx.user;
    const userOrg = (typeof u.org_id === 'string' && u.org_id) || (typeof u.orgId === 'string' && u.orgId) || null;
    if (!userOrg) throw new ResolverError('org_required', 'The calling organisation could not be established');
    if (ctxOrg && ctxOrg !== userOrg) throw new ResolverError('org_mismatch', 'The calling organisation is ambiguous, so no Bastion was used', { status: 403 });
    return { orgId: userOrg, userId: u.id || u.sub ? String(u.id || u.sub) : null };
  }
  if (!ctxOrg) throw new ResolverError('org_required', 'The calling organisation could not be established');
  return { orgId: ctxOrg, userId: ctx.userId ? String(ctx.userId) : null };
}

function hexOf(fp) {
  return fp ? String(fp).replace(/[^0-9a-fA-F]/g, '').toLowerCase() : '';
}

/**
 * @param {object} ctx  { user } (a route's req, or { user }) or a server-built turn ctx { orgId, userId }
 * @param {{ operatorVerdict?: Function, resolveCredential?: Function, getStore?: Function }} [deps]
 */
async function resolveOrgBastionVerdict(ctx, deps = {}) {
  const { orgId, userId } = orgFromCtx(ctx);
  const operatorVerdict = deps.operatorVerdict || ((c) => require('../operatorOnlyTools.js').operatorOrgVerdict(c));
  const resolveCredential = deps.resolveCredential || require('./bindingRoutes.js').defaultResolveCredential;
  const getStore = deps.getStore || (() => require('./bindingStore.js'));

  let v;
  try { v = await operatorVerdict({ orgId, userId }); } catch { v = null; }
  const verdict = v && v.verdict;
  if (verdict === 'operator') return { kind: 'operator' };
  if (verdict !== 'not_operator') {
    throw new ResolverError('operator_check_unconfirmed', 'Could not confirm whether this org is the instance operator, so no Bastion was used', { status: 503 });
  }

  let binding;
  try { binding = getStore().getBinding(orgId); } catch {
    throw new ResolverError('store_unavailable', 'The Bastion binding could not be read', { status: 500 });
  }
  if (!binding) return { kind: 'unbound' };

  let cred;
  try { cred = await resolveCredential(binding.credential_id, orgId); } catch {
    // Never the error text: it is auth's, and nothing from a credential read is echoed.
    throw new ResolverError('vault_unavailable', 'The vault could not be read, so the Bastion was not called', { status: 503 });
  }
  if (!cred) throw new ResolverError('credential_missing', `The vault credential bound to this org is gone; ${REBIND}`, { aboutBinding: true });
  if (cred.provider !== 'bastion') throw new ResolverError('not_a_bastion_credential', `The vault credential bound to this org is not of type bastion; ${REBIND}`, { aboutBinding: true });

  const fields = cred.fields || {};
  cred = null;
  const rawToken = fields.api_token;
  let credUrl = null;
  try { credUrl = parseBastionBaseUrl(fields.base_url); } catch { credUrl = null; }
  const credPin = validPinOrEmpty(fields.tls_fingerprint);
  if (credUrl !== binding.base_url || credPin === null || hexOf(credPin) !== hexOf(binding.tls_fingerprint)) {
    throw new ResolverError('binding_stale', `The vault credential's URL or TLS fingerprint changed since it was bound and checked; ${REBIND}`, { aboutBinding: true });
  }
  if (typeof rawToken !== 'string' || !rawToken.trim()) {
    throw new ResolverError('credential_incomplete', 'The vault credential bound to this org has no API token', { aboutBinding: true });
  }

  const conn = { base_url: binding.base_url, tls_fingerprint: binding.tls_fingerprint || null, credential_id: binding.credential_id };
  Object.defineProperty(conn, 'token', { value: rawToken.trim(), enumerable: false, writable: false, configurable: false });
  return { kind: 'bound', conn, binding, orgId };
}

/** The caller org's Bastion connection, or null (operator org, or no binding). Throws ResolverError (fail closed). */
async function resolveOrgBastion(ctx, deps = {}) {
  const v = await resolveOrgBastionVerdict(ctx, deps);
  return v.kind === 'bound' ? v.conn : null;
}

module.exports = { resolveOrgBastion, resolveOrgBastionVerdict, ResolverError, orgFromCtx };
