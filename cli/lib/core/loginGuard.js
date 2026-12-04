/**
 * Login guards shared by `quox login` and the TUI /login.
 *  - prefill comes ONLY from the active profile's own last_email
 *  - a non-default profile signing in as an email another profile already holds gets a y/N warning
 *  - a 429 says how long to wait (or that retrying may extend the limit)
 */

/** The active profile's own last_email, or ''. Never another profile's, never a global. */
export function loginPrefillEmail(config) {
  try { return String(config.getActiveProfile?.()?.last_email || '').trim(); } catch { return ''; }
}

/** A server URL reduced to scheme://host:port so https://H, https://h/ and https://h:443 compare equal. '' when not a URL. */
export function normalizeServerUrl(u) {
  try { const x = new URL(String(u)); return `${x.protocol}//${x.hostname.toLowerCase()}:${x.port || (x.protocol === 'https:' ? '443' : '80')}`; } catch { return ''; }
}

/**
 * Name of ANOTHER profile currently signed in as `email` (case-insensitive), else null.
 * H2: the same email on a DIFFERENT server is a different account. When `url` (the server this sign-in targets) is
 * given and the other profile has its own server URL that differs, it does not count. A profile with no URL of its
 * own is unknown, so it still counts (the safe side for an identity guard).
 */
export function profileHoldingEmail(config, email, url = null) {
  const want = String(email || '').trim().toLowerCase();
  if (!want) return null;
  const me = config.getActiveProfileName?.();
  for (const [name, p] of Object.entries(config._data?.profiles || {})) {
    if (name === me) continue;
    if (String(p?.auth?.email || '').trim().toLowerCase() !== want) continue;
    const mine = normalizeServerUrl(url), theirs = normalizeServerUrl(p?.url);
    if (mine && theirs && mine !== theirs) continue;
    return name;
  }
  return null;
}

/** Only a non-default profile needs the warning: it is how agent-only profiles become the owner. */
export function isNonDefaultProfile(config) {
  return Boolean(config._data?.activeProfile) && config.getActiveProfileName?.() !== config._data.activeProfile;
}

export function sameIdentityWarning(email, holder, profile) {
  return `${email} is already signed in as profile '${holder}'. Sign profile '${profile}' in as the same user? y/N`;
}

/** Plain-language wait guidance for a rate-limited sign-in. */
export function rateLimitHint({ retryAfterMs } = {}) {
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const min = Math.max(1, Math.ceil(retryAfterMs / 60000));
    return `Too many authentication attempts: try again in ~${min} min; each retry may extend the limit.`;
  }
  return 'Too many authentication attempts: wait a few minutes; retrying now may extend the limit.';
}

/** Retry-After (seconds or HTTP date) header and common body fields -> ms, else null. */
export function retryAfterMsFrom(res, data) {
  const h = res?.headers?.get?.('retry-after');
  if (h != null && h !== '') {
    const n = Number(h);
    if (Number.isFinite(n)) return n * 1000;
    const t = Date.parse(h);
    if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  }
  const s = data?.retry_after ?? data?.retryAfter ?? data?.retry_after_seconds;
  if (Number.isFinite(Number(s)) && s != null) return Number(s) * 1000;
  const reset = data?.reset_at ?? data?.resetAt ?? data?.reset;
  if (reset != null) {
    const t = typeof reset === 'number' ? (reset < 1e12 ? reset * 1000 : reset) : Date.parse(reset);
    if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  }
  return null;
}
