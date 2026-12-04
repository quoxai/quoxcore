-- 056-build-receipts-log-tail.sql — collector AEE database (aee.db)
--
-- BOB-DEVSUITE P1: each build receipt may now carry a bounded, scrubbed tail
-- of THAT build's output (last ~4000 chars), so the BOB agent's bob_log_tail
-- tool can show a real log through the governed path instead of only the
-- short `message`. Additive and nullable: older receipts keep NULL and the
-- tool says plainly that no log was captured for them. org scoping is the
-- row's existing org_id; nothing extra to scope.

ALTER TABLE build_receipts ADD COLUMN log_tail TEXT;
