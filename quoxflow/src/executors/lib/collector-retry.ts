/**
 * RUNS: bounded retry for transient collector unreachability.
 *
 * The collector is redeployed often. A request that fails at the CONNECT phase
 * (ECONNREFUSED, DNS, connect timeout) never reached the collector, so retrying
 * is safe even for agent:invoke (hasExternalEffect). A 502/503/504 is the
 * restarting-proxy/boot signal. ECONNRESET / socket-closed / read timeouts are
 * NOT transient here: the request may have been processed (QUOXTRUST-B5).
 */

const CONNECT_PHASE_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

export interface CollectorRetryOptions {
  /** Total wall-clock budget across all backoff sleeps (default 180000). */
  maxTotalMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Retry 502/503/504 as well as connect-phase failures (default true). */
  retryStatuses?: boolean;
  /** Injectable for tests. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export const DEFAULT_COLLECTOR_RETRY: CollectorRetryOptions = {
  maxTotalMs: 180_000,
  baseDelayMs: 2_000,
  maxDelayMs: 30_000,
  sleep: (ms, signal) => new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  }),
};

/** Network error code from fetch's cause chain, if any. */
export function networkErrorCode(err: unknown): string | undefined {
  let cur: any = err;
  for (let i = 0; i < 4 && cur; i++) {
    if (typeof cur.code === 'string') return cur.code;
    cur = cur.cause;
  }
  return undefined;
}

/** Full underlying detail: "fetch failed (connect ECONNREFUSED 1.2.3.4:9848)". */
export function networkErrorDetail(err: unknown): string {
  const parts: string[] = [];
  let cur: any = err;
  for (let i = 0; i < 4 && cur; i++) {
    const m = cur instanceof Error ? cur.message : typeof cur === 'string' ? cur : undefined;
    if (m && !parts.includes(m)) parts.push(m);
    if (typeof cur.code === 'string' && !parts.some(p => p.includes(cur.code))) parts.push(cur.code);
    cur = cur.cause;
  }
  return parts.length ? `${parts[0]}${parts.length > 1 ? ` (${parts.slice(1).join('; ')})` : ''}` : String(err);
}

/** err is a thrown fetch error, or `{status}` for an HTTP response. */
export function isTransientCollectorError(err: unknown): boolean {
  if (err && typeof err === 'object' && typeof (err as any).status === 'number') {
    return TRANSIENT_STATUSES.has((err as any).status);
  }
  const code = networkErrorCode(err);
  return !!code && CONNECT_PHASE_CODES.has(code);
}

export interface RetryStats { retries: number; recovered: number; exhausted: number; }
const stats: RetryStats = { retries: 0, recovered: 0, exhausted: 0 };
export function collectorRetryStats(): RetryStats { return { ...stats }; }

export class CollectorUnreachableError extends Error {
  constructor(public readonly attempts: number, public readonly lastDetail: string, public readonly lastStatus?: number) {
    super(`collector unreachable during restart, retried ${attempts - 1} times: ${lastDetail}`);
    this.name = 'CollectorUnreachableError';
  }
}

/**
 * Run `attempt` (resolving to a Response-like with `.ok/.status`, or throwing),
 * retrying transient failures with capped exponential backoff within maxTotalMs.
 * Returns the final response (possibly a non-transient error response) or throws
 * CollectorUnreachableError when the budget is exhausted on a transient failure,
 * or the original error when it is non-transient.
 */
export async function fetchWithCollectorRetry<R extends { ok: boolean; status: number }>(
  attempt: () => Promise<R>,
  opts: CollectorRetryOptions,
  signal?: AbortSignal,
): Promise<R> {
  let spent = 0;
  let attempts = 0;
  for (;;) {
    attempts++;
    let detail: string;
    let status: number | undefined;
    try {
      const res = await attempt();
      if (res.ok || opts.retryStatuses === false || !isTransientCollectorError({ status: res.status })) {
        if (attempts > 1) stats.recovered++;
        return res;
      }
      status = res.status;
      detail = `HTTP ${res.status}`;
    } catch (err) {
      if (!isTransientCollectorError(err)) throw err;
      detail = networkErrorDetail(err);
    }
    const delay = Math.min(opts.baseDelayMs * 2 ** (attempts - 1), opts.maxDelayMs);
    if (spent + delay > opts.maxTotalMs || signal?.aborted) {
      stats.exhausted++;
      console.warn(`[collector-retry] exhausted after ${attempts} attempts (${spent}ms backoff): ${detail}`);
      throw new CollectorUnreachableError(attempts, detail, status);
    }
    stats.retries++;
    await opts.sleep(delay, signal);
    spent += delay;
  }
}
