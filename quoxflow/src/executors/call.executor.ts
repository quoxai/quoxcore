/**
 * Call Executor
 *
 * Handles HTTP calls to external services with evidence collection.
 * This single executor replaces 400+ n8n integration nodes.
 */

import { ulid } from 'ulid';
import { promises as dns } from 'node:dns';
import { isIP, isIPv4 } from 'node:net';
import type { LookupFunction } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';
import { NodeExecutor, ExecutorResult, AmbiguousDispatchError } from './executor.interface.js';
import { Node, CallNode } from '../core/workflow.js';
import { ExecutionContext } from '../core/execution.js';
import { Envelope, Intents } from '../core/envelope.js';
import { processValue } from '../expression/engine.js';
import { captureToolArgs, captureToolResult } from './lib/tool-envelope.js';
import { combineAbortSignals } from './lib/abort-utils.js';
import type { EvidenceStore } from '../evidence/types.js';

// SSRF protection: block requests to private/internal networks unless
// the operator explicitly allowlists a CIDR range via
// QUOXFLOW_ALLOWED_PRIVATE (comma-separated, e.g.
// "192.168.1.0/24,10.0.0.0/8"). Loopback (127/8 + ::1) is always blocked
// — there's no legitimate workflow reason to call back into the QuoxFlow
// container. The allowlist is the same pattern screencap uses
// (SCREENCAP_ALLOWED_PRIVATE).
const BLOCKED_HOSTNAMES = new Set(['localhost', '0.0.0.0', '[::1]']);

// STABILITY-AUDITS: retry.attempts was user-controlled and unbounded, and
// retries with no explicit backoff.delay fired back-to-back (setTimeout
// coerces an undefined/NaN delay to 0ms) — a hostile or misconfigured
// workflow could hammer an upstream indefinitely. Clamp attempts and always
// apply a backoff delay between retries.
const MAX_RETRY_ATTEMPTS = 10;
const DEFAULT_RETRY_DELAY_MS = 1000;

// QUOXTRUST-B5 audit finding: an ambiguous transport failure (the request
// send phase completed, or could not be ruled out, before the connection
// dropped) was retried unconditionally, re-sending a non-idempotent request
// and risking a duplicate consequential effect (e.g. a double charge). Only
// methods that are safe to repeat by nature are treated as idempotent here.
// DELETE is deliberately NOT included: while idempotent by HTTP spec
// (repeat deletes leave the same end state), many real upstreams treat a
// second DELETE as a distinct, billable, or logged event, so it is treated
// as non-idempotent unless the caller supplies an idempotency key.
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'OPTIONS']);
const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

function hasIdempotencyKey(headers: Record<string, string>): boolean {
  return Object.keys(headers).some(k => k.toLowerCase() === IDEMPOTENCY_KEY_HEADER);
}

/**
 * True when a transient failure on this request is always safe to retry,
 * regardless of what phase the failure happened in, because either the
 * method itself is idempotent (repeating it is a no-op) or the caller has
 * supplied an idempotency key the upstream can use to de-duplicate a
 * re-sent request.
 */
function isSafeToRetryRegardlessOfPhase(method: string, headers: Record<string, string>): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase()) || hasIdempotencyKey(headers);
}

/**
 * True only for failures where the request definitely never reached the
 * upstream, so a non-idempotent retry cannot duplicate an effect. Kept
 * deliberately narrow (DNS/connect-refused only): anything else, including
 * a timeout, is treated as ambiguous per the conservative default below.
 */
function isDefinitelyNotSent(error: Error): boolean {
  const directCode = (error as Error & { code?: unknown }).code;
  const cause = (error as Error & { cause?: unknown }).cause;
  const causeObj = (cause && typeof cause === 'object') ? cause as Record<string, unknown> : null;
  const causeCode = causeObj && typeof causeObj.code === 'string' ? causeObj.code : undefined;
  const code = typeof directCode === 'string' ? directCode : causeCode;
  return code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ECONNREFUSED';
}

// TRUST-PROOF audit finding (HIGH): fetch() was called with the default
// redirect-following behaviour and validateUrl() was only ever checked
// against the ORIGINAL url — a 3xx response pointing at a private/
// link-local/metadata target was followed with no re-validation.
// executeWithRetry now fetches with `redirect: 'manual'` and re-runs
// validateUrl() on every hop, capped here.
const MAX_REDIRECT_HOPS = 5;

// STABILITY-AUDITS: response bodies were read fully into memory via
// response.json()/text()/arrayBuffer() with no size limit — a large or
// hostile upstream response could OOM the process. Cap it.
const MAX_RESPONSE_BYTES = 25 * 1024 * 1024; // 25MB

