-- 035-vault-layers-ingested-at.sql (QORTEX-VNEXT P2 step 1).
--
-- vaults.layer: 'knowledge' (what people wrote, read and decided) or
-- 'systems' (machine output: RepoBrain code, git history, QuoxPlan). The
-- brain graph shows knowledge by default; search, context and agent tools
-- are never filtered by layer. layer_source records who chose it: 'auto'
-- (this rule) or 'admin' (an org admin moved the vault; never overridden).
--
-- The rule, mirrored in lib/vaultStore.js classifyVaultLayer (keep in step):
-- systems when the vault's app or source_type is repobrain|git|quoxplan, when
-- its name is one the feeds give those vaults ('Codebase (RepoBrain)',
-- 'QuoxPlan', 'Git History', 'Git History: <repo>'), or when any of its notes
-- came from those feeds (notes.source_type), which catches a renamed feed
-- vault. Everything else is knowledge.
ALTER TABLE vaults ADD COLUMN layer TEXT;
ALTER TABLE vaults ADD COLUMN layer_source TEXT;
UPDATE vaults SET
  layer = CASE WHEN
      lower(COALESCE(app, '')) IN ('repobrain', 'git', 'quoxplan')
      OR lower(COALESCE(source_type, '')) IN ('repobrain', 'git', 'quoxplan')
      OR name IN ('Codebase (RepoBrain)', 'QuoxPlan', 'Git History')
      OR substr(name, 1, 12) = 'Git History:'
      OR EXISTS (SELECT 1 FROM notes n WHERE n.vault_id = vaults.id AND n.source_type IN ('repobrain', 'git', 'quoxplan'))
    THEN 'systems' ELSE 'knowledge' END,
  layer_source = 'auto'
WHERE layer IS NULL;
CREATE INDEX IF NOT EXISTS idx_vaults_layer ON vaults(layer);

-- notes.ingested_at: when the note first arrived. Set on insert, never
-- changed by an update. Existing rows take created_at, which upsertNote has
-- only ever written on first insert, so the backfill is exact.
ALTER TABLE notes ADD COLUMN ingested_at TEXT;
UPDATE notes SET ingested_at = created_at WHERE ingested_at IS NULL;
