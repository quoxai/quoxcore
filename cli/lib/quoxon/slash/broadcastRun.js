/**
 * QUOXON-BROADCAST: the I/O half of /broadcast, /page and /ack. app.js adds only switch cases that call these.
 * One server call fans out (POST /api/v1/slots/broadcast); with --ack the sender then sees the delivery line
 * update as recipients acknowledge. The poll is display only: the broadcast and its acks live on the server.
 */
import { parseBroadcastArgs, parsePageArgs, splitTargets, parseAckArgs, parseStatusArgs, broadcastSummary, broadcastCard, BROADCAST_USAGE, activeLine, parseBroadcastText } from './broadcast.js';

const roomC = (r) => ({ sent: 0, sending: 0, failed: 0, ...(r?.counts?.room || {}) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * TUI-POLISH (owner 2026-11-12: "Broadcast failed: Request timed out after 30000ms" three times, and all three arrived).
 * A send whose answer never came is an UNKNOWN outcome, not a failure: the server may well have fanned it out. Only a
 * client timeout, a dropped connection or a gateway timeout counts; anything the server itself answered is its answer.
 */
export function outcomeUnknown(r) {
  if (!r || r.ok) return false;
  if (r.status === 504) return true;
  return !r.status && /timed out|socket hang up|ECONNRESET|aborted/i.test(String(r.message || ''));
}

/** "12:04", local time (what the owner's clock says). */
export const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

export const RESEND_ASK_MS = 10 * 60 * 1000;
/**
 * Sends whose outcome is unknown, per window: the same text to the same slots within RESEND_ASK_MS asks before it goes
 * again. `seen` = slot message ids already matched to a send, so a resend is never "confirmed" by the first copy.
 * Display state only (the broadcast itself lives on the server); the API takes no idempotency key yet.
 */
export function createSendLedger() {
  const sends = new Map(); const seen = new Set();
  return {
    unknownSince(key, now) { const e = sends.get(key); if (!e) return null; if (now - e.at > RESEND_ASK_MS) { sends.delete(key); return null; } return e.at; },
    markUnknown(key, at) { sends.set(key, { at }); },
    settle(key) { sends.delete(key); },
    seen
  };
}
const LEDGER = createSendLedger();
const sendKey = (kind, p) => `${kind}|${p.slots ? [...p.slots].sort().join(',') : '*'}|${p.active ? 'active' : ''}|${String(p.text).trim()}`;
const CLOCK_SLACK_MS = 60000; // the collector's clock against this one

/**
 * After an unknown outcome: look in the recipient slots for the copy the server would have written. Explicit slots, else
 * the org's held slots (who a plain broadcast goes to). -> { found: { slot, at, ackId } } | { found: null, readable }.
 */
async function findDelivered({ api, text, slots, sentAt, ledger, pollMs, maxPolls, isClosed }) {
  let probes = slots && slots.length ? slots.slice(0, 3) : null;
  if (!probes) {
    try { const rows = api.slots ? await api.slots() : []; probes = (Array.isArray(rows) ? rows : []).filter((r) => r?.state === 'held' && r?.name).map((r) => r.name).slice(0, 3); } catch { probes = []; }
  }
  if (!probes.length || !api.slotMessages) return { found: null, readable: false, probes };
  let readable = false;
  for (let i = 0; i < maxPolls && !isClosed(); i += 1) {
    if (i) await sleep(pollMs);
    for (const slot of probes) {
      let rows;
      try { rows = await api.slotMessages(slot, 20); } catch { continue; }
      readable = true;
      for (const m of Array.isArray(rows) ? rows : []) {
        const bc = parseBroadcastText(m?.text);
        const at = Date.parse(m?.created_at || '');
        if (!bc || bc.text.trim() !== text.trim() || !(at >= sentAt - CLOCK_SLACK_MS) || ledger.seen.has(m.id)) continue;
        if (m.id) ledger.seen.add(m.id);
        return { found: { slot, at, ackId: bc.ackId }, readable, probes };
      }
    }
  }
  return { found: null, readable, probes };
}

export async function runBroadcast({ api, kind, arg, from, say, card = null, isClosed = () => false, pollMs = 4000, maxPolls = 30, ledger = LEDGER, confirm = null, now = Date.now, verifyPollMs = 5000, verifyMaxPolls = 13, resolveTarget = null }) { // the check: up to 60s
  if (!api.slotBroadcast) return say('Broadcast is not available in this mode.', 'warn');
  const show = (data) => {
    if (card) return card(broadcastCard(data, { kind }));
    for (const [line, tone] of broadcastSummary(data)) say(line, tone);
    return undefined;
  };
  const st0 = kind === 'page' ? null : parseStatusArgs(arg);
  if (st0) {
    const st = api.slotBroadcastStatus ? await api.slotBroadcastStatus(st0.id) : { ok: false, message: 'not available in this mode' };
    return st.ok ? show(st.data) : say(`Broadcast status failed: ${st.message}`, 'warn');
  }
  const parsed = kind === 'page' ? parsePageArgs(arg, await slotNames(api)) : parseBroadcastArgs(arg);
  if (!parsed.ok) return say(parsed.message, parsed.message === BROADCAST_USAGE ? 'plain' : 'warn');
  const Label = kind === 'page' ? 'Page' : 'Broadcast';
  if (parsed.agents) return broadcastToAgents({ api, parsed, from, say, card, isClosed, pollMs, maxPolls, resolveTarget, kind });
  const key = sendKey(kind, parsed);
  const prior = parsed.dryRun ? null : ledger.unknownSince(key, now());
  const sendIt = () => sendBroadcast({ api, kind, parsed, from, say, show, isClosed, pollMs, maxPolls, ledger, key, now, verifyPollMs, verifyMaxPolls, Label });
  if (prior != null) { // the same text went out moments ago and nobody knows if it arrived: never resend it silently
    const was = `Already sent at ${hhmm(prior)} (outcome unknown)`;
    const ask = `${was}. Send again?`;
    if (!confirm) return say(`${was}, so it was not sent again. Check with /slot read <slot>, then send it again after ${hhmm(prior + RESEND_ASK_MS)} if it did not arrive.`, 'warn');
    return confirm([], () => { ledger.settle(key); return sendIt(); }, { prompt: ask });
  }
  return sendIt();
}

async function sendBroadcast({ api, kind, parsed, from, say, show, isClosed, pollMs, maxPolls, ledger, key, now, verifyPollMs, verifyMaxPolls, Label }) {
  const sentAt = now();
  const r = await api.slotBroadcast({ text: parsed.text, slots: parsed.slots, priority: parsed.priority, ack: parsed.ack, active: parsed.active, ...(parsed.dryRun ? { dryRun: true } : {}), from });
  if (!r.ok && !parsed.dryRun && outcomeUnknown(r)) { // the server never answered: it may have sent it. Check, never guess "failed"
    ledger.markUnknown(key, sentAt);
    say(`${Label} outcome unknown: the server did not answer (${r.message}). Checking whether it arrived…`, 'warn');
    const v = await findDelivered({ api, text: parsed.text, slots: parsed.slots, sentAt, ledger, pollMs: verifyPollMs, maxPolls: verifyMaxPolls, isClosed });
    if (v.found) {
      ledger.settle(key);
      const st = v.found.ackId && api.slotBroadcastStatus ? await api.slotBroadcastStatus(v.found.ackId).catch(() => null) : null;
      if (st?.ok) return show(st.data);
      return say(`✔ ${Label} delivered: it arrived in ${v.found.slot} at ${hhmm(v.found.at)} (the server was slow to answer).`, 'ok');
    }
    const secs = Math.round((verifyPollMs * Math.max(0, verifyMaxPolls - 1)) / 1000);
    if (v.readable && parsed.active && !parsed.slots) { // --active skips quiet slots, so a slot without a copy proves nothing
      return say(`${Label} outcome still unknown: no copy in ${v.probes.join(', ')} after ${secs}s, but --active skips slots that are not listening, so that is not proof. Look with /slot read <slot> before sending it again.`, 'warn');
    }
    if (v.readable) {
      ledger.settle(key);
      return say(`${Label} not delivered: no copy reached ${v.probes.join(', ')} after ${secs}s of checking. Send it again if it still matters.`, 'warn');
    }
    const look = v.probes.length ? `/slot read ${v.probes[0]}` : '/slot read <slot>';
    return say(`${Label} outcome still unknown: could not check the recipient slots. Look with ${look} before sending it again.`, 'warn');
  }
  if (!r.ok) return say(`${Label} failed: ${r.message}`, 'warn');
  if (r.data?.dry_run) { // BROADCAST-ACTIVE --dry-run: who would hear it, who is dormant; nothing sent, no card
    const would = r.data.would_reach || []; const dorm = r.data.skipped_dormant || [];
    say(activeLine({ reached: would.length, skipped: dorm.length, dryRun: true }), 'ok');
    if (would.length) say(`  would reach: ${would.join(', ')}`, 'plain');
    if (dorm.length) say(`  skipped dormant: ${dorm.join(', ')}`, 'plain');
    return say('Dry run: nothing was sent.', 'plain');
  }
  show(r.data);
  if (parsed.active && r.data?.skipped_dormant) {
    say(activeLine({ reached: r.data.counts?.delivered || 0, skipped: r.data.skipped_dormant.length }), 'ok');
    if (r.data.skipped_dormant.length) say(`  skipped dormant: ${r.data.skipped_dormant.join(', ')}`, 'plain');
  }
  // PRESENCE: it reached a human slot whose human is away; approvals to them will queue.
  if (r.data?.human_presence?.away && r.data.human_presence.notice) say(`⏸ ${r.data.human_presence.notice}`, 'warn');
  // POKE-WAKE: a page also asks each delivered slot's keeper to wake its idle session, so the page is read now,
  // not at the session's next prompt. Runs beside the ack display; the page stands whatever the wake says.
  const wakes = kind === 'page' && api.slotControl
    ? Promise.all((r.data.deliveries || []).filter((d) => d.status === 'delivered').map((d) => runWake({ api, slot: d.slot, say, isClosed, pollMs: Math.max(pollMs, 1), maxPolls: 15 }).catch(() => {})))
    : null;
  const done = async (v) => { if (wakes) await wakes; return v; };
  if (!api.slotBroadcastStatus || !r.data.counts?.delivered) return done(undefined);
  // The card is history (printed once), so what changes afterwards arrives as short lines: acks as they come in,
  // and one line when the chat-room copies settle. Display only: the broadcast and its acks live on the server.
  let lastAck = r.data.counts.acknowledged ?? null;
  let roomsDone = !roomC(r.data).sending;
  const ackWanted = parsed.ack && r.data.counts.awaiting > 0;
  if (roomsDone && !ackWanted) return done(undefined);
  for (let i = 0; i < maxPolls && !isClosed(); i += 1) {
    await sleep(pollMs);
    let st = null;
    try { st = await api.slotBroadcastStatus(r.data.id); } catch { st = null; }
    if (!st?.ok) continue;
    const c = st.data.counts || {};
    const rc = roomC(st.data);
    if (!roomsDone && !rc.sending) {
      roomsDone = true;
      say(rc.failed ? `chat rooms: ${rc.sent} sent, ${rc.failed} failed` : `chat rooms: all ${rc.sent} sent`, rc.failed ? 'warn' : 'ok');
    }
    if (parsed.ack && c.acknowledged !== undefined && c.acknowledged !== lastAck) {
      lastAck = c.acknowledged;
      say(`acknowledged ${c.acknowledged} / ${c.delivered}`, c.awaiting ? 'plain' : 'ok');
    }
    if (roomsDone && !(parsed.ack && c.awaiting)) return done(undefined);
  }
  return done(undefined);
}

/**
 * FORCE-WAKE: `/poke|/wake|/slap|/nudge <slot>[,<slot>...] [text]` (several slots: see splitTargets). `--force` is accepted anywhere as a no-op (every human
 * wake already sets an unsent draft aside and puts it back) and is never page text. null = no slot given.
 */
export function parsePokeArgs(restArg, known = null) {
  const s = String(restArg || '').replace(/(^|\s)--force(?=\s|$)/g, '$1').trim();
  const t = splitTargets(s, known); // TUI-WAKE-MULTI: `slot` is the comma-joined target list, /page splits it again
  return t ? { slot: t.slots.join(','), text: t.text || null } : null;
}

/** The org's slot names for splitTargets, or null when they cannot be read (then only a comma list is targets). */
export async function slotNames(api) {
  if (!api?.slots) return null;
  try { const rows = await api.slots(); return Array.isArray(rows) ? rows.map((r) => r?.name).filter(Boolean) : null; } catch { return null; }
}

/**
 * POKE-WAKE: ask the slot's keeper to wake its session (slot control `wake`, human admin only, server-side).
 * The keeper types one fixed "read your slot" line at an empty prompt; never the page text. Display only.
 */
export async function runWake({ api, slot, say, isClosed = () => false, pollMs = 4000, maxPolls = 15 }) {
  const r = await api.slotControl(slot, 'wake');
  if (!r?.ok) {
    if (r?.status === 403) return say(`${slot}: waking a session needs an org owner or admin; the page waits for its next check`, 'warn');
    if (r?.status === 400) return say(`${slot}: this server does not support wake yet; the page waits for its next check`, 'warn');
    if (r?.status === 409) return say(`${slot}: nobody holds this slot, so there is no session to wake`, 'warn');
    return say(`${slot}: wake request failed (${r?.message || 'failed'}); the page waits for its next check`, 'warn');
  }
  const id = r.data?.control_id;
  if (!id || !api.slotControlGet) return say(`${slot}: wake requested`, 'plain');
  for (let i = 0; i < maxPolls && !isClosed(); i += 1) {
    await sleep(pollMs);
    let g = null;
    try { g = await api.slotControlGet(slot, id); } catch { g = null; }
    const st = g?.ok ? g.data?.status : null;
    // WAKE-REAL: the waker is told which happened: a turn started, or Claude Code queued it mid-turn.
    if (st === 'done' && /^queued\b/.test(String(g.data.result || ''))) return say(`${slot} ${g.data.result}`, 'ok');
    if (st === 'done') return say(`${slot} woken: ${g.data.result || 'done'}`, 'ok');
    if (st === 'failed') return say(`${slot} not woken: ${String(g.data.result || 'failed').replace(/^not woken:\s*/, '')}`, 'warn');
  }
  return say(`${slot} not woken yet: it is mid-turn, so its keeper wakes it as soon as the turn ends (retrying up to 10m), or its keeper is not running (/slot status ${slot})`, 'warn');
}

export async function runAck({ api, arg, slot, say }) {
  const a = parseAckArgs(arg);
  if (!a.ok) return say(a.message, 'warn');
  if (!slot) return say('/ack answers as the slot this window holds; hold one with /slot <name>.', 'warn');
  if (!api.slotAck) return say('Broadcast is not available in this mode.', 'warn');
  const r = await api.slotAck(a.id, slot);
  if (!r.ok) return say(`ack failed: ${r.message}`, 'warn');
  return say(`Acknowledged ${a.id} as ${slot}.`, 'plain');
}

/**
 * QUOXIDENTITY AS-5: /broadcast --agents a,b. Each name is resolved to its bound slot HERE (resolveTarget: the one
 * resolver, core/sessionResolve.js) and sent as slots, so the collector is unchanged. Duplicates collapse. A name that
 * cannot be resolved stops the whole broadcast (HARD RULE: never a guess, never every slot). --dry-run shows each name
 * and the slot it reached, then the server's own would-reach list.
 */
async function broadcastToAgents({ api, parsed, from, say, card, isClosed, pollMs, maxPolls, resolveTarget, kind }) {
  if (typeof resolveTarget !== 'function') return say('--agents needs this window to look names up, and it cannot here. Nothing was sent. Use --slots a,b instead.', 'warn');
  const each = await Promise.all(parsed.agents.map(async (n) => ({ n, t: await resolveTarget(n) })));
  const bad = each.filter((x) => !x.t || x.t.kind !== 'slot');
  if (bad.length) { for (const x of bad) say((x.t && x.t.message) || `Could not resolve ${x.n}. Nothing was sent.`, 'warn'); return undefined; }
  const slots = [...new Set([...(parsed.slots || []), ...each.map((x) => String(x.t.slot).toLowerCase())])];
  if (parsed.dryRun) say(`  resolved: ${each.map((x) => `${x.n} \u2192 ${String(x.t.slot).toLowerCase()}`).join(' \u00B7 ')}`, 'plain');
  const r = await api.slotBroadcast({ text: parsed.text, slots, priority: parsed.priority, ack: parsed.ack, active: parsed.active, ...(parsed.dryRun ? { dryRun: true } : {}), from });
  if (!r.ok) return say(`Broadcast failed: ${r.message}`, 'warn');
  if (r.data?.dry_run) {
    const would = r.data.would_reach || []; const dorm = r.data.skipped_dormant || []; const unk = r.data.unknown || [];
    say(`\u{1F4CD} QUOXSLOTS \u2502 broadcast to agents \u2502 ${would.length} would reach${parsed.active ? ` \u00B7 ${dorm.length} skipped dormant` : ''} \u2714`, 'ok');
    if (would.length) say(`  would reach: ${would.join(', ')}`, 'plain');
    if (dorm.length) say(`  skipped dormant: ${dorm.join(', ')}`, 'plain');
    if (unk.length) say(`  no such slot in this org: ${unk.join(', ')}`, 'warn');
    return say('Dry run: nothing was sent.', 'plain');
  }
  // A real send: the same card, ack and room follow-up as any broadcast to named slots.
  return runBroadcast({ api: { ...api, slotBroadcast: async () => r }, kind, arg: [`--slots ${slots.join(',')}`, `--priority ${parsed.priority}`, parsed.ack ? '--ack' : '', parsed.active ? '--active' : '', parsed.text].filter(Boolean).join(' '), from, say, card, isClosed, pollMs, maxPolls });
}