// QUOXTRUST F13 (engagement c4): the evidence store previously persisted request
// headers VERBATIM, leaking Authorization / API keys / Cookie / custom secret
// headers as plaintext into durable evidence (T-CONF). Redact header VALUES for
// the evidence copy by a SAFE-NAME ALLOWLIST — an allowlist, not a denylist,
// because an oddly-named secret header (X-Company-Api-Thing) slips a denylist
// (the 2026-08-09 env-dump lesson). Header NAMES are kept (evidence still shows
// which headers were sent); the actual outbound request is unaffected.
const EVIDENCE_SAFE_HEADER_NAMES = new Set([
  'accept', 'accept-encoding', 'accept-language', 'accept-charset',
  'content-type', 'content-length', 'content-encoding', 'content-language',
  'cache-control', 'user-agent', 'host', 'connection', 'date',
  'origin', 'referer', 'pragma', 'expect', 'te', 'trailer', 'via',
]);

/**
 * Redact header values for evidence persistence. Non-allowlisted header values
 * become "[REDACTED]"; names are preserved. Returns a NEW object; the input
 * (the real outbound headers) is never mutated.
 */
export function redactHeadersForEvidence(headers: unknown): Record<string, unknown> | unknown {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return headers;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    out[k] = EVIDENCE_SAFE_HEADER_NAMES.has(k.toLowerCase()) ? v : '[REDACTED]';
  }
  return out;
}

interface CidrRange {
  network: number;  // 32-bit unsigned
  mask: number;     // bitmask for the prefix
}

function parseCidr(cidr: string): CidrRange | null {
  const [addr, prefixStr] = cidr.split('/');
  if (!addr || !prefixStr) return null;
  const prefix = Number.parseInt(prefixStr, 10);
  if (!Number.isFinite(prefix) || prefix < 0 || prefix > 32) return null;
  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isFinite(p) || p < 0 || p > 255)) return null;
  // eslint-disable-next-line no-bitwise
  const network = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  // eslint-disable-next-line no-bitwise
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  // eslint-disable-next-line no-bitwise
  return { network: (network & mask) >>> 0, mask };
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isFinite(p) || p < 0 || p > 255)) return null;
  // eslint-disable-next-line no-bitwise
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function getAllowedRanges(): CidrRange[] {
  const raw = process.env.QUOXFLOW_ALLOWED_PRIVATE || '';
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(parseCidr)
    .filter((r): r is CidrRange => r !== null);
}

function isAllowlisted(ip: string): boolean {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return false;
  const ranges = getAllowedRanges();
  // `>>> 0` coerces back to unsigned — without it, bitwise AND on values
  // ≥ 0x80000000 (i.e. any IP starting 128.x.x.x or higher) returns a
  // signed-negative number that never equals the unsigned r.network.
  // eslint-disable-next-line no-bitwise
  return ranges.some(r => ((ipInt & r.mask) >>> 0) === r.network);
}

function isLoopback(ip: string): boolean {
  const norm = normaliseAddress(ip);
  const parts = norm.split('.').map(Number);
  if (parts.length === 4 && parts[0] === 127) return true;
  if (norm === '::1' || norm === '::') return true;
  return false;
}

function isPrivateIP(ip: string): boolean {
  // IPv4 private ranges
  const parts = ip.split('.').map(Number);
  if (parts.length === 4) {
    if (parts[0] === 127) return true;                           // 127.0.0.0/8
    if (parts[0] === 10) return true;                            // 10.0.0.0/8
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;  // 172.16.0.0/12
    if (parts[0] === 192 && parts[1] === 168) return true;      // 192.168.0.0/16
    if (parts[0] === 169 && parts[1] === 254) return true;      // 169.254.0.0/16
    if (parts[0] === 0) return true;                             // 0.0.0.0/8
    // 100.64.0.0/10: shared address space (CGNAT), also the Tailscale
    // tailnet range, so it reaches internal hosts just like RFC1918.
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  }
  // IPv6 loopback
  if (ip === '::1' || ip === '::') return true;
  return false;
}

/**
 * Expand an IPv6 address to its 8 hextets (numbers). Handles '::'
 * compression and a dotted IPv4 tail. Returns null if not parseable.
 */
