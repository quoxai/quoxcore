'use strict';

/**
 * slotControl.js - QUOX-CLAUDE-3 (quox#672) remote session control for a held
 * slot. Authority is decided ONLY here, server-side:
 *   - a HUMAN org owner/admin (isHumanAdmin: never a service key, never an
 *     agent or agent-operated session), or
 *   - a service caller (the Discord daemon) naming a discord_user_id that is in
 *     the org setting QUOX_SLOT_CONTROL_DISCORD_IDS (empty = Discord path denied).
 * Agents are always denied: an agent must never control a session.
 * Reading/acking the queue is slot-VOICE only (isSlotVoice), never an admin.
 */

const crypto = require('crypto');
const { isSlotVoice } = require('./devSlotsStore.js');
const { deriveActorType } = require('../utils/actorType.js');
const { callerFromReq } = require('./slotSplinter.js');

// POKE-WAKE: wake = the keeper types one fixed "read your slot" line into an idle session's prompt.
const CONTROL_COMMANDS = ['compact', 'status', 'wake'];
const SETTING_KEY = 'QUOX_SLOT_CONTROL_DISCORD_IDS';
// Owner decision 2026-10-05 (option A): the Discord daemon authenticates with
// an MCP token, which deriveActorType reads as an agent. Only MCP tokens whose
// id is listed here may relay a Discord user's command; every other MCP token
// stays refused. Token ids are identifiers, not secrets.
const RELAY_SETTING_KEY = 'QUOX_SLOT_CONTROL_RELAY_IDS';
// A relay candidate: an MCP-token caller (never an attach token).
function relayTokenId(req) {
  return req && req.mcpToken && req.mcpToken.id && !(req.user && req.user.attach_lease_id) ? String(req.mcpToken.id) : null;
}

// SLOT-AUTOCOMPACT (owner 2026-12-14): the keeper compacts its own pane past this many tokens when the
// slot's policy is on. A freshly compacted session already sits at ~105-118k tokens, so the line must stay
// well above that or a session would be compacted again straight after every compact; MIN_AT is the floor.
const AUTOCOMPACT_DEFAULT_AT = 170000;
const AUTOCOMPACT_MIN_AT = 130000;
const AUTOCOMPACT_MAX_AT = 1000000;
const AUTOCOMPACT_ALL = '*';
// DEVSUITE-SLOTS-22 (owner card 01MA89R8JDW2N0GQ2YC4299C03): the owner-tunable settings on the same rule.
// A row's NULL column means "not set here": a slot inherits each field from the org '*' row, then these
// defaults. force_at (the hard ceiling: compact after 10 min busy, never over an unsent draft) is OFF unless
// set; a stored 0 is an explicit off that overrides an org-wide ceiling.
const AUTOCOMPACT_DEFAULTS = Object.freeze({
  warn_at: 140000, idle_rule: 'prompt-empty', handover: 'snapshot', resume: true, cooldown_ms: 1800000, force_at: null,
});
const AUTOCOMPACT_SETTING_KEYS = Object.keys(AUTOCOMPACT_DEFAULTS);
const AUTOCOMPACT_IDLE_RULES = ['prompt-empty'];
const AUTOCOMPACT_HANDOVERS = ['snapshot', 'none'];
const AUTOCOMPACT_MIN_COOLDOWN_MS = 5 * 60 * 1000;
const AUTOCOMPACT_MAX_COOLDOWN_MS = 6 * 60 * 60 * 1000;

