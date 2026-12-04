'use strict';
// AQ-9H LADON-P1B (plan v6.2 A9, owner decision S9): THE single gate for fixture providers. Both the
// InboxQ fixture provider (lib/inboxq/providers/) and the Calendar-Q fixture provider
// (lib/calendarq/providers/) call this before serving anything, on every call, not just at connect time.
//
// A fixture provider is allowed only when BOTH hold:
//   1. the instance setting "Fixture data for test orgs" (FIXTURE_PROVIDERS, lib/platformCapabilities.js,
//      instanceOnly) is ON: stored true in the instance scope of the platform settings store by a HUMAN
//      instance admin (`quox admin scratch-orgs enable`). Never an org setting, never an env var (owner rule:
//      no hidden env-only settings). Anything else, including an unreadable store, is OFF; and
//   2. an instance admin has marked the org scratch (lib/scratchOrgsStore.js).
// Either missing = refused, with a coded error naming every failed condition and a loud log line. There is
// no fallback to a real provider and no fallback to an empty mailbox.

const scratchOrgs = require('./scratchOrgsStore');

const SETTING_KEY = 'FIXTURE_PROVIDERS';
const REFUSED = 'fixture_provider_refused';
const ENABLE_VERB = 'quox admin scratch-orgs enable';

/**
 * Read the instance switch the way the gate sees it. Fails closed: the switch is on ONLY when the settings
 * store is readable AND it holds a stored instance-scope value of true. A default, a missing store, a missing
 * table or any thrown error is off.
 * @param {object} [deps] { resolver } (test seam; defaults to lib/configResolver.js)
 * @returns {{ on: boolean, source: 'setting'|'default'|'unreadable' }}
 */
function readFixtureProvidersSwitch({ resolver } = {}) {
  try {
    const r = resolver || require('./configResolver');
    if (typeof r.isStoreAvailable === 'function' && !r.isStoreAvailable()) return { on: false, source: 'unreadable' };
    const v = r.getInstanceSetting(SETTING_KEY);
    if (v && v.source === 'setting' && v.on === true && v.value === 'true') return { on: true, source: 'setting' };
    return { on: false, source: v && v.source === 'setting' ? 'setting' : 'default' };
  } catch {
    return { on: false, source: 'unreadable' };
  }
}

/**
 * @param {string} orgId
 * @param {object} [opts] { surface, isScratchOrg, readSwitch }
 * @returns {{allowed:true} | {allowed:false, code, failed:string[], message:string}}
 */
function checkFixtureProviderGate(orgId, { surface = 'fixture', isScratchOrg = scratchOrgs.isScratchOrg, readSwitch = readFixtureProvidersSwitch } = {}) {
  const failed = [];
  const why = [];
  let on = false;
  try { on = readSwitch().on === true; } catch { on = false; }
  if (!on) {
    failed.push('instance_setting');
    why.push(`fixture data for test orgs is off on this instance; an instance admin turns it on with \`${ENABLE_VERB}\``);
  }
  let scratch = false;
  try { scratch = Boolean(orgId) && isScratchOrg(orgId) === true; } catch { scratch = false; }
  if (!scratch) {
    failed.push('scratch_org');
    why.push(`org ${orgId || '(none)'} is not marked scratch by an instance admin (not marked as a test org; \`quox admin scratch-orgs mark <orgId>\`)`);
  }
  if (failed.length === 0) return { allowed: true };
  return {
    allowed: false,
    code: REFUSED,
    failed,
    message: `${REFUSED} (${surface}): ${why.join('; ')}`,
  };
}

class FixtureProviderRefusedError extends Error {
  constructor(verdict) {
    super(verdict.message);
    this.name = 'FixtureProviderRefusedError';
    this.code = REFUSED;
    this.failed = verdict.failed;
  }
}

/** Throw FixtureProviderRefusedError (code fixture_provider_refused) unless the gate is open. Never silent. */
function assertFixtureProviderAllowed(orgId, { surface = 'fixture', isScratchOrg, readSwitch, warn } = {}) {
  const verdict = checkFixtureProviderGate(orgId, {
    surface,
    ...(isScratchOrg ? { isScratchOrg } : {}),
    ...(readSwitch ? { readSwitch } : {}),
  });
  if (verdict.allowed) return true;
  const log = typeof warn === 'function' ? warn : (m) => console.warn(m);
  try { log(`[fixtures] fixture provider REFUSED for ${surface}, org ${orgId || '(none)'}: failed ${verdict.failed.join(' + ')}`); } catch { /* ignore */ }
  throw new FixtureProviderRefusedError(verdict);
}

module.exports = {
  checkFixtureProviderGate,
  assertFixtureProviderAllowed,
  readFixtureProvidersSwitch,
  FixtureProviderRefusedError,
  SETTING_KEY,
  REFUSED,
};
