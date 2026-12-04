/**
 * RouterOS Proxy Config Store
 *
 * Server-side, per-org store for the RouterOS/MikroTik integration target
 * (host/port/TLS/credentials). This is the trusted source the SSRF-hardened
 * mikrotik proxy (server.js POST /api/v1/mikrotik/proxy) reads from — the
 * request body may never carry the target (see routerosProxyGuard.js and
 * WEB-REFACTOR note #2289).
 *
 * Scope note: the org vault already has a registered integration_type for
 * this (`mikrotik_routeros`, services/auth/config/integrationTypeRegistry.js
 * fields: base_url/username/password), but src/services/routerosClient.js's
 * storeConfig()/loadConfigAsync() never actually wired up to it correctly —
 * it POSTs `{type, name, config}` to /api/orgs/:orgId/integrations, which
 * requires `{integration_type, label, credentials}` and 400s on the
 * mismatch (a pre-existing, unrelated bug: the vault write silently falls
 * back to a localStorage-only cache). Fixing that migration is out of scope
 * for this SSRF fix. Instead this store follows the same pattern the actual
 * PVE-PROXY precedent uses (server.js loadMonitoringConfig()/
 * saveMonitoringConfig(): a local JSON file under the collector's persisted
 * data dir, not the vault) — keyed per-org here since RouterOS targets are
 * tenant-specific, unlike the single-tenant monitoring config. Migrating to
 * the real vault type is a follow-up.
 *
 * The password is stored in plaintext on disk, same posture as the existing
 * monitoring-config.json Proxmox `token` field and services/collector's
 * github.json config-file fallback — not a new lower bar for this codebase.
 *
 * VAULT-INTEG P3 migration note: this store's own persisted row shape
 * ({host, port, useSSL, username, password, updatedAt}) is unchanged by the
 * P3 vault-wiring pass — the fix that pass made was in the frontend vault
 * client (src/services/routerosClient.js's findVaultCredential(), which
 * read the wrong response key and so never found an existing vault
 * credential to update). No migrate-on-read path is needed HERE: this
 * store never held vault-shaped data and doesn't change shape as a result
 * of that fix. The vault WRITE itself is still a documented dead end for
 * this integration (see routerosClient.js's PROOF-LOOP #2329 comment: the
 * SSRF guard rejects the private/LAN IPs real routers use) — unfixed,
 * out of scope for P3.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(
  process.env.AEE_DB_PATH ? path.dirname(process.env.AEE_DB_PATH) : '/var/lib/quox',
  'routeros-config.json'
);

function _loadAll(configPath) {
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch {
    /* corrupt/unreadable file — treat as unconfigured rather than throw */
  }
  return {};
}

function _saveAll(all, configPath) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(all, null, 2));
}

/**
 * @param {string} orgId
 * @param {string} [configPath] - test hook, defaults to CONFIG_PATH
 * @returns {object|null}
 */
function loadRouterosConfig(orgId, configPath = CONFIG_PATH) {
  const all = _loadAll(configPath);
  return all[orgId || 'default'] || null;
}

/**
 * @param {string} orgId
 * @param {{host: string, port: number, useSSL: boolean, username: string, password: string}} config
 * @param {string} [configPath] - test hook, defaults to CONFIG_PATH
 * @returns {object}
 */
function saveRouterosConfig(orgId, config, configPath = CONFIG_PATH) {
  const all = _loadAll(configPath);
  const key = orgId || 'default';
  all[key] = { ...config, updatedAt: new Date().toISOString() };
  _saveAll(all, configPath);
  return all[key];
}

/**
 * @param {string} orgId
 * @param {string} [configPath] - test hook, defaults to CONFIG_PATH
 */
function removeRouterosConfig(orgId, configPath = CONFIG_PATH) {
  const all = _loadAll(configPath);
  delete all[orgId || 'default'];
  _saveAll(all, configPath);
}

// ---------------------------------------------------------------------------
// quoxai/quox#1752: PER-ORG RouterOS TLS certificate pin.
//
// The org's own SHA-256 pin of its router's leaf certificate, so a self-signed
// RouterOS endpoint can be trusted by THIS org without the instance-wide
// MIKROTIK_TLS_PIN env var trusting it for every org. Kept in its own file
// (not inside the config row) on purpose: the PUT /api/v1/mikrotik/config route
// test-connects BEFORE it saves, so the pin has to exist before the config
// does, and saveRouterosConfig() rewrites the whole row. Removing the config
// therefore leaves the pin in place; `quox router pin clear` removes it.
// Writes are admin-only and audited at the route (lib/routerosTlsPinRoutes.js).
// There is no 'default' bucket: a pin always belongs to a named org.
// ---------------------------------------------------------------------------