function expandIPv6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (isIP(s) !== 6) return null;
  // Convert a dotted IPv4 tail into two hextets first.
  const dotted = s.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) {
    const o = dotted[2].split('.').map(Number);
    // eslint-disable-next-line no-bitwise
    s = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, undefined];
  const headParts = head ? head.split(':') : [];
  const tailParts = tail === undefined ? [] : (tail ? tail.split(':') : []);
  const fill = tail === undefined ? 0 : 8 - headParts.length - tailParts.length;
  const all = [...headParts, ...Array(fill).fill('0'), ...tailParts];
  if (all.length !== 8) return null;
  const nums = all.map(h => Number.parseInt(h, 16));
  if (nums.some(n => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

/**
 * Normalise an address for policy checks. IPv6 forms that embed an IPv4
 * address (IPv4-mapped ::ffff:a.b.c.d in BOTH the dotted form and the hex
 * form WHATWG URL rewrites it to, e.g. ::ffff:7f00:1; IPv4-compatible
 * ::a.b.c.d; NAT64 64:ff9b::/96) are unwrapped to the dotted IPv4 so the
 * IPv4 rules (and the IPv4 allowlist) apply. Anything else is returned
 * lowercased with brackets and any zone id stripped.
 */
function normaliseAddress(ip: string): string {
  const s = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIPv4(s)) return s;
  const h = expandIPv6(s);
  if (!h) return s;
  const toV4 = () => `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
  const firstFiveZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  if (firstFiveZero && h[5] === 0xffff) return toV4();                    // ::ffff:0:0/96
  if (firstFiveZero && h[5] === 0) {
    if (h[6] === 0 && (h[7] === 0 || h[7] === 1)) return h[7] === 0 ? '::' : '::1';
    return toV4();                                                         // ::a.b.c.d (deprecated compat)
  }
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return toV4();                                                         // 64:ff9b::/96 NAT64
  }
  return s;
}

// TRUST-PROOF audit finding (HIGH): isPrivateIP() above only recognises
// IPv4 private ranges plus the two IPv6 loopback spellings. A DNS-resolved
// AAAA record landing in fe80::/10 (link-local) or fc00::/7 (unique-local,
// the IPv6 analogue of RFC1918) would previously pass straight through.
function isPrivateOrLinkLocalIPv6(ip: string): boolean {
  const norm = normaliseAddress(ip);
  if (isIPv4(norm)) return isPrivateIP(norm);
  if (norm === '::1' || norm === '::') return true;
  const h = expandIPv6(norm);
  if (!h) return false;
  // eslint-disable-next-line no-bitwise
  if ((h[0] & 0xfe00) === 0xfc00) return true;   // fc00::/7 unique-local
  // eslint-disable-next-line no-bitwise
  if ((h[0] & 0xffc0) === 0xfe80) return true;   // fe80::/10 link-local
  // eslint-disable-next-line no-bitwise
  if ((h[0] & 0xffc0) === 0xfec0) return true;   // fec0::/10 site-local (deprecated)
  return false;
}

/**
 * Checks a single address (an IP literal hostname, a DNS result, or a
 * connect-time lookup result) against the block rules, honouring the
 * QUOXFLOW_ALLOWED_PRIVATE allowlist for IPv4 (including IPv4 embedded in
 * IPv6). Loopback is never allowlistable. Returns a block reason, or null
 * if the address is allowed.
 */
function checkResolvedAddress(address: string): string | null {
  const norm = normaliseAddress(address);
  if (isLoopback(norm)) {
    return `Loopback not allowed: ${address}`;
  }
  if (isIPv4(norm)) {
    if (isPrivateIP(norm) && !isAllowlisted(norm)) {
      return `Private IP not allowed: ${address} (set QUOXFLOW_ALLOWED_PRIVATE to allowlist a CIDR range)`;
    }
    return null;
  }
  // IPv6
  if (isPrivateOrLinkLocalIPv6(norm)) {
    return `Private/link-local IPv6 address not allowed: ${address}`;
  }
  return null;
}

/**
 * Connect-time DNS lookup used by every outbound call (via ssrfDispatcher).
 * validateUrl() resolves and checks a hostname, but fetch() would otherwise
 * resolve it AGAIN at connect time, a DNS rebinding window where a short
 * TTL record flips to 127.0.0.1 / 169.254.169.254 between the two lookups.
 * This lookup is the one the socket actually uses, so the address the
 * connection is opened to is always an address that passed the check.
 */
export const ssrfGuardedLookup: LookupFunction = (hostname, options, callback) => {
  // Node's own lookup reports failures as callback(err) with no address.
  const fail = (err: NodeJS.ErrnoException) => (callback as (e: NodeJS.ErrnoException) => void)(err);
  const opts: { family?: number | string; all?: boolean } =
    typeof options === 'object' && options !== null ? options : { family: options as number | undefined };
  const famRaw = opts.family;
  const family = famRaw === 'IPv4' ? 4 : famRaw === 'IPv6' ? 6 : (typeof famRaw === 'number' ? famRaw : 0);
  dns.lookup(hostname, { all: true, family })
    .then((addresses: LookupAddress[]) => {
      if (!addresses || addresses.length === 0) {
        const err: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
        err.code = 'ENOTFOUND';
        fail(err);
        return;
      }
      for (const { address } of addresses) {
        const blockReason = checkResolvedAddress(address);
        if (blockReason) {
          const err: NodeJS.ErrnoException = new Error(
            `SSRF_BLOCKED: Hostname "${hostname}" resolves to a blocked address at connect time, ${blockReason}`,
          );
          err.code = 'SSRF_BLOCKED';
          fail(err);
          return;
        }
      }
      if (opts.all) {
        callback(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    })
    .catch((err: NodeJS.ErrnoException) => fail(err));
};

// One shared dispatcher so connection pooling still works; every connect
// it opens resolves through ssrfGuardedLookup. IP-literal hosts skip the
// lookup in net.connect, which is safe: literals cannot rebind and are
// fully checked by validateUrl() before any request.
const ssrfDispatcher = new Agent({ connect: { lookup: ssrfGuardedLookup } });

/** Pull an SSRF_BLOCKED message out of a fetch error's cause chain. */
function findSsrfBlock(error: unknown): string | null {
  let cur: unknown = error;
  for (let depth = 0; cur && depth < 5; depth++) {
    const msg = (cur as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.startsWith('SSRF_BLOCKED:')) return msg;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

export async function validateUrl(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`SSRF_BLOCKED: Invalid URL: ${url}`);
  }

  // Only allow http/https
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`SSRF_BLOCKED: Protocol not allowed: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, ''); // strip IPv6 brackets

  // Block known internal hostnames (loopback aliases — never allowlistable)
  if (BLOCKED_HOSTNAMES.has(hostname.toLowerCase())) {
    throw new Error(`SSRF_BLOCKED: Hostname not allowed: ${hostname}`);
  }

  // IP-literal hosts get the SAME check as a resolved address: IPv4
  // private/allowlist rules, loopback never allowlistable, IPv6 ULA and
  // link-local, and IPv4-mapped IPv6 in dotted or hex form (WHATWG URL
  // rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1]). Previously only the
  // IPv4 rules ran here, so [fd00::1], [fe80::1] and mapped loopback passed.
  if (isIP(hostname) !== 0) {
    const blockReason = checkResolvedAddress(hostname);
    if (blockReason) {
      throw new Error(`SSRF_BLOCKED: ${blockReason}`);
    }
    return;
  }

  // TRUST-PROOF audit finding (HIGH): the checks above only string-parse
  // the literal hostname. A hostname that RESOLVES to a private/loopback/
  // link-local/metadata address (DNS rebinding, or a public-looking name
  // deliberately pointed at 169.254.169.254 / 127.0.0.1 in DNS) sailed
  // straight through. Resolve and check every returned address. Literal
  // IP hostnames are skipped here — they were already fully checked above,
  // and a redundant lookup on a literal IP can fail in restricted-DNS
  // environments.
  const isLiteralIPv4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
  const isLiteralIPv6 = hostname.includes(':');
  if (!isLiteralIPv4 && !isLiteralIPv6) {
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await dns.lookup(hostname, { all: true });
    } catch {
      // A hostname that fails to resolve at all (ENOTFOUND/ENODATA/etc.) is
      // not an SSRF vector — there's no address to reach. Let it through
      // here; the actual fetch() will hit the identical DNS failure and
      // the executor's existing ENOTFOUND handling produces the
      // user-facing "DNS resolution failed... use a fully-qualified DNS
      // name" message. Blocking here would just replace that friendly
      // message with a confusing SSRF one for an unrelated failure mode.
      return;
    }
    for (const { address } of addresses) {
      const blockReason = checkResolvedAddress(address);
      if (blockReason) {
        throw new Error(`SSRF_BLOCKED: Hostname "${hostname}" resolves to a blocked address — ${blockReason}`);
      }
    }
  }
}

