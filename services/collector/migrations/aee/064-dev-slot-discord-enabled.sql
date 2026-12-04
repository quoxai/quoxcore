-- QUOXIDENTITY AS-4 (owner 2026-11-12): Discord is OFF by default for NEW slots; existing slots keep their channels.
-- Before this, every slot create provisioned a Discord channel and every checkout healed a missing one, so backfilling
-- agent addresses would have meant one channel per agent. discord_enabled gates the create provision, the checkout heal,
-- the status card and the say fan-out (server.js createSlotWithEffects, lib/devSlotCheckoutEffects.js).
-- New rows take the column default (0). Every row that exists when this migration runs predates the flag and was
-- created with a channel, so it is backfilled to 1. Turning it off later stops the bridge but deletes nothing.
ALTER TABLE dev_slots ADD COLUMN discord_enabled INTEGER NOT NULL DEFAULT 0;
UPDATE dev_slots SET discord_enabled = 1;
