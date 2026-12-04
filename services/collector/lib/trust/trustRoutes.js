'use strict';
/**
 * TRUST-LAYER P1 routes (mounted by server.js: mountTrustRoutes(app, deps)).
 *
 *   GET  /.well-known/quox-keyset.json        unauthenticated (allowlisted in utils/collectorAuthGate.js).
 *                                             200 the verified key set; 404 plain text when not configured;
 *                                             503 { error: <code> } when configured but it does not verify.
 *   GET  /api/v1/admin/trust/ward-format      any signed-in caller: ward.chain_hash_version and its source, plus what the
 *                                             hook chain actually writes (effective_version, chain_has_v02, setting_has_effect).
 *   PUT  /api/v1/admin/trust/ward-format      HUMAN instance admin: { version: '0.1' | '0.2' }.
 *   GET  /api/v1/admin/trust/keyset-config    HUMAN instance admin: configured or not, and what verified.
 *   PUT  /api/v1/admin/trust/keyset-config    HUMAN instance admin: { path, root_public_key }; refused unless
 *                                             that file verifies against that root right now.
 *   GET  /api/v1/admin/trust/signer-mode      any signed-in caller: trust.signer_mode and its source (P2).
 *   PUT  /api/v1/admin/trust/signer-mode      HUMAN instance admin: { mode: 'local' | 'signer' }. signer is refused (400,
 *                                             plain reason) unless the key set verifies, the signer answers with a
 *                                             ready key per collector purpose, and each key is in the set for it.
 *   GET  /api/v1/admin/trust/signer/status    HUMAN instance admin: mode, reachability, key ids per purpose,
 *                                             last sign per purpose, refusals in 24h, log vs tips (lib/trust/signerStatus.js).
 *   GET  /api/v1/admin/trust/signer/log       HUMAN instance admin: the signer's sign log (?purpose&since&limit).
 *                                             Instance admin only: log subjects name chains and report ids of every org.
 *
 * Every write goes through platformSettingsStore.setInstanceSetting (validated against the registry,
 * history row) and auditOp. The service-key instance-settings route refuses these keys (instanceOnly).
 */

const trust = require('./core.js');
const settings = require('./trustSettings.js');
const keysetSource = require('./keysetSource.js');

const NOT_CONFIGURED_TEXT = 'keyset: not configured on this instance. Verifiers use the single pinned WARD key. '
  + 'An instance admin configures one with `quox trust keys config set --path <file> --root <public key>`.\n';

