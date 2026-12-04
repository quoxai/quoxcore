'use strict';
/**
 * TRUST-LAYER P1: the three governed trust settings and how they resolve.
 *
 *   design name               registry key (lib/platformCapabilities.js)   meaning
 *   ward.chain_hash_version   WARD_CHAIN_HASH_VERSION                       '0.1' (default) | '0.2'
 *   trust.keyset_path         TRUST_SIGNER_SET_PATH                         signed key set file inside the collector
 *   trust.root_public_key     TRUST_ROOT_ANCHOR                             pinned root public key (base64url raw 32 bytes)
 *   trust.signer_mode         TRUST_SIGNER_MODE                             'local' (default) | 'signer' (TRUST-LAYER P2)
 *
 * All three are instanceOnly: stored in the instance scope of the platform settings store,
 * written only by a human instance admin (lib/trust/trustRoutes.js), never read from an env
 * var. Only a STORED value counts (source 'setting'); a default means "not configured".
 * Every read here fails safe: an unreadable store resolves to the default (0.1, no key set).
 */

const KEYS = Object.freeze({
  WARD_FORMAT: 'WARD_CHAIN_HASH_VERSION',
  KEYSET_PATH: 'TRUST_SIGNER_SET_PATH',
  ROOT: 'TRUST_ROOT_ANCHOR',
  SIGNER_MODE: 'TRUST_SIGNER_MODE',
});

const DESIGN_NAMES = Object.freeze({
  WARD_CHAIN_HASH_VERSION: 'ward.chain_hash_version',
  TRUST_SIGNER_SET_PATH: 'trust.keyset_path',
  TRUST_ROOT_ANCHOR: 'trust.root_public_key',
  TRUST_SIGNER_MODE: 'trust.signer_mode',
});

const SIGNER_MODES = Object.freeze(['local', 'signer']);

const defaultResolver = () => require('../configResolver.js');

/** The stored instance value for a key, or null when none is stored or the store cannot be read. */
function storedValue(key, { resolver } = {}) {
  try {
    const r = resolver || defaultResolver();
    const v = r.getInstanceSetting(key);
    if (v && v.source === 'setting' && typeof v.value === 'string' && v.value !== '') return v.value;
    return null;
  } catch {
    return null;
  }
}

/** { value: '0.1'|'0.2', source: 'setting'|'default' } */
function wardChainHashVersion(deps = {}) {
  const v = storedValue(KEYS.WARD_FORMAT, deps);
  if (v === '0.2' || v === '0.1') return { value: v, source: 'setting' };
  return { value: '0.1', source: 'default' };
}

/**
 * The resolver handed to services/ward initWardHooks (opts.chainHashVersion). witness() calls it
 * on every append, so the stored value is cached for ttlMs (default 30s, the same freshness as
 * the other ward settings); a change applies within that window, no restart.
 */
function makeWardChainHashVersionResolver({ ttlMs = 30000, now = () => Date.now(), ...deps } = {}) {
  let at = -Infinity;
  let value = '0.1';
  return function resolveWardChainHashVersion() {
    const t = now();
    if (t - at >= ttlMs) {
      value = wardChainHashVersion(deps).value;
      at = t;
    }
    return value;
  };
}

/** { configured: boolean, path: string|null, rootPublicKey: string|null } (configured only when BOTH are stored). */
function keysetConfig(deps = {}) {
  const path = storedValue(KEYS.KEYSET_PATH, deps);
  const rootPublicKey = storedValue(KEYS.ROOT, deps);
  return { configured: !!(path && rootPublicKey), path, rootPublicKey };
}

/**
 * TRUST-LAYER P2: { value: 'local'|'signer', source: 'setting'|'default' }. Only a stored 'signer' turns the
 * boundary on; an unreadable store, an unknown value or no value is 'local' (today's behaviour).
 */
function signerMode(deps = {}) {
  const v = storedValue(KEYS.SIGNER_MODE, deps);
  if (v === 'signer' || v === 'local') return { value: v, source: 'setting' };
  return { value: 'local', source: 'default' };
}

/** Cached resolver (ttlMs, default 30s) handed to WARD hooks and the collector's getHookKeypair. */
function makeSignerModeResolver({ ttlMs = 30000, now = () => Date.now(), ...deps } = {}) {
  let at = -Infinity;
  let value = 'local';
  const resolve = function resolveSignerMode() {
    const t = now();
    if (t - at >= ttlMs) {
      value = signerMode(deps).value;
      at = t;
    }
    return value;
  };
  resolve.invalidate = () => { at = -Infinity; };
  return resolve;
}

module.exports = {
  KEYS, DESIGN_NAMES, SIGNER_MODES, storedValue, wardChainHashVersion, makeWardChainHashVersionResolver, keysetConfig,
  signerMode, makeSignerModeResolver,
};
