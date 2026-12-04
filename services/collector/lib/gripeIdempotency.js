/**
 * GRIPE-QUEUE: idempotent issue filing. A client that timed out may have had its request succeed server-side;
 * when it retries with the same idempotency key it must get the issue that already exists, not a second one.
 * A small durable table key -> issue (scoped by org + repo) plus an in-flight map so two concurrent requests with
 * the same key also collapse to one create. Dependency-free; the file is a convenience cache of what we filed.
 */
const fs = require('fs');
const path = require('path');

const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_ENTRIES = 5000;

// The key table must survive a collector redeploy (a timed-out filing retried after a restart must still
// find its issue), so it lives on the persistent data volume like the collector's other stores.
// Outside the container (dev, tests) that volume is absent and the repo-local logs dir is used.
const PERSISTENT_DIR = '/var/lib/quox';
function defaultPath() {
  try {
    fs.accessSync(PERSISTENT_DIR, fs.constants.W_OK);
    return path.join(PERSISTENT_DIR, 'gripe-idempotency.json');
  } catch {
    return path.join(__dirname, '..', 'logs', 'gripe-idempotency.json');
  }
}

function createStore(initialFile = defaultPath()) {
  let file = initialFile;
  let table = null;
  const inflight = new Map();
  const load = () => {
    if (table) return table;
    try { table = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { table = {}; }
    return table;
  };
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const keys = Object.keys(table);
      if (keys.length > MAX_ENTRIES) for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete table[k];
      fs.writeFileSync(file, JSON.stringify(table));
    } catch (err) { console.warn('[GripeIdempotency] could not persist:', err.message); }
  };
  /**
   * run() -> the issue object ({ url|html_url, number, ... }) or throws. -> { issue, deduplicated }.
   * A failed run is not remembered, so the client's retry may create.
   */
  async function once(scope, key, run) {
    const k = `${scope}|${key}`;
    const hit = load()[k];
    if (hit) return { issue: hit, deduplicated: true };
    if (inflight.has(k)) return { issue: await inflight.get(k), deduplicated: true };
    const p = (async () => run())();
    inflight.set(k, p);
    try {
      const issue = await p;
      if (issue && (issue.url || issue.html_url)) { load()[k] = issue; save(); }
      return { issue, deduplicated: false };
    } finally { inflight.delete(k); }
  }
  // test seam: point the table at another file and forget what was loaded
  const __reset = (f) => { file = f || initialFile; table = null; inflight.clear(); };
  return { __reset, once, peek: (scope, key) => load()[`${scope}|${key}`] || null };
}

module.exports = { createStore, KEY_RE };
