'use strict';
/**
 * protectedHosts.js: the ONE list every write / route / register / SSH-connect path asks before touching a host.
 *
 * HYPERION 2026-12-07. The owner answered (a) on card 01M95XY11QS5G18V0F1V14PXCD: an owner device is WATCH ONLY.
 * Being out of the Bastion registry is not enough (VULCAN, 2026-12-06): QLLAMA's router and lifecycle, webterm and
 * operator SSH all reach hosts without it. So the device goes on this list and each path asks decide().
 *
 * - An entry matches on ANY stable identifier: SSH host-key SHA256 fingerprint, Tailscale node id, hostname or DNS
 *   name (and the DNS name's short form), IP (v4 or canonical v6). Re-registering the device under a new id, address
 *   or alias still matches; the fingerprint is checked at SSH connect, before auth.
 * - FAIL CLOSED: an unreadable list refuses every guarded action. A 'read' (e.g. QLLAMA's hostWatch status poll) is
 *   allowed for a watch_only device and is never blocked by an unreadable list.
 * - Real identifiers are entered only at runtime by the instance owner through the PIN-gated verb; never in code,
 *   fixtures or docs (VULCAN review 2026-12-07, point 6).
 * Plan: quoxon-work/hyp-protected-hosts-plan-2026-12-07.md (local).
 */
const crypto = require('crypto');
const net = require('net');

const POLICIES = new Set(['watch_only']);
const GUARDED = new Set(['write', 'route', 'register', 'ssh']);
const ACTIONS = new Set([...GUARDED, 'read']);

function normaliseHostname(h) {
  if (typeof h !== 'string') return '';
  return h.trim().toLowerCase().replace(/\.+$/, '');
}
/** A name and, for a dotted DNS name, its first label too (so 'x.tail.ts.net' also matches 'x'). */
function hostnameVariants(h) {
  const n = normaliseHostname(h);
  if (!n) return [];
  const short = n.includes('.') ? n.split('.')[0] : null;
  return short && short !== n ? [n, short] : [n];
}
/**
 * A valid IPv6 literal -> its 8 groups, lowercase, no leading zeros, joined by ':' ('' if it is not one).
 * VULCAN step 7c: a DOTTED IPv4 tail ('0:0:0:0:0:ffff:192.0.2.1', '::ffff:0:192.0.2.1', '::192.0.2.1') is first
 * rewritten as the two hextets it stands for, so every spelling of an address expands to one form.
 */
function expandV6(ip) {
  let s = String(ip).toLowerCase().split('%')[0];
  if (net.isIP(s) !== 6) return '';
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    if (net.isIP(dotted[2]) !== 4) return '';
    const o = dotted[2].split('.').map(Number);
    s = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const fill = tail !== undefined ? Array(8 - h.length - t.length).fill('0') : [];
  const groups = [...h, ...fill, ...t];
  if (groups.length !== 8 || groups.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return '';
  return groups.map((p) => parseInt(p, 16).toString(16)).join(':');
}
function normaliseIp(ip) {
  if (typeof ip !== 'string') return '';
  const s = ip.trim().replace(/^\[|\]$/g, '');
  // ARBITER: an IPv4-mapped IPv6 literal (::ffff:a.b.c.d) is the same host as a.b.c.d
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  if (mapped && net.isIP(mapped[1]) === 4) return mapped[1];
  const v = net.isIP(s);
  if (v === 4) return s;
  if (v === 6) {
    const full = expandV6(s.toLowerCase());
    if (!full) return '';
    // ARBITER: a URL serialises ::ffff:a.b.c.d to hex (::ffff:c000:22c), so unmap from the expanded groups too
    const g = full.split(':');
    if (g.length === 8 && g.slice(0, 5).every((x) => x === '0') && g[5] === 'ffff') {
      const hi = parseInt(g[6], 16); const lo = parseInt(g[7], 16);
      return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
    }
    return full;
  }
  return '';
}
function normaliseFingerprint(fp) {
  if (typeof fp !== 'string') return '';
  return fp.trim().replace(/^SHA256:/i, '').replace(/=+$/, '');
}
/** OpenSSH-style 'SHA256:<base64, no padding>' of a '<type> <base64> [comment]' key line, or null. */
function fingerprintOfKeyLine(line) {
  if (typeof line !== 'string') return null;
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2 || !/^(ssh-|ecdsa-|sk-)/.test(parts[0]) || !/^[A-Za-z0-9+/]+={0,3}$/.test(parts[1])) return null;
  const raw = Buffer.from(parts[1], 'base64');
  if (!raw.length) return null;
  return 'SHA256:' + crypto.createHash('sha256').update(raw).digest('base64').replace(/=+$/, '');
}