interface CallConfig {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  timeout: number;
  evidence: boolean;
  retry?: {
    attempts: number;
    backoff: 'fixed' | 'exponential';
    delay: number;
  };
  /** AEE-FULL Gap 4: workflow-level cancellation signal */
  cancellationSignal?: AbortSignal;
}

interface CallExecutorOptions {
  evidenceStore?: EvidenceStore;
  inlineMaxBytes?: number;
  binaryMaxBytes?: number;
}

export class CallExecutor implements NodeExecutor {
  readonly nodeTypes = ['call'];
  readonly hasExternalEffect = true;
  private evidenceStore?: EvidenceStore;
  private inlineMaxBytes?: number;
  private binaryMaxBytes?: number;

  constructor(options?: CallExecutorOptions) {
    this.evidenceStore = options?.evidenceStore;
    this.inlineMaxBytes = options?.inlineMaxBytes;
    this.binaryMaxBytes = options?.binaryMaxBytes;
  }

  /** AEE-FULL-P2: post-construction wiring for the singleton export (server.ts). */
  setEvidenceStore(store: EvidenceStore): void {
    this.evidenceStore = store;
  }

  async execute(
    node: Node,
    input: unknown,
    context: ExecutionContext
  ): Promise<ExecutorResult> {
    const callNode = node as CallNode;
    const factory = context.envelopes;
    const emitted: Envelope[] = [];

    // Process config with expressions. validateUrl() inside processConfig
    // throws on SSRF block — surface that as a structured CALL_FAILED
    // result rather than letting it bubble as an uncaught exception, so
    // executors-as-pure-functions invariants hold and tests/pipelines see
    // a consistent shape.
    const exprContext = context.createExpressionContext(node.id, input);
    let config: CallConfig;
    try {
      config = await this.processConfig(callNode.config, exprContext);
      // AEE-FULL Gap 4: thread workflow-level cancellation signal
      config.cancellationSignal = context.cancellationSignal;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        output: null,
        error: { code: 'CALL_FAILED', message },
        envelopes: [],
      };
    }

