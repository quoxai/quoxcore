'use strict';
// QuoxVoice call fixtures (VOICEQ 2026-11-14, QUOXON ask): load a seeded week of FICTIONAL calls into a scratch org so the
// voice call reads can be proven end to end. Same single gate as the mail and calendar fixtures
// (lib/fixtureProviderGate.js: the instance setting "Fixture data for test orgs" on AND an instance-admin scratch mark);
// a real org is refused with the gate's coded error. Seeds are data files (lib/fixtureSeeds/<name>.json, section "calls").
// Every seeded call_sid is "fixture-<seed>-<org>-<id>", so loading again updates in place (idempotent), two scratch orgs
// can hold the same seed, and removal deletes exactly that org's seed rows and nothing else. Numbers in seeds are Ofcom drama-range only.

const PREFIX = (seed) => `fixture-${seed}-`;
const DRAMA_NUMBER = /^\+44(?:7700900\d{3}|1632960\d{3})$/;

function gate(orgId) {
  const { checkFixtureProviderGate } = require('../fixtureProviderGate');
  return checkFixtureProviderGate(orgId, { surface: 'voice call fixtures' });
}

function refused(verdict) {
  return Object.assign(new Error(verdict.message), { code: verdict.code, status: 403, failed: verdict.failed });
}

/** Load (or reload) a call seed into a scratch org. Returns { seed, loaded, call_sids }. */
function loadCallSeed(orgId, seed, { now = Date.now(), deps = {} } = {}) {
  const verdict = (deps.gate || gate)(orgId);
  if (!verdict.allowed) throw refused(verdict);
  const { loadSeed } = deps.seeds || require('../fixtureSeeds');
  const s = loadSeed(seed);
  const calls = Array.isArray(s.calls) ? s.calls : [];
  if (!calls.length) throw Object.assign(new Error(`seed "${seed}" has no calls section`), { code: 'seed_has_no_calls', status: 422 });
  // Every number is checked BEFORE anything is written, so a bad seed leaves no partial load behind.
  const bad = calls.find((c) => !DRAMA_NUMBER.test(String(c.peer || '')));
  if (bad) throw Object.assign(new Error(`seed "${seed}" call ${bad.id}: peer is not a drama-range number`), { code: 'seed_real_number', status: 422 });
  const store = deps.store || require('./voiceCallStore');
  const sids = [];
  for (const c of calls) {
    const started = now - Number(c.minutes_ago || 0) * 60000;
    // call_sid is unique across orgs, so the org is part of it: two scratch orgs can load the same seed.
    const sid = `${PREFIX(seed)}${String(orgId).replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}-${c.id}`;
    store.upsertCall({
      call_sid: sid, org_id: orgId, direction: c.direction, peer: c.peer,
      started_at: started, ended_at: started + Number(c.duration_s || 0) * 1000,
      summary: c.summary || '', transcript: Array.isArray(c.transcript) ? c.transcript : [],
    });
    sids.push(sid);
  }
  return { seed, loaded: sids.length, call_sids: sids };
}

/** Remove a call seed's rows from a scratch org (only rows whose call_sid carries the seed prefix). */
function removeCallSeed(orgId, seed, { deps = {} } = {}) {
  const verdict = (deps.gate || gate)(orgId);
  if (!verdict.allowed) throw refused(verdict);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(String(seed || ''))) throw Object.assign(new Error('invalid seed name'), { code: 'seed_not_found', status: 400 });
  // VULCAN 2026-11-14: prefixes nest ("fixture-scratch-voice-" would match "scratch-voice-week" rows), so only a seed
  // that really exists and has a calls section can be removed.
  let raw;
  try { raw = (deps.seeds || require('../fixtureSeeds')).readSeedRaw(seed); } catch (_e) { raw = null; }
  if (!raw || !Array.isArray(raw.calls)) throw Object.assign(new Error(`no call seed named "${seed}"`), { code: 'seed_not_found', status: 404 });
  const store = deps.store || require('./voiceCallStore');
  return { seed, removed: store.deleteByPrefixForOrg(orgId, PREFIX(seed)) };
}

module.exports = { loadCallSeed, removeCallSeed, PREFIX, DRAMA_NUMBER };