function entryIndex(e) {
  const hostnames = new Set();
  for (const h of e.hostnames || []) for (const v of hostnameVariants(h)) hostnames.add(v);
  return {
    fingerprints: new Set((e.fingerprints || []).map(normaliseFingerprint).filter(Boolean)),
    nodes: new Set((e.tailscale_node_ids || []).map((n) => String(n).trim()).filter(Boolean)),
    hostnames,
    ips: new Set((e.ips || []).map(normaliseIp).filter(Boolean)),
  };
}
/** The first entry any identifier in ctx matches, or null. ctx: { fingerprint, hostKey, tailscaleNodeId, hostname, ip }. */
function matchInList(list, ctx = {}) {
  const fp = normaliseFingerprint(ctx.fingerprint || (ctx.hostKey ? fingerprintOfKeyLine(ctx.hostKey) : '') || '');
  const node = ctx.tailscaleNodeId ? String(ctx.tailscaleNodeId).trim() : '';
  const names = hostnameVariants(ctx.hostname || '');
  const ip = normaliseIp(ctx.ip || '');
  for (const e of list || []) {
    const ix = entryIndex(e);
    if ((fp && ix.fingerprints.has(fp)) || (node && ix.nodes.has(node)) || (ip && ix.ips.has(ip))
      || names.some((n) => ix.hostnames.has(n))) return e;
  }
  return null;
}

/**
 * decide(listResult, ctx, action) -> { allowed, reason, entry }. listResult is readProtectedHosts()'s { ok, list }.
 * Guarded actions (write, route, register, ssh) are refused for a protected host AND whenever the list is
 * unreadable; 'read' is allowed for a watch_only host and never blocked by an unreadable list; unknown actions are
 * refused.
 */
function decide(listResult, ctx, action) {
  if (!ACTIONS.has(action)) return { allowed: false, reason: `unknown action "${action}" refused by the protected-host check` };
  if (action === 'read') return { allowed: true };
  if (!listResult || !listResult.ok) {
    return { allowed: false, reason: 'the protected-host list could not be read, so nothing that could touch a protected device was allowed' };
  }
  const entry = matchInList(listResult.list, ctx);
  if (!entry) return { allowed: true };
  return { allowed: false, entry, reason: `"${entry.label}" is a protected host (${entry.policy}): the owner allows only status reads, never ${action}` };
}

const TABLE = `CREATE TABLE IF NOT EXISTS protected_hosts (
  label TEXT PRIMARY KEY, policy TEXT NOT NULL, identifiers TEXT NOT NULL,
  created_by TEXT, created_at TEXT NOT NULL)`;
// ARBITER: a dropped or emptied table must never read as "nothing protected" (allow-all). A meta row holds the
// expected entry count, kept in step by add/remove in one transaction; a missing table, a missing meta row while the
// table exists, or a count mismatch reads as UNREADABLE (fail closed). A fresh install (neither table) reads empty.
const META = `CREATE TABLE IF NOT EXISTS protected_hosts_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`;
function ensureTable(db) { db.prepare(TABLE).run(); db.prepare(META).run(); }
// VULCAN step 7d: dropping BOTH tables must not read as a fresh install. The first add writes a durable 'configured'
// marker into schema_migrations, the ledger lib/runMigrations.js keeps in every collector db (voltDb included). It
// is not dropped with the protected-host tables, and dropping it would re-run every migration at the next boot.
// The filename does not end in .sql, so the runner (which applies only .sql files from its dir) never touches it.
// Once the marker exists, a missing table fails closed.
const MARKER = 'protected_hosts.configured';
const LEDGER = `CREATE TABLE IF NOT EXISTS schema_migrations (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      filename   TEXT NOT NULL UNIQUE,
      sha256     TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`;