    // Emit task envelope
    const taskEnvelope = factory.task(
      `external.${new URL(config.url).hostname}`,
      Intents.NODE.STARTED,
      context.correlationId,
      {
        nodeId: node.id,
        nodeName: node.name ?? node.id,
        nodeType: node.type,
        url: config.url,
        method: config.method,
      },
      {
        requires: config.evidence ? { evidence: true, timeout_ms: config.timeout } : undefined,
      }
    );
    emitted.push(taskEnvelope);

    // Build capture context for tool.* envelopes
    const captureCtx = {
      evidenceStore: this.evidenceStore,
      correlationId: context.correlationId,
      envelopeId: ulid(), // placeholder; updated per envelope below
      workflowId: context.workflow.id,
      executionId: context.id,
      nodeId: node.id,
      orgId: context.orgId, // QF-MT WP5: the run's org
      caps: { inlineMaxBytes: this.inlineMaxBytes, binaryMaxBytes: this.binaryMaxBytes },
    };

    const toolName = node.type; // 'call'
    const toolArgs = { url: config.url, method: config.method, body: config.body };
    const startedAt = new Date().toISOString();

    // Emit tool.invoked (additional envelope — NODE.STARTED already emitted above)
    const invokedEnvelopeId = ulid();
    const argsCaptured = await captureToolArgs(toolArgs, { ...captureCtx, envelopeId: invokedEnvelopeId });
    const invokedEnvelope = factory.event(
      'quox.flow.tool.invoked',
      context.correlationId,
      {
        nodeId: node.id,
        nodeName: node.name ?? node.id,
        nodeType: node.type,
        tool: toolName,
        args: argsCaptured.value,
        args_truncated: argsCaptured.truncated,
        args_size_bytes: argsCaptured.size_bytes,
        ...(argsCaptured.full_sha256 !== undefined ? { args_full_sha256: argsCaptured.full_sha256 } : {}),
        startedAt,
      }
    );
    emitted.push(invokedEnvelope);

    try {
      // Execute HTTP call with retry logic
      const response = await this.executeWithRetry(config);

      // Store evidence reference if enabled — persist the full request/
      // response exchange via the injected EvidenceStore so an
      // `evidence:<id>` ref (if attached) resolves to a real, hash-chained
      // record. Previously this minted a ulid and attached it as
      // `evidence:${ulid()}` WITHOUT ever calling evidenceStore.store() — a
      // phantom pointer an auditor could never dereference. If no store is
      // injected, or the write fails, we do NOT attach a ref: an empty
      // evidenceRefs array is honest, a ref to nothing is not.
      const evidenceRefs: string[] = [];
      if (config.evidence && this.evidenceStore) {
        try {
          const record = await this.evidenceStore.store({
            correlationId: context.correlationId,
            envelopeId: taskEnvelope.id,
            workflowId: context.workflow.id,
            executionId: context.id,
            nodeId: node.id,
            type: 'http_response',
            contentType: 'application/json',
            content: JSON.stringify({
              // QUOXTRUST F13: redact secret header values before durable persistence.
              request: { method: config.method, url: config.url, headers: redactHeadersForEvidence(config.headers), body: config.body },
              response: { status: response.status, statusText: response.statusText, body: response.body },
            }),
            orgId: context.orgId,
          });
          evidenceRefs.push(`evidence:${record.id}`);
        } catch (err) {
          // Non-fatal: evidence capture must never break the workflow run.
          console.warn('[call] evidenceStore.store() failed (non-fatal):', err);
        }
      }

      const durationMs = Date.now() - new Date(startedAt).getTime();

      // Capture result for tool.completed
      const completedEnvelopeId = ulid();
      const resultRaw = response.body;
      const resultCaptured = await captureToolResult(resultRaw, { ...captureCtx, envelopeId: completedEnvelopeId });

      // Emit tool.completed (additional envelope — NODE.COMPLETED below)
      const toolCompletedEnvelope = factory.event(
        'quox.flow.tool.completed',
        context.correlationId,
        {
          nodeId: node.id,
          nodeName: node.name ?? node.id,
          nodeType: node.type,
          tool: toolName,
          toolSuccess: true,
          cost_usd_micro: 0,
          result: resultCaptured.value,
          result_truncated: resultCaptured.truncated,
          result_size_bytes: resultCaptured.size_bytes,
          result_type: resultCaptured.type,
          ...(resultCaptured.full_sha256 !== undefined ? { result_full_sha256: resultCaptured.full_sha256 } : {}),
          ...(resultCaptured.too_large ? { result_too_large: true } : {}),
          duration_ms: durationMs,
        }
      );
      emitted.push(toolCompletedEnvelope);

      // Emit result envelope (NODE.COMPLETED)
      const resultEnvelope = factory.result(
        taskEnvelope,
        Intents.NODE.COMPLETED,
        {
          nodeId: node.id,
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers.entries()),
          bodySize: typeof response.body === 'string' ? response.body.length : JSON.stringify(response.body).length,
        },
        evidenceRefs.length > 0 ? evidenceRefs : undefined
      );
      emitted.push(resultEnvelope);

