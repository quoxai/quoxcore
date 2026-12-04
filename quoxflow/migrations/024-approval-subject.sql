-- Migration 024: approval subject (QUOXPROPOSALS-P1, single decision writer).
--
-- An approval whose subject is a proposal revision is decided ONLY by the
-- collector's proposals decide() (quox-dashboard
-- services/collector/lib/proposals/decision.js). QuoxFlow refuses approve,
-- deny, multi-decide and resume for it and applies a decision only after
-- verifying a collector receipt (POST /api/internal/proposal-decisions).
--
-- Columns: the subject (one branch, proposal_revision) plus the collector
-- operation id and receipt id that decided it. Constraints: the subject is
-- either wholly absent or wholly present; decision ids only on a subject row;
-- one LIVE gate (pending, approved or denied) per org + proposal + revision +
-- round (unique partial index; a cancelled or expired gate does not burn the
-- round); an operation id decides at most one approval (unique).
--
-- Kept identical to APPROVAL_SUBJECT_DDL in src/approval/approval-store.ts
-- (PostgresApprovalStore.init() runs the same statements). Fresh-DB
-- self-sufficient: approvals is created by 002. Safe to re-run.

ALTER TABLE approvals ADD COLUMN IF NOT EXISTS subject_type VARCHAR(40);
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS subject_proposal_id VARCHAR(255);
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS subject_revision INTEGER;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS subject_round INTEGER;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS subject_action_hash CHAR(64);
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS decision_operation_id VARCHAR(64);
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS decision_receipt_id VARCHAR(255);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'approvals_subject_shape') THEN
    ALTER TABLE approvals ADD CONSTRAINT approvals_subject_shape CHECK (
      (subject_type IS NULL OR subject_type = 'proposal_revision')
      AND (
        (subject_type IS NULL AND subject_proposal_id IS NULL AND subject_revision IS NULL
          AND subject_round IS NULL AND subject_action_hash IS NULL
          AND decision_operation_id IS NULL AND decision_receipt_id IS NULL)
        OR
        (subject_type IS NOT NULL AND subject_proposal_id IS NOT NULL AND subject_revision >= 1
          AND subject_round >= 1 AND subject_action_hash ~ '^[0-9a-f]{64}$')
      )
    );
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_approvals_decision_operation_id ON approvals(decision_operation_id);
DROP INDEX IF EXISTS uq_approvals_subject_round;
CREATE UNIQUE INDEX IF NOT EXISTS uq_approvals_subject_live_round
  ON approvals(org_id, subject_proposal_id, subject_revision, subject_round)
  WHERE subject_type IS NOT NULL AND status IN ('pending', 'approved', 'denied');
