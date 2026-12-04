/**
 * ONBOARD-P2: has this profile's server ever answered from this machine?
 * A profile that has not (no recorded health success, never signed in) and whose server is dead is a first-run
 * problem (wrong address), not an outage, so the TUI offers to connect elsewhere instead of spinning "restarting".
 */
const HOUR = 3600 * 1000;

export function isNeverAnswered(profile) {
  if (!profile) return false;
  if (profile.lastHealthyAt) return false;
  if (profile.auth?.access_token) return false; // a sign-in worked once, so the server answered
  return true;
}

/** The ISO time to record after a successful health probe, or null when a recent stamp already exists. */
export function healthyStamp(profile, now = Date.now()) {
  const prev = Date.parse(profile?.lastHealthyAt || '');
  if (Number.isFinite(prev) && now - prev < HOUR) return null;
  return new Date(now).toISOString();
}