const TLS_PIN_PATH = path.join(path.dirname(CONFIG_PATH), 'routeros-tls-pins.json');

/**
 * Normalise one SHA-256 fingerprint: hex, colons optional, any case, optional
 * "sha256:" prefix. Returns lower-case plain hex, or null when it is not
 * exactly one 32-byte digest.
 */
function normaliseTlsPin(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^sha256[:=]/i, '').replace(/:/g, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : null;
}

function _validOrg(orgId) {
  return typeof orgId === 'string' && orgId.length > 0;
}

/**
 * VULCAN (#1752): the pin file is read STRICTLY. Missing = no pins. Anything
 * else that cannot be read or parsed into an object is a refusal
 * (PIN_STORE_UNREADABLE), never {}: an empty answer would silently drop every
 * org back to the instance pin/CA. Unlike _loadAll() for the config rows.
 */
function _loadPins(pinPath) {
  let text;
  try {
    text = fs.readFileSync(pinPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw Object.assign(new Error(`router TLS pin store unreadable (${err.code || err.message})`), { code: 'PIN_STORE_UNREADABLE' });
  }
  let all;
  try { all = JSON.parse(text); } catch (err) {
    throw Object.assign(new Error('router TLS pin store is corrupt (not valid JSON)'), { code: 'PIN_STORE_UNREADABLE' });
  }
  if (!all || typeof all !== 'object' || Array.isArray(all)) {
    throw Object.assign(new Error('router TLS pin store is corrupt (not an object)'), { code: 'PIN_STORE_UNREADABLE' });
  }
  return all;
}

/**
 * Atomic replace: write a 0600 temp file in the same directory, fsync it,
 * rename it over the target, then fsync the directory (best effort). A crash
 * mid-write leaves the old file whole, never a torn one.
 */
function _savePins(all, pinPath) {
  const dir = path.dirname(pinPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(pinPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeSync(fd, JSON.stringify(all, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, 0o600); // umask cannot widen it, but be explicit
    fs.renameSync(tmp, pinPath);
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* not created */ }
    throw err;
  }
  try {
    const dfd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch { /* directory fsync unsupported on some filesystems */ }
}

/**
 * In-process write lock. Every mutation is a synchronous read-modify-write,
 * so two calls in this process cannot interleave; the lock makes that an
 * enforced invariant (a re-entrant or future async write throws instead of
 * silently racing). One collector process owns this file.
 */
let _pinWriteHeld = false;
function _withPinWriteLock(fn) {
  if (_pinWriteHeld) throw Object.assign(new Error('router TLS pin store write already in progress'), { code: 'PIN_STORE_BUSY' });
  _pinWriteHeld = true;
  try { return fn(); } finally { _pinWriteHeld = false; }
}

/**
 * @returns {{fingerprint: string, setBy: string|null, setByLabel: string|null, setAt: string}|null}
 */
function loadRouterosTlsPin(orgId, pinPath = TLS_PIN_PATH) {
  if (!_validOrg(orgId)) return null;
  const rec = _loadPins(pinPath)[orgId];
  if (!rec || !normaliseTlsPin(rec.fingerprint)) return null;
  return rec;
}

function setRouterosTlsPin(orgId, fingerprint, actor = {}, pinPath = TLS_PIN_PATH) {
  if (!_validOrg(orgId)) throw new Error('a router TLS pin needs an org');
  const hex = normaliseTlsPin(fingerprint);
  if (!hex) throw new Error('fingerprint must be one SHA-256 digest (64 hex characters, colons optional)');
  return _withPinWriteLock(() => {
    const all = _loadPins(pinPath); // throws on a torn file: never overwrite other orgs' pins with a partial view
    all[orgId] = {
      fingerprint: hex,
      setBy: actor.actorId || null,
      setByLabel: actor.actorLabel || null,
      setAt: new Date().toISOString(),
    };
    _savePins(all, pinPath);
    return all[orgId];
  });
}

/** @returns the removed record, or null when the org had no pin. */
function clearRouterosTlsPin(orgId, pinPath = TLS_PIN_PATH) {
  if (!_validOrg(orgId)) return null;
  return _withPinWriteLock(() => {
    const all = _loadPins(pinPath);
    const prev = all[orgId] || null;
    if (prev) {
      delete all[orgId];
      _savePins(all, pinPath);
    }
    return prev;
  });
}

module.exports = {
  loadRouterosConfig,
  saveRouterosConfig,
  removeRouterosConfig,
  CONFIG_PATH,
  normaliseTlsPin,
  loadRouterosTlsPin,
  setRouterosTlsPin,
  clearRouterosTlsPin,
  TLS_PIN_PATH,
};
