-- 046-checkpoint-spawn-host.sql — VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4
--
-- Auth mints a QLoop spawn's Bastion grant against the approved before_start
-- checkpoint card ONLY on the host that card names (payload.host_id). The host
-- is picked when the card is raised and recorded here, so the spawn runs on
-- exactly the host the human approved instead of re-picking one afterwards.
ALTER TABLE checkpoints ADD COLUMN spawn_host_id TEXT;
