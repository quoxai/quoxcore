'use strict';

// ============================================================================
// SECURITY FIX C3: Bastion proxy
// The browser must never hold BASTION_API_TOKEN. All fleet-admin bastion
// calls go through this collector-side proxy: it injects the token
// server-side and authorizes the call by the caller's dashboard role.
// Mounted by server.js behind requireServiceOrUserAuth, the instance operator
// gate and the bastion-fleet licence gate (in that order).
// ============================================================================

const BASTION_PROXY_PREFIX = '/api/v1/bastion/proxy';

/**
 * Map a dashboard role to the bastion scopes it is authorized for.
 *   admin/owner            -> read, exec, keys, admin (everything)
 *   operator                -> read, exec
 *   member/viewer/unknown   -> read only
 * `req.service` (INTERNAL_SERVICE_KEY) callers are treated as admin, matching
 * the existing isAdminCaller()/requireWebhookAdmin() convention elsewhere in
 * server.js (internal callers are inside the trust boundary already).
 */
function bastionScopesForRole(role) {
  if (role === 'admin' || role === 'owner') return new Set(['read', 'exec', 'keys', 'admin']);
  if (role === 'operator') return new Set(['read', 'exec']);
  return new Set(['read']);
}

/**
 * Determine the bastion scope required for a given method + subpath.
 * Any write route not explicitly enumerated defaults to 'admin' (default-deny).
 *
 * NOTE (GAP-2): POST /tools/run is a single generic endpoint whose actual
 * privilege depends on the `tool_id` in the request body; see
 * bastionToolScope() below, which the proxy handler consults instead of the
 * flat 'exec' this function would otherwise return for /tools/run.
 */
function bastionScopeForRequest(method, subpath) {
  const m = (method || '').toUpperCase();
  if (m === 'GET' || m === 'HEAD') return 'read';
  if (m === 'POST' && (subpath === '/exec' || subpath === '/exec/stream' || subpath === '/tools/run')) return 'exec';
  if ((m === 'POST' || m === 'DELETE') && subpath.startsWith('/keys')) return 'keys';
  if (m === 'POST' && subpath === '/sudo/setup') return 'admin';
  if ((m === 'POST' || m === 'PUT' || m === 'DELETE') && subpath.startsWith('/hosts')) return 'admin';
  if (m === 'POST' && subpath === '/registry/import') return 'admin';
  // Anything else that isn't a plain read (e.g. POST /groups): default-deny.
  return 'admin';
}

/**
 * GAP-2 (CRITICAL): collector-side per-tool scope enforcement for
 * POST /tools/run.
 *
 * The collector proxies every bastion call with the single `*`
 * BASTION_API_TOKEN, so the bastion's own per-tool scope check cannot by
 * itself restrict what a given dashboard USER is allowed to trigger through
 * it: from the bastion's perspective every proxied call looks like the
 * same fleet-admin credential. bastionScopeForRequest() maps POST
 * /tools/run to a flat 'exec' scope, but /tools/run's body (`tool_id`) can
 * invoke tools that are far more privileged than plain exec, e.g.
 * sudo-setup (grants passwordless sudo) or ssh-key-deploy (installs SSH
 * keys). The collector MUST look inside the body and require the tool's
 * real scope before forwarding.
 *
 * Keep this map in sync with the bastion-side tool to scope map (see
 * internal/tools/builtins/*.go in QuoxBastion: sudo_setup.go,
 * ssh_key_deploy.go, install_*.go, cert_check.go, health_check.go,
 * motd_set.go for the current tool_id constants).
 */
function bastionToolScope(toolId) {
  const id = String(toolId || '');
  if (id === 'sudo-setup') return 'admin';
  if (id === 'ssh-key-deploy') return 'keys';
  if (id.startsWith('install-')) return 'exec';
  if (id === 'cert-check' || id === 'health-check') return 'read';
  if (id === 'motd-set') return 'exec';
  // Unknown/unrecognized tool_id: fail-safe to the most restrictive scope
  // rather than defaulting to 'exec'.
  return 'admin';
}

// BASTION-HARDEN P3 (quoxbastion#40): the proxy used to abort EVERY call at a fixed 60s, so an approved exec
// that legitimately ran longer was cut off mid-change and reported as a timeout. An exec (and its SSE stream)
// now gets its own requested timeout (Bastion's `timeout`, in seconds) plus a margin for SSH setup and the
// response, never less than the old 60s, and never more than a hard cap so a hostile or buggy body cannot
// pin a collector socket open indefinitely. Every other call keeps the 60s budget.
const DEFAULT_PROXY_TIMEOUT_MS = 60_000;
const EXEC_TIMEOUT_MARGIN_MS = 15_000;
const EXEC_PROXY_MAX_MS = 15 * 60_000;