function mountTrustRoutes(app, { requireAuth, requireInstanceAdminMw, voltDb, auditOp, resolver, readFile, pss, signerClient, getWard, signerModeResolver } = {}) {
  const store = pss || require('../platformSettingsStore.js');
  // The durable per-issuer key set seq floor lives in the same collector DB as the settings.
  try { if (voltDb) keysetSource.setSeqStore(voltDb); } catch (e) { console.warn('[trust] key set seq floor store unavailable:', e && e.message); }
  const actorOf = (req) => ({
    actorId: req.user && req.user.id,
    actorLabel: (req.user && (req.user.email || req.user.id)) || null,
    actorSource: 'human-instance-admin',
  });
  const audit = (intent, data, req) => {
    try { auditOp(intent, { ...data, actor: req.user && req.user.id }, { from: `human.${(req.user && req.user.id) || 'unknown'}` }); } catch { /* audit is best effort; the settings history row is durable */ }
  };

  app.get('/.well-known/quox-keyset.json', (req, res) => {
    const t = keysetSource.loadTrustContext({ resolver, readFile });
    if (!t.configured) return res.status(404).type('text/plain').send(NOT_CONFIGURED_TEXT);
    // VULCAN review 2026-11-21: unauthenticated route, so the code only; detail (path, errno, DB error text)
    // stays on the admin keyset-config route.
    if (!t.ok) return res.status(503).json({ error: t.code });
    res.set('Cache-Control', 'public, max-age=60');
    return res.type('application/json').send(JSON.stringify(t.ctx.keyset, null, 2) + '\n');
  });

  app.get('/api/v1/admin/trust/ward-format', requireAuth({ required: true }), async (req, res) => {
    const v = settings.wardChainHashVersion({ resolver });
    const eff = await effectiveWardFormat(v.value, getWard);
    res.json({ success: true, setting: settings.DESIGN_NAMES.WARD_CHAIN_HASH_VERSION, key: settings.KEYS.WARD_FORMAT, value: v.value, source: v.source, allowed: ['0.1', '0.2'], ...eff });
  });

  app.put('/api/v1/admin/trust/ward-format', requireAuth({ required: true }), requireInstanceAdminMw, (req, res) => {
    const version = req.body && req.body.version;
    if (version !== '0.1' && version !== '0.2') {
      return res.status(400).json({ success: false, error: "version must be '0.1' or '0.2'" });
    }
    let r;
    try {
      r = store.setInstanceSetting(voltDb, settings.KEYS.WARD_FORMAT, version, actorOf(req));
    } catch (e) {
      return res.status(400).json({ success: false, error: String((e && e.message) || e) });
    }
    audit('platform.trust.ward_format.set', { key: settings.KEYS.WARD_FORMAT, old_value: r.old_value, new_value: r.new_value }, req);
    return res.json({
      success: true, setting: settings.DESIGN_NAMES.WARD_CHAIN_HASH_VERSION, value: version, old_value: r.old_value,
      note: version === '0.2'
        ? 'New WARD entries are written as v0.2 within 30 seconds. Existing entries are never rehashed; a chain that has a v0.2 entry stays on v0.2.'
        : 'Chains that already have a v0.2 entry keep writing v0.2 (a chain never goes back); other chains write v0.1.',
    });
  });

  app.get('/api/v1/admin/trust/keyset-config', requireAuth({ required: true }), requireInstanceAdminMw, (req, res) => {
    const cfg = settings.keysetConfig({ resolver });
    const t = keysetSource.loadTrustContext({ resolver, readFile });
    res.json({ success: true, path: cfg.path, ...keysetSource.describeTrustContext(t) });
  });

  app.put('/api/v1/admin/trust/keyset-config', requireAuth({ required: true }), requireInstanceAdminMw, (req, res) => {
    const path = req.body && req.body.path;
    const root = req.body && req.body.root_public_key;
    if (typeof path !== 'string' || !path.trim() || typeof root !== 'string' || !root.trim()) {
      return res.status(400).json({ success: false, error: 'path and root_public_key are required' });
    }
    let pinned;
    try { pinned = trust.pinnedRootFromPublicKey(root); } catch (e) {
      return res.status(400).json({ success: false, error: 'KEYSET_INVALID', detail: e.message });
    }
    let loaded = trust.loadKeysetFile(path.trim(), pinned.public_key, readFile ? { readFile } : {});
    if (loaded.ok) {
      const floor = keysetSource.highestSeenSeq(loaded.keyset.issuer);
      if (floor !== null && loaded.seq < floor) loaded = { ok: false, code: 'KEYSET_ROLLBACK', detail: `seq ${loaded.seq} is lower than the highest seq ${floor} accepted for ${loaded.keyset.issuer}` };
    }
    if (!loaded.ok) {
      return res.status(400).json({ success: false, error: loaded.code, detail: loaded.detail, note: 'Nothing was stored: the file must verify against this root first.' });
    }
    let a; let b;
    try {
      a = store.setInstanceSetting(voltDb, settings.KEYS.KEYSET_PATH, path.trim(), actorOf(req));
      b = store.setInstanceSetting(voltDb, settings.KEYS.ROOT, pinned.public_key, actorOf(req));
    } catch (e) {
      return res.status(400).json({ success: false, error: String((e && e.message) || e) });
    }
    keysetSource.invalidate();
    audit('platform.trust.keyset_config.set', {
      path_old: a.old_value, path_new: a.new_value, root_old: b.old_value, root_new: b.new_value, root_key_id: pinned.key_id, seq: loaded.seq,
    }, req);
    return res.json({ success: true, path: path.trim(), root_key_id: pinned.key_id, seq: loaded.seq, issuer: loaded.keyset.issuer, keys: trust.describeKeys(loaded.keyset) });
  });

  mountSignerRoutes(app, { requireAuth, requireInstanceAdminMw, voltDb, store, resolver, readFile, signerClient, getWard, signerModeResolver, actorOf, audit });
}

/**
 * What the WARD hook chain actually writes, next to the setting. A chain that holds a v0.2 entry never goes
 * back (services/ward store forces 0.2 after a 0.2 head, verify refuses a regression), so the head entry's
 * ward_version is the answer: one indexed row (idx_ward_entries_chain). The setting 0.1 has no effect on such a
 * chain. WARD not loaded or unreadable: the chain fields are null and the note says so, never a guess.
 * @returns {Promise<{effective_version:string|null, chain_has_v02:boolean|null, chain_id:string|null, setting_has_effect:boolean|null, note:string}>}
 */
