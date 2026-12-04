'use strict';

/**
 * Heartbeat-auth watch (QUOXON, incident 2026-10-12 -> 2026-10-28).
 *
 * After a key rotation every quoxagent heartbeat 401'd for ~16 days and nothing
 * alerted anyone. This module watches the heartbeat gate's verdicts and raises
 * ONE org-scoped inbox incident when hosts that previously heartbeated fine have
 * had ONLY auth rejections for >= threshold.
 *
 * Scheduler triad:
 *  - failure accounting: alert-mint failures are counted apart from "nothing to
 *    alert" (snapshot().alert_mint_failures vs incident_open);
 *  - backoff: a failed mint is retried with capped exponential backoff;
 *  - retirement: recovered hosts are dropped, idle entries expire, the host map
 *    is hard-bounded.
 *
 * Security: only host_id (as claimed) and counts are kept. The presented key is
 * never an input here, so it cannot be stored, logged or put in an incident.
 * Dedupe is durable: the incident carries a stable payload.source key and, before
 * minting (and on the first evaluate after boot), the open inbox items for that
 * source are queried; an existing one is adopted instead of minting a duplicate.
 * A failed query mints nothing this tick (counted, backed off). There is no inbox
 * update route, so a changed failing set on an adopted incident is logged only.
 */

const { mintInboxItem } = require('./inboxMint.js');
const { scopedServiceKey } = require('./internalServiceHeaders.js'); // VULCAN #447

const MIN = 60 * 1000;
const DEFAULT_THRESHOLD_MS = 15 * MIN;
const MAX_HOSTS = 500;
const IDLE_EXPIRY_MS = 24 * 60 * MIN;
const BACKOFF_BASE_MS = MIN;
const BACKOFF_MAX_MS = 30 * MIN;

function envThresholdMs() {
  const m = Number(process.env.HEARTBEAT_AUTH_ALERT_MINUTES);
  return Number.isFinite(m) && m > 0 ? m * MIN : DEFAULT_THRESHOLD_MS;
}

function cleanHost(h) {
  return String(h || '').replace(/[^\w.\-:@]/g, '_').slice(0, 128);
}

function fmtMins(ms) {
  return `${Math.max(1, Math.round(ms / MIN))}m`;
}

function fmtDur(ms) {
  const m = Math.max(1, Math.round(ms / MIN));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function toMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === 'string' && v) { const n = Date.parse(v); return Number.isFinite(n) ? n : null; }
  return null;
}

function fmtStamp(ms) {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
}