// A stored row's column -> the API value (null = not set on this row). force_at 0 -> 'off' (set, and off).
function settingFromRow(row, key) {
  if (!row) return null;
  const v = row[key];
  if (v === null || v === undefined) return null;
  if (key === 'resume') return v === 1;
  if (key === 'force_at') return v === 0 ? 'off' : v;
  return v;
}
// The effective rule for a slot from its own row and the org row: on/at come from the whole row as before
// (both are always stored on a row); every other field resolves on its own. Each field carries its source.
// A row sets on/at unless it marks them inherited (a `set` row that never named on|off or --at).
const setsOn = (row) => !!row && row.inherit_enabled !== 1;
const setsAt = (row) => !!row && row.inherit_at !== 1;
function resolveAutocompact(own, all) {
  const onRow = setsOn(own) ? own : setsOn(all) ? all : null;
  const atRow = setsAt(own) ? own : setsAt(all) ? all : null;
  const src = (row) => (!row ? 'default' : row === own ? 'slot' : 'org');
  const rule = {
    on: onRow ? onRow.enabled === 1 : false,
    at: atRow ? atRow.at_tokens : AUTOCOMPACT_DEFAULT_AT,
  };
  const sources = { on: src(onRow), at: src(atRow) };
  for (const k of AUTOCOMPACT_SETTING_KEYS) {
    const mine = settingFromRow(own, k);
    const org = settingFromRow(all, k);
    let v; let src;
    if (mine !== null) { v = mine; src = 'slot'; } else if (org !== null) { v = org; src = 'org'; } else { v = AUTOCOMPACT_DEFAULTS[k]; src = 'default'; }
    rule[k] = v === 'off' ? null : v;
    sources[k] = src;
  }
  rule.sources = sources;
  return rule;
}
// Validate the settings fields of a PUT body (each on its own). -> { values } or { error }.
function parseAutocompactSettings(body) {
  const values = {};
  for (const k of AUTOCOMPACT_SETTING_KEYS) {
    if (body[k] === undefined) continue;
    const v = body[k];
    if (k === 'warn_at') {
      if (!Number.isInteger(v) || v < 1 || v > AUTOCOMPACT_MAX_AT) return { error: 'warn_at must be a whole number of tokens under the compact line' };
    } else if (k === 'idle_rule') {
      if (!AUTOCOMPACT_IDLE_RULES.includes(v)) return { error: `idle_rule must be one of: ${AUTOCOMPACT_IDLE_RULES.join(', ')}` };
    } else if (k === 'handover') {
      if (!AUTOCOMPACT_HANDOVERS.includes(v)) return { error: `handover must be one of: ${AUTOCOMPACT_HANDOVERS.join(', ')}` };
    } else if (k === 'resume') {
      if (typeof v !== 'boolean') return { error: 'resume must be true or false' };
    } else if (k === 'cooldown_ms') {
      if (!Number.isInteger(v) || v < AUTOCOMPACT_MIN_COOLDOWN_MS || v > AUTOCOMPACT_MAX_COOLDOWN_MS) {
        return { error: `cooldown_ms must be from ${AUTOCOMPACT_MIN_COOLDOWN_MS} (5 minutes) to ${AUTOCOMPACT_MAX_COOLDOWN_MS} (6 hours)` };
      }
    } else if (k === 'force_at') {
      if (v !== 'off' && v !== null && (!Number.isInteger(v) || v < 1 || v > AUTOCOMPACT_MAX_AT)) {
        return { error: 'force_at must be a whole number of tokens above the compact line, or off' };
      }
    }
    values[k] = k === 'force_at' && v === null ? 'off' : v;
  }
  return { values };
}
// Cross-field checks on a resolved rule, only for fields set on a row (an untouched default never blocks).
function crossCheckAutocompact(rule) {
  if (rule.sources.warn_at !== 'default' && !(rule.warn_at < rule.at)) {
    return `warn_at (${rule.warn_at}) must sit under the compact line (${rule.at})`;
  }
  if (rule.force_at !== null && rule.sources.force_at !== 'default' && !(rule.force_at > rule.at)) {
    return `force_at (${rule.force_at}) must sit above the compact line (${rule.at})`;
  }
  return null;
}

