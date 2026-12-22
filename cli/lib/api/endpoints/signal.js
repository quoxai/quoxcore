/**
 * 'signal.*' endpoints: QuoxSignal (QINTEL-SIGNAL-CLI). Reads, plus two writes: signal.sources.add
 * (follow a source, quox#2043; the proxy emits the AEE intent 'signal.source.followed') and signal.sources.remove
 * (stop following one; the proxy emits 'signal.source.unfollowed'). Proxied through the collector
 * (services/collector/server.js: app.all('/api/v1/signal/*', ...) rewrites to QUOXSIGNAL_URL/api/v1/*,
 * port 3108, repo quoxai/quox-signal). The proxy resolves the caller's org, forces it onto the
 * upstream request and enforces the 'quoxsignal' licence gate, so a 403 is the gate working.
 * Never call :3108 directly.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

const B = '/api/v1/signal';
const enc = encodeURIComponent;

export const signal = {
  'signal.sources.list': { method: 'GET', service: 'collector', path: () => `${B}/sources`, tags: ['live-safe'] },
  'signal.sources.add': { method: 'POST', service: 'collector', path: () => `${B}/sources` },
  'signal.sources.remove': { method: 'DELETE', service: 'collector', path: ({ id, purge }) => `${B}/sources/${enc(id)}${purge ? `?purge=${enc(purge)}` : ''}` },
  'signal.items.list': { method: 'GET', service: 'collector', path: ({ query = '' } = {}) => `${B}/items${query}`, tags: ['live-safe'] },
  'signal.items.get': { method: 'GET', service: 'collector', path: ({ id }) => `${B}/items/${enc(id)}`, tags: ['live-safe'] },
  'signal.items.lenses': { method: 'GET', service: 'collector', path: ({ id }) => `${B}/items/${enc(id)}/lenses`, tags: ['live-safe'] },
  'signal.proposals.list': { method: 'GET', service: 'collector', path: ({ query = '' } = {}) => `${B}/proposals${query}`, tags: ['live-safe'] },
  'signal.proposals.get': { method: 'GET', service: 'collector', path: ({ id }) => `${B}/proposals/${enc(id)}`, tags: ['live-safe'] },
  'signal.stats': { method: 'GET', service: 'collector', path: () => `${B}/stats`, tags: ['live-safe'] },
  'signal.settings': { method: 'GET', service: 'collector', path: () => `${B}/settings`, tags: ['live-safe'] },
};
