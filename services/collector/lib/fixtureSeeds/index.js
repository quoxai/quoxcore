'use strict';
// AQ-9H LADON-P1B: seed loader for the fixture mail and calendar providers. Seeds are DATA files in this
// directory (<name>.json). A seed is read fresh from disk and deep-copied on every load, with every
// "{{run}}" placeholder replaced by the proof run id, so no caller can ever mutate the seed itself: the
// malicious subset a test asserts on is byte-for-byte what is on disk.

const fs = require('fs');
const path = require('path');

const SEED_DIR = __dirname;
const SEED_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/;
const DEFAULT_RUN = 'local';

function codedError(message, code) {
  return Object.assign(new Error(message), { code });
}

function listSeeds() {
  return fs.readdirSync(SEED_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const j = JSON.parse(fs.readFileSync(path.join(SEED_DIR, f), 'utf8'));
      return { seed: j.seed, status: j.status || 'stub', description: j.description || '' };
    })
    .sort((a, b) => a.seed.localeCompare(b.seed));
}

function substituteRun(value, run) {
  if (typeof value === 'string') return value.split('{{run}}').join(run);
  if (Array.isArray(value)) return value.map((v) => substituteRun(v, run));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteRun(v, run);
    return out;
  }
  return value;
}

/** Raw seed exactly as on disk (no substitution). Throws seed_not_found. */
function readSeedRaw(name) {
  if (typeof name !== 'string' || !SEED_NAME_RE.test(name)) throw codedError(`seed_not_found: "${name}" is not a valid seed name`, 'seed_not_found');
  const p = path.join(SEED_DIR, `${name}.json`);
  if (!fs.existsSync(p)) throw codedError(`seed_not_found: no seed named "${name}"`, 'seed_not_found');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

/**
 * Load a seed for use, with {{run}} substituted. Throws seed_not_found, seed_not_ready (a stub seed),
 * or invalid_run.
 */
function loadSeed(name, { run = DEFAULT_RUN, allowStub = false } = {}) {
  const r = run == null || run === '' ? DEFAULT_RUN : String(run);
  if (!RUN_RE.test(r)) throw codedError('invalid_run: run must be 1-32 characters of A-Z, a-z, 0-9 or -', 'invalid_run');
  const raw = readSeedRaw(name);
  if (raw.status !== 'ready' && !allowStub) throw codedError(`seed_not_ready: seed "${name}" is a stub (${raw.todo || 'not built yet'})`, 'seed_not_ready');
  return substituteRun(raw, r);
}

module.exports = { listSeeds, loadSeed, readSeedRaw, SEED_NAME_RE, RUN_RE, DEFAULT_RUN };
