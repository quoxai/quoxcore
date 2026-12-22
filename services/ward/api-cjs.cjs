/**
 * WARD API bridge — CommonJS wrapper for collector HTTP endpoints.
 * Lazy-imports ESM WARD service to serve chain/entry/stats/verify data.
 */

const { createVerifyRunner, VERIFY_DEFAULTS } = require('./lib/verifyRunner.cjs');

let _ward = null;
let _initPromise = null;

async function getWard() {
  if (_ward) return _ward;
  if (_initPromise) return _initPromise;
  _initPromise = import('./index.js').then(m => { _ward = m; return m; });
  return _initPromise;
}

// WARD-HARDEN: Load the collector's standard dual auth (service key or user
// JWT) middleware. Candidate paths mirror the resolution strategy server.js
// already uses for this module (loadOptionalModule): in the Docker image
// ward is copied/mounted to /app/ward and collector's utils/ live at
// /app/utils, so '../utils/httpAuth' resolves; in the source tree
// (services/ward/api-cjs.cjs) '../collector/utils/httpAuth' resolves to
// services/collector/utils/httpAuth.js. Fails closed (503) if neither loads.
let _requireServiceOrUserAuth = null;
for (const candidate of ['../utils/httpAuth', '../collector/utils/httpAuth']) {
  try {
    ({ requireServiceOrUserAuth: _requireServiceOrUserAuth } = require(candidate));
    if (_requireServiceOrUserAuth) break;
  } catch (err) {
    // try next candidate
  }
}
if (!_requireServiceOrUserAuth) {
  console.warn('[WARD] Could not load requireServiceOrUserAuth — /ward/* routes will fail closed (503)');
}

function wardAuthGuard(req, res, next) {
  if (!_requireServiceOrUserAuth) {
    return res.status(503).json({ ok: false, error: 'ward_auth_unavailable' });
  }
  return _requireServiceOrUserAuth()(req, res, next);
}

// Module-level flag surfaced via getWardApiMountStatus() so collector /health
// can report ward_api: 'mounted' | 'degraded' without importing route internals.
let _wardApiMounted = false;
function getWardApiMountStatus() {
  return _wardApiMounted;
}

/**
 * Mount WARD API routes on an Express router.
 * All /ward/* routes require authentication (service key or user JWT) —
 * same dual-auth guard the sibling /governance/* and /aee/* collector routes
 * use. /public/verify/ward/:chainId stays intentionally unauthenticated
 * (WARD-EXT-3 public verification endpoint) and is NOT covered by this guard.
 * @param {import('express').Router} router
 */
// Short TTL cache for the status-bar probes (incident 2026-10-06). Inline so
// this module keeps no dependency on the collector's lib/.
const wardStatusCache = (() => {
  const m = new Map();
  return {
    get(key, compute, ttlMs = 30000) {
      const now = Date.now(); const hit = m.get(key);
      if (hit && hit.exp > now) return hit.v;
      const v = compute(); m.set(key, { v, exp: now + ttlMs });
      if (m.size > 200) m.delete(m.keys().next().value);
      return v;
    },
  };
})();

// FND_01M6Y17HDE3NHCY65MGPDR1V1S (VULCAN 2026-11-08): with no scope injected, every org plugin chain
// (ward:plugin/<p>/org/<orgId>/...) is refused. The collector injects complianceTools wardChainScope.
function denyPluginChains(chainId) {
  if (typeof chainId === 'string' && chainId.startsWith('ward:plugin/')) return { ok: false, error: `WARD chain not found: ${chainId}` };
  return { ok: true };
}

// VULCAN FND_01M7391KT61BM0RDQDD6SAAZZ5: the org a chain belongs to, from its id. ward:org/<org>/... and
// ward:plugin/<p>/org/<org>/... carry one; ward:meta/... and anything else belong to no org (instance-wide).
const ORG_CHAIN_RE = /^ward:org\/([^/]+)(?:\/|$)/;
const PLUGIN_ORG_CHAIN_RE = /^ward:plugin\/[^/]+\/org\/([^/]+)(?:\/|$)/;
// The collector registers its instance-admin check ('yes' | 'no' | 'unavailable') here before mounting;
// opts.checkInstanceAdmin on mountWardRoutes takes precedence. With neither, verify fails closed.
let _instanceAdminCheck = null;
function setWardInstanceAdminCheck(fn) {
  _instanceAdminCheck = typeof fn === 'function' ? fn : null;
}
// For a service-key call naming an acting user (req.wardActingUser), the collector registers a check that
// asks auth about THAT user. Absent, the instance-admin check above is used (which fails closed for it).
let _actingUserAdminCheck = null;
function setWardActingUserAdminCheck(fn) {
  _actingUserAdminCheck = typeof fn === 'function' ? fn : null;
}
// TRUST-LAYER P1: the collector registers its key set source (lib/trust/keysetSource.js loadTrustContext)
// here. Every verify route resolves tip signatures through it: null = no key set configured (the single
// pinned WARD key, and the result says "keyset: not configured"), { ctx } = a verified key set,
// { failed } = configured but not verifying (signed tips fail with that code, never a pinned-key fallback).
let _trustProvider = null;
function setWardTrustProvider(fn) {
  _trustProvider = typeof fn === 'function' ? fn : null;
}
// VULCAN FND_01M8FMZT112ZPZA3RAS4BE9114: the collector registers (sourceKind, sourceId) => owning org | null
// (collector lib/wardReceiptSourceOrg.js over the AEE store). POST /ward/verify-receipt answers an org caller
// only for its own org's source; with nothing registered a shared-chain receipt fails closed.
let _receiptSourceOrg = null;
function setWardReceiptSourceOrgResolver(fn) {
  _receiptSourceOrg = typeof fn === 'function' ? fn : null;
}
function currentTrust() {
  let t = null;
  try { t = _trustProvider ? _trustProvider() : null; } catch (e) { return { failed: { code: 'KEYSET_INVALID', detail: `key set source error: ${e && e.message}` } }; }
  if (!t || !t.configured) return null;
  if (!t.ok) return { failed: { code: t.code, detail: t.detail } };
  return { ctx: t.ctx };
}
const trustCacheTag = (t) => (!t ? 'ks:none' : t.failed ? `ks:failed:${t.failed.code}` : `ks:${t.ctx.keyset.seq}`);