      return {
        success: true,
        output: {
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers.entries()),
          data: response.body,
        },
        envelopes: emitted,
        evidenceRefs,
      };
    } catch (error) {
      // Node's fetch wraps the real error on `.cause` and only surfaces the
      // generic "fetch failed" string in `.message`. That left users staring
      // at CALL_FAILED with no idea whether it was DNS, port-not-listening,
      // TLS, or a timeout. Unwrap the cause and produce a self-explanatory
      // line. Most common after a workflow author writes a hostname like
      // `prometheus01` that doesn't resolve from inside the container.
      // QUOXTRUST-B5: an AmbiguousDispatchError means executeWithRetry
      // deliberately stopped retrying a non-idempotent request after a
      // transport failure it could not rule out as already-delivered. Mark
      // the result distinctly (error.code + ambiguous:true) instead of
      // reporting a plain CALL_FAILED, so the dispatch chokepoint in
      // control-pipeline.ts can settle it as outcome_unknown rather than a
      // clean failure.
      const isAmbiguous = error instanceof AmbiguousDispatchError;
      const errorCode = isAmbiguous ? 'CALL_AMBIGUOUS_DISPATCH' : 'CALL_FAILED';

      const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
      const causeObj = (cause && typeof cause === 'object') ? cause as Record<string, unknown> : null;
      const causeCode = causeObj && typeof causeObj.code === 'string' ? causeObj.code : '';
      const causeHost = causeObj && typeof causeObj.hostname === 'string' ? causeObj.hostname : '';
      const baseMsg = error instanceof Error ? error.message : String(error);
      let detailedMessage = baseMsg;
      if (causeCode === 'ENOTFOUND') {
        detailedMessage = `DNS resolution failed for "${causeHost || config.url}" — the hostname is not reachable from the QuoxFlow container. Use a fully-qualified DNS name or a LAN IP (e.g. http://192.168.x.y:9090) instead of a short hostname.`;
      } else if (causeCode === 'ECONNREFUSED') {
        detailedMessage = `Connection refused at ${config.url} — the host is reachable but nothing is listening on that port.`;
      } else if (causeCode === 'ETIMEDOUT' || causeCode === 'UND_ERR_HEADERS_TIMEOUT') {
        detailedMessage = `Request timed out at ${config.url} (timeout ${config.timeout ?? 30000}ms).`;
      } else if (causeCode === 'CERT_HAS_EXPIRED' || causeCode === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
        detailedMessage = `TLS verification failed at ${config.url} — certificate ${causeCode}.`;
      } else if (causeObj && typeof causeObj.message === 'string') {
        detailedMessage = `${baseMsg} (cause: ${causeObj.message})`;
      }

      // Emit tool.failed (additional envelope)
      const toolFailedEnvelope = factory.event(
        'quox.flow.tool.failed',
        context.correlationId,
        {
          nodeId: node.id,
          nodeName: node.name ?? node.id,
          nodeType: node.type,
          tool: toolName,
          error_code: errorCode,
          error_message: detailedMessage,
        }
      );
      emitted.push(toolFailedEnvelope);

      const errorEnvelope = factory.error(
        taskEnvelope,
        Intents.NODE.FAILED,
        {
          code: errorCode,
          message: detailedMessage,
          details: {
            url: config.url,
            method: config.method,
            ...(causeCode ? { cause_code: causeCode } : {}),
            ...(causeHost ? { hostname: causeHost } : {}),
          },
        }
      );
      emitted.push(errorEnvelope);

      return {
        success: false,
        output: null,
        error: {
          code: errorCode,
          message: detailedMessage,
          stack: error instanceof Error ? error.stack : undefined,
        },
        ambiguous: isAmbiguous || undefined,
        envelopes: emitted,
      };
    }
  }

  private async processConfig(
    rawConfig: CallNode['config'],
    exprContext: Parameters<typeof processValue>[1]
  ): Promise<CallConfig> {
    let url = processValue(rawConfig.url, exprContext) as string;

    // The dashboard's NodeConfigDrawer surfaces a `params` field (object of
    // key→value pairs) and WEAVER reliably writes it for any query-style
    // call (Prometheus `?query=...`, search APIs, etc.). The engine
    // historically ignored the field, so the request shipped without a
    // query string and the upstream returned HTTP 400. Serialise here.
    const rawParams = (rawConfig as { params?: unknown }).params;
    if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
      const resolved = processValue(rawParams, exprContext) as Record<string, unknown>;
      const search = new URLSearchParams();
      for (const [k, v] of Object.entries(resolved)) {
        if (v === undefined || v === null) continue;
        search.append(k, typeof v === 'string' ? v : JSON.stringify(v));
      }
      const queryString = search.toString();
      if (queryString.length > 0) {
        url += (url.includes('?') ? '&' : '?') + queryString;
      }
    }

    await validateUrl(url);
    return {
      url,
      method: rawConfig.method ?? 'GET',
      headers: rawConfig.headers
        ? processValue(rawConfig.headers, exprContext) as Record<string, string>
        : {},
      body: rawConfig.body ? processValue(rawConfig.body, exprContext) : undefined,
      timeout: rawConfig.timeout ?? 30000,
      evidence: rawConfig.evidence ?? false,
      retry: rawConfig.retry,
    };
  }

  private async executeWithRetry(config: CallConfig): Promise<{
    status: number;
    statusText: string;
    headers: Headers;
    body: unknown;
  }> {
    // Clamp: never allow more than MAX_RETRY_ATTEMPTS, and never fewer than 1.
    const requestedAttempts = config.retry?.attempts ?? 1;
    const maxAttempts = Math.min(Math.max(requestedAttempts, 1), MAX_RETRY_ATTEMPTS);
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await this.fetchFollowingRedirects(config);

        const contentType = response.headers.get('content-type') ?? '';
        const body = await readResponseBodyWithLimit(response, contentType, MAX_RESPONSE_BYTES);

        // Check for HTTP errors
        if (!response.ok) {
          throw new HttpError(response.status, response.statusText, body);
        }

        return {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
          body,
        };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Don't retry on certain errors
        if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
          throw error;
        }

        // Don't retry an SSRF block — it's a permanent decision (bad
        // redirect target, DNS-resolved private address), not a transient
        // upstream failure, so retrying only burns the backoff delay for
        // no benefit and re-runs the same rejected redirect chain.
        if (error instanceof Error && error.message.startsWith('SSRF_BLOCKED:')) {
          throw error;
        }

        // QUOXTRUST-B5: an HttpError means a real HTTP response was
        // received in full (5xx here, since 4xx already threw above) — a
        // definite, known outcome, not an ambiguous one, so it keeps the
        // existing unconditional-retry behaviour regardless of method or
        // idempotency key. Only a transport-level failure below the HTTP
        // layer (the fetch() call itself threw, no response was ever
        // parsed) goes through the ambiguous-dispatch check: for a
        // non-idempotent request without an idempotency key, only a
        // failure that is DEFINITELY-NOT-SENT (the request never left) is
        // safe to retry. Anything else may have already reached the
        // upstream, so retrying risks a duplicate consequential effect.
        // Surface it distinctly instead of retrying, so the pipeline
        // settles this as outcome_unknown rather than a clean failure.
        if (
          !(error instanceof HttpError) &&
          !isSafeToRetryRegardlessOfPhase(config.method, config.headers) &&
          !isDefinitelyNotSent(lastError)
        ) {
          const rawCause = (lastError as Error & { cause?: unknown }).cause ?? lastError;
          throw new AmbiguousDispatchError(
            `Ambiguous dispatch outcome for ${config.method} ${config.url}: ${lastError.message}`,
            { cause: rawCause, method: config.method, url: config.url }
          );
        }

        // Wait before retry. Always back off between attempts — even when
        // config.retry.delay was left unset, which previously produced a
        // 0ms (immediate) retry.
        if (attempt < maxAttempts) {
          const baseDelay = config.retry?.delay ?? DEFAULT_RETRY_DELAY_MS;
          const delay = config.retry?.backoff === 'exponential'
            ? baseDelay * Math.pow(2, attempt - 1)
            : baseDelay;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    throw lastError ?? new Error('Call failed after retries');
  }

  /**
   * TRUST-PROOF audit finding (HIGH): fetch() previously followed
   * redirects automatically, and validateUrl() was only ever checked
   * against the ORIGINAL url — a 3xx response pointing at a private/
   * link-local/metadata target (e.g. the cloud metadata IP or an internal
   * collector port) was followed with zero re-validation. This now fetches
   * with `redirect: 'manual'` and re-validates every Location target
   * before following it, up to MAX_REDIRECT_HOPS.
   */
  private async fetchFollowingRedirects(config: CallConfig): Promise<Response> {
    let currentUrl = config.url;
    let hops = 0;

    for (;;) {
      let response: Response;
      try {
        // `dispatcher` pins the connection to an address checked at
        // connect time (ssrfGuardedLookup), closing the DNS rebinding
        // window between validateUrl() and the socket connect.
        // undici's OWN fetch, never Node's bundled one: the dispatcher and
        // the fetch must be the same undici version (Node 18 bundles
        // undici 5.x; mixing versions is not supported by undici).
        response = await undiciFetch(currentUrl, {
          method: config.method,
          headers: config.headers,
          body: config.body ? JSON.stringify(config.body) : undefined,
          redirect: 'manual',
          signal: combineAbortSignals(
            AbortSignal.timeout(config.timeout),
            config.cancellationSignal,
          ),
          dispatcher: ssrfDispatcher,
        }) as unknown as Response;
      } catch (error) {
        const ssrf = findSsrfBlock(error);
        if (ssrf) throw new Error(ssrf);
        throw error;
      }

      const isRedirect = response.status >= 300 && response.status < 400;
      const location = isRedirect ? response.headers.get('location') : null;

      if (!location) {
        // Not a redirect, or a redirect status with no Location header —
        // nothing to follow, hand the response back as-is.
        return response;
      }

      if (hops >= MAX_REDIRECT_HOPS) {
        throw new Error(`SSRF_BLOCKED: Maximum redirect depth (${MAX_REDIRECT_HOPS}) exceeded for ${config.url}`);
      }

      const nextUrl = new URL(location, currentUrl).toString();
      await validateUrl(nextUrl);
      currentUrl = nextUrl;
      hops += 1;
    }
  }

  validate(node: Node): { valid: boolean; errors?: string[] } {
    const callNode = node as CallNode;
    const errors: string[] = [];

    if (!callNode.config.url) {
      errors.push('url is required');
    }

    const validMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
    if (callNode.config.method && !validMethods.includes(callNode.config.method)) {
      errors.push(`method must be one of: ${validMethods.join(', ')}`);
    }

    return {
      valid: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
    };
  }
}