async function defaultResolveItem({ orgId, itemId, reason }) {
  if (!orgId || !itemId) return { ok: false, error: 'missing_org_or_item' };
  const base = process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
  try {
    const res = await fetch(`${base}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/${encodeURIComponent(itemId)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-service-key': scopedServiceKey('decision'), 'x-actor-type': 'service', 'x-actor-id': 'heartbeat-auth-watch' },
      body: JSON.stringify({ action: 'acknowledged', reason: reason || 'Heartbeat auth recovered; hosts are authenticating again.' }),
      signal: AbortSignal.timeout(10000),
    });
    return res.ok ? { ok: true } : { ok: false, error: `auth ${res.status}` };
  } catch (err) { return { ok: false, error: err && err.message }; }
}

const SOURCE_PREFIX = 'fleet:heartbeat_auth:';
const LEGACY_TITLE_PREFIX = 'Fleet heartbeats rejected:';

// Open incident items carrying our source key. Never throws; { ok:false } on any failure.
async function defaultFindOpen({ orgId, source }) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  if (!orgId) return { ok: false, error: 'missing_org' };
  if (!serviceKey) return { ok: false, error: 'INTERNAL_SERVICE_KEY not configured' };
  const base = process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
  try {
    const res = await fetch(`${base}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items?kind=incident&status=open&scope=service${source ? `&source=${encodeURIComponent(source)}` : ''}`, {
      headers: { 'x-service-key': serviceKey }, signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, error: `auth ${res.status}` };
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.items)) return { ok: false, error: 'bad_response' };
    return { ok: true, items: data.items };
  } catch (err) { return { ok: false, error: err && err.message }; }
}

function createHeartbeatAuthWatch(opts = {}) {
  const now = opts.now || Date.now;
  const thresholdMs = opts.thresholdMs || envThresholdMs();
  const maxHosts = opts.maxHosts || MAX_HOSTS;
  const log = opts.log || ((...a) => console.warn(...a));
  const mint = opts.mint || ((f) => mintInboxItem(f));
  const resolveOrgId = opts.resolveOrgId || (async () => undefined);
  // Durable "previously good": Map<host_id, last_seen_ms> from tables that only
  // successful heartbeats write (dev_servers, gpu_nodes). Survives restarts, so a
  // key rotation (restart with new env, zero successes since boot) still alerts.
  const knownHosts = opts.knownHosts || (() => new Map());
  const resolveItem = opts.resolveItem || defaultResolveItem;
  const findOpen = opts.findOpen || defaultFindOpen;

  /** host -> { lastSuccessAt, failStart, lastFailAt, rejections } */
  const hosts = new Map();
  let incident = null; // { hosts:Set, openedAt, itemId }
  let mintFailures = 0;
  let consecutiveMintFailures = 0;
  let nextMintAt = 0;
  let rejectionsTotal = 0;
  let bootChecked = false; // first successful open-incident lookup done

  function entry(host) {
    let e = hosts.get(host);
    if (!e) {
      if (hosts.size >= maxHosts) {
        // retire the stalest entry that is not part of the open incident
        let victim = null; let victimAt = Infinity;
        for (const [k, v] of hosts) {
          if (incident && incident.hosts.has(k)) continue;
          const at = Math.max(v.lastSuccessAt || 0, v.lastFailAt || 0);
          if (at < victimAt) { victim = k; victimAt = at; }
        }
        if (victim === null) return null;
        hosts.delete(victim);
      }
      e = { lastSuccessAt: null, failStart: null, lastFailAt: null, rejections: 0 };
      hosts.set(host, e);
    }
    return e;
  }

  function recordSuccess(rawHost) {
    const host = cleanHost(rawHost);
    if (!host) return;
    const e = entry(host);
    if (!e) return;
    e.lastSuccessAt = now();
    e.failStart = null;
    e.rejections = 0;
  }

  function recordRejection(rawHost) {
    const host = cleanHost(rawHost);
    if (!host) return;
    const e = entry(host);
    if (!e) return;
    rejectionsTotal += 1;
    e.rejections += 1;
    e.lastFailAt = now();
    if (e.failStart === null) e.failStart = e.lastFailAt;
  }

  function failingHosts() {
    const t = now();
    let durable = new Map();
    try { durable = knownHosts() || new Map(); } catch (err) { log(`[heartbeat-auth-watch] known-hosts lookup failed: ${err && err.message}`); }
    const out = [];
    for (const [h, e] of hosts) {
      if (e.failStart === null || t - e.failStart < thresholdMs) continue;
      if (e.lastSuccessAt !== null || durable.has(h)) out.push(h);
    }
    return out.sort();
  }

  async function post(fields) {
    const orgId = await resolveOrgId();
    if (!orgId) return { ok: false, error: orgId === null ? 'no_fleet_operator_org' : 'org_unresolved' };
    try {
      return await mint({ ...fields, orgId });
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  }

  function noteMintFailure(what, error) {
    mintFailures += 1;
    consecutiveMintFailures += 1;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (consecutiveMintFailures - 1));
    nextMintAt = now() + delay;
    log(`[heartbeat-auth-watch] ${what} mint failed (${error}); retry in ${fmtMins(delay)}`);
  }

  // Returns 'adopted' | 'none' | 'error'. Fail closed: on error the caller must not mint.
  async function adoptExisting(failing) {
    const orgId = await resolveOrgId();
    if (!orgId) { noteMintFailure('open-incident lookup', orgId === null ? 'no_fleet_operator_org' : 'org_unresolved'); return 'error'; }
    const source = SOURCE_PREFIX + orgId;
    let r;
    try { r = await findOpen({ orgId, source }); } catch (err) { r = { ok: false, error: err && err.message ? err.message : String(err) }; }
    if (!r || r.ok === false) { noteMintFailure('open-incident lookup', r && r.error); return 'error'; }
    consecutiveMintFailures = 0;
    bootChecked = true;
    let items = Array.isArray(r.items) ? r.items.filter((i) => i && i.id) : [];
    if (items.length === 0) {
      // Legacy: incidents minted before the source key existed, matched by title.
      let lr;
      try { lr = await findOpen({ orgId, source: null }); } catch (err) { lr = { ok: false, error: err && err.message ? err.message : String(err) }; }
      if (!lr || lr.ok === false) { noteMintFailure('legacy open-incident lookup', lr && lr.error); return 'error'; }
      items = (Array.isArray(lr.items) ? lr.items : []).filter((i) => i && i.id && typeof i.title === 'string' && i.title.startsWith(LEGACY_TITLE_PREFIX));
      items.sort((a, b) => (toMs(b.created_at) || 0) - (toMs(a.created_at) || 0));
    }
    if (items.length === 0) return 'none';
    const item = items[0]; // newest first
    for (const dup of items.slice(1)) {
      try {
        const rr = await resolveItem({ orgId, itemId: dup.id, reason: `duplicate of ${item.id} (raised again after a collector restart)` });
        if (rr && rr.ok === false) log(`[heartbeat-auth-watch] resolve of duplicate incident ${dup.id} failed: ${rr.error}`);
      } catch (err) { log(`[heartbeat-auth-watch] resolve of duplicate incident ${dup.id} threw: ${err && err.message}`); }
    }
    let known = [];
    try {
      const p = typeof item.payload_json === 'string' ? JSON.parse(item.payload_json) : (item.payload || {});
      if (Array.isArray(p.hosts)) known = p.hosts.map(cleanHost).filter(Boolean);
    } catch { /* payload unreadable: adopt with the currently failing set */ }
    incident = { hosts: new Set([...known, ...failing]), openedAt: toMs(item.created_at) || now(), itemId: item.id };
    const added = failing.filter((h) => !known.includes(h));
    log(`[heartbeat-auth-watch] adopted existing open incident ${item.id} (${known.length} hosts on record)` +
      (added.length ? `; failing set changed, not on the incident: ${added.slice(0, 25).join(', ')}` : ''));
    return 'adopted';
  }

  async function evaluate() {
    const t = now();
    // retirement of idle, healthy entries
    for (const [h, e] of hosts) {
      if (e.failStart === null && e.lastSuccessAt !== null && t - e.lastSuccessAt > IDLE_EXPIRY_MS && !(incident && incident.hosts.has(h))) hosts.delete(h);
      else if (e.lastSuccessAt === null && e.lastFailAt !== null && t - e.lastFailAt > IDLE_EXPIRY_MS) hosts.delete(h);
    }
    if (t < nextMintAt) return;

    const failing = failingHosts();

    if (!incident && (!bootChecked || failing.length > 0)) {
      const a = await adoptExisting(failing);
      if (a === 'error') return;
    }

    if (!incident) {
      if (failing.length === 0) return;
      let durable = new Map();
      try { durable = knownHosts() || new Map(); } catch { /* already logged by failingHosts */ }
      // Real gap per host: durable last good heartbeat (registry tables), else the
      // in-process failure window, which only proves "at least" (collector uptime).
      const info = failing.map((h) => {
        const e = hosts.get(h);
        const durableGood = toMs(durable.get(h));
        return { h, e, lastGood: durableGood ? Math.max(durableGood, e.lastSuccessAt || 0) : null };
      });
      const gaps = info.map((i) => (i.lastGood ? t - i.lastGood : t - i.e.failStart));
      const longest = fmtDur(Math.max(thresholdMs, ...gaps));
      const anyDurable = info.some((i) => i.lastGood);
      const upTo = anyDurable ? 'up to ' : 'at least ';
      const title = failing.length === 1
        ? `Fleet heartbeats rejected: ${failing[0]} has failed auth for ${upTo}${longest} (agent key mismatch?)`
        : `Fleet heartbeats rejected: ${failing.length} hosts failing auth for ${upTo}${longest} (key rotation?)`;
      const line = (i) => (i.lastGood
        ? `- \`${i.h}\`: last good heartbeat ${fmtDur(t - i.lastGood)} ago (${fmtStamp(i.lastGood)}); rejected since at least ${fmtStamp(i.e.failStart)}`
        : `- \`${i.h}\`: rejected for at least ${fmtDur(Math.max(thresholdMs, t - i.e.failStart))} (since the collector started)`);
      const list = info.slice(0, 25).map(line).join('\n') + (failing.length > 25 ? `\n- and ${failing.length - 25} more` : '');
      const bodyMd = `These hosts heartbeated successfully before, then every heartbeat was rejected (401). Durations come from each host's last durable good heartbeat; where none is on record, the figure is only the time since the collector started:\n\n${list}\n\n` +
        (failing.length > 1 ? 'Several hosts failing together is the signature of a key rotation. ' : '') +
        'Next step: re-key the agent with the scoped agent key (AGENT_SERVICE_KEY), then run `quox dev doctor` to confirm the hosts report in again. ' +
        'The collector never logs or stores the presented key; only the claimed host_id and a count were recorded.';
      const r = await post({
        title, bodyMd, kind: 'incident', priority: 'high',
        aeeCorrelationId: 'heartbeat-auth-rejected',
        payload: { source: SOURCE_PREFIX + (await resolveOrgId()), type: 'fleet_heartbeat_auth_rejected', hosts: failing.slice(0, 100), threshold_minutes: Math.round(thresholdMs / MIN) },
      });
      if (!r || r.ok === false) { noteMintFailure('incident', r && r.error); return; }
      consecutiveMintFailures = 0;
      incident = { hosts: new Set(failing), openedAt: t, itemId: r.itemId || null };
      return;
    }

    // open: absorb newly failing hosts silently (no re-raise), watch for recovery
    for (const h of failing) incident.hosts.add(h);
    // adopted legacy incident with no host list yet: nothing to judge recovery on, stay open
    if (incident.hosts.size === 0) return;
    const stillBad = [...incident.hosts].filter((h) => {
      const e = hosts.get(h);
      // no entry = unknown (e.g. adopted after a restart, no heartbeat seen yet): not recovered
      return !e || e.failStart !== null;
    });
    if (stillBad.length > 0) return;
    const recovered = [...incident.hosts].sort();
    const r = await post({
      title: `Fleet heartbeats recovered: ${recovered.length === 1 ? recovered[0] : `${recovered.length} hosts`} authenticating again`,
      bodyMd: `Heartbeat auth recovered after ${fmtMins(t - incident.openedAt)}. Hosts: ${recovered.slice(0, 25).map((h) => `\`${h}\``).join(', ')}. The earlier "Fleet heartbeats rejected" incident can be closed.`,
      kind: 'info', priority: 'normal',
      aeeCorrelationId: 'heartbeat-auth-recovered',
      payload: { type: 'fleet_heartbeat_auth_recovered', hosts: recovered.slice(0, 100) },
    });
    if (!r || r.ok === false) { noteMintFailure('recovery note', r && r.error); return; }
    consecutiveMintFailures = 0;
    // Best-effort: close the original incident item too (the note above stays regardless).
    if (incident.itemId) {
      try {
        const rr = await resolveItem({ orgId: await resolveOrgId(), itemId: incident.itemId });
        if (rr && rr.ok === false) log(`[heartbeat-auth-watch] resolve of incident item failed (note still posted): ${rr.error}`);
      } catch (err) { log(`[heartbeat-auth-watch] resolve of incident item threw (note still posted): ${err && err.message}`); }
    }
    incident = null;
  }

  function snapshot() {
    let rejecting = 0; let neverSucceeded = 0;
    for (const e of hosts.values()) {
      if (e.failStart !== null) { rejecting += 1; if (e.lastSuccessAt === null) neverSucceeded += 1; }
    }
    return {
      threshold_minutes: Math.round(thresholdMs / MIN),
      tracked_hosts: hosts.size,
      rejecting_hosts: rejecting,
      never_succeeded_rejecting: neverSucceeded,
      rejections_total: rejectionsTotal,
      incident_open: !!incident,
      alert_mint_failures: mintFailures,
    };
  }

  /** Per-host detail (host names). Internal route only. */
  function detail() {
    const t = now();
    return [...hosts.entries()]
      .filter(([, e]) => e.failStart !== null)
      .map(([host, e]) => ({
        host_id: host,
        rejections: e.rejections,
        failing_for_ms: t - e.failStart,
        previously_authenticated: e.lastSuccessAt !== null,
      }))
      .sort((a, b) => a.host_id.localeCompare(b.host_id));
  }

  return { recordSuccess, recordRejection, evaluate, snapshot, detail };
}

module.exports = { createHeartbeatAuthWatch };
