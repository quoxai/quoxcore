/**
 * Unified Event Stream — WebSocket broadcaster for AEE envelopes
 *
 * Manages connected WebSocket clients and broadcasts AEE envelopes
 * from all sources (chat, bastion, fleet, workflow) in real-time.
 * Supports per-client filtering by layer and entity.
 *
 * Created: CLI-2d (Stream CLI Phase 2)
 */

class EventStreamHub {
  constructor() {
    /** @type {Map<WebSocket, {layers?: string[], entity?: string}>} */
    this._clients = new Map();
    this._broadcastCount = 0;
  }

  /**
   * Register a WebSocket client with optional filters.
   * @param {WebSocket} ws - WebSocket connection
   * @param {{layers?: string[], entity?: string}} filters - Optional filters
   */
  addClient(ws, filters = {}) {
    this._clients.set(ws, filters);
  }

  /**
   * Remove a WebSocket client.
   * @param {WebSocket} ws
   */
  removeClient(ws) {
    this._clients.delete(ws);
  }

  /**
   * Number of connected clients.
   * @returns {number}
   */
  clientCount() {
    return this._clients.size;
  }

  /**
   * Broadcast an AEE envelope to all matching clients.
   * Clients with closed connections or send errors are auto-removed.
   * @param {Object} envelope - AEE v1 envelope
   */
  broadcast(envelope) {
    this._broadcastCount++;
    const json = JSON.stringify(envelope);

    for (const [ws, filters] of this._clients) {
      // Skip closed connections
      if (ws.readyState !== 1) continue;

      // Apply layer filter
      if (filters.layers && filters.layers.length > 0) {
        const intent = envelope.intent || '';
        const matchesLayer = filters.layers.some(layer => intent.startsWith(layer + '.'));
        if (!matchesLayer) continue;
      }

      // Apply entity filter
      if (filters.entity) {
        if (!this._matchesEntity(envelope, filters.entity)) continue;
      }

      // Send (fire-and-forget per client)
      try {
        ws.send(json);
      } catch {
        this._clients.delete(ws);
      }
    }
  }

  /**
   * Check if an envelope mentions a specific entity.
   * Searches payload.details.targets, payload.host_id, and from/to fields.
   * @param {Object} envelope
   * @param {string} entity
   * @returns {boolean}
   */
  _matchesEntity(envelope, entity) {
    const str = JSON.stringify(envelope);
    return str.includes(entity);
  }

  /**
   * Get hub statistics.
   * @returns {{clients: number, broadcasts: number}}
   */
  stats() {
    return {
      clients: this._clients.size,
      broadcasts: this._broadcastCount,
    };
  }
}

/**
 * VULCAN FND_01M7GP2EEM5GM30AJ321Y3N6MA (CRITICAL): the collector's stream hub. The base hub sent every envelope to
 * every client; on a shared instance that is every org's audit traffic to anyone connected. Here each client carries
 * the org its verified token named (addClient's scope), and an envelope goes only to clients of its own org
 * (broadcast's orgId). A client with no scope or no org, or an envelope with no org, reaches nobody. The layer and
 * entity filters still apply inside the org.
 */
class OrgScopedEventStreamHub extends EventStreamHub {
  constructor() {
    super();
    /** @type {WeakMap<WebSocket, string>} */
    this._orgOf = new WeakMap();
  }

  addClient(ws, filters = {}, scope = null) {
    super.addClient(ws, filters);
    if (scope && scope.orgId) this._orgOf.set(ws, String(scope.orgId));
  }

  broadcast(envelope, { orgId = null } = {}) {
    this._broadcastCount++;
    if (!orgId) return;
    const org = String(orgId);
    const json = JSON.stringify(envelope);
    for (const [ws, filters] of this._clients) {
      if (ws.readyState !== 1) continue;
      if (this._orgOf.get(ws) !== org) continue;
      if (filters.layers && filters.layers.length > 0) {
        const intent = envelope.intent || '';
        if (!filters.layers.some((layer) => intent.startsWith(layer + '.'))) continue;
      }
      if (filters.entity && !this._matchesEntity(envelope, filters.entity)) continue;
      try {
        ws.send(json);
      } catch {
        this._clients.delete(ws);
      }
    }
  }
}

module.exports = { EventStreamHub, OrgScopedEventStreamHub };
