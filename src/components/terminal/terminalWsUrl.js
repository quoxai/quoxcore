/**
 * terminalWsUrl: the one place that builds WebSocket URLs for the collector's
 * terminal sockets (workspace shell, shell observer, Quox CLI, integration
 * login). Auth rides the httpOnly access_token cookie on the upgrade, so no
 * credential ever goes in these URLs.
 */

const COLLECTOR_TERMINAL = '/collector/terminal';

/** ws: or wss: matching the page protocol. */
export function wsScheme(protocol) {
  return protocol === 'https:' ? 'wss:' : 'ws:';
}

/**
 * Build a collector terminal socket URL.
 * @param {{protocol: string, host: string}} loc  usually window.location
 * @param {string} path  path under /collector/terminal, e.g. '/shell/ws'
 * @param {Object<string, string>|URLSearchParams} [query]  optional query params
 */
export function buildTerminalWsUrl({ protocol, host }, path, query) {
  const base = `${wsScheme(protocol)}//${host}${COLLECTOR_TERMINAL}${path}`;
  if (!query) return base;
  const params = query instanceof URLSearchParams ? query : new URLSearchParams(query);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

/**
 * Workspace shell socket. With a sessionId it is a reconnection URL (session
 * only); otherwise it carries mode and, for ssh, the host.
 */
export function buildShellWsUrl(protocol, host, mode, hostId, sessionId) {
  const loc = { protocol, host };
  if (sessionId) {
    return `${buildTerminalWsUrl(loc, '/shell/ws')}?session=${encodeURIComponent(sessionId)}`;
  }
  const params = new URLSearchParams({ mode });
  if (mode === 'ssh' && hostId) params.set('host', hostId);
  return buildTerminalWsUrl(loc, '/shell/ws', params);
}

/** Read-only observer socket for a shell session, with the owner-minted observe token when there is one. */
export function buildObserverWsUrl(loc, sessionId, observeToken) {
  const base = `${buildTerminalWsUrl(loc, '/shell/observe')}?session=${encodeURIComponent(sessionId)}`;
  return observeToken ? `${base}&observe_token=${encodeURIComponent(observeToken)}` : base;
}

/**
 * The /cli socket. With no app it opens the server's default (the Quox
 * conversation app, bare `quox`); ?app= names another allowlisted app, which
 * the server checks against its own list (anything else is a 400).
 */
export function buildQuoxCliWsUrl(loc, app) {
  return buildTerminalWsUrl(loc, '/quox-cli/ws', app ? { app } : undefined);
}

/** Settings integration login terminal (claude by default, or ?app=codex). */
export function buildIntegrationLoginWsUrl(loc, app) {
  return buildTerminalWsUrl(loc, '/ws', app ? { app } : undefined);
}
