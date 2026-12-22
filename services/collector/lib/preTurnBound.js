'use strict';

/**
 * quox#2157: a stream turn stalled 330 s between the SSE `connected` frame and turn.started, and nothing said
 * which pre-turn step held it. boundPreTurn() bounds one pre-turn await that waits on an external dependency
 * (a note, an implant, a key read, the policy plan, a model alias) and DEGRADES on timeout: it returns the
 * fallback the caller already uses on error (or, with throwOnTimeout, takes the caller's existing error path),
 * logs one [PreTurn] line and records `<name>_timeout` in the turn's phases (so turn.timing.pre_phases names it).
 *
 * A rejection passes through unchanged, so the caller's error handling runs exactly as before.
 * Never used on a security gate: the AOCL runPre stays fail-closed and unbounded.
 */

const PRE_TURN_BOUNDS_MS = Object.freeze({
  self_knowledge: 6000, // [SELF-KNOWLEDGE] + [CURRENT FOCUS] build (mirror, org summary, focus)
  oob_approvals: 4000, // out-of-band approvals note (auth inbox read)
  finished_objectives: 4000, // finished-objectives note
  published_drafts: 4000, // published blog drafts note
  implants: 10000, // memory + brain implants together (one wall: they run concurrently)
  claude_keys: 8000, // vault resolve + legacy claude-keys fallback
  provider_keys: 8000, // vault resolve + legacy provider-keys fallback
  policy_plan: 6000, // collector policy plan (timeout takes the existing error path)
  ollama_prepare: 8000, // ollama connection prepare (timeout is an honest error frame)
  ollama_route: 8000, // QLLAMA router (timeout is an honest error frame)
  compat_prepare: 8000, // OpenAI-compatible preset prepare (timeout is an honest error frame)
  model_alias: 4000, // Claude family alias discovery (timeout keeps the alias)
  instance_operator: 4000, // quox#2174 operator-org verdict for the Prometheus tool offer (timeout = not operator)
});

function boundPreTurn(name, promiseOrThunk, ms, { fallback, throwOnTimeout = false, phases = null, log = console } = {}) {
  let p;
  try {
    p = typeof promiseOrThunk === 'function' ? Promise.resolve(promiseOrThunk()) : Promise.resolve(promiseOrThunk);
  } catch (err) {
    return Promise.reject(err);
  }
  const bound = Math.max(0, Math.round(Number(ms) || 0));
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { if (log && typeof log.warn === 'function') log.warn(`[PreTurn] ${name} exceeded ${bound} ms; proceeding without it`); } catch { /* logging never breaks a turn */ }
      try { if (phases && typeof phases.note === 'function') phases.note(`${name}_timeout`, bound); } catch { /* timing never breaks a turn */ }
      if (throwOnTimeout) {
        const err = new Error(`${name} exceeded ${bound} ms`);
        err.code = 'PRETURN_TIMEOUT';
        reject(err);
      } else {
        resolve(fallback);
      }
    }, bound);
    p.then(
      (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); },
      (e) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); },
    );
  });
}

module.exports = { boundPreTurn, PRE_TURN_BOUNDS_MS };