function proxyTimeoutMs(method, subpath, body) {
  const isExec = String(method || '').toUpperCase() === 'POST' && (subpath === '/exec' || subpath === '/exec/stream');
  if (!isExec) return DEFAULT_PROXY_TIMEOUT_MS;
  const secs = Number(body && body.timeout);
  if (!Number.isFinite(secs) || secs <= 0) return DEFAULT_PROXY_TIMEOUT_MS;
  return Math.min(EXEC_PROXY_MAX_MS, Math.max(DEFAULT_PROXY_TIMEOUT_MS, Math.round(secs * 1000) + EXEC_TIMEOUT_MARGIN_MS));
}

// BASTION-HARDEN P2: body fields that are collector plumbing or legacy client approval material. None of them
// is ever forwarded to Bastion; the only approval Bastion sees is the grant this proxy mints itself.
const STRIPPED_BODY_FIELDS = ['approval_item_id', 'approval_token', 'approval_grant'];
const APPROVAL_ITEM_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function defaultCheckApproved(args) {
  return require('./packInstallApproval.js').defaultCheckItemApprovedForHost(args);
}

function defaultMintGrant(args) {
  return require('./bastionSshExecutor.js')._internal.mintApprovalGrant(args);
}

function decodeGrantOrg(grantBase64) {
  try {
    const g = JSON.parse(Buffer.from(String(grantBase64), 'base64').toString('utf8'));
    return g && typeof g.org_id === 'string' ? g.org_id : null;
  } catch {
    return null;
  }
}

/**
 * BASTION-HARDEN P2: obtain the X-Bastion-Approval-Grant for a dashboard exec that names an approved request.
 *
 * The browser sends only the approval's inbox item id. The grant is minted here through the same governed
 * auth mint the agent path uses (approval-grants/mint), which signs only what the approved card's grant_scope
 * names (exact command, exact target set, single use). Before minting, the read-only probe must confirm the
 * item belongs to the CALLER'S org and is a fresh, human approval covering this host; after minting, the
 * signed grant's org must match too. Any miss refuses and nothing is forwarded.
 *
 * Returns { grant } or { status, error }.
 */
async function grantForApprovedExec({ req, subpath, body, checkApproved, mintGrant }) {
  const itemId = body.approval_item_id;
  if (typeof itemId !== 'string' || !APPROVAL_ITEM_ID_RE.test(itemId)) {
    return { status: 400, error: 'approval_item_id must be an approval id string' };
  }
  const command = body.command;
  if (typeof command !== 'string' || !command) return { status: 400, error: 'command is required' };

  // A dashboard approval covers one command on one host. A group or multi-host exec cannot ride it.
  let target;
  if (subpath === '/exec/stream') {
    target = body.target;
  } else {
    if (body.group) return { status: 400, error: 'an approved exec runs on exactly one host, not a group' };
    if (!Array.isArray(body.targets) || body.targets.length !== 1) {
      return { status: 400, error: 'an approved exec runs on exactly one host' };
    }
    target = body.targets[0];
  }
  if (typeof target !== 'string' || !target) return { status: 400, error: 'an approved exec needs its target host' };

  const orgId = req.user && typeof req.user.org_id === 'string' ? req.user.org_id : null;
  if (!orgId) return { status: 403, error: 'an approval can only be used by a signed-in member of its org' };

  const probe = await checkApproved({ orgId, itemId, hostId: target });
  if (!probe || probe.approved !== true) {
    return { status: 403, error: 'approval_not_valid: this request is not a fresh approval in your org for this host' };
  }

  const grant = await mintGrant({ itemId, action: 'exec', command, targets: [target] });
  if (!grant) {
    return { status: 403, error: 'approval_grant_refused: the approval does not cover this exact command and host, or it was already used' };
  }
  if (decodeGrantOrg(grant) !== orgId) {
    console.error(`[BastionProxy] minted grant org does not match caller org for item ${itemId}; refusing`);
    return { status: 403, error: 'approval_grant_refused: the approval belongs to another org' };
  }
  return { grant };
}

/**
 * Build the proxy handler. Dependencies are injectable for tests.
 * @param {object} [deps]
 * @param {Function} [deps.fetchImpl] - fetch used to reach Bastion
 * @param {object} [deps.env] - environment (BASTION_URL, BASTION_API_TOKEN)
 * @param {Function} [deps.checkApproved] - read-only org-scoped approval probe
 * @param {Function} [deps.mintGrant] - auth approval-grant mint (returns grant_base64 or null)
 */
