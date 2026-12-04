/**
 * quox#1635 (VULCAN 2026-11-08): deliver an approve/deny decision for a native-tool approval to the collector's
 * POST /api/internal/tools/resume, surviving a collector restart.
 *
 * Before this, inbox.js made ONE attempt and only console.error'd on failure, so an approval made while the
 * collector was restarting was silently lost (item resolved, tool_approvals row pending forever, nothing shown).
 *
 * Retrying is safe: the collector's claimForResume (toolResume.js) moves the row pending -> resuming at most once,
 * so a retry after a lost answer comes back { noop: true, status: 'already_processed' } and never runs twice.
 *
 * Retried: network errors, 5xx, 408, 429. Not retried: any other 4xx (a refusal is an answer).
 * Outcomes: 'resumed' | 'expired' (onExpired) | 'failed' (onFailed, exactly once, after the last attempt).
 */

export const DEFAULT_RESUME_RETRY_DELAYS_MS = Object.freeze([2000, 5000, 10000, 20000, 30000, 60000]);
const ATTEMPT_TIMEOUT_MS = 10000;

const isRetryableStatus = (s) => s >= 500 || s === 408 || s === 429;

/**
 * background: true -> the first attempt is awaited (the respond request still sees the usual result on the happy
 * path); if it fails transiently the call returns { outcome: 'retrying', done } at once and the remaining attempts
 * run detached, so a human's request never hangs for minutes. `done` resolves with the final outcome.
 */
export async function resumeNativeToolApproval(opts) {
  if (!opts.background) return runResume(opts, 0);
  const first = await runResume({ ...opts, delaysMs: [], onFailed: () => {} }, 0);
  if (first.outcome !== 'failed' || !first.retryable) {
    if (first.outcome === 'failed') (opts.onFailed || (() => {}))({ status: first.status, error: first.error, attempts: 1 });
    return first;
  }
  const done = runResume(opts, 1).catch((err) => {
    (opts.log || console).error('[Inbox/ToolApproval] resume retry loop crashed:', err && err.message);
    return { outcome: 'failed', error: err && err.message };
  });
  return { outcome: 'retrying', attempts: 1, status: first.status, error: first.error, done };
}

async function runResume({
  fetchImpl = fetch,
  collectorUrl,
  body,
  headers = {},
  delaysMs = DEFAULT_RESUME_RETRY_DELAYS_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  onExpired = () => {},
  onFailed = () => {},
  log = console,
}, startIndex) {
  const url = `${collectorUrl}/api/internal/tools/resume`;
  const payload = JSON.stringify(body);
  let last = { status: null, error: null };
  const attempts = 1 + delaysMs.length;

  for (let i = startIndex; i < attempts; i++) {
    if (i > 0) await sleep(delaysMs[i - 1]);
    let res;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: payload,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      last = { status: null, error: err && err.message ? err.message : String(err) };
      log.warn(`[Inbox/ToolApproval] Resume attempt ${i + 1}/${attempts} failed: ${last.error}`);
      continue;
    }

    if (res.ok) {
      const out = await res.json().catch(() => ({}));
      if (out && out.status === 'expired') {
        onExpired(out);
        return { outcome: 'expired', attempts: i + 1, out };
      }
      return { outcome: 'resumed', attempts: i + 1, out };
    }

    const text = await res.text().catch(() => '');
    last = { status: res.status, error: text ? text.slice(0, 500) : `HTTP ${res.status}` };
    log.warn(`[Inbox/ToolApproval] Resume attempt ${i + 1}/${attempts} got ${res.status}`);
    if (!isRetryableStatus(res.status)) {
      onFailed({ ...last, attempts: i + 1 });
      return { outcome: 'failed', attempts: i + 1, retryable: false, ...last };
    }
  }

  onFailed({ ...last, attempts });
  return { outcome: 'failed', attempts, retryable: true, ...last };
}
