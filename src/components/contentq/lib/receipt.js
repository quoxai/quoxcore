/**
 * ContentQ brand-receipt helpers (CO-P8). Pure functions over the receipt the
 * collector stores on a draft (services/collector/lib/contentq/draft.js
 * normaliseCheck + the receipt block).
 *
 * The one rule this file exists to hold: a check that did not run
 * (status 'not_checked') is NEVER shown as a pass. Only status 'checked' with
 * pass === true reads as passed.
 */

/**
 * @param {object|null} receipt  draft.receipt
 * @returns {{ key: 'passed'|'failed'|'not_checked', label: string, pill: string, reason: string|null }}
 */
export function checkVerdict(receipt) {
  const check = receipt && receipt.check;
  if (!check || check.status !== 'checked') {
    return {
      key: 'not_checked',
      label: 'Not checked',
      pill: 'qx-pill--degraded',
      reason: (check && check.reason) || 'no brand check recorded',
    };
  }
  if (check.pass === true) return { key: 'passed', label: 'Brand check passed', pill: 'qx-pill--online', reason: null };
  return { key: 'failed', label: 'Brand check failed', pill: 'qx-pill--offline', reason: null };
}

/** The failed rules from a checked receipt, split by severity. Empty for not_checked. */
export function findingsOf(receipt) {
  const check = receipt && receipt.check;
  const results = check && check.status === 'checked' && Array.isArray(check.results) ? check.results : [];
  const failed = results.filter((r) => r && r.status === 'fail');
  return {
    hard: failed.filter((r) => r.severity === 'hard'),
    soft: failed.filter((r) => r.severity !== 'hard'),
    hardFails: Number(check && check.hardFails) || 0,
    softFails: Number(check && check.softFails) || 0,
  };
}

/** The brand label a receipt names (slug, else id), with its revision. */
export function brandLabel(draft) {
  const b = draft && draft.receipt && draft.receipt.brand;
  const name = (b && (b.slug || b.id)) || (draft && draft.brand_id) || 'unknown brand';
  const rev = (b && b.revision) ?? (draft && draft.brand_revision);
  return rev !== undefined && rev !== null ? `${name} r${rev}` : name;
}

/**
 * The payload hash a slot freezes, computed the way services/collector/lib/contentq/queue.js
 * payloadHash does: sha256 over JSON.stringify([v, draft_id, channel, title, body]).
 * Resolves null when WebCrypto is unavailable (the caller says "not verified here").
 */
export async function payloadSha256(draft, channel) {
  const subtle = typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle || typeof TextEncoder === 'undefined' || !draft) return null;
  const text = JSON.stringify([1, draft.id, channel, draft.title || null, String(draft.body ?? '')]);
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function shortHash(h) {
  return typeof h === 'string' && h.length > 12 ? `${h.slice(0, 12)}…` : h || '';
}

export function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}