function createBastionProxyHandler(deps = {}) {
  const fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
  const env = deps.env || process.env;
  const checkApproved = deps.checkApproved || defaultCheckApproved;
  const mintGrant = deps.mintGrant || defaultMintGrant;

  return async function bastionProxyHandler(req, res) {
    const bastionUrl = env.BASTION_URL;
    const bastionToken = env.BASTION_API_TOKEN;
    if (!bastionUrl || !bastionToken) {
      return res.status(503).json({ error: 'Bastion is not configured on this installation.' });
    }

    // req.path is the full matched path (not route-relative): strip the proxy
    // prefix to get the bastion subpath. Query string is taken from
    // originalUrl since req.path never includes it.
    const subpath = req.path.slice(BASTION_PROXY_PREFIX.length) || '/';
    const qIdx = req.originalUrl.indexOf('?');
    const rawQuery = qIdx === -1 ? '' : req.originalUrl.slice(qIdx);

    if (subpath.includes('..') || !/^\/[a-zA-Z0-9_\-/]*$/.test(subpath)) {
      return res.status(400).json({ error: 'invalid bastion proxy subpath' });
    }

    let requiredScope = bastionScopeForRequest(req.method, subpath);
    // GAP-2: /tools/run's real privilege depends on which tool is being
    // invoked, not just the route: enforce the tool's actual scope.
    if (req.method === 'POST' && subpath === '/tools/run') {
      requiredScope = bastionToolScope(req.body?.tool_id);
    }
    const role = req.service ? 'admin' : (req.user?.dashboardRole || null);
    const allowedScopes = bastionScopesForRole(role);
    if (!allowedScopes.has(requiredScope)) {
      return res.status(403).json({ error: `insufficient role for bastion ${requiredScope}` });
    }

    const targetUrl = `${bastionUrl.replace(/\/+$/, '')}/api/v1${subpath}${rawQuery}`;
    const actor = req.user?.email || req.user?.id || req.serviceAgent || 'service';
    const isGetLike = req.method === 'GET' || req.method === 'HEAD';
    const isStream = subpath === '/exec/stream';
    const isExec = req.method === 'POST' && (subpath === '/exec' || isStream);

    let forwardBody = req.body || {};
    let grant = null;
    if (!isGetLike && forwardBody && typeof forwardBody === 'object' && !Array.isArray(forwardBody)) {
      forwardBody = { ...forwardBody };
      if (isExec && forwardBody.approval_item_id !== undefined) {
        const r = await grantForApprovedExec({ req, subpath, body: forwardBody, checkApproved, mintGrant });
        if (!r.grant) return res.status(r.status).json({ error: r.error });
        grant = r.grant;
      }
      for (const k of STRIPPED_BODY_FIELDS) delete forwardBody[k];
    }

    const controller = new AbortController();
    const budgetMs = proxyTimeoutMs(req.method, subpath, forwardBody);
    const timeout = setTimeout(() => controller.abort(), budgetMs);

    try {
      const fetchOpts = {
        method: req.method,
        headers: {
          'Authorization': `Bearer ${bastionToken}`,
          'X-Actor': String(actor),
          'Content-Type': 'application/json',
          ...(grant ? { 'X-Bastion-Approval-Grant': grant } : {}),
        },
        signal: controller.signal,
      };
      if (!isGetLike) {
        fetchOpts.body = JSON.stringify(forwardBody);
      }

      // VULCAN re-review: a stream client that leaves before Bastion answers aborts it too. A plain /exec is
      // left to finish: cancelling it mid-run would leave a half-applied change (quoxbastion#40).
      const onEarlyClose = () => controller.abort();
      if (isStream && typeof res.on === 'function') res.on('close', onEarlyClose);
      const bastionRes = await fetchImpl(targetUrl, fetchOpts);
      if (isStream && typeof res.off === 'function') res.off('close', onEarlyClose);

      if (isStream && bastionRes.body) {
        // SSE: pipe the bastion stream straight through to the client. The budget timer stays armed for the
        // life of the stream (P3: bounded by the exec's own timeout plus margin, under the hard cap).
        res.status(bastionRes.status);
        res.setHeader('Content-Type', bastionRes.headers.get('content-type') || 'text/event-stream');
        const { Readable } = require('stream');
        const src = Readable.fromWeb(bastionRes.body);
        let ended = false;
        const finish = () => { ended = true; clearTimeout(timeout); };
        src.on('end', finish);
        src.on('error', finish);
        // VULCAN review: a client that goes away (tab closed, `tail -f` abandoned) must not keep the
        // Bastion SSH session open until the budget runs out. Abort the upstream request on disconnect.
        if (typeof res.on === 'function') {
          res.on('close', () => {
            clearTimeout(timeout);
            if (!ended) { ended = true; controller.abort(); src.destroy(); }
          });
        }
        src.pipe(res);
        return;
      }

      const contentType = bastionRes.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = await bastionRes.json().catch((e) => { if (e && e.name === 'AbortError') throw e; return null; });
        clearTimeout(timeout);
        return res.status(bastionRes.status).json(data ?? {});
      }
      const text = await bastionRes.text();
      clearTimeout(timeout);
      res.status(bastionRes.status).send(text);
    } catch (err) {
      clearTimeout(timeout);
      if (err.name === 'AbortError') {
        return res.status(504).json({ error: 'bastion request timed out' });
      }
      console.error('[BastionProxy] forward error:', err.message);
      if (!res.headersSent) {
        res.status(502).json({ error: 'bastion_unreachable', detail: err.message });
      }
    }
  };
}

module.exports = {
  BASTION_PROXY_PREFIX,
  DEFAULT_PROXY_TIMEOUT_MS,
  EXEC_TIMEOUT_MARGIN_MS,
  EXEC_PROXY_MAX_MS,
  proxyTimeoutMs,
  bastionScopesForRole,
  bastionScopeForRequest,
  bastionToolScope,
  createBastionProxyHandler,
};