/**
 * Reads a fetch Response body with a hard byte cap, failing cleanly instead
 * of buffering an unbounded response into memory.
 *
 * Enforces the cap two ways:
 *  1. Declared Content-Length check up front (cheap, catches the honest case).
 *  2. A streamed read via response.body.getReader() with a running total,
 *     aborting the read the moment the cap is crossed — covers responses
 *     with no/incorrect Content-Length, and this is what native fetch
 *     (Node 18+ undici) responses use.
 *
 * Response test doubles that don't implement a streamable `.body` (common in
 * this repo's mocked-fetch unit tests) fall back to the original
 * json()/text()/arrayBuffer() calls unchanged, so existing test mocks keep
 * working as-is.
 */
async function readResponseBodyWithLimit(
  response: Response,
  contentType: string,
  maxBytes: number
): Promise<unknown> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength) {
    const declared = Number.parseInt(declaredLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`RESPONSE_TOO_LARGE: response declared content-length of ${declared} bytes exceeds the ${maxBytes}-byte limit`);
    }
  }

  const streamBody = (response as unknown as { body?: ReadableStream<Uint8Array> | null }).body;
  if (streamBody && typeof streamBody.getReader === 'function') {
    const reader = streamBody.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`RESPONSE_TOO_LARGE: response body exceeds the ${maxBytes}-byte limit`);
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    if (contentType.includes('application/json')) {
      const text = Buffer.from(merged).toString('utf-8');
      return text.length > 0 ? JSON.parse(text) : null;
    } else if (contentType.includes('text/') || contentType.includes('xml') || contentType.includes('html')) {
      return Buffer.from(merged).toString('utf-8');
    }
    return merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength);
  }

  // Fallback for Response objects without a streamable body (test doubles,
  // older runtimes). The Content-Length check above is the only pre-parse
  // size guard available in this path.
  if (contentType.includes('application/json')) {
    return await response.json();
  } else if (contentType.includes('text/') || contentType.includes('xml') || contentType.includes('html')) {
    return await response.text();
  }
  return await response.arrayBuffer();
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly statusText: string,
    public readonly body: unknown
  ) {
    super(`HTTP ${status}: ${statusText}`);
    this.name = 'HttpError';
  }
}

export const callExecutor = new CallExecutor();
