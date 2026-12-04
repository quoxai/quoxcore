/**
 * observerClient — Frontend API client for terminal observer features.
 *
 * Creates observer URLs (via REST) and builds WebSocket URLs for connecting
 * to read-only terminal observer streams.
 */

import { buildObserverWsUrl as buildTerminalObserverWsUrl } from '../components/terminal/terminalWsUrl';

const COLLECTOR_BASE = '/collector';

/**
 * Create an observer URL for a session (owner only).
 * POST /terminal/shell/sessions/:sessionId/observe
 * @param {string} sessionId — The shell session ID to share
 * @returns {Promise<{observeUrl: string, observeToken: string, expiresAt: string, sessionId: string, observerCount: number, maxObservers: number}>}
 */
export async function createObserveUrl(sessionId) {
  const res = await fetch(`${COLLECTOR_BASE}/terminal/shell/sessions/${encodeURIComponent(sessionId)}/observe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'request_failed' }));
    throw new Error(err.message || err.error || `HTTP ${res.status}`);
  }
  return res.json();
}

/**
 * Build a WebSocket URL for the observer endpoint.
 * @param {string} sessionId — The shell session to observe
 * @param {string} [observeToken] — The token the session owner minted (the link's observe_token)
 * @returns {string} Full WebSocket URL
 */
export function buildObserverWsUrl(sessionId, observeToken) {
  return buildTerminalObserverWsUrl(window.location, sessionId, observeToken);
}
