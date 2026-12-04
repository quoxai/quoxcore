'use strict';
/**
 * QLLAMA P3: one local chat turn through executeOpenAICompatibleToolLoop -> one inference_calls row.
 *
 * startLocalTurn(opts) is called only when the caller passed opts.inferenceRecord
 * ({ provider, hostId?, hostOrigin?, envelopeId?, workflowId? }); cloud turns never get here.
 * It returns the loop opts with two passive taps (a per-round usage/timings reader and a first
 * text delta clock) and finish(err), which hands the row to recordInferenceCall: synchronous,
 * fire-and-forget, never throws, never awaited.
 *
 * Tokens are the provider's own numbers summed across rounds (usage.prompt_tokens,
 * completion_tokens, prompt_tokens_details.cached_tokens). Speeds are recorded only when the
 * server reports them (llama.cpp `timings`, LM Studio `stats`); Ollama's /v1 endpoint reports
 * none, so they stay null rather than being estimated.
 */

const { recordInferenceCall } = require('./inferenceCalls.js');

const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

function classifyError(err) {
  const e = err || {};
  const name = String(e.name || '');
  const code = e.code ? String(e.code) : '';
  const msg = String(e.message || '');
  let outcome = 'error';
  // QLLAMA P7: refused by admission control (lib/qllama/admission.js) before any model call was sent.
  if (code === 'queue_timeout') return { outcome: 'queue_timeout', errorCode: 'queue_timeout' };
  if (code === 'queue_full') return { outcome: 'error', errorCode: 'queue_full' };
  if (name === 'TimeoutError' || /TIMEDOUT|TIMEOUT/i.test(code) || /timed?\s?out|timeout/i.test(msg)) outcome = 'timeout';
  else if (e.status === 401 || e.status === 403 || code === 'blocked_egress') outcome = 'refused';
  const errorCode = code || (e.status ? `http_${e.status}` : (name && name !== 'Error' ? name : 'error'));
  return { outcome, errorCode };
}

function startLocalTurn(opts) {
  const start = Date.now();
  const rec = opts.inferenceRecord || {};
  const acc = { prompt: null, output: null, cached: null, prefill: [], decode: [], reportedTtftMs: null };
  let firstDeltaAt = null;

  const add = (k, v) => { const n = num(v); if (n != null) acc[k] = (acc[k] || 0) + n; };
  const onRound = (data) => {
    try {
      const u = data && data.usage;
      if (u && typeof u === 'object') {
        add('prompt', u.prompt_tokens);
        add('output', u.completion_tokens);
        add('cached', u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens);
      }
      const t = data && data.timings; // llama.cpp server
      if (t && typeof t === 'object') {
        if (num(t.prompt_per_second) != null) acc.prefill.push(num(t.prompt_per_second));
        if (num(t.predicted_per_second) != null) acc.decode.push(num(t.predicted_per_second));
      }
      const s = data && data.stats; // LM Studio
      if (s && typeof s === 'object') {
        if (num(s.tokens_per_second) != null) acc.decode.push(num(s.tokens_per_second));
        if (acc.reportedTtftMs == null && num(s.time_to_first_token) != null) acc.reportedTtftMs = num(s.time_to_first_token) * 1000;
      }
    } catch { /* a tap must never break the governed loop */ }
  };

  const next = { ...opts, _qllamaRound: onRound };
  if (typeof opts.onTextDelta === 'function') {
    const inner = opts.onTextDelta;
    next.onTextDelta = (d) => {
      if (firstDeltaAt === null) firstDeltaAt = Date.now();
      return inner(d);
    };
  }

  /** extra: { queueWaitMs } from admission control (QLLAMA P7), when the turn was admission-controlled. */
  function finish(err, extra) {
    try {
      const end = Date.now();
      const cls = err ? classifyError(err) : { outcome: 'ok', errorCode: null };
      recordInferenceCall({
        orgId: opts.orgId || null,
        userId: opts.userId || null,
        agentId: opts.selected_agent || null,
        sessionId: opts.session_id || opts.effectiveSessionId || null,
        workflowId: rec.workflowId || null,
        envelopeId: rec.envelopeId || null,
        kind: 'chat',
        provider: rec.provider,
        hostId: rec.hostId || null,
        hostOrigin: rec.hostOrigin || opts.apiUrl || null,
        model: opts.model || null,
        promptTokens: acc.prompt,
        cachedTokens: acc.cached,
        outputTokens: acc.output,
        ttftMs: firstDeltaAt !== null ? firstDeltaAt - start : acc.reportedTtftMs,
        prefillTps: mean(acc.prefill),
        decodeTps: mean(acc.decode),
        latencyMs: end - start,
        queueWaitMs: extra && num(extra.queueWaitMs) != null ? num(extra.queueWaitMs) : null,
        outcome: cls.outcome,
        errorCode: cls.errorCode,
      });
    } catch { /* the recorder must never reach the inference path */ }
  }

  return { opts: next, finish };
}

module.exports = { startLocalTurn, classifyError };
