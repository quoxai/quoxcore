-- QLLAMA P3: a durable, org-scoped record of every Quox-originated LOCAL inference call
-- (Ollama, LM Studio, vLLM, registered local sources). Written fire-and-forget by
-- lib/qllama/inferenceCalls.js; never cloud calls. host_origin is scheme://host:port only,
-- never a token or a path. Rows older than the org's QLLAMA_INFERENCE_RETENTION_DAYS are pruned.
CREATE TABLE IF NOT EXISTS inference_calls (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL,
  user_id        TEXT,
  agent_id       TEXT,
  session_id     TEXT,
  workflow_id    TEXT,
  envelope_id    TEXT,
  kind           TEXT NOT NULL CHECK (kind IN ('chat', 'embed')),
  provider       TEXT NOT NULL,
  host_id        TEXT,
  host_origin    TEXT,
  model          TEXT,
  prompt_tokens  INTEGER,
  cached_tokens  INTEGER,
  output_tokens  INTEGER,
  ttft_ms        INTEGER,
  prefill_tps    REAL,
  decode_tps     REAL,
  latency_ms     INTEGER,
  queue_wait_ms  INTEGER,
  outcome        TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'timeout', 'queue_timeout')),
  error_code     TEXT,
  ts             INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inference_calls_org_ts ON inference_calls(org_id, ts);
CREATE INDEX IF NOT EXISTS idx_inference_calls_org_agent_ts ON inference_calls(org_id, agent_id, ts);
CREATE INDEX IF NOT EXISTS idx_inference_calls_org_model_ts ON inference_calls(org_id, model, ts);