// The acting user a service-key caller names, from the headers other service-key callers use.
// null when neither is sent (a true internal job).
function actingUserOf(req) {
  const h = (req && req.headers) || {};
  const pick = (name) => {
    const v = h[name];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  };
  const org = pick('x-org-id');
  const id = pick('x-user-id');
  return org || id ? { org, id } : null;
}

function chainOwnerOrg(chainId) {
  if (typeof chainId !== 'string') return null;
  const m = ORG_CHAIN_RE.exec(chainId) || PLUGIN_ORG_CHAIN_RE.exec(chainId);
  return m ? m[1] : null;
}

// TRUST-LAYER (TAR_35b9546b): every verify answer names the exact window verifyChain walked (verifiedRangeOf),
// so a WINDOWED / BOUNDED_LARGE_CHAIN result can be confirmed to reach the head. Same source for both routes.
function verifiedRangeFor(ward, result) {
  return ward && typeof ward.verifiedRangeOf === 'function' ? ward.verifiedRangeOf(result) : null;
}
function withVerifiedRange(ward, result) {
  const range = verifiedRangeFor(ward, result);
  return range ? { ...result, verified_range: range } : result;
}

function mountWardRoutes(router, opts = {}) {
  router.use('/ward', wardAuthGuard);

  // FND_01M6Y17HDE3NHCY65MGPDR1V1S: every route that names or lists a chain asks the SAME scope the chat
  // path uses (complianceTools wardChainScope, quox#1524). Only the verified req.user org counts; a
  // service-key caller has none, so it gets core chains only. Another org's plugin chain is not found.
  const chainScope = typeof opts.chainScope === 'function' ? opts.chainScope : denyPluginChains;
  const callerOrg = (req) => req.user?.org_id || req.user?.orgId || null;
  const scopeOf = (req, chainId) => chainScope(chainId, callerOrg(req));
  const visible = (req, chainId) => scopeOf(req, chainId).ok;
  const refuseScope = (res, scope) => {
    const msg = String(scope.error || 'WARD chain not found');
    const code = msg.startsWith('WARD chain not found') ? 404 : (msg.startsWith('org context required') ? 403 : 400);
    return res.status(code).json({ ok: false, error: msg });
  };
  // VULCAN FND_01M782FDXB212ANNHXQ38QNZ2V: the org a WARD READ (entries, entry, stats, source breakdown) is
  // scoped to. A JWT user: its verified org (headers ignored). A service-key call naming an acting identity
  // (actingUserOf: X-Org-Id / X-User-Id, the same headers POST /ward/verify honours, sent by chat's WARD tools
  // from the turn's verified ctx): that acting org, so the call gets the JWT user's filter. An acting user
  // with no org is refused, never widened. A bare service call (an internal job): null, infra-wide as before.
  const readerScope = (req) => {
    if (req.service === true) {
      const acting = actingUserOf(req);
      if (!acting) return { org: null };
      return acting.org ? { org: acting.org } : { refuse: true };
    }
    return { org: callerOrg(req) };
  };
  const refuseNoOrg = (res) => res.status(403).json({ ok: false, error: 'org context required: this WARD read names an acting user but no organisation' });
  // VULCAN FND_01M786XG5S4PXGMY9TXKYRZZ7W: a READ that names a chain (?chain=, or an entry's own chain) asks the
  // same chainScope as every other chain-naming route, for the org it reads as (reader.org). Only a bare service
  // call (an internal job: no acting identity) keeps the infra-wide view. Returns the refusal scope, or null.
  const readChainRefusal = (req, reader, chainId) => {
    if (req.service === true && !actingUserOf(req)) return null;
    const scope = chainScope(chainId, reader.org);
    return scope.ok ? null : scope;
  };

  // GET /ward/stats — overview stats
  // ORG-VIEW-SCOPE: adds a per-org witnessed count as an ADDITIVE field
  // alongside the existing global chain/witness stats (response shape is
  // unchanged otherwise). WARD is mounted directly on the collector's
  // Express app (mountWardRoutes(app) in server.js) — there is no separate
  // HTTP proxy hop for /collector/ward/stats to cross. wardAuthGuard (this
  // module, line ~59) already runs requireServiceOrUserAuth() ahead of this
  // handler on the SAME req, so req.user.org_id (set from the verified JWT)
  // is already present here with zero extra plumbing. Service-key callers
  // (req.service) have no user/org context — org stays null, which is
  // correct: honest unknown, never fabricated. Only the verified req.user
  // identity is trusted for org resolution — a client-supplied org_id
  // query/header is intentionally NOT honoured here, to avoid letting an
  // authenticated caller enumerate another org's witnessed count.
  router.get('/ward/stats', async (req, res) => {
    try {
      const reader = readerScope(req);
      if (reader.refuse) return refuseNoOrg(res);
      const ward = await getWard();
      const orgId = reader.org;
      // Incident 2026-10-06: polled every ~10s per status-bar client; each call
      // re-counted the whole chain synchronously. 30s cache, keyed per org.
      // FND_01M782FDXB212ANNHXQ38QNZ2V: stats and witness are instance-wide (every org); only `org` is the
      // caller's. `scope` says so, so no reader presents the instance total as an org's.
      const body = wardStatusCache.get(`stats:${orgId || '-'}`, () => ({
        stats: ward.getStats(),
        witness: ward.getWitnessStats(),
        org: orgId ? { org_id: orgId, entries: ward.getEntryCountByOrg(orgId) } : null,
        scope: { stats: 'instance', witness: 'instance', org: orgId ? 'org' : null },
      }), 300000); // whole-chain counts: 5 min is fresh enough for a status bar
      res.json({ ok: true, ...body });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/chains — list all chains
  router.get('/ward/chains', async (req, res) => {
    try {
      const ward = await getWard();
      const db = ward.getDb();
      const chains = wardStatusCache.get('chains', () => db.prepare('SELECT * FROM ward_chains ORDER BY created_at DESC').all(), 60000);
      res.json({ ok: true, chains: chains.filter((c) => visible(req, c.chain_id)) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/chains/:chainId — single chain descriptor
  router.get('/ward/chains/:chainId(*)', async (req, res) => {
    try {
      const scope = scopeOf(req, req.params.chainId);
      if (!scope.ok) return refuseScope(res, scope);
      const ward = await getWard();
      const chain = ward.getChain(req.params.chainId);
      if (!chain) return res.status(404).json({ ok: false, error: 'Chain not found' });
      res.json({ ok: true, chain });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/entries?chain=...&limit=50&before_seq=N&source_kind=AEE
  // quox#807: the production chain holds millions of rows. With no chain the
  // old query was `SELECT * ... ORDER BY seq DESC` over ALL chains (full scan +
  // temp B-tree sort, seq is only indexed per chain) plus an unbounded
  // COUNT(*), which timed out at 30s. Now: default to the production chain
  // (idx_ward_entries_chain), keyset pagination via before_seq (OFFSET still
  // honoured for old callers), limit+1 probe for has_more, and COUNT(*) only on
  // explicit count=1.
  router.get('/ward/entries', async (req, res) => {
    try {
      const reader = readerScope(req);
      if (reader.refuse) return refuseNoOrg(res);
      const ward = await getWard();
      const db = ward.getDb();
      const chainId = req.query.chain || process.env.WARD_CHAIN_ID || 'ward:org/quox/env/production';
      const chainRefusal = readChainRefusal(req, reader, chainId);
      if (chainRefusal) return refuseScope(res, chainRefusal);
      const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 500);
      const offset = Math.max(parseInt(req.query.offset) || 0, 0);
      const beforeSeq = parseInt(req.query.before_seq);
      const sourceKind = req.query.source_kind;
      // AEE-ORG-1 (tenant isolation): a JWT user sees only their own org's
      // entries (plus untagged legacy rows); a trusted service caller (no user
      // org) keeps infra-wide oversight. org_id is a nullable tag here; the
      // hash chain itself remains global (per-org chains = WARD #494's
      // architectural residual, tracked separately). Only the verified req.user
      // identity is trusted — a client-supplied org_id is never honoured.
      // FND_01M782FDXB212ANNHXQ38QNZ2V: a service call acting for a user (chat) is filtered the same way.
      const orgId = reader.org;

      const where = ['chain_id = ?'];
      const params = [chainId];
      if (Number.isFinite(beforeSeq)) { where.push('seq < ?'); params.push(beforeSeq); }
      if (sourceKind) { where.push('source_kind = ?'); params.push(sourceKind); }
      if (orgId) { where.push('(org_id = ? OR org_id IS NULL)'); params.push(orgId); }
      const whereSql = ' WHERE ' + where.join(' AND ');

      const rows = db.prepare(
        'SELECT * FROM ward_entries' + whereSql + ' ORDER BY seq DESC LIMIT ? OFFSET ?'
      ).all(...params, limit + 1, offset);
      const has_more = rows.length > limit;
      const entries = has_more ? rows.slice(0, limit) : rows;
      const next_before_seq = has_more && entries.length ? entries[entries.length - 1].seq : null;

      const body = { ok: true, entries, limit, offset, chain: chainId, has_more, next_before_seq };
      if (req.query.count === '1' || req.query.count === 'true') {
        body.total = db.prepare('SELECT COUNT(*) as total FROM ward_entries' + whereSql).get(...params).total;
      }
      res.json(body);
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/entries/:id — single entry by ID
  router.get('/ward/entries/:id', async (req, res) => {
    try {
      const reader = readerScope(req);
      if (reader.refuse) return refuseNoOrg(res);
      const ward = await getWard();
      const entry = ward.getEntry(req.params.id);
      if (!entry) return res.status(404).json({ ok: false, error: 'Entry not found' });
      // AEE-ORG-1 (tenant isolation): a JWT user may read only their own org's
      // entry (untagged legacy rows stay visible); another org's tagged entry
      // reads as 404. Bare service callers (no acting org) keep infra-wide oversight;
      // a service call acting for a user is held to that user's org (FND_01M782FDXB212ANNHXQ38QNZ2V).
      const orgId = reader.org;
      if (orgId && entry.org_id && entry.org_id !== orgId) {
        return res.status(404).json({ ok: false, error: 'Entry not found' });
      }
      // An untagged row of another org's plugin chain is that org's too (FND_01M786XG5S4PXGMY9TXKYRZZ7W).
      if (entry.chain_id && readChainRefusal(req, reader, entry.chain_id)) {
        return res.status(404).json({ ok: false, error: 'Entry not found' });
      }
      res.json({ ok: true, entry });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/tips?chain=...&limit=&before_seq=
  // FND_01M7Z5AM0V54F2Q0K3SZ6SBC77: every read here is bounded. ?chain= is paged through idx_ward_tips_chain
  // (limit default 100, max 500, before_seq cursor, next_before_seq when more exist). With no chain the
  // candidate chains come from the small ward_chains table, are scope-filtered in JS, and each visible chain
  // gives at most 50 newest tips; ward_tips is never scanned and is not touched at all when nothing is visible.
  // The merged no-chain result honours ?limit= (default 50, max 50); before_seq without chain is a 400.
  router.get('/ward/tips', async (req, res) => {
    try {
      const ward = await getWard();
      const db = ward.getDb();
      const chainId = req.query.chain;
      if (chainId) {
        const scope = scopeOf(req, chainId);
        if (!scope.ok) return refuseScope(res, scope);
        // VULCAN 2026-11-23: a malformed limit is a 400 (as on the no-chain path); an oversize valid one clamps to 500.
        let limit = 100;
        if (req.query.limit !== undefined) {
          const raw = String(req.query.limit).trim();
          if (!/^\d+$/.test(raw) || parseInt(raw, 10) < 1) {
            return res.status(400).json({ ok: false, error: 'limit must be a whole number of 1 or more' });
          }
          limit = Math.min(parseInt(raw, 10), 500);
        }
        const beforeSeq = parseInt(req.query.before_seq);
        const rows = db.prepare(
          'SELECT * FROM ward_tips WHERE chain_id = ? AND tip_seq < ? ORDER BY tip_seq DESC LIMIT ?'
        ).all(chainId, Number.isFinite(beforeSeq) ? beforeSeq : Number.MAX_SAFE_INTEGER, limit + 1);
        const has_more = rows.length > limit;
        const tips = has_more ? rows.slice(0, limit) : rows;
        const next_before_seq = has_more && tips.length ? tips[tips.length - 1].tip_seq : null;
        return res.json({ ok: true, tips, limit, has_more, next_before_seq });
      }
      // No chain: before_seq is a per-chain cursor, so refuse it rather than silently ignore it. limit is
      // honoured for the merged result (default 50, max 50); anything but a positive whole number is a 400.
      if (req.query.before_seq !== undefined) {
        return res.status(400).json({ ok: false, error: 'before_seq needs chain' });
      }
      const NEWEST = 50;
      let want = NEWEST;
      if (req.query.limit !== undefined) {
        const raw = String(req.query.limit).trim();
        if (!/^\d+$/.test(raw) || parseInt(raw, 10) < 1) {
          return res.status(400).json({ ok: false, error: 'limit must be a whole number of 1 or more' });
        }
        want = Math.min(parseInt(raw, 10), NEWEST);
      }
      // Filter before the limit so another org's recent tips cannot crowd out (or reveal) anything.
      const chainIds = db.prepare('SELECT chain_id FROM ward_chains').all()
        .map((r) => r.chain_id)
        .filter((c) => visible(req, c));
      let tips = [];
      if (chainIds.length) {
        const perChain = db.prepare('SELECT * FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT ?');
        for (const c of chainIds) tips.push(...perChain.all(c, NEWEST));
        tips.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
        tips = tips.slice(0, want);
      }
      res.json({ ok: true, tips, limit: want });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /ward/tips/create — create a tip (optionally signed)
  router.post('/ward/tips/create', async (req, res) => {
    try {
      const ward = await getWard();
      const { chain_id, notes } = req.body;
      if (!chain_id) return res.status(400).json({ ok: false, error: 'chain_id required' });
      const scope = scopeOf(req, chain_id);
      if (!scope.ok) return refuseScope(res, scope);

      const keypair = ward.getHookKeypair();
      // TRUST-LAYER P2 signer mode: the facade holds no private key; the tip is signed by quox-signer (or left
      // unsigned with the reason in notes), never by a local or ephemeral key.
      const tip = keypair && keypair.mode === 'signer' && !keypair.privateKey
        ? await ward.createTipViaSigner(chain_id, { notes, signer: keypair })
        : ward.createTip(chain_id, { notes, keypair });
      if (!tip) return res.status(404).json({ ok: false, error: 'Chain empty or not found' });

      // Auto-witness in meta-chain if configured
      const metaChainId = ward.getHookMetaChainId();
      let metaEntry = null;
      if (metaChainId) {
        metaEntry = ward.witnessTipInMetaChain(metaChainId, tip, { durable: true });
      }

      res.json({ ok: true, tip, signed: !!tip.sig, meta_witnessed: !!metaEntry });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /ward/tips/:tipId/publish — publish a tip to Gitea
  router.post('/ward/tips/:tipId/publish', async (req, res) => {
    try {
      const ward = await getWard();
      const db = ward.getDb();
      const tip = db.prepare('SELECT * FROM ward_tips WHERE tip_id = ?').get(req.params.tipId);
      if (!tip || !visible(req, tip.chain_id)) return res.status(404).json({ ok: false, error: 'Tip not found' });

      const { gitea_url, owner, repo, token, target } = req.body;
      if (!gitea_url || !token || !owner || !repo) {
        return res.status(400).json({ ok: false, error: 'gitea_url, owner, repo, and token required' });
      }

      const result = await ward.publishTipToGitea(tip, { giteaUrl: gitea_url, owner, repo, token, target });
      if (result.success) {
        db.prepare('UPDATE ward_tips SET sink_ref = ? WHERE tip_id = ?').run(result.sink_ref, tip.tip_id);
      }
      res.json({ ok: result.success, sink_ref: result.sink_ref, error: result.error || null });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/keypair — get public key info (never exposes private key)
  router.get('/ward/keypair', async (req, res) => {
    try {
      const ward = await getWard();
      const keypair = ward.getHookKeypair();
      // TRUST-LAYER P2: in signer mode the public key comes from quox-signer and may not be known yet.
      if (!keypair || !keypair.publicKey) return res.json({ ok: true, configured: false, ...(keypair && keypair.mode === 'signer' ? { signer_mode: true } : {}) });

      const pubPem = keypair.publicKey.export({ type: 'spki', format: 'pem' });
      res.json({ ok: true, configured: true, key_id: keypair.keyId, public_key_pem: pubPem });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /ward/verify — verify chain integrity
  // VULCAN FND_01M7391KT61BM0RDQDD6SAAZZ5 (2026-11-10, HIGH availability): a scratch-org builder's
  // `governance ward verify --chain ward:meta/quox-global` froze the whole collector for ~186 s, because
  // this handler walked the chain on the main thread and any authenticated user could aim it at the
  // instance-wide meta chain. Now:
  //  (1) a non-instance-admin user verifies only their OWN org's chains (ward:org/<org>/..., and their
  //      org's plugin chains via chainScope). The meta chain, core chains of another org and cross-org
  //      chains need a human instance admin (opts.checkInstanceAdmin, injected by the collector; absent,
  //      it fails closed) or the service key. The org is req.user's verified org, never the body.
  //  (2) the walk runs in a worker thread (lib/verifyWorker.js, the same verifyChain code) with a hard
  //      time budget; on timeout the worker is terminated and the answer is PARTIAL/VERIFY_TIMEOUT.
  //  (3) single flight per chain+window, and a short cache keyed by the chain's latest tip.
  //      TODO(VULCAN): incremental verify from the last verified tip (verify.js exposes only fromSeq/upToSeq
  //      windows today; callers page with from_seq/up_to_seq).
  //  (4) a per-org rate limit on full verifies (429, plain message). A service-key call naming an acting
  //      user is limited under that user's org; one with no acting user (an internal job) is not rate
  //      limited, but shares (2) and (3).
  const verifyRunner = createVerifyRunner(opts.verify || {});
  const checkInstanceAdmin = (req) => {
    const base = typeof opts.checkInstanceAdmin === 'function' ? opts.checkInstanceAdmin : _instanceAdminCheck;
    const fn = req.service === true && req.wardActingUser && _actingUserAdminCheck ? _actingUserAdminCheck : base;
    return fn ? fn(req) : 'no'; // nothing injected: fail closed
  };
  router.post('/ward/verify', async (req, res) => {
    try {
      const ward = await getWard();
      const { chain_id } = req.body || {};
      if (!chain_id) return res.status(400).json({ ok: false, error: 'chain_id required' });
      // (1) authority: own org chain, or instance admin / a service-key internal job. A service-key call
      // that names an acting user (X-Org-Id / X-User-Id, sent by the chat tool ward_verify_chain on
      // behalf of the turn's verified identity) is held to the same own-org rule as that user.
      const isService = req.service === true;
      const acting = isService ? actingUserOf(req) : null;
      const restricted = !isService || !!acting;
      const org = isService ? (acting ? acting.org : null) : callerOrg(req);
      if (acting) req.wardActingUser = acting;
      const scope = chainScope(chain_id, org);
      if (!scope.ok) return refuseScope(res, scope);
      if (restricted) {
        const owner = chainOwnerOrg(chain_id);
        const ownChain = !!(org && owner && owner === org);
        if (!ownChain) {
          let verdict;
          try { verdict = await checkInstanceAdmin(req); } catch { verdict = 'unavailable'; }
          if (verdict === 'unavailable') {
            return res.status(503).json({ ok: false, error: 'Could not confirm instance-admin rights right now, so this chain was not verified. Try again shortly.' });
          }
          if (verdict !== 'yes') {
            return res.status(403).json({
              ok: false,
              error: `Verifying ${chain_id} needs a human instance admin. You can verify your own organisation's WARD chains (ward:org/<your org>/... and its plugin chains).`,
            });
          }
        }
      }

      // WARD-VERIFY-SIG: pass the server's WARD public key (same source as the
      // public /public/verify/ward/:chainId path) so tip signatures are actually
      // verified, and set requireSignatures so a signed-capable tip can never be
      // silently downgraded to INTACT. Unsigned chains still verify on hash
      // integrity alone.
      const keypair = ward.getHookKeypair();
      // G3d: bounded verify. fromSeq/upToSeq let an authenticated caller PAGE a
      // full verify of a very large chain; absent them, verifyChain caps the walk
      // at its safe default (DEFAULT_MAX_ENTRIES) and returns PARTIAL/BOUNDED_LARGE_CHAIN.
      const fromSeq = Number.isFinite(+req.body?.from_seq) ? +req.body.from_seq : undefined;
      const upToSeq = Number.isFinite(+req.body?.up_to_seq) ? +req.body.up_to_seq : undefined;
      const verifyOpts = { requireSignatures: true, fromSeq, upToSeq, trust: currentTrust() };

      const chain = ward.getChain(chain_id);
      if (!chain) {
        // Nothing to walk: verifyChain answers CHAIN_NOT_FOUND without touching entries.
        return res.json({ ok: true, result: ward.verifyChain(chain_id, verifyOpts) });
      }

      // (3) cache keyed by chain + window + the chain's latest tip.
      const db = ward.getDb();
      const latestTip = db.prepare('SELECT tip_id FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT 1').get(chain_id);
      const tipKey = latestTip ? latestTip.tip_id : `head:${chain.head_seq}`;
      const key = `${chain_id}|${fromSeq ?? ''}|${upToSeq ?? ''}|${tipKey}|${trustCacheTag(verifyOpts.trust)}`;
      const hit = verifyRunner.getCached(key);
      if (hit) return res.json({ ok: true, result: withVerifiedRange(ward, hit.result), cached: true, cached_at: new Date(hit.at).toISOString() });

      // (3) single flight: join a verify already running for this key (not a new run, no rate slot).
      if (!verifyRunner.getInflight(key)) {
        // (4) per-org rate limit on full verifies that actually run.
        if (restricted) {
          const slot = verifyRunner.takeRateSlot(org || '-');
          if (!slot.ok) {
            if (typeof res.set === 'function') res.set('Retry-After', String(slot.retryAfterSec));
            return res.status(429).json({ ok: false, error: slot.message, retry_after_s: slot.retryAfterSec });
          }
        }
        if (verifyRunner.busy()) {
          if (typeof res.set === 'function') res.set('Retry-After', '30');
          return res.status(503).json({ ok: false, error: 'The WARD verifier is busy with other chains right now. Try again in a minute.' });
        }
      }

      const dbPath = db.name;
      if (!dbPath || dbPath === ':memory:') {
        return res.status(503).json({ ok: false, error: 'WARD verify needs a file-backed WARD store.' });
      }
      let publicKeyPem = null;
      if (keypair && keypair.publicKey) {
        publicKeyPem = keypair.publicKey.export({ type: 'spki', format: 'pem' });
      }
      // (2) off the main thread, with a hard time budget.
      const { result, shared } = await verifyRunner.run(key, { chainId: chain_id, dbPath, opts: verifyOpts, publicKeyPem });
      res.json({ ok: true, result: withVerifiedRange(ward, result), ...(shared ? { shared: true } : {}) });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /ward/verify-receipt — #622: prove ONE action's inclusion receipt.
  // Bounded (entry → covering signed tip only), so it is safe on the production
  // chain where a full /ward/verify is not. Auditor passes the source id (an
  // AEE envelope id from `quox aee get`); chain is resolved if omitted.
  router.post('/ward/verify-receipt', async (req, res) => {
    try {
      const ward = await getWard();
      const { source_id, source_kind, chain_id } = req.body || {};
      if (!source_id) return res.status(400).json({ ok: false, error: 'source_id required' });
      // FND_01M8FMZT112ZPZA3RAS4BE9114: the caller's org from the verified identity only (readerScope), never
      // the body. A caller with no org is refused before any lookup; a bare service call (an internal job, no
      // acting identity) keeps the infra-wide view, as on every other WARD read.
      const reader = readerScope(req);
      if (reader.refuse || (!req.service && !reader.org)) return refuseNoOrg(res);
      if (chain_id) {
        const scope = scopeOf(req, chain_id);
        if (!scope.ok) return refuseScope(res, scope);
      }
      // The SOURCE's owning org must be the caller's, else the same 404 as an unknown id (no existence oracle).
      // An entry on an org plugin chain belongs to that chain's org; otherwise the registered resolver reads the
      // source row (AEE: the envelope's org_id). Unresolvable (no resolver, unknown kind, missing or untagged row)
      // fails closed. Both lookups run on every scoped call so 'other org' and 'not found' do the same work.
      if (reader.org) {
        const kind = source_kind || 'AEE';
        const sid = String(source_id);
        const entry = chain_id ? ward.getEntryBySource(chain_id, kind, sid) : ward.getEntryBySourceAnyChain(kind, sid);
        let sourceOrg = null;
        try { sourceOrg = _receiptSourceOrg ? _receiptSourceOrg(kind, sid) : null; } catch { sourceOrg = null; }
        const pluginOrg = entry && typeof entry.chain_id === 'string' ? (PLUGIN_ORG_CHAIN_RE.exec(entry.chain_id) || [])[1] || null : null;
        const ownerOrg = pluginOrg || sourceOrg;
        if (!ownerOrg || ownerOrg !== reader.org) {
          return res.status(404).json({ ok: false, error: 'Receipt not found' });
        }
      }
      const keypair = ward.getHookKeypair();
      const result = ward.verifyReceipt({
        chainId: chain_id || undefined,
        sourceKind: source_kind || 'AEE',
        sourceId: source_id,
        publicKey: keypair?.publicKey || undefined,
        requireSignatures: true,
        trust: currentTrust(),
      });
      // The chain may be resolved from the source id: answer only if the caller may see that chain.
      if (result && result.chain_id && !visible(req, result.chain_id)) {
        return res.status(404).json({ ok: false, error: 'Receipt not found' });
      }
      res.json({ ok: true, result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/source-breakdown?chain=... — count by source_kind
  // This used to be a synchronous COUNT(*) GROUP BY over every ward_entries row (millions) on the
  // collector main thread: ~114 s on 2026-10-15 and ~140 s on 2026-11-06 (LoopWatchdog), freezing
  // /health and every chat stream. It now reads the trigger-maintained ward_source_counts rollup
  // (store.getSourceBreakdown, O(#chains x #kinds x #orgs)). While a pre-existing ledger is still
  // being backfilled into the rollup it answers 503 source_breakdown_warming, never a scan.
  // Repeat calls are still served from a short per-(chain, org) cache.
  const sourceBreakdownCache = new Map();
  const SOURCE_BREAKDOWN_TTL_MS = 60 * 1000;
  router.get('/ward/source-breakdown', async (req, res) => {
    try {
      const reader = readerScope(req);
      if (reader.refuse) return refuseNoOrg(res);
      // Scope before the cache: a refused chain is never answered from it (FND_01M786XG5S4PXGMY9TXKYRZZ7W).
      const chainRefusal = readChainRefusal(req, reader, req.query.chain || null);
      if (chainRefusal) return refuseScope(res, chainRefusal);
      const cacheKey = `${req.query.chain || ''}|${reader.org || ''}`;
      const hit = sourceBreakdownCache.get(cacheKey);
      if (hit && Date.now() - hit.at < SOURCE_BREAKDOWN_TTL_MS) return res.json({ ok: true, breakdown: hit.breakdown, cached: true });
      const ward = await getWard();
      const chainId = req.query.chain || null;
      // AEE-ORG-1 (tenant isolation): scope the aggregate to the caller's org
      // (untagged rows included); bare service callers keep infra-wide oversight,
      // a service call acting for a user is scoped to its org (FND_01M782FDXB212ANNHXQ38QNZ2V).
      const orgId = reader.org;
      const breakdown = ward.getSourceBreakdown({ chainId, orgId });
      if (!breakdown) {
        return res.status(503).json({ ok: false, error: 'source_breakdown_warming', progress: ward.getSourceBackfillProgress() });
      }
      sourceBreakdownCache.set(cacheKey, { at: Date.now(), breakdown });
      if (sourceBreakdownCache.size > 500) sourceBreakdownCache.delete(sourceBreakdownCache.keys().next().value);
      res.json({ ok: true, breakdown });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── WARD-EXT-3: Public verification endpoint (unauthenticated) ──

  // Simple rate limiting: 10 req/min per IP
  const verifyRateMap = new Map();
  setInterval(() => verifyRateMap.clear(), 60000); // Reset every minute

  // Shared rate limit for the public verify family: 10 req/min per IP.
  function publicVerifyRateLimited(req, res) {
    const ip = req.ip || req.connection?.remoteAddress || 'unknown';
    const count = (verifyRateMap.get(ip) || 0) + 1;
    verifyRateMap.set(ip, count);
    if (count > 10) {
      res.status(429).json({ error: 'Rate limit exceeded (10 req/min)' });
      return true;
    }
    return false;
  }

  // quox#637: real chain ids contain slashes (ward:org/quox/env/production),
  // which the path-param form only accepts URL-ENCODED — functional but
  // undiscoverable (a skeptic trying the obvious raw URL got a bare
  // Cannot GET and concluded the public surface was broken). This query form
  // has no encoding trap: GET /public/verify/ward?chain=<id>.
  router.get('/public/verify/ward', (req, res, next) => {
    if (!req.query.chain) {
      return res.status(400).json({ error: 'chain query parameter required', example: '/public/verify/ward?chain=ward:org/example/env/production' });
    }
    req.params.chainId = String(req.query.chain);
    return publicVerifyChain(req, res, next);
  });

  // quox#637: `(*)` so the param captures slash-bearing chain ids
  // (ward:org/quox/env/production) from the OBVIOUS raw URL, mirroring the
  // authed /ward/chains/:chainId(*) route. Without it, bare :chainId matches a
  // single path segment and the raw URL 404s — a skeptic trying the obvious
  // link concluded the public verify surface was broken. Encoded + the ?chain=
  // query form still work; this makes the un-encoded URL work too.
  router.get('/public/verify/ward/:chainId(*)', publicVerifyChain);

  async function publicVerifyChain(req, res) {
    if (publicVerifyRateLimited(req, res)) return;

    try {
      const ward = await getWard();
      const chainId = decodeURIComponent(req.params.chainId);
      const tipSeq = req.query.tip_seq ? parseInt(req.query.tip_seq, 10) : null;

      // Pass public key for signature verification
      const keypair = ward.getHookKeypair();
      // G3d: this endpoint is UNAUTHENTICATED, so it gets the tightest bound. An
      // external visitor can never trigger more than PUBLIC_MAX_ENTRIES synchronous
      // hashes regardless of chain size (the per-IP rate limit above is not enough
      // on its own: a handful of unbounded whole-chain verifies of a multi-million
      // -entry chain would still peg the collector). fromSeq lets a visitor page.
      const PUBLIC_MAX_ENTRIES = 5000;
      const fromSeq = req.query.from_seq ? parseInt(req.query.from_seq, 10) : undefined;
      const result = ward.verifyChain(chainId, {
        upToSeq: tipSeq || undefined,
        fromSeq: Number.isFinite(fromSeq) ? fromSeq : undefined,
        maxEntries: PUBLIC_MAX_ENTRIES,
        publicKey: keypair?.publicKey || undefined,
        // FND_01M7XVFG0C6D0AGMSR9YAY5D2D: same as the authed POST /ward/verify,
        // a signed tip that cannot be checked is BROKEN, never a silent INTACT.
        requireSignatures: true,
        trust: currentTrust(),
      });
      if (!result || result.reason === 'CHAIN_NOT_FOUND') {
        return res.status(404).json({ error: 'Chain not found' });
      }

      // Sink publication stats over the SAME window the verify covered, with a hard row cap. 2026-11-21
      // (collector wedge #2): an unbounded read of every tip's sink_ref on the 8.1M-entry production chain
      // took 205 s on a cold ward.db and froze the event loop; this route is public and unauthenticated.
      const db = ward.getDb();
      const sinksTo = Number.isFinite(tipSeq) && tipSeq > 0 ? tipSeq : (result.head_seq || 0);
      const sinksFrom = Number.isFinite(fromSeq) && fromSeq > 0 ? fromSeq : Math.max(1, sinksTo - PUBLIC_MAX_ENTRIES + 1);
      const PUBLIC_MAX_SINK_TIPS = 1000;
      const tips = db.prepare('SELECT sink_ref FROM ward_tips WHERE chain_id = ? AND tip_seq BETWEEN ? AND ? ORDER BY tip_seq DESC LIMIT ?')
        .all(chainId, sinksFrom, sinksTo, PUBLIC_MAX_SINK_TIPS);
      const sinksPublished = { tsa: 0, webhook: 0, gitea: 0 };
      for (const tip of tips) {
        if (!tip.sink_ref) continue;
        for (const ref of tip.sink_ref.split(',')) {
          const type = ref.split(':')[0];
          if (sinksPublished[type] !== undefined) sinksPublished[type]++;
        }
      }

      // Get public key PEM
      let publicKeyPem = null;
      try {
        const keypair = ward.getHookKeypair();
        if (keypair) publicKeyPem = keypair.publicKey.export({ type: 'spki', format: 'pem' });
      } catch {}

      res.json({
        status: result.status,
        ...(result.reason && { reason: result.reason }),
        chain_id: chainId,
        ward_version: result.ward_version || '1.0',
        entry_count: result.entry_count,
        head_seq: result.head_seq,
        head_chain_hash: result.head_chain_hash,
        genesis_verified: result.genesis_verified,
        // TRUST-LAYER (TAR_35b9546b): the exact window verifyChain walked, so a skeptic (and the trust audit)
        // can confirm a WINDOWED / BOUNDED_LARGE_CHAIN answer really reached the head.
        ...(verifiedRangeFor(ward, result) && { verified_range: verifiedRangeFor(ward, result) }),
        tips_verified: result.tips_verified,
        signatures_verified: result.signatures_verified,
        keyset: result.keyset,
        sinks_published: sinksPublished,
        sinks_window: { from_seq: sinksFrom, to_seq: sinksTo },
        public_key_pem: publicKeyPem,
        verified_at: new Date().toISOString(),
        ...(result.warnings?.length > 0 && { warnings: result.warnings }),
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // QUOXTRUST D5 (quox#622 companion, shipped with the quox#637 fix): the
  // PUBLIC bounded single-receipt inclusion proof. This is the proof a
  // skeptic actually wants — "prove THIS action is committed under a signed
  // tip" — in O(tip_gap), not O(chain). Unauthenticated by the WARD-EXT-3
  // principle (evidence data only: ids, seqs, hashes, tip signature state);
  // same 10 req/min rate limit; source ids are unguessable ULIDs; and the
  // segment walk is REFUSED when the covering-tip gap exceeds the public
  // bound (tightest-bound rule G3d — a visitor can never trigger an
  // unbounded synchronous hash walk).
  router.get('/public/verify/receipt', async (req, res) => {
    if (publicVerifyRateLimited(req, res)) return;
    const sourceId = req.query.source_id ? String(req.query.source_id) : null;
    const sourceKind = req.query.source_kind ? String(req.query.source_kind).toUpperCase() : 'AEE';
    if (!sourceId) {
      return res.status(400).json({ error: 'source_id query parameter required', example: '/public/verify/receipt?source_id=<envelope id>' });
    }
    try {
      const ward = await getWard();
      const PUBLIC_MAX_SEGMENT = 5000;
      // Pre-check the segment size so the public surface stays bounded.
      const entry = ward.getEntryBySourceAnyChain(sourceKind, sourceId);
      if (entry) {
        const tip = ward.getCoveringTip(entry.chain_id, entry.seq);
        if (tip && (tip.tip_seq - entry.seq) > PUBLIC_MAX_SEGMENT) {
          return res.status(422).json({
            error: 'segment_too_large_for_public_verify',
            detail: `the covering signed tip is ${tip.tip_seq - entry.seq} entries ahead; the public route walks at most ${PUBLIC_MAX_SEGMENT}`,
            hint: 'use the authenticated /ward verify surface, or retry after the next signed tip',
          });
        }
      }
      const keypair = ward.getHookKeypair();
      const result = ward.verifyReceipt({
        sourceKind,
        sourceId,
        publicKey: keypair?.publicKey || undefined,
        // FND_01M7XVFG0C6D0AGMSR9YAY5D2D (A2): no silent signature downgrade on
        // the public receipt route either.
        requireSignatures: true,
        trust: currentTrust(),
      });
      let publicKeyPem = null;
      try { if (keypair) publicKeyPem = keypair.publicKey.export({ type: 'spki', format: 'pem' }); } catch { /* verdict stands without the PEM */ }
      res.json({ ...result, public_key_pem: publicKeyPem, verified_at: new Date().toISOString() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── WARD-EXT: Publish all unpublished tips to active sinks ──

  router.post('/ward/tips/publish-all', async (req, res) => {
    try {
      const ward = await getWard();
      const db = ward.getDb();

      // Find tips with no sink_ref (filtered by chain if provided)
      const chainId = req.body?.chain_id || null;
      if (chainId) {
        const scope = scopeOf(req, chainId);
        if (!scope.ok) return refuseScope(res, scope);
      }
      const unpublished = (chainId
        ? db.prepare('SELECT * FROM ward_tips WHERE sink_ref IS NULL AND chain_id = ? ORDER BY tip_seq ASC LIMIT 500').all(chainId)
        : db.prepare('SELECT * FROM ward_tips WHERE sink_ref IS NULL ORDER BY tip_seq ASC LIMIT 500').all()
      ).filter((t) => visible(req, t.chain_id));
      if (unpublished.length === 0) {
        return res.json({ ok: true, published: 0, message: 'All tips already published' });
      }

      // FND_01M85RQW698NNFTKPZFB4V3TRC: the shared publish-and-store (lib/tipPublish.js), so this route
      // stores the TSA receipt (tsr) beside sink_ref like the auto-tip path, and records failed attempts.
      // An operator run also retries tips the backfill retired; a success clears the retirement.
      let published = 0;
      const errors = [];

      for (const tip of unpublished) {
        try {
          const r = await ward.publishTipAndStore(tip);
          if (r.outcome === 'published') published++;
          else errors.push({ tip_seq: tip.tip_seq, error: r.error || r.outcome });
        } catch (err) {
          errors.push({ tip_seq: tip.tip_seq, error: err.message });
        }
      }

      res.json({
        ok: true,
        total_unpublished: unpublished.length,
        published,
        errors: errors.length > 0 ? errors.slice(0, 10) : undefined, // Limit error list
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ── TRUST-LAYER-PQC: OpenTimestamps anchors (hash-only, SHA-256 + Bitcoin proof of work) ──
  // The pending .ots proof is stored per tip (ward_tips.ots) by the `ots` sink; these routes list, export and
  // backfill it. Scope: the same chainScope every chain-naming route asks, for the caller's org.
  const scopeOrgOf = (req) => {
    if (req.service === true) {
      const acting = actingUserOf(req);
      return acting ? acting.org : null;
    }
    return callerOrg(req);
  };
  const inScope = (req) => (c) => chainScope(c, scopeOrgOf(req)).ok;

  // GET /ward/tips/anchors: per visible chain, its latest tip and whether that tip holds an OTS proof.
  router.get('/ward/tips/anchors', async (req, res) => {
    try {
      const ward = await getWard();
      if (req.service === true && actingUserOf(req) && !scopeOrgOf(req)) return refuseNoOrg(res);
      const r = ward.listOtsAnchors({ chainFilter: inScope(req) });
      res.json({ ok: true, ...r });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/tips/tsa-receipts?limit=: READ ONLY (FND_01M98N2X2H33XYVWVTVG0SDXSK). Per visible chain, how many
  // tips hold a stored TSA reply that does not anchor them (a PKIStatus rejection, or an imprint that is not the
  // tip hash), why, and since when (first/last tip_seq + created_at), over the newest `limit` tips of each chain.
  // Single flight: the scan reads stored replies, so a second call while one runs is a 409.
  let tsaReceiptScanRunning = false;
  router.get('/ward/tips/tsa-receipts', async (req, res) => {
    try {
      const ward = await getWard();
      if (req.service === true && actingUserOf(req) && !scopeOrgOf(req)) return refuseNoOrg(res);
      const limit = ward.parseScanLimit(req.query.limit);
      if (limit === null) return res.status(400).json({ ok: false, error: 'limit must be a whole number of 1 or more' });
      if (tsaReceiptScanRunning) return res.status(409).json({ ok: false, error: 'A TSA receipt scan is already running.' });
      tsaReceiptScanRunning = true;
      try {
        const r = ward.scanStoredTsaReceipts({ db: ward.getDb(), chainFilter: inScope(req), limitPerChain: limit });
        res.json({ ok: true, ...r });
      } finally {
        tsaReceiptScanRunning = false;
      }
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /ward/tips/:tipId/ots: the stored (pending) .ots proof of one tip, base64, with the hash it commits to.
  router.get('/ward/tips/:tipId/ots', async (req, res) => {
    try {
      const ward = await getWard();
      const tip = ward.getDb().prepare('SELECT tip_id, chain_id, tip_seq, tip_chain_hash, created_at, ots FROM ward_tips WHERE tip_id = ?').get(req.params.tipId);
      if (!tip || !inScope(req)(tip.chain_id)) return res.status(404).json({ ok: false, error: 'Tip not found' });
      if (!tip.ots) {
        return res.status(404).json({ ok: false, error: `Tip ${tip.tip_id} has no OpenTimestamps proof stored yet (an instance admin can run: quox trust anchor-backfill)` });
      }
      res.json({ ok: true, tip_id: tip.tip_id, chain_id: tip.chain_id, tip_seq: tip.tip_seq, tip_chain_hash: tip.tip_chain_hash, created_at: tip.created_at, ots: tip.ots, status: 'pending' });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /ward/tips/ots-backfill: ONE-OFF, instance admin (or a bare service-key internal job). Anchors the latest
  // tip of every visible chain that has no OTS proof yet. Single flight: a second call while one runs is a 409.
  let otsBackfillRunning = false;
  router.post('/ward/tips/ots-backfill', async (req, res) => {
    try {
      const ward = await getWard();
      const acting = req.service === true ? actingUserOf(req) : null;
      if (acting) req.wardActingUser = acting;
      if (req.service !== true || acting) {
        let verdict;
        try { verdict = await checkInstanceAdmin(req); } catch { verdict = 'unavailable'; }
        if (verdict === 'unavailable') {
          return res.status(503).json({ ok: false, error: 'Could not confirm instance-admin rights right now, so no OpenTimestamps backfill ran. Try again shortly.' });
        }
        if (verdict !== 'yes') {
          return res.status(403).json({ ok: false, error: 'The OpenTimestamps backfill needs a human instance admin.' });
        }
      }
      if (otsBackfillRunning) return res.status(409).json({ ok: false, error: 'An OpenTimestamps backfill is already running.' });
      otsBackfillRunning = true;
      try {
        const publish = typeof opts.otsPublish === 'function' ? opts.otsPublish : (tip) => ward.otsPublish(tip, {});
        const r = await ward.runOtsAnchorBackfill({
          publish,
          chainFilter: inScope(req),
          ...(Number.isFinite(opts.otsDelayMs) ? { delayMs: opts.otsDelayMs } : {}),
        });
        res.json({ ok: true, ...r, errors: r.errors.slice(0, 20) });
      } finally {
        otsBackfillRunning = false;
      }
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  _wardApiMounted = true;
}

module.exports = { mountWardRoutes, getWardService: getWard, getWardApiMountStatus, setWardInstanceAdminCheck, setWardActingUserAdminCheck, setWardTrustProvider, setWardReceiptSourceOrgResolver, VERIFY_DEFAULTS, chainOwnerOrg };
