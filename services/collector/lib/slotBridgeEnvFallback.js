/**
 * VULCAN FND_01M77DDA34FV49D25YCQRSQHM3 (QUOXIDENTITY AS-4 review): the bridge
 * rooms a slot `say` (live fan-out and DND hold) renders to.
 *
 * The org's own dev_slot_bridges row always wins. The env rooms
 * (QUOX_SLOT_BRIDGE_ROOM / QUOX_SLOT_DISCORD_ROOM) are instance-wide: they are
 * the instance operator's Telegram and Discord. Before this, any org without a
 * row fell back to them, so a non-operator org's say landed in the operator's
 * phone. Now the env fallback is used only when instanceOperatorVerdict says
 * the ORG is the operator (asked about the org only, never a user, the same
 * posture as proxmoxEnvFallbackAllowed); anything else, including an error or
 * an unconfirmable verdict, means no bridge (fail closed).
 *
 * Returns { telegram, bridgeDiscord, envDiscord }; the caller passes the two
 * Discord values to devSlotDiscordEnabled.slotDiscordRoom, which still owns the
 * per-slot webhook and the Discord-off rule.
 */
'use strict';

async function resolveSlotBridgeRooms({ orgId, bridgeCfg, env = process.env, operatorVerdict } = {}) {
  const cfg = bridgeCfg || {};
  const envTelegram = (env && env.QUOX_SLOT_BRIDGE_ROOM) || null;
  const envDiscordRoom = (env && env.QUOX_SLOT_DISCORD_ROOM) || null;
  const needsTelegram = !cfg.telegram && !!envTelegram;
  const needsDiscord = !cfg.discord && !!envDiscordRoom;

  let operator = false;
  if (needsTelegram || needsDiscord) {
    const verdictFn = operatorVerdict || require('./operatorOnlyTools.js').instanceOperatorVerdict;
    try {
      operator = ((await verdictFn({ orgId })) || {}).verdict === 'operator';
    } catch {
      operator = false;
    }
  }

  return {
    telegram: cfg.telegram || (operator ? envTelegram : null) || null,
    bridgeDiscord: cfg.discord || null,
    envDiscord: operator ? envDiscordRoom : null,
  };
}

module.exports = { resolveSlotBridgeRooms };
