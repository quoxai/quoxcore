'use strict';
/**
 * QLLAMA P8: the org-scoped store of finished benches (table llama_benches on aee.db, schema owned by
 * migrations/aee/083-qllama-benches.sql). Written once per approved bench by lib/qllamaLifecycleTools.js llama_bench;
 * read by GET /api/v1/llama/benches and /benches/:id (lib/qllama/routes.js).
 *
 * Every query filters by org_id first; a missing org throws rather than reading unscoped. The host's address is not a
 * column, so it can never be returned.
 */

const crypto = require('node:crypto');

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

const parse = (s) => { if (s === null || s === undefined) return null; try { return JSON.parse(s); } catch { return null; } };
const iso = (ms) => (Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null);

function toApi(r) {
  if (!r) return null;
  return {
    id: r.id,
    org_id: r.org_id,
    host_id: r.host_id,
    host_label: r.host_label || null,
    model: r.model,
    model_digest: r.model_digest || null,
    workload: r.workload,
    reps: parse(r.reps_json) || [],
    summary: parse(r.summary_json) || {},
    telemetry_start: parse(r.telemetry_start_json),
    telemetry_end: parse(r.telemetry_end_json),
    started_at: iso(r.started_at),
    finished_at: iso(r.finished_at),
    approved_by: r.approved_by || null,
    approval_id: r.approval_id || null,
  };
}

function requireOrg(orgId) {
  if (!orgId || typeof orgId !== 'string') throw new Error('llama_benches: an org id is required');
}

function createBenchStore({ db, now = Date.now } = {}) {
  if (!db) throw new TypeError('createBenchStore needs a db');
  const ins = db.prepare(`INSERT INTO llama_benches (id, org_id, host_id, host_label, model, model_digest, workload, reps_json, summary_json,
    telemetry_start_json, telemetry_end_json, started_at, finished_at, approved_by, approval_id)
    VALUES (@id, @org_id, @host_id, @host_label, @model, @model_digest, @workload, @reps_json, @summary_json, @telemetry_start_json,
    @telemetry_end_json, @started_at, @finished_at, @approved_by, @approval_id)`);

  /** -> the stored bench (API shape). */
  function insert(b) {
    requireOrg(b && b.org_id);
    const id = `bench_${now().toString(36)}${crypto.randomBytes(6).toString('hex')}`;
    const row = {
      id,
      org_id: b.org_id,
      host_id: String(b.host_id),
      host_label: b.host_label ? String(b.host_label).slice(0, 200) : null,
      model: String(b.model),
      model_digest: b.model_digest || null,
      workload: b.workload,
      reps_json: JSON.stringify(Array.isArray(b.reps) ? b.reps : []),
      summary_json: JSON.stringify(b.summary || {}),
      telemetry_start_json: b.telemetry_start ? JSON.stringify(b.telemetry_start) : null,
      telemetry_end_json: b.telemetry_end ? JSON.stringify(b.telemetry_end) : null,
      started_at: Number(b.started_at),
      finished_at: Number(b.finished_at),
      approved_by: b.approved_by || null,
      approval_id: b.approval_id || null,
    };
    ins.run(row);
    return toApi(row);
  }

  /** -> newest first. filters: { hostId, model, limit } */
  function list(orgId, { hostId, model, limit } = {}) {
    requireOrg(orgId);
    const where = ['org_id = @org_id'];
    const params = { org_id: orgId };
    if (hostId) { where.push('host_id = @host_id'); params.host_id = String(hostId); }
    if (model) { where.push('model = @model'); params.model = String(model); }
    const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Math.floor(Number(limit)), MAX_LIMIT) : DEFAULT_LIMIT;
    return db.prepare(`SELECT * FROM llama_benches WHERE ${where.join(' AND ')} ORDER BY started_at DESC, id DESC LIMIT ${lim}`).all(params).map(toApi);
  }

  /** -> the bench in THIS org, or null (another org's id is not found). */
  function get(orgId, id) {
    requireOrg(orgId);
    if (!id || typeof id !== 'string') return null;
    return toApi(db.prepare('SELECT * FROM llama_benches WHERE org_id = ? AND id = ?').get(orgId, id)) || null;
  }

  return { insert, list, get };
}

module.exports = { createBenchStore, DEFAULT_LIMIT, MAX_LIMIT };