function parseIdList(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function createSlotControlStore({ getDb }) {
  const db = () => getDb();
  const now = () => new Date().toISOString();
  return {
    create({ orgId, slotId, slotName, command, requestedBy, requestedVia }) {
      const id = `ctl_${crypto.randomBytes(10).toString('hex')}`;
      db().prepare(`INSERT INTO dev_slot_controls
        (id, org_id, slot_id, slot_name, command, requested_by, requested_via, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
        .run(id, orgId, slotId, slotName, command, requestedBy || null, requestedVia, now());
      return id;
    },
    listPending({ orgId, slotId }) {
      return db().prepare(`SELECT id, slot_name, command, requested_by, requested_via, status, created_at
        FROM dev_slot_controls WHERE org_id = ? AND slot_id = ? AND status = 'pending' ORDER BY created_at, rowid`)
        .all(orgId, slotId);
    },
    get({ orgId, slotId, id }) {
      return db().prepare(`SELECT id, slot_name, command, requested_by, requested_via, status, result, created_at, acked_at
        FROM dev_slot_controls WHERE id = ? AND org_id = ? AND slot_id = ?`).get(id, orgId, slotId) || null;
    },
    ack({ orgId, slotId, id, status, result }) {
      const info = db().prepare(`UPDATE dev_slot_controls SET status = ?, result = ?, acked_at = ?
        WHERE id = ? AND org_id = ? AND slot_id = ? AND status = 'pending'`)
        .run(status, result == null ? null : String(result).slice(0, 500), now(), id, orgId, slotId);
      if (info.changes === 1) return { ok: true };
      const row = db().prepare('SELECT status FROM dev_slot_controls WHERE id = ? AND org_id = ? AND slot_id = ?').get(id, orgId, slotId);
      return row ? { ok: false, code: 'already_acked', status: row.status } : { ok: false, code: 'not_found' };
    },
    // SLOT-AUTOCOMPACT: one rule per (org, slot); slot '*' is the org-wide rule.
    setAutocompact({ orgId, slotName, on, at, by }) {
      db().prepare(`INSERT INTO dev_slot_autocompact (org_id, slot_name, enabled, at_tokens, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (org_id, slot_name) DO UPDATE SET enabled = excluded.enabled, at_tokens = excluded.at_tokens,
          updated_by = excluded.updated_by, updated_at = excluded.updated_at,
          inherit_enabled = NULL, inherit_at = NULL`)
        .run(orgId, slotName, on ? 1 : 0, at, by || null, now());
      return { slot: slotName, on: !!on, at };
    },
    listAutocompact({ orgId }) {
      return db().prepare(`SELECT slot_name, enabled, at_tokens, updated_by, updated_at FROM dev_slot_autocompact
        WHERE org_id = ? ORDER BY slot_name`).all(orgId)
        .map((r) => ({ slot: r.slot_name, on: r.enabled === 1, at: r.at_tokens, updated_by: r.updated_by, updated_at: r.updated_at }));
    },
    // The rule a slot's keeper follows: its own row, else the org-wide row, else off at the default line.
    effectiveAutocompact({ orgId, slotName }) {
      const rows = db().prepare(`SELECT slot_name, enabled, at_tokens, inherit_enabled, inherit_at FROM dev_slot_autocompact
        WHERE org_id = ? AND slot_name IN (?, ?)`).all(orgId, slotName, AUTOCOMPACT_ALL);
      const own = rows.find((r) => r.slot_name === slotName && slotName !== AUTOCOMPACT_ALL);
      const all = rows.find((r) => r.slot_name === AUTOCOMPACT_ALL);
      // DEVSUITE-SLOTS-22: a row written only by `set` (on/at inherited) does not take over on/at here.
      if (own && (own.inherit_enabled === 1 || own.inherit_at === 1)) {
        const rr = resolveAutocompact(own, all);
        return { on: rr.on, at: rr.at, source: rr.sources.on === 'slot' ? 'slot' : rr.sources.on === 'org' ? 'all' : 'default' };
      }
      const r = own || all;
      if (!r) return { on: false, at: AUTOCOMPACT_DEFAULT_AT, source: 'default' };
      return { on: r.enabled === 1, at: r.at_tokens, source: own ? 'slot' : 'all' };
    },
    // DEVSUITE-SLOTS-22: the raw rows a slot resolves from (own row, org row), for the settings path.
    autocompactRows({ orgId, slotName }) {
      const rows = db().prepare(`SELECT * FROM dev_slot_autocompact WHERE org_id = ? AND slot_name IN (?, ?)`)
        .all(orgId, slotName, AUTOCOMPACT_ALL);
      return {
        own: rows.find((r) => r.slot_name === slotName && slotName !== AUTOCOMPACT_ALL) || null,
        all: rows.find((r) => r.slot_name === AUTOCOMPACT_ALL) || null,
      };
    },
    // The full rule a slot's keeper follows: every setting plus where each came from (slot / org / default).
    effectiveAutocompactRule({ orgId, slotName }) {
      const { own, all } = this.autocompactRows({ orgId, slotName });
      return resolveAutocompact(own, all);
    },
    // Write the settings on one row (slot or '*'), keeping every column not named. settings values are the
    // parsed API values (force_at 'off' -> stored 0). on/at are always stored (the columns are NOT NULL).
    upsertAutocompactSettings({ orgId, slotName, on, at, inheritOn, inheritAt, settings, by }) {
      const col = (k) => {
        if (!(k in settings)) return undefined;
        const v = settings[k];
        if (k === 'resume') return v ? 1 : 0;
        if (k === 'force_at') return v === 'off' ? 0 : v;
        return v;
      };
      const existing = db().prepare('SELECT * FROM dev_slot_autocompact WHERE org_id = ? AND slot_name = ?').get(orgId, slotName) || {};
      const vals = AUTOCOMPACT_SETTING_KEYS.map((k) => (col(k) !== undefined ? col(k) : existing[k] ?? null));
      db().prepare(`INSERT INTO dev_slot_autocompact (org_id, slot_name, enabled, at_tokens, updated_by, updated_at,
          inherit_enabled, inherit_at, ${AUTOCOMPACT_SETTING_KEYS.join(', ')})
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${AUTOCOMPACT_SETTING_KEYS.map(() => '?').join(', ')})
        ON CONFLICT (org_id, slot_name) DO UPDATE SET enabled = excluded.enabled, at_tokens = excluded.at_tokens,
          updated_by = excluded.updated_by, updated_at = excluded.updated_at,
          inherit_enabled = excluded.inherit_enabled, inherit_at = excluded.inherit_at,
          ${AUTOCOMPACT_SETTING_KEYS.map((k) => `${k} = excluded.${k}`).join(', ')}`)
        .run(orgId, slotName, on ? 1 : 0, at, by || null, now(), inheritOn ? 1 : null, inheritAt ? 1 : null, ...vals);
      const row = db().prepare('SELECT * FROM dev_slot_autocompact WHERE org_id = ? AND slot_name = ?').get(orgId, slotName);
      const out = { slot: slotName, on: row.enabled === 1, at: row.at_tokens, inherit_on: row.inherit_enabled === 1, inherit_at: row.inherit_at === 1 };
      for (const k of AUTOCOMPACT_SETTING_KEYS) out[k] = settingFromRow(row, k);
      return out;
    },
  };
}

function createSlotControlHandlers({ devSlots, store, resolveOrgId, getSetting, isHumanAdmin, audit }) {
  function findSlot(req) {
    const orgId = resolveOrgId(req);
    if (orgId) return devSlots.getSlot({ orgId, name: req.params.name });
    if (req.service) {
      const matches = devSlots.findSlotsByName({ name: req.params.name });
      return matches.length === 1 ? matches[0] : null;
    }
    return null;
  }

  const request = (req, res) => {
    try {
      const actor = deriveActorType(req);
      const body = req.body || {};
      let via;
      let by;
      let discordId = null;
      if (actor === 'human') {
        if (!isHumanAdmin(req)) return res.status(403).json({ error: 'slot control requires an org owner or admin' });
        via = 'cli';
        by = (req.user && (req.user.userId || req.user.id || req.user.email)) || 'human';
      } else if (actor === 'service' || relayTokenId(req)) {
        discordId = body.discord_user_id ? String(body.discord_user_id) : null;
        if (!discordId) return res.status(403).json({ error: 'slot control by a service caller needs discord_user_id' });
        via = 'discord';
        by = `discord:${discordId}`;
      } else {
        return res.status(403).json({ error: 'agents may not control a session' });
      }
      const relayId = actor === 'service' ? null : relayTokenId(req);
      if (!CONTROL_COMMANDS.includes(body.command)) {
        return res.status(400).json({ error: 'unknown command', allowed: CONTROL_COMMANDS });
      }
      // FORCE-WAKE: `force` is a wake option only. Every human wake already sets a draft aside and puts it back
      // unsent (the keeper keys that on requested_via, which only the human/allowlist gates above can set), so
      // force is accepted as a no-op; agents never reach this line.
      if (body.force !== undefined && body.command !== 'wake') {
        return res.status(400).json({ error: 'force applies to wake only' });
      }
      const slot = findSlot(req);
      if (!slot) return res.status(404).json({ error: 'unknown slot' });
      if (relayId && !parseIdList(getSetting(slot.org_id, RELAY_SETTING_KEY)).includes(relayId)) {
        return res.status(403).json({ error: 'agents may not control a session' });
      }
      if (via === 'discord') {
        const allowed = parseIdList(getSetting(slot.org_id, SETTING_KEY));
        if (!allowed.includes(discordId)) return res.status(403).json({ error: 'discord user not authorised for slot control' });
      }
      if (slot.state !== 'held') return res.status(409).json({ error: 'slot is not held, nothing to control' });
      const controlId = store.create({
        orgId: slot.org_id, slotId: slot.id, slotName: slot.name, command: body.command, requestedBy: by, requestedVia: via,
      });
      audit({
        type: 'intent', from: by.startsWith('discord:') ? `service.${by}` : `human.${by}`, to: 'audit.system', intent: 'quox.slot.control',
        corr: slot.id,
        payload: { org_id: slot.org_id, name: slot.name, command: body.command, requested_via: via, control_id: controlId, ...(relayId ? { relay_token_id: relayId } : {}) },
      });
      return res.status(201).json({ control_id: controlId });
    } catch (err) {
      console.error('[DevSlots] control failed:', err.message);
      return res.status(500).json({ error: 'control failed' });
    }
  };

  // Requester read of one control's state/result. Same authority as `request`.
  const get = (req, res) => {
    try {
      const actor = deriveActorType(req);
      const q = req.query || {};
      if (actor === 'human') {
        if (!isHumanAdmin(req)) return res.status(403).json({ error: 'slot control requires an org owner or admin' });
      } else if (actor === 'service' || relayTokenId(req)) {
        if (!q.discord_user_id) return res.status(403).json({ error: 'slot control by a service caller needs discord_user_id' });
      } else {
        return res.status(403).json({ error: 'agents may not control a session' });
      }
      const slot = findSlot(req);
      if (!slot) return res.status(404).json({ error: 'unknown slot' });
      const relayId = actor === 'service' ? null : relayTokenId(req);
      if (relayId && !parseIdList(getSetting(slot.org_id, RELAY_SETTING_KEY)).includes(relayId)) {
        return res.status(403).json({ error: 'agents may not control a session' });
      }
      if (actor !== 'human') {
        const allowed = parseIdList(getSetting(slot.org_id, SETTING_KEY));
        if (!allowed.includes(String(q.discord_user_id))) return res.status(403).json({ error: 'discord user not authorised for slot control' });
      }
      const row = store.get({ orgId: slot.org_id, slotId: slot.id, id: req.params.id });
      if (!row) return res.status(404).json({ error: 'unknown control' });
      return res.json(row);
    } catch (err) {
      console.error('[DevSlots] control get failed:', err.message);
      return res.status(500).json({ error: 'control get failed' });
    }
  };

  function voiceSlot(req, res) {
    const orgId = resolveOrgId(req);
    if (!orgId) { res.status(400).json({ error: 'org could not be resolved' }); return null; }
    const slot = devSlots.getSlot({ orgId, name: req.params.name });
    if (!slot) { res.status(404).json({ error: 'unknown slot' }); return null; }
    const session = (req.query && req.query.holder_session) || (req.body && req.body.holder_session) || null;
    if (!isSlotVoice(slot, callerFromReq(req, { session }))) {
      res.status(403).json({ error: 'not slot voice' });
      return null;
    }
    return { orgId, slot, session };
  }

  const pending = (req, res) => {
    try {
      const v = voiceSlot(req, res);
      if (!v) return undefined;
      // SLOT-AUTOCOMPACT: the keeper already polls here every 20s, so its policy rides along (older keepers ignore it).
      return res.json({
        pending: store.listPending({ orgId: v.orgId, slotId: v.slot.id }),
        autocompact: store.effectiveAutocompact({ orgId: v.orgId, slotName: v.slot.name }),
        // DEVSUITE-SLOTS-22: every setting with its source (slot / org / default); older keepers ignore it.
        autocompact_rule: store.effectiveAutocompactRule({ orgId: v.orgId, slotName: v.slot.name }),
      });
    } catch (err) {
      console.error('[DevSlots] control pending failed:', err.message);
      return res.status(500).json({ error: 'control pending failed' });
    }
  };

  const ack = (req, res) => {
    try {
      const status = req.body && req.body.status;
      if (status !== 'done' && status !== 'failed') return res.status(400).json({ error: 'status must be done or failed' });
      const v = voiceSlot(req, res);
      if (!v) return undefined;
      const r = store.ack({ orgId: v.orgId, slotId: v.slot.id, id: req.params.id, status, result: req.body.result });
      if (!r.ok && r.code === 'not_found') return res.status(404).json({ error: 'unknown control' });
      if (!r.ok) return res.status(409).json({ error: 'already acked', status: r.status });
      audit({
        type: 'event', from: `session.${v.session || 'unknown'}`, to: 'audit.system', intent: 'quox.slot.control_ack',
        corr: v.slot.id,
        payload: { org_id: v.orgId, name: v.slot.name, control_id: req.params.id, status },
      });
      return res.json({ acked: true, status });
    } catch (err) {
      console.error('[DevSlots] control ack failed:', err.message);
      return res.status(500).json({ error: 'control ack failed' });
    }
  };

  // SLOT-AUTOCOMPACT: write the policy. A HUMAN org owner/admin only: agents, service keys and the Discord
  // relay are refused (an agent must never decide when a session is compacted).
  const autocompactSet = (req, res) => {
    try {
      const actor = deriveActorType(req);
      if (actor !== 'human') return res.status(403).json({ error: 'agents may not set slot autocompact; an org owner or admin sets it' });
      if (!isHumanAdmin(req)) return res.status(403).json({ error: 'slot autocompact requires an org owner or admin' });
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(400).json({ error: 'org could not be resolved' });
      const body = req.body || {};
      // DEVSUITE-SLOTS-22: a settings write (`set`) names one or more settings and may leave on/off alone.
      const settingsGiven = AUTOCOMPACT_SETTING_KEYS.some((k) => body[k] !== undefined);
      const atGiven = body.at !== undefined && body.at !== null;
      const settingsWrite = settingsGiven || (body.on === undefined && atGiven);
      if (!(settingsWrite && body.on === undefined) && typeof body.on !== 'boolean') {
        return res.status(400).json({ error: 'on must be true or false (or name a setting to change)' });
      }
      const all = body.all === true;
      const slotName = typeof body.slot === 'string' && body.slot.trim() ? body.slot.trim() : null;
      if (all === !!slotName) return res.status(400).json({ error: 'name one slot, or all: true (not both)' });
      let at = AUTOCOMPACT_DEFAULT_AT;
      if (body.at !== undefined && body.at !== null) {
        at = body.at;
        if (!Number.isInteger(at) || at < AUTOCOMPACT_MIN_AT || at > AUTOCOMPACT_MAX_AT) {
          return res.status(400).json({
            error: `at must be a whole number of tokens from ${AUTOCOMPACT_MIN_AT} to ${AUTOCOMPACT_MAX_AT} (a freshly compacted session already carries ~105-118k)`,
          });
        }
      }
      let settings = null;
      if (settingsWrite) {
        const parsed = parseAutocompactSettings(body);
        if (parsed.error) return res.status(400).json({ error: parsed.error });
        settings = parsed.values;
      }
      if (slotName && !devSlots.getSlot({ orgId, name: slotName })) return res.status(404).json({ error: 'unknown slot' });
      const by = (req.user && (req.user.userId || req.user.id || req.user.email)) || 'human';
      if (settingsWrite) return settingsSet({ res, orgId, target: all ? AUTOCOMPACT_ALL : slotName, body, atGiven, settings, by });
      const rule = store.setAutocompact({ orgId, slotName: all ? AUTOCOMPACT_ALL : slotName, on: body.on, at, by });
      audit({
        type: 'intent', from: `human.${by}`, to: 'audit.system', intent: 'quox.slot.autocompact',
        corr: all ? `${orgId}:*` : slotName,
        payload: { org_id: orgId, slot: rule.slot, on: rule.on, at: rule.at },
      });
      return res.json({ rule });
    } catch (err) {
      console.error('[DevSlots] autocompact set failed:', err.message);
      return res.status(500).json({ error: 'autocompact set failed' });
    }
  };

  // DEVSUITE-SLOTS-22: write settings on one row. on/at not named keep the row's values, or (no row yet) the
  // values the slot inherits now, so `set --warn 150k` on a slot never flips it on or off. Cross-field checks
  // run on the rule the slot would resolve to; nothing is stored or witnessed when they fail.
  const settingsSet = ({ res, orgId, target, body, atGiven, settings, by }) => {
    const { own, all } = store.autocompactRows({ orgId, slotName: target });
    const row = target === AUTOCOMPACT_ALL ? all : own;
    const inherited = resolveAutocompact(target === AUTOCOMPACT_ALL ? null : own, all);
    // A field this write names is set on the row; a field it does not name keeps the row's own state, and on a
    // new row is marked inherited (the stored value is only a placeholder; it resolves from the org row).
    const inheritOn = typeof body.on === 'boolean' ? false : row ? !setsOn(row) : true;
    const inheritAt = atGiven ? false : row ? !setsAt(row) : true;
    const on = typeof body.on === 'boolean' ? body.on : row && !inheritOn ? row.enabled === 1 : inherited.on;
    const at = atGiven ? body.at : row && !inheritAt ? row.at_tokens : inherited.at;
    const candidate = {
      ...(row || {}), slot_name: target, enabled: on ? 1 : 0, at_tokens: at,
      inherit_enabled: inheritOn ? 1 : null, inherit_at: inheritAt ? 1 : null,
    };
    for (const [k, v] of Object.entries(settings)) {
      candidate[k] = k === 'resume' ? (v ? 1 : 0) : k === 'force_at' && v === 'off' ? 0 : v;
    }
    const resolved = target === AUTOCOMPACT_ALL ? resolveAutocompact(null, candidate) : resolveAutocompact(candidate, all);
    const bad = crossCheckAutocompact(resolved);
    if (bad) return res.status(400).json({ error: bad });
    const rule = store.upsertAutocompactSettings({ orgId, slotName: target, on, at, inheritOn, inheritAt, settings, by });
    audit({
      type: 'intent', from: `human.${by}`, to: 'audit.system', intent: 'quox.slot.autocompact',
      corr: target === AUTOCOMPACT_ALL ? `${orgId}:*` : target,
      payload: { org_id: orgId, slot: rule.slot, on: rule.on, at: rule.at, ...settings },
    });
    return res.json({ rule, effective: resolved });
  };

  // Read the org's policy. Not secret: any caller in the org may read it (agents included); only writes are gated.
  const autocompactStatus = (req, res) => {
    try {
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(400).json({ error: 'org could not be resolved' });
      return res.json({
        default_at: AUTOCOMPACT_DEFAULT_AT, min_at: AUTOCOMPACT_MIN_AT, max_at: AUTOCOMPACT_MAX_AT,
        rules: store.listAutocompact({ orgId }),
        // DEVSUITE-SLOTS-22: the defaults and every slot's resolved rule, each setting with its source.
        defaults: AUTOCOMPACT_DEFAULTS,
        effective: [AUTOCOMPACT_ALL, ...devSlots.listSlots({ orgId }).map((x) => x.name)]
          .map((slot) => ({ slot, ...store.effectiveAutocompactRule({ orgId, slotName: slot }) })),
      });
    } catch (err) {
      console.error('[DevSlots] autocompact status failed:', err.message);
      return res.status(500).json({ error: 'autocompact status failed' });
    }
  };

  return { request, pending, ack, get, autocompactSet, autocompactStatus };
}

module.exports = {
  CONTROL_COMMANDS, SETTING_KEY, parseIdList, createSlotControlStore, createSlotControlHandlers,
  AUTOCOMPACT_DEFAULT_AT, AUTOCOMPACT_MIN_AT, AUTOCOMPACT_MAX_AT, AUTOCOMPACT_DEFAULTS,
};
