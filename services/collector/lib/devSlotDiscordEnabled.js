/**
 * QUOXIDENTITY AS-4 (owner 2026-11-12): Discord is OFF by default for NEW
 * slots; existing slots keep their channels (migrations/aee/064 backfills
 * them to on).
 *
 * Before this, every slot create provisioned a Discord channel and every
 * checkout healed a missing one, with no switch, so giving every agent an
 * address would have meant one Discord channel per agent. This module is the
 * one place the per-slot `discord_enabled` flag is read:
 *   - runCreateDiscordEffect: the create-time provision (server.js createSlotWithEffects);
 *   - runCheckoutSideEffects (lib/devSlotCheckoutEffects.js) asks isSlotDiscordEnabled
 *     before its heal, so a checkout never re-creates a channel for a slot with Discord off;
 *   - slotDiscordRoom: the say fan-out (live and the DND hold);
 *   - createSlotDiscordToggleHandler: POST /api/v1/slots/:name/discord, the
 *     human-admin switch behind `quox slot discord <slot> on|off`.
 * Turning it on provisions or heals the channel; turning it off stops the
 * bridge and deletes nothing (the channel and its history stay).
 */
'use strict';

const { redactSlotSecrets } = require('./devSlotPublic.js');

/** A record from before the column carries no flag: it predates 064 and reads as on, like the backfill. */
function isSlotDiscordEnabled(slot) {
  if (!slot) return false;
  return slot.discord_enabled !== false && slot.discord_enabled !== 0;
}

/**
 * The Discord room a slot line fans out to, or null when the slot's Discord is
 * off. Off means off: no per-slot webhook AND no org-bridge or env fallback.
 */
function slotDiscordRoom({ slot, bridgeDiscord, envDiscord } = {}) {
  if (!isSlotDiscordEnabled(slot)) return null;
  return slot.discord_webhook_url || bridgeDiscord || envDiscord || null;
}

/** Create-time channel provision; fire-and-forget, fail-soft (same contract as before). */
function runCreateDiscordEffect({ result, orgId, name, devSlots, devSlotDiscord }) {
  if (!result || !result.ok || !isSlotDiscordEnabled(result.slot)) return null;
  return devSlotDiscord.provisionSlotDiscordChannel({ slotName: name })
    .then((ch) => {
      if (!ch) return null;
      devSlots.setSlotDiscord({ orgId, name, channelId: ch.channelId, webhookUrl: ch.webhookUrl });
      // #574: announce the write-back (was silent on success).
      console.log(`[DevSlotDiscord] slot ${name} channel provisioned and written back: ${ch.channelId}`);
      return devSlotDiscord.updateSlotDiscordStatus({ channelId: ch.channelId, slotName: name, state: 'free' });
    })
    .catch((err) => console.warn(`[DevSlots] discord provision for ${name} failed (non-fatal): ${err.message}`));
}

/**
 * POST /api/v1/slots/:name/discord  body { enabled: true|false }
 * Human org admin only (choosing where an address speaks is curating the pool,
 * same posture as slot create/retire and bridge set). Witnessed as quox.slot.discord.
 */
function createSlotDiscordToggleHandler({ devSlots, devSlotDiscord, audit, resolveOrgId, requireHumanAdmin }) {
  const emit = typeof audit === 'function' ? audit : () => {};
  return async function slotDiscordToggle(req, res) {
    if (!requireHumanAdmin(req, res, 'Turning a slot\'s Discord on or off requires a human org admin')) return undefined;
    const orgId = resolveOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'org could not be resolved' });
    const enabled = req.body ? req.body.enabled : undefined;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
    const name = req.params.name;
    const slot = devSlots.getSlot({ orgId, name });
    if (!slot) return res.status(404).json({ error: 'unknown slot' });

    const previous = isSlotDiscordEnabled(slot);
    const set = devSlots.setSlotDiscordEnabled({ orgId, name, enabled });
    if (!set.ok) return res.status(404).json({ error: 'unknown slot' });

    let channel;
    if (enabled) {
      if (slot.discord_channel_id) {
        channel = { channel_id: slot.discord_channel_id, provisioned: false };
      } else {
        let ch = null;
        let error = null;
        try { ch = await devSlotDiscord.provisionSlotDiscordChannel({ slotName: name }); } catch (err) { error = err.message; }
        if (ch && ch.channelId) {
          devSlots.setSlotDiscord({ orgId, name, channelId: ch.channelId, webhookUrl: ch.webhookUrl });
          channel = { channel_id: ch.channelId, provisioned: true };
        } else {
          channel = {
            channel_id: null, provisioned: false,
            error: error || 'Discord channel could not be provisioned (Discord daemon not configured or unreachable); a later checkout heals it',
          };
        }
      }
      if (channel.channel_id) {
        Promise.resolve()
          .then(() => devSlotDiscord.updateSlotDiscordStatus({
            channelId: channel.channel_id, slotName: name, state: slot.state,
            holderSession: slot.holder_session || null, hostId: slot.host_id || null,
          }))
          .catch((err) => console.warn(`[DevSlots] discord status for ${name} failed (non-fatal): ${err.message}`));
      }
    } else {
      channel = { channel_id: slot.discord_channel_id || null, kept: !!slot.discord_channel_id };
    }

    try {
      emit({
        type: 'event',
        from: req.user ? `human.${req.user.id || req.user.sub || 'unknown'}` : 'system.tasks',
        to: 'audit.system',
        intent: 'quox.slot.discord',
        corr: slot.id,
        org_id: orgId,
        payload: { org_id: orgId, name, enabled, previous, channel_id: channel.channel_id, provisioned: channel.provisioned === true },
      });
    } catch (err) {
      console.warn('[DevSlots] discord toggle audit emit failed (non-fatal):', err.message);
    }

    const fresh = devSlots.getSlot({ orgId, name }) || set.slot;
    // The webhook URL embeds its token: never in a response (quox#665), even before slotResponseGuard.
    return res.json(redactSlotSecrets({ slot: fresh, discord: { enabled, previous, channel } }));
  };
}

module.exports = { isSlotDiscordEnabled, slotDiscordRoom, runCreateDiscordEffect, createSlotDiscordToggleHandler };