async function effectiveWardFormat(value, getWard) {
  let ward = null;
  try { ward = getWard ? await getWard() : null; } catch { ward = null; }
  let chainId = null;
  let head;
  try {
    chainId = ward && typeof ward.getHookChainId === 'function' ? ward.getHookChainId() : null;
    if (ward && typeof ward.getDb === 'function' && chainId) {
      const row = ward.getDb().prepare('SELECT ward_version FROM ward_entries WHERE chain_id = ? ORDER BY seq DESC LIMIT 1').get(chainId);
      head = row ? row.ward_version : null;
    }
  } catch { head = undefined; }
  if (head === undefined) {
    return {
      effective_version: null, chain_has_v02: null, chain_id: chainId || null, setting_has_effect: null,
      note: `The WARD chain could not be read here, so the format it writes is unknown. The setting is ${value}; a chain that already holds a v0.2 entry keeps writing v0.2 whatever the setting says.`,
    };
  }
  const hasV02 = head === '0.2';
  const effective = hasV02 ? '0.2' : value;
  const settingHasEffect = !(hasV02 && value === '0.1');
  let note;
  if (!settingHasEffect) {
    note = `Chain ${chainId} already holds a v0.2 entry, so new entries on it are written as v0.2. The setting 0.1 has no effect on a chain that already holds v0.2: a chain never goes back to 0.1.`;
  } else if (effective === '0.2') {
    note = `New WARD entries on chain ${chainId} use the SPEC v0.2 canonical JSON chain hash. Older v0.1 entries keep verifying; a chain never goes back to 0.1.`;
  } else {
    note = `New WARD entries on chain ${chainId} use the v0.1 pipe chain hash. An instance admin moves to v0.2 with: quox trust ward-format set 0.2`;
  }
  return { effective_version: effective, chain_has_v02: hasV02, chain_id: chainId, setting_has_effect: settingHasEffect, note };
}

// The purposes the collector signs through quox-signer (approval belongs to auth and is reserved).
const COLLECTOR_SIGNER_PURPOSES = Object.freeze(['ward-tip', 'volt-bundle', 'report']);

/**
 * TRUST-LAYER P2: why trust.signer_mode may NOT be set to signer right now, or null when it may.
 * With one key per purpose, the single-pinned-key verifiers would check VOLT and report signatures against the
 * ward-tip key, so signer mode needs (1) a configured key set that verifies against its pinned root, (2) quox-signer
 * answering with a ready key for every purpose the collector signs, and (3) each of those keys listed in the key set,
 * active, for that purpose (so every verifier resolves it by key_id).
 * @returns {Promise<{error:string, detail:string, [k:string]:any}|null>}
 */
async function signerModeRefusal({ resolver, readFile, client }) {
  keysetSource.invalidate();
  const t = keysetSource.loadTrustContext({ resolver, ...(readFile ? { readFile } : {}) });
  if (!t.configured) {
    return { error: 'keyset_required', detail: 'Signer mode needs a signed key set first: with one key per purpose, verifiers that pin a single WARD key would check bundle and report signatures against the wrong key. Configure one with `quox trust keys config set --path <file> --root <public key>`.' };
  }
  if (!t.ok) return { error: 'keyset_invalid', code: t.code, detail: `The configured key set does not verify (${t.code}: ${t.detail || ''}), so signer mode is refused.` };
  let health;
  try { health = await client.health(); } catch (e) {
    return { error: 'signer_unreachable', detail: `quox-signer does not answer at ${client.url} (${String((e && (e.code || e.message)) || e).slice(0, 160)}), so signer mode is refused.` };
  }
  const purposes = (health && health.purposes) || {};
  const missing = COLLECTOR_SIGNER_PURPOSES.filter((p) => !(purposes[p] && purposes[p].state === 'ready' && purposes[p].key_id));
  if (missing.length) {
    return { error: 'signer_keys_missing', missing, detail: `quox-signer has no ready key for: ${missing.join(', ')}. Every purpose the collector signs (${COLLECTOR_SIGNER_PURPOSES.join(', ')}) needs one.` };
  }
  const listed = new Map(trust.describeKeys(t.ctx.keyset).map((k) => [k.key_id, k]));
  const unlisted = COLLECTOR_SIGNER_PURPOSES.filter((p) => {
    const k = listed.get(purposes[p].key_id);
    return !(k && k.status === 'active' && k.purposes.includes(p));
  });
  if (unlisted.length) {
    return {
      error: 'signer_keys_not_in_keyset', unlisted: unlisted.map((p) => ({ purpose: p, key_id: purposes[p].key_id })),
      detail: `The signer key for ${unlisted.join(', ')} is not an active key for that purpose in the key set (seq ${t.seq}), so verifiers could not resolve it. Publish a key set that lists it first.`,
    };
  }
  return null;
}

