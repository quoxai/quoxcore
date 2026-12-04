-- QLLAMA P8: the bench lab.
--
-- 1. llama_benches: one row per finished `quox llama bench` (lib/qllama/benchStore.js), org scoped. A bench runs a
--    FIXED workload (lib/qllama/bench.js) on one of the org's Ollama hosts after a person approved its card; the row is
--    the receipt: every rep, the summary (medians), the pushed telemetry summary at start and end (null when the host
--    does not push), who approved it and the approval id. host_label is the host's display name; the host's address
--    (host_origin) is never stored here.
-- 2. inference_calls: each bench rep is also written to the flight recorder with kind bench_generate or bench_embed.
--    SQLite cannot widen a CHECK in place, so the table is rebuilt with the same columns and indexes and every row kept.
CREATE TABLE IF NOT EXISTS llama_benches (
  id                   TEXT PRIMARY KEY,
  org_id               TEXT NOT NULL,
  host_id              TEXT NOT NULL,
  host_label           TEXT,
  model                TEXT NOT NULL,
  model_digest         TEXT,
  workload             TEXT NOT NULL CHECK (workload IN ('generate', 'embed')),
  reps_json            TEXT NOT NULL,
  summary_json         TEXT NOT NULL,
  telemetry_start_json TEXT,
  telemetry_end_json   TEXT,
  started_at           INTEGER NOT NULL,
  finished_at          INTEGER NOT NULL,
  approved_by          TEXT,
  approval_id          TEXT
);
CREATE INDEX IF NOT EXISTS idx_llama_benches_org_started ON llama_benches(org_id, started_at);
CREATE INDEX IF NOT EXISTS idx_llama_benches_org_host_model ON llama_benches(org_id, host_id, model);

CREATE TABLE inference_calls_p8 (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL,
  user_id        TEXT,
  agent_id       TEXT,
  session_id     TEXT,
  workflow_id    TEXT,
  envelope_id    TEXT,
  kind           TEXT NOT NULL CHECK (kind IN ('chat', 'embed', 'bench_generate', 'bench_embed')),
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
INSERT INTO inference_calls_p8 (id, org_id, user_id, agent_id, session_id, workflow_id, envelope_id, kind, provider, host_id,
  host_origin, model, prompt_tokens, cached_tokens, output_tokens, ttft_ms, prefill_tps, decode_tps, latency_ms, queue_wait_ms,
  outcome, error_code, ts)
  SELECT id, org_id, user_id, agent_id, session_id, workflow_id, envelope_id, kind, provider, host_id,
  host_origin, model, prompt_tokens, cached_tokens, output_tokens, ttft_ms, prefill_tps, decode_tps, latency_ms, queue_wait_ms,
  outcome, error_code, ts FROM inference_calls;
DROP TABLE inference_calls;
ALTER TABLE inference_calls_p8 RENAME TO inference_calls;
CREATE INDEX IF NOT EXISTS idx_inference_calls_org_ts ON inference_calls(org_id, ts);
CREATE INDEX IF NOT EXISTS idx_inference_calls_org_agent_ts ON inference_calls(org_id, agent_id, ts);
CREATE INDEX IF NOT EXISTS idx_inference_calls_org_model_ts ON inference_calls(org_id, model, ts);
