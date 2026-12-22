'use strict';
/**
 * protectedHostsAudit.js: a one-off audit of registrations that existed BEFORE the protected-host list did.
 *
 * HYPERION 2026-12-07, PROTECTED-HOSTS step 6 (owner card 01M95XY11QS5G18V0F1V14PXCD: an owner device is WATCH ONLY).
 * The runtime checks (lib/protectedHosts.js) refuse NEW registrations of a protected device; this audit reports the
 * ones already stored: every inference host (QuoxVault, read through lib/inferenceHosts.js listForService) and every
 * pinned web terminal SSH host (org_platform_settings 'webterm.ssh_host_allowlist', every org). Read-only: it never
 * changes a registration.
 *
 * - Matching uses the runtime matcher (matchInList) over every identifier kind: fingerprint, Tailscale node id, IP,
 *   hostname (and the DNS short form), plus an optional DNS resolution of a hostname as the runtime does.
 * - Output is ONE auditOp('quox.protected_hosts.audit') envelope and ONE log line (plus an ERROR line per failure).
 *   Neither ever carries an identifier value: a registration id or label that contains a protected identifier is
 *   replaced with '[redacted]', and store error text is scrubbed the same way.
 * - Honest failure: an unreadable list is status 'unreadable' with matches null (never "0 matches"); a store that
 *   throws is { status: 'error' }, counted distinctly from an empty store.
 */
const net = require('net');
const ph = require('./protectedHosts.js');
const { parseSshHostAllowlist, SSH_HOST_ALLOWLIST_KEY } = require('./shellSshPolicy.cjs');

const INTENT = 'quox.protected_hosts.audit';
const REDACTED = '[redacted]';

/** Every pinned web terminal SSH host across every org: [{ org_id, host_id, host_key }]. Throws if the store throws. */
function readAllWebtermSshHosts(db) {
  if (!db) throw new Error('no database');
  const rows = db.prepare('SELECT org_id, value FROM org_platform_settings WHERE key = ?').all(SSH_HOST_ALLOWLIST_KEY);
  const out = [];
  for (const r of rows) {
    for (const [hostId, e] of parseSshHostAllowlist(r.value)) out.push({ org_id: r.org_id, host_id: hostId, host_key: e.hostKey });
  }
  return out;
}

/** Lowercased identifier strings (raw and normalised forms) of every protected entry, for the redaction pass. */
function identifierTokens(list) {
  const t = new Set();
  const add = (v) => { const s = v == null ? '' : String(v).trim().toLowerCase(); if (s.length >= 3) t.add(s); };
  for (const e of list || []) {
    for (const f of e.fingerprints || []) { add(f); add(ph.normaliseFingerprint(f)); }
    for (const n of e.tailscale_node_ids || []) add(n);
    for (const h of e.hostnames || []) for (const v of ph.hostnameVariants(h)) add(v);
    for (const ip of e.ips || []) { add(ip); add(ph.normaliseIp(ip)); }
  }
  return [...t];
}
function scrubber(tokens) {
  return (v) => {
    if (v == null) return v;
    const s = String(v);
    const low = s.toLowerCase();
    return tokens.some((t) => low.includes(t)) ? REDACTED : s;
  };
}
function scrubText(tokens, text) {
  let s = String(text == null ? '' : text);
  for (const t of tokens) {
    const re = new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    s = s.replace(re, REDACTED);
  }
  return s;
}

/** Which identifier kind made `entry` match ctx, asked of the runtime matcher one kind at a time. */
function matchedOn(entry, ctx) {
  const one = [entry];
  if ((ctx.fingerprint || ctx.hostKey) && ph.matchInList(one, { fingerprint: ctx.fingerprint, hostKey: ctx.hostKey })) return 'fingerprint';
  if (ctx.tailscaleNodeId && ph.matchInList(one, { tailscaleNodeId: ctx.tailscaleNodeId })) return 'tailscale_node_id';
  if (ctx.ip && ph.matchInList(one, { ip: ctx.ip })) return 'ip';
  if (ctx.hostname && ph.matchInList(one, { hostname: ctx.hostname })) return 'hostname';
  return 'unknown';
}

/** An inference host view ({ id, name, base_url, tailscale_node_id? }) -> runtime check context. */
function inferenceCtx(h) {
  const ctx = {};
  if (h && h.tailscale_node_id) ctx.tailscaleNodeId = h.tailscale_node_id;
  let host = '';
  try { host = new URL(h.base_url).hostname.replace(/^\[|\]$/g, ''); } catch { host = ''; }
  if (host) { if (net.isIP(host)) ctx.ip = host; else ctx.hostname = host; }
  return ctx;
}

const STORES = [
  {
    name: 'inference_hosts',
    reader: 'listInferenceHosts',
    toReg: (h) => ({ id: h && h.id, label: h && h.name, ctx: inferenceCtx(h || {}) }),
  },
  {
    name: 'webterm_ssh_hosts',
    reader: 'listWebtermSshHosts',
    // same context the pin route checks: the pinned key and the host id as a name
    toReg: (h) => ({ id: h && h.host_id, org_id: h && h.org_id, ctx: { hostKey: h && h.host_key, hostname: h && h.host_id } }),
  },
];