/** TRUST-LAYER P2 signer routes (see the header). */
function mountSignerRoutes(app, { requireAuth, requireInstanceAdminMw, voltDb, store, resolver, readFile, signerClient, getWard, signerModeResolver, actorOf, audit }) {
  const { signerStatus } = require('./signerStatus.js');
  const client = () => signerClient || require('./signerClient.js').createSignerClient();

  app.get('/api/v1/admin/trust/signer-mode', requireAuth({ required: true }), (req, res) => {
    const v = settings.signerMode({ resolver });
    res.json({ success: true, setting: settings.DESIGN_NAMES.TRUST_SIGNER_MODE, key: settings.KEYS.SIGNER_MODE, value: v.value, source: v.source, allowed: [...settings.SIGNER_MODES] });
  });

  app.put('/api/v1/admin/trust/signer-mode', requireAuth({ required: true }), requireInstanceAdminMw, async (req, res) => {
    const mode = req.body && req.body.mode;
    if (!settings.SIGNER_MODES.includes(mode)) {
      return res.status(400).json({ success: false, error: "mode must be 'local' or 'signer'" });
    }
    if (mode === 'signer') {
      const refusal = await signerModeRefusal({ resolver, readFile, client: client() });
      if (refusal) return res.status(400).json({ success: false, ...refusal, note: 'Nothing was stored: trust.signer_mode stays as it was.' });
    }
    let r;
    try {
      r = store.setInstanceSetting(voltDb, settings.KEYS.SIGNER_MODE, mode, actorOf(req));
    } catch (e) {
      return res.status(400).json({ success: false, error: String((e && e.message) || e) });
    }
    if (signerModeResolver && typeof signerModeResolver.invalidate === 'function') signerModeResolver.invalidate();
    audit('platform.trust.signer_mode.set', { key: settings.KEYS.SIGNER_MODE, old_value: r.old_value, new_value: r.new_value }, req);
    return res.json({
      success: true, setting: settings.DESIGN_NAMES.TRUST_SIGNER_MODE, value: mode, old_value: r.old_value,
      note: mode === 'signer'
        ? 'Within 30 seconds the collector stops using its key file: tips, VOLT bundles and reports are signed by quox-signer, or left unsigned with the reason when it cannot sign. Check `quox trust signer status`.'
        : 'Within 30 seconds the collector signs with its own key file again, as before P2.',
    });
  });

  app.get('/api/v1/admin/trust/signer/status', requireAuth({ required: true }), requireInstanceAdminMw, async (req, res) => {
    try {
      const out = await signerStatus({ resolver, client: client(), getWard });
      return res.json({ success: true, ...out });
    } catch (e) {
      return res.status(500).json({ success: false, error: String((e && e.message) || e).slice(0, 200) });
    }
  });

  app.get('/api/v1/admin/trust/signer/log', requireAuth({ required: true }), requireInstanceAdminMw, async (req, res) => {
    const mode = settings.signerMode({ resolver });
    const c = client();
    if (!c.configured) {
      return res.status(503).json({ success: false, error: 'signer_not_configured', detail: 'SIGNER_SERVICE_KEY is not set on this collector, so the sign log cannot be read.', mode: mode.value });
    }
    const q = req.query || {};
    const purpose = typeof q.purpose === 'string' && q.purpose ? q.purpose : undefined;
    const since = typeof q.since === 'string' && q.since ? q.since : undefined;
    if (since && !Number.isFinite(Date.parse(since))) return res.status(400).json({ success: false, error: 'since must be an RFC 3339 time' });
    const limit = Number.isFinite(+q.limit) && +q.limit > 0 ? Math.min(1000, Math.floor(+q.limit)) : 200;
    try {
      const r = await c.log({ purpose, since, limit });
      return res.json({ success: true, mode: mode.value, signer_url: c.url, entries: r.entries || [], truncated: !!r.truncated, unreadable: r.unreadable || 0 });
    } catch (e) {
      return res.status(503).json({ success: false, error: String((e && (e.code || e.message)) || e).slice(0, 200), detail: `quox-signer at ${c.url} did not return its log`, mode: mode.value });
    }
  });
}

module.exports = { mountTrustRoutes, mountSignerRoutes, effectiveWardFormat, signerModeRefusal, COLLECTOR_SIGNER_PURPOSES, NOT_CONFIGURED_TEXT };
