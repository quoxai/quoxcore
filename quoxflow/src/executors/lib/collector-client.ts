/**
 * RUNS: the ONE http client for every collector-bound call (and the tasks service).
 *
 * Every executor and collector helper goes through collectorFetch so a collector
 * redeploy is survived the same way everywhere: connect-phase failures
 * (ECONNREFUSED, ENOTFOUND, connect timeout) and 502/503/504 are retried with capped
 * exponential backoff (~3 min budget); ECONNRESET / socket-closed / read timeouts are
 * never retried (the request may have been processed). A persistent outage throws
 * CollectorUnreachableError, which executors map to COLLECTOR_UNREACHABLE (retryable)
 * via collectorUnreachableFailure(). Retries and exhaustions are counted distinctly
 * (collectorRetryStats). Added after run 01M5VKJD0B6RRBYJ66B2HYJS1J (2026-10-26 08:00 UTC)
 * failed ASSISTANT_INVOKE_FAILED "fetch failed": only agent:invoke had the retry.
 *
 * Do not call fetch() at a collector URL anywhere else: collector-client.coverage.test.ts fails.
 */
import {
  fetchWithCollectorRetry,
  CollectorUnreachableError,
  DEFAULT_COLLECTOR_RETRY,
  collectorRetryStats,
  networkErrorDetail,
  type CollectorRetryOptions,
} from './collector-retry.js';

export { CollectorUnreachableError, DEFAULT_COLLECTOR_RETRY, collectorRetryStats, networkErrorDetail };
export type { CollectorRetryOptions };

export function resolveCollectorRetry(partial?: Partial<CollectorRetryOptions>): CollectorRetryOptions {
  return { ...DEFAULT_COLLECTOR_RETRY, ...(partial ?? {}) };
}

export interface CollectorFetchOptions {
  retry?: CollectorRetryOptions;
  /** Cancellation: stops further retries when aborted. */
  signal?: AbortSignal;
}

/**
 * fetch() with the shared transient-retry policy. `init` may be a function so each
 * attempt gets a fresh per-attempt timeout signal.
 */
export function collectorFetch(
  url: string,
  init: RequestInit | (() => RequestInit),
  opts: CollectorFetchOptions = {},
): Promise<Response> {
  return fetchWithCollectorRetry(
    () => fetch(url, typeof init === 'function' ? init() : init),
    opts.retry ?? DEFAULT_COLLECTOR_RETRY,
    opts.signal,
  );
}

export interface CollectorUnreachableFailure {
  code: 'COLLECTOR_UNREACHABLE';
  message: string;
  details: { retryable: true; transient: true; attempts: number; last_error: string };
}

/** Map a thrown CollectorUnreachableError to the standard retryable failure; undefined for anything else. */
export function collectorUnreachableFailure(err: unknown): CollectorUnreachableFailure | undefined {
  if (!(err instanceof CollectorUnreachableError)) return undefined;
  return {
    code: 'COLLECTOR_UNREACHABLE',
    message: err.message,
    details: { retryable: true, transient: true, attempts: err.attempts, last_error: err.lastDetail },
  };
}