function writeMarker(db) {
  db.prepare("INSERT OR IGNORE INTO schema_migrations (filename, sha256) VALUES (?, 'protected-hosts-configured-marker')").run(MARKER);
}
function hasMarker(db) {
  return hasTable(db, 'schema_migrations') && !!db.prepare('SELECT 1 FROM schema_migrations WHERE filename = ?').get(MARKER);
}
function hasTable(db, name) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name); }
function setExpected(db) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM protected_hosts').get().n;
  db.prepare("INSERT OR REPLACE INTO protected_hosts_meta (k, v) VALUES ('expected_count', ?)").run(String(n));
}

/** { ok: true, list } or { ok: false, error }: a broken store is NEVER read as an empty list. */
function readProtectedHosts(db) {
  try {
    const hosts = hasTable(db, 'protected_hosts');
    const meta = hasTable(db, 'protected_hosts_meta');
    if (!hosts && !meta) {
      if (hasMarker(db)) return { ok: false, error: 'the protected-host store was configured but its tables are missing' };
      return { ok: true, list: [] }; // fresh install: nothing was ever protected
    }
    if (!hosts || !meta) return { ok: false, error: 'the protected-host store is incomplete (a table is missing)' };
    const exp = db.prepare("SELECT v FROM protected_hosts_meta WHERE k = 'expected_count'").get();
    const rows = db.prepare('SELECT label, policy, identifiers FROM protected_hosts ORDER BY label').all();
    if (!exp || Number(exp.v) !== rows.length) {
      return { ok: false, error: `the protected-host store does not match its expected count (${exp ? exp.v : 'none'} vs ${rows.length})` };
    }
    const list = rows.map((r) => ({ label: r.label, policy: r.policy, ...JSON.parse(r.identifiers) }));
    // a store configured before the marker existed gets it now (only into an existing ledger, only when missing, so a
    // normal read stays a read; reading creates no table)
    try { if (hasTable(db, 'schema_migrations') && !hasMarker(db)) writeMarker(db); } catch { /* the read result stands either way */ }
    return { ok: true, list };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}
function addProtectedHost(db, entry, { actor } = {}) {
  const label = entry && typeof entry.label === 'string' ? entry.label.trim() : '';
  if (!label) throw new Error('a protected host needs a label');
  if (!POLICIES.has(entry.policy)) throw new Error(`unknown policy "${entry.policy}" (allowed: ${[...POLICIES].join(', ')})`);
  const ids = {
    fingerprints: (entry.fingerprints || []).filter(Boolean),
    tailscale_node_ids: (entry.tailscale_node_ids || []).filter(Boolean),
    hostnames: (entry.hostnames || []).filter(Boolean),
    ips: (entry.ips || []).filter(Boolean),
  };
  if (!Object.values(ids).some((a) => a.length)) throw new Error('a protected host needs at least one identifier');
  ensureTable(db);
  db.prepare(LEDGER).run();
  db.transaction(() => {
    writeMarker(db);
    db.prepare('INSERT OR REPLACE INTO protected_hosts (label, policy, identifiers, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(label, entry.policy, JSON.stringify(ids), actor || null, new Date().toISOString());
    setExpected(db);
  })();
  return { label, policy: entry.policy, ...ids };
}
function removeProtectedHost(db, label, { actor } = {}) { // eslint-disable-line no-unused-vars
  ensureTable(db);
  let changes = 0;
  db.transaction(() => {
    changes = db.prepare('DELETE FROM protected_hosts WHERE label = ?').run(String(label)).changes;
    setExpected(db);
  })();
  return changes;
}

// ── The API every caller uses (agreed with QLLAMA + VULCAN 2026-12-07) ───────────────────────────────────────────
// Configured once at startup with the collector's db getter; an unconfigured module fails CLOSED for guarded actions.
const cfg = { getDb: null, resolve: null, now: () => Date.now(), resolveTtlMs: 60000 };
const resolveCache = new Map(); // normalised hostname -> { ips, at }; successes only, never failures
function clearResolveCache() { resolveCache.clear(); }
function configureProtectedHosts({ getDb, resolve, now, resolveTtlMs } = {}) {
  cfg.getDb = typeof getDb === 'function' ? getDb : null;
  if (resolve !== undefined) cfg.resolve = typeof resolve === 'function' ? resolve : null;
  if (typeof now === 'function') cfg.now = now;
  if (Number.isFinite(resolveTtlMs)) cfg.resolveTtlMs = resolveTtlMs;
}
function err(code, message, entry) { const e = new Error(message); e.code = code; if (entry) e.entry = entry; return e; }
function readConfigured() {
  if (!cfg.getDb) return { ok: false, error: 'protected-host list not configured' };
  let db;
  try { db = cfg.getDb(); } catch (e) { return { ok: false, error: e.message }; }
  return db ? readProtectedHosts(db) : { ok: false, error: 'no database' };
}
/**
 * SYNC. protectedHostMatch(ctx) reads the configured store: entry | null, THROWS code 'protected_hosts_unavailable'
 * if the list cannot be read (never null on failure). protectedHostMatch(list, ctx) matches a given list (pure).
 */
function protectedHostMatch(listOrCtx = {}, maybeCtx) {
  if (Array.isArray(listOrCtx)) return matchInList(listOrCtx, maybeCtx || {});
  const ctx = listOrCtx || {};
  const r = readConfigured();
  if (!r.ok) throw err('protected_hosts_unavailable', `the protected-host list could not be read: ${r.error}`);
  return matchInList(r.list, ctx);
}
/** SYNC. Throws code 'protected_host' on a guarded match (or an unreadable list); 'read' never throws. No DNS. */
function assertNotProtected(ctx, action) {
  const d = decide(readConfigured(), ctx || {}, action);
  if (!d.allowed) throw err(d.entry ? 'protected_host' : (ACTIONS.has(action) ? 'protected_hosts_unavailable' : 'protected_host'), d.reason, d.entry);
}
async function defaultResolve(hostname) {
  const { lookup } = require('dns').promises;
  const rows = await lookup(hostname, { all: true });
  return rows.map((r) => r.address);
}
/**
 * ASYNC. As assertNotProtected, then resolves ctx.hostname (when it is not already an IP) to its A/AAAA records and
 * matches each, so a NEW DNS name pointing at a protected address is caught (VULCAN 3). A resolution error FAILS
 * CLOSED for guarded actions (code 'protected_host_unresolvable'); 'read' is always allowed.
 */
async function assertNotProtectedResolved(ctx, action) {
  assertNotProtected(ctx, action);
  if (action === 'read' || !ctx || !ctx.hostname || normaliseIp(ctx.hostname)) return;
  const name = normaliseHostname(ctx.hostname);
  const hit = resolveCache.get(name);
  let ips = hit && cfg.now() - hit.at < cfg.resolveTtlMs ? hit.ips : null;
  if (!ips) try {
    ips = await (cfg.resolve || defaultResolve)(name);
    resolveCache.set(name, { ips, at: cfg.now() });
  } catch (e) {
    throw err('protected_host_unresolvable', `"${ctx.hostname}" could not be resolved (${e && e.message ? e.message : e}), so it could not be checked against the protected-host list and ${action} was refused`);
  }
  for (const ip of ips || []) assertNotProtected({ ip }, action);
}

module.exports = {
  POLICIES, GUARDED, normaliseHostname, hostnameVariants, normaliseIp, normaliseFingerprint, fingerprintOfKeyLine,
  matchInList, decide, readProtectedHosts, addProtectedHost, removeProtectedHost,
  configureProtectedHosts, protectedHostMatch, assertNotProtected, assertNotProtectedResolved, clearResolveCache,
};
