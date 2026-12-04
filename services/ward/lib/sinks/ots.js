/**
 * TRUST-LAYER-PQC: OpenTimestamps (OTS) sink.
 *
 * Anchors a WARD tip hash in Bitcoin through the public OpenTimestamps calendars. Beside the RFC 3161 TSA sink,
 * not instead of it: every other time witness of Quox evidence is a signature that a large quantum computer could
 * forge, while an OTS proof rests only on SHA-256 and Bitcoin proof of work. It proves "this hash existed by
 * block N" and nothing about who made it.
 *
 * Only the 32-byte tip_chain_hash leaves the box. Each calendar answers POST <calendar>/digest with a serialized
 * OTS timestamp that continues from the digest and ends in a PENDING attestation. This sink only concatenates
 * bytes into the standard .ots file layout; it never parses or verifies one. Upgrading the pending proof to a
 * Bitcoin attestation and verifying it is the reference client's job:
 *   ots upgrade <file.ots>
 *   ots verify -d <tip_chain_hash> <file.ots>
 *
 * Zero-config default: the two public pool calendars. Override with WARD_OTS_CALENDARS (comma list).
 *
 * sink_ref format: ots:<k>of<n>#<tip_seq>  (k calendars of n answered)
 */

export const DEFAULT_CALENDARS = Object.freeze([
  'https://a.pool.opentimestamps.org',
  'https://b.pool.opentimestamps.org',
]);
const OTS_MEDIA_TYPE = 'application/vnd.opentimestamps.v1';
const CALENDAR_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BYTES = 64 * 1024; // a pending calendar timestamp is a few hundred bytes

// Standard .ots header: magic, then major version 1. 0x08 is the sha256 file-hash op.
const OTS_MAGIC = Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294', 'hex');
const OTS_MAJOR_VERSION = 0x01;
const OP_SHA256 = 0x08;
const FORK = 0xff;

function assertHash(hexHash) {
  if (typeof hexHash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hexHash)) {
    throw new Error(`Invalid SHA-256 hex hash: expected 64 hex chars, got ${typeof hexHash === 'string' ? hexHash.length : 0}`);
  }
}

/** Calendar list: config.calendars, then WARD_OTS_CALENDARS (comma list), then the two public pools. */
export function resolveCalendars(config = {}) {
  const norm = (list) => list.map((u) => String(u).trim().replace(/\/+$/, '')).filter(Boolean);
  if (Array.isArray(config.calendars) && config.calendars.length) return norm(config.calendars);
  const env = process.env.WARD_OTS_CALENDARS;
  if (env && env.trim()) {
    const list = norm(env.split(','));
    if (list.length) return list;
  }
  return [...DEFAULT_CALENDARS];
}

/**
 * Assemble a standard .ots file: magic + 0x01 + 0x08 + digest + timestamp. With several calendar responses the
 * timestamp is a fork: every response except the last is prefixed by 0xff.
 *
 * @param {string} hexHash - the 32-byte digest, hex
 * @param {Buffer[]} responses - calendar response bodies, in calendar order
 * @returns {Buffer}
 */
export function buildOtsFile(hexHash, responses) {
  assertHash(hexHash);
  if (!Array.isArray(responses) || responses.length === 0) throw new Error('buildOtsFile needs at least one calendar response');
  const parts = [OTS_MAGIC, Buffer.from([OTS_MAJOR_VERSION, OP_SHA256]), Buffer.from(hexHash, 'hex')];
  responses.forEach((r, i) => {
    if (i < responses.length - 1) parts.push(Buffer.from([FORK]));
    parts.push(Buffer.from(r));
  });
  return Buffer.concat(parts);
}

/** POST the digest to one calendar. Resolves to the response bytes or throws with the reason. */
async function submitToCalendar(calendar, digest, fetchFn) {
  const resp = await fetchFn(`${calendar}/digest`, {
    method: 'POST',
    headers: { Accept: OTS_MEDIA_TYPE },
    body: digest,
    signal: AbortSignal.timeout(CALENDAR_TIMEOUT_MS),
  });
  // An error body is not data: only a 2xx with a non-empty body is a timestamp.
  if (!resp || !resp.ok) throw new Error(`HTTP ${resp ? resp.status : 'no response'}`);
  const body = Buffer.from(await resp.arrayBuffer());
  if (body.length === 0) throw new Error('empty response body');
  if (body.length > MAX_RESPONSE_BYTES) throw new Error(`response too large (${body.length} bytes)`);
  return body;
}

/**
 * Publish a WARD tip to the OpenTimestamps calendars. Never throws.
 *
 * @param {object} tip - WARD tip (tip_chain_hash, tip_seq)
 * @param {object} [config] - { calendars?: string[], fetch?: Function }
 * @returns {Promise<{success: boolean, sink_ref: string|null, ots_base64: string|null, error: string|null, calendar_errors?: string[]}>}
 */
export async function publish(tip, config = {}) {
  try {
    const hash = tip && tip.tip_chain_hash;
    if (!hash) return { success: false, sink_ref: null, ots_base64: null, error: 'No tip_chain_hash' };
    assertHash(hash);
    const fetchFn = typeof config.fetch === 'function' ? config.fetch : globalThis.fetch;
    const calendars = resolveCalendars(config);
    const digest = Buffer.from(hash, 'hex');

    const settled = await Promise.allSettled(calendars.map((c) => submitToCalendar(c, digest, fetchFn)));
    const responses = [];
    const calendarErrors = [];
    settled.forEach((s, i) => {
      if (s.status === 'fulfilled') responses.push(s.value);
      else calendarErrors.push(`${new URL(calendars[i]).host}: ${(s.reason && s.reason.message) || s.reason}`);
    });

    if (responses.length === 0) {
      return { success: false, sink_ref: null, ots_base64: null, error: `no calendar answered (${calendarErrors.join('; ')})`, calendar_errors: calendarErrors };
    }
    const file = buildOtsFile(hash, responses);
    return {
      success: true,
      sink_ref: `ots:${responses.length}of${calendars.length}#${tip.tip_seq}`,
      ots_base64: file.toString('base64'),
      error: null,
      ...(calendarErrors.length ? { calendar_errors: calendarErrors } : {}),
    };
  } catch (err) {
    return { success: false, sink_ref: null, ots_base64: null, error: err.message };
  }
}

export const type = 'ots';