async function matchOne(list, reg, resolve) {
  const entry = ph.matchInList(list, reg.ctx);
  if (entry) return { entry, kind: matchedOn(entry, reg.ctx) };
  if (typeof resolve === 'function' && reg.ctx.hostname && !ph.normaliseIp(reg.ctx.hostname)) {
    let ips;
    try { ips = await resolve(ph.normaliseHostname(reg.ctx.hostname)); } catch { return { unresolved: true }; }
    for (const ip of ips || []) {
      const e = ph.matchInList(list, { ip });
      if (e) return { entry: e, kind: 'ip_resolved' };
    }
  }
  return null;
}

/**
 * @param {object} deps
 * @param {() => object} deps.getDb the collector db holding protected_hosts (read via readProtectedHosts)
 * @param {() => Promise<Array>} deps.listInferenceHosts every inference host view across orgs
 * @param {() => Promise<Array>} deps.listWebtermSshHosts every pinned { org_id, host_id, host_key } across orgs
 * @param {(intent, payload) => void} deps.auditOp
 * @param {{info, error}} [deps.log] defaults to console
 * @param {(hostname) => Promise<string[]>} [deps.resolve] optional DNS resolution, as the runtime check does
 * @returns {Promise<object>} the summary (the same object the envelope carries)
 */
async function auditExistingRegistrations(deps = {}) {
  const { getDb, auditOp, resolve } = deps;
  const log = deps.log || console;
  const emit = (payload) => {
    try { if (typeof auditOp === 'function') auditOp(INTENT, payload); } catch (e) {
      log.error(`[PROTECTED-HOSTS] audit envelope could not be stored: ${e && e.message ? e.message : e}`);
    }
  };

  let listResult;
  try {
    const db = typeof getDb === 'function' ? getDb() : null;
    listResult = db ? ph.readProtectedHosts(db) : { ok: false, error: 'no database' };
  } catch (e) {
    listResult = { ok: false, error: e && e.message ? e.message : String(e) };
  }
  if (!listResult.ok) {
    const summary = { status: 'unreadable', protected_entries: null, matches: null, by_store: {}, items: [] };
    log.error(`[PROTECTED-HOSTS] audit of existing registrations FAILED: the protected-host list could not be read (${listResult.error}); no registration was checked`);
    emit(summary);
    return summary;
  }

  const list = listResult.list;
  const tokens = identifierTokens(list);
  const scrub = scrubber(tokens);
  const items = [];
  const byStore = {};
  let unresolved = 0;

  for (const s of STORES) {
    let rows;
    try {
      if (typeof deps[s.reader] !== 'function') throw new Error(`no ${s.reader} reader wired`);
      rows = await deps[s.reader]();
      if (!Array.isArray(rows)) throw new Error(`${s.reader} returned no list`);
    } catch (e) {
      byStore[s.name] = { store: s.name, status: 'error', scanned: null, matches: null };
      log.error(`[PROTECTED-HOSTS] audit: store ${s.name} could not be read: ${scrubText(tokens, e && e.message ? e.message : e)}`);
      continue;
    }
    let matches = 0;
    for (const row of rows) {
      const reg = s.toReg(row);
      const m = list.length ? await matchOne(list, reg, resolve) : null;
      if (m && m.unresolved) { unresolved += 1; continue; }
      if (!m) continue;
      matches += 1;
      const item = {
        store: s.name,
        registration_id: scrub(reg.id),
        protected_label: scrub(m.entry.label), // VULCAN step 7e: an entry label can carry an identifier too
        policy: m.entry.policy,
        matched_on: m.kind,
      };
      if (reg.label !== undefined) item.registration_label = scrub(reg.label);
      if (reg.org_id !== undefined) item.org_id = scrub(reg.org_id);
      items.push(item);
    }
    byStore[s.name] = { store: s.name, status: 'ok', scanned: rows.length, matches };
  }

  const anyError = Object.values(byStore).some((b) => b.status === 'error');
  const summary = {
    status: anyError ? 'partial' : 'ok',
    protected_entries: list.length,
    matches: items.length,
    unresolved,
    by_store: byStore,
    items,
  };
  const storeText = Object.values(byStore)
    .map((b) => (b.status === 'ok' ? `${b.store} ${b.matches}/${b.scanned}` : `${b.store} ERROR`)).join(', ');
  const line = `[PROTECTED-HOSTS] audit of existing registrations: ${items.length} match(es) against ${list.length} protected entr${list.length === 1 ? 'y' : 'ies'} (${storeText})${unresolved ? `, ${unresolved} unresolvable name(s)` : ''}`;
  if (items.length || anyError) (log.warn || log.info).call(log, line); else log.info(line);
  emit(summary);
  return summary;
}

module.exports = { auditExistingRegistrations, readAllWebtermSshHosts, INTENT };
