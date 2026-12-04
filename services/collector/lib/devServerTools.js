'use strict';

/**
 * devServerTools.js: READ-ONLY chat tools for the dev servers (DEVSUITE), rung 2 of the
 * pipeline (quoxcli > quoxon). The CLI verbs `quox dev doctor|skills status|sessions list`
 * already exist; these answer the same questions by conversation.
 *
 *   dev_servers_list    the org's dev hosts: enabled capabilities, last seen, pack vs current
 *   dev_server_doctor   the same checks `quox dev doctor <host>` runs, same endpoints
 *   dev_skills_status   per host: pack version, behind or not
 *   dev_sessions_list   tmux sessions on a host that has dev.sessions enabled
 *
 * No enable, sync, deploy, reboot, resident or session send lives here, on purpose.
 *
 * Data comes from the collector's OWN handlers (GET /api/v1/dev-servers, .../skill-pack-status,
 * /api/v1/dev-sessions/tmux/:hostId) run in-process with the turn's org as the caller, so the
 * org-scope checks those routes apply are the ones that apply here. server.js wires `deps`;
 * unwired the tools refuse. Every answer carries the freshness of what it read and never
 * states health it did not check.
 */

const STALE_MIN = 15; // the same threshold `quox dev doctor` uses
const MAX_HOSTS = 25;

let _deps = null;
/**
 * deps: {
 *   listServers(orgId)            -> {status, body}   body {servers:[...]}
 *   packStatus(orgId, hostId)     -> {status, body}   body {status, installedVersion, currentVersion, drifted}
 *   sessionsList(orgId, hostId)   -> {status, body}
 *   supervisor(orgId, hostId)     -> {status, body}   (optional)
 *   now()                         -> epoch ms (optional, tests)
 * }
 */
function configureDevServers(deps) {
  _deps = deps && typeof deps.listServers === 'function' && typeof deps.packStatus === 'function' ? deps : null;
}

/**
 * Run an express-style handler in-process and collect {status, body}. The request is a USER
 * request for `orgId` (never a service request), so the handler's org-scope guard applies.
 */
function runHandler(handler, { orgId, params = {}, query = {} }) {
  return new Promise((resolve) => {
    const res = {
      _status: 200,
      status(c) { this._status = c; return this; },
      json(b) { resolve({ status: this._status, body: b }); return this; },
    };
    const req = { user: { org_id: orgId }, params, query, headers: {} };
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((err) => resolve({ status: 500, body: { error: String(err && err.message || err) } }));
  });
}

function needOrg(ctx) {
  if (!ctx || !ctx.orgId) throw new Error('org_context_required: dev server tools need an authenticated org context.');
  return ctx.orgId;
}
function now() { return _deps && typeof _deps.now === 'function' ? _deps.now() : Date.now(); }

/** "16 days ago" / "5m ago" / null-safe. */
function ago(ms) {
  if (ms === null || ms === undefined) return null;
  const mins = Math.max(0, Math.round((now() - Number(ms)) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)} days ago`;
}
function lastSeen(s) {
  const ms = s.last_seen_at === null || s.last_seen_at === undefined ? null : Number(s.last_seen_at);
  const mins = ms === null ? null : Math.round((now() - ms) / 60000);
  return { last_seen_at: ms, last_seen_minutes: mins, last_seen: ms === null ? 'never seen' : `last seen ${ago(ms)}`, stale: mins === null || mins > STALE_MIN };
}

async function loadServers(orgId) {
  if (!_deps) return { error: 'dev_servers_unavailable: the dev server service is not wired. Nothing was checked.' };
  const r = await _deps.listServers(orgId);
  if (!r || r.status < 200 || r.status >= 300) {
    const detail = r && r.body && (r.body.message || r.body.error) ? (r.body.message || r.body.error) : `status ${r && r.status}`;
    return { error: `The dev server registry could not be read (${detail}). Nothing was checked, so no health can be stated.` };
  }
  return { servers: Array.isArray(r.body && r.body.servers) ? r.body.servers : [] };
}

/** Pack state for one host; a failed probe is "unknown", never "missing" (same rule as the CLI). */
async function packFor(orgId, hostId) {
  try {
    const r = await _deps.packStatus(orgId, hostId);
    if (!r || r.status < 200 || r.status >= 300) {
      const detail = r && r.body && r.body.error ? r.body.error : `status ${r && r.status}`;
      return { pack_status: 'unknown', pack_error: detail };
    }
    const b = r.body || {};
    return {
      pack_status: b.status || 'unknown',
      installed_version: b.installedVersion === undefined ? null : b.installedVersion,
      current_version: b.currentVersion === undefined ? null : b.currentVersion,
      behind: b.drifted === undefined ? null : b.drifted,
    };
  } catch (err) {
    return { pack_status: 'unknown', pack_error: err.message };
  }
}

const NO_DELIVERY_TIME = 'last delivery time is not reported by the skill-pack status endpoint';

function packLine(p) {
  if (p.pack_status === 'unknown') return `skill pack state unknown${p.pack_error ? ` (${p.pack_error})` : ''}`;
  if (p.pack_status === 'missing') return 'skill pack not installed';
  if (p.behind) return `skill pack v${p.installed_version} behind current v${p.current_version}`;
  if (p.behind === false) return `skill pack v${p.installed_version} is current`;
  return `skill pack ${p.pack_status}`;
}

function findingsFor(s, p) {
  const f = [];
  if (!s.profile_verified) f.push('profile not verified');
  const seen = lastSeen(s);
  if (seen.last_seen_at === null) f.push('never seen');
  else if (seen.stale) f.push(`last seen ${ago(seen.last_seen_at)}`);
  const enabled = Array.isArray(s.enabled_capabilities) ? s.enabled_capabilities : [];
  if (enabled.length === 0) f.push('no capabilities enabled');
  if (enabled.length > 0 && s.resident_state !== 'provisioned') {
    let t = 'resident identity not provisioned (re-run quox dev enable)';
    if (s.resident_state === 'failed' && s.resident_detail) t += ` (${s.resident_detail})`;
    f.push(t);
  }
  if (p.pack_status === 'missing') f.push('skill pack not installed');
  else if (p.behind) f.push(`skill pack v${p.installed_version} behind v${p.current_version}`);
  else if (p.pack_status === 'unknown') f.push(`skill pack status unknown${p.pack_error ? ` (${p.pack_error})` : ''}`);
  return f;
}

async function packsForAll(orgId, servers) {
  const subset = servers.slice(0, MAX_HOSTS);
  const packs = await Promise.all(subset.map((s) => packFor(orgId, s.host_id)));
  return { subset, packs, truncated: servers.length > subset.length };
}

const DEV_SERVER_TOOLS = {
  dev_servers_list: {
    name: 'dev_servers_list',
    description: "List the org's dev servers (hosts enrolled by `quox dev enable`): role (the capabilities each advertises), when each was last seen, and its skill-pack version against the current version. Read-only; same registry as `quox dev doctor`. Use it for 'which of my dev servers are healthy / up to date / behind', 'what dev servers do I have', 'is the skill pack current'. It reports what the registry holds and when it was last seen; it does not probe the hosts live, so it never claims a host is healthy, only what was found.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx) => {
      const orgId = needOrg(ctx);
      try {
        const l = await loadServers(orgId);
        if (l.error) return { success: false, error: l.error };
        const { subset, packs, truncated } = await packsForAll(orgId, l.servers);
        const servers = subset.map((s, i) => {
          const p = packs[i];
          const seen = lastSeen(s);
          const enabled = Array.isArray(s.enabled_capabilities) ? s.enabled_capabilities : [];
          return {
            host_id: s.host_id,
            hostname: s.hostname || null,
            role: enabled.length ? enabled.join(', ') : 'no capabilities enabled',
            enabled_capabilities: enabled,
            last_seen: seen.last_seen,
            last_seen_minutes: seen.last_seen_minutes,
            stale: seen.stale,
            profile_verified: !!s.profile_verified,
            ...p,
            pack_summary: packLine(p),
          };
        });
        const behind = servers.filter((s) => s.behind).length;
        const stale = servers.filter((s) => s.stale).length;
        return {
          success: true,
          count: l.servers.length,
          shown: servers.length,
          truncated,
          behind_count: behind,
          stale_count: stale,
          servers,
          checked: 'registry rows and skill-pack records, read just now; hosts were NOT probed live',
          note: `Quote each host's "last_seen" in the answer. A host seen long ago may be healthy now or not; this is the registry's view at its last heartbeat. For the full checks on one host use dev_server_doctor. ${NO_DELIVERY_TIME}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  dev_server_doctor: {
    name: 'dev_server_doctor',
    description: "Run the checks `quox dev doctor <host>` runs on one dev server and report what was found: signed profile verified, still beating (last seen), capabilities enabled, resident identity, skill pack installed and current, headless supervisor on or off. Read-only. Pass host (the host_id); omit it to check every registered dev server. A problem list is a finding, an empty one means those checks passed, not that the host is healthy in every way.",
    input_schema: {
      type: 'object',
      properties: { host: { type: 'string', description: 'The dev server host_id. Omit to check every registered dev server.' } },
      required: [],
    },
    execute: async (input, ctx) => {
      const orgId = needOrg(ctx);
      try {
        const host = input && typeof input.host === 'string' ? input.host.trim() : '';
        const l = await loadServers(orgId);
        if (l.error) return { success: false, error: l.error };
        const targets = host ? l.servers.filter((s) => s.host_id === host) : l.servers;
        if (host && targets.length === 0) {
          return { success: true, host, registered: false, result: `${host} is not a registered dev server for this org, so there is nothing to check; it has not been enrolled. Enrol it with \`quox dev enable ${host}\`.` };
        }
        if (targets.length === 0) return { success: true, count: 0, registered: false, result: 'No dev servers are registered for this org.' };
        const { subset, packs, truncated } = await packsForAll(orgId, targets);
        const report = [];
        for (let i = 0; i < subset.length; i++) {
          const s = subset[i];
          const p = packs[i];
          let supervisor = { enabled: null, slot: null };
          if (typeof _deps.supervisor === 'function') {
            try {
              const r = await _deps.supervisor(orgId, s.host_id);
              supervisor = r && r.status >= 200 && r.status < 300
                ? { enabled: !!(r.body && r.body.enabled), slot: (r.body && r.body.slot) || null }
                : { enabled: null, slot: null, error: `status ${r && r.status}` };
            } catch (err) { supervisor = { enabled: null, slot: null, error: err.message }; }
          } else {
            supervisor = { enabled: !!s.supervisor_enabled, slot: s.supervisor_slot || null };
          }
          const findings = findingsFor(s, p);
          const seen = lastSeen(s);
          report.push({
            host_id: s.host_id,
            ready: findings.length === 0,
            findings,
            capabilities: Array.isArray(s.enabled_capabilities) ? s.enabled_capabilities : [],
            last_seen: seen.last_seen,
            last_seen_minutes: seen.last_seen_minutes,
            pack: p.pack_status,
            installed_version: p.installed_version === undefined ? null : p.installed_version,
            current_version: p.current_version === undefined ? null : p.current_version,
            supervisor,
          });
        }
        return {
          success: true,
          count: targets.length,
          truncated,
          problems_hosts: report.filter((r) => !r.ready).length,
          report,
          checked: 'registry state, skill-pack record and supervisor switch, read just now; the host itself was NOT probed live (no ping, no command run on it)',
          note: `Quote "last_seen" for every host. "ready" means none of these registry checks found a problem, not that the host is healthy beyond them.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  dev_skills_status: {
    name: 'dev_skills_status',
    description: "Skill-pack status per dev server: installed pack version, current version, behind or not, and whether the pack is installed at all. Read-only; the same endpoint as `quox dev skills status <host>`. Pass host for one server, omit for all. Does not sync or install anything.",
    input_schema: {
      type: 'object',
      properties: { host: { type: 'string', description: 'The dev server host_id. Omit for every registered dev server.' } },
      required: [],
    },
    execute: async (input, ctx) => {
      const orgId = needOrg(ctx);
      try {
        const host = input && typeof input.host === 'string' ? input.host.trim() : '';
        const l = await loadServers(orgId);
        if (l.error) return { success: false, error: l.error };
        const targets = host ? l.servers.filter((s) => s.host_id === host) : l.servers;
        if (host && targets.length === 0) {
          return { success: true, host, registered: false, result: `${host} is not a registered dev server for this org, so it has no skill-pack state.` };
        }
        const { subset, packs, truncated } = await packsForAll(orgId, targets);
        const hosts = subset.map((s, i) => {
          const p = packs[i];
          const seen = lastSeen(s);
          return { host_id: s.host_id, ...p, summary: packLine(p), host_last_seen: seen.last_seen };
        });
        return {
          success: true,
          count: targets.length,
          truncated,
          behind_count: hosts.filter((h) => h.behind).length,
          hosts,
          checked: 'skill-pack records compared with the current pack, read just now',
          note: `${NO_DELIVERY_TIME}; do not state one. "host_last_seen" is when the host last heartbeated, which bounds how fresh a drift report can be.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  dev_sessions_list: {
    name: 'dev_sessions_list',
    description: "List the interactive tmux sessions on a dev server, for hosts where dev.sessions is enabled. Read-only (same as `quox dev sessions list <host>`); it never creates, sends keys to, reads the pane of, or kills a session. If the host does not have dev.sessions enabled it says so and names the admin verb that enables it.",
    input_schema: {
      type: 'object',
      properties: { host: { type: 'string', description: 'The dev server host_id.' } },
      required: ['host'],
    },
    execute: async (input, ctx) => {
      const orgId = needOrg(ctx);
      try {
        const host = input && typeof input.host === 'string' ? input.host.trim() : '';
        if (!host) return { success: false, error: 'host is required (a dev server host_id). dev_servers_list shows them.' };
        const l = await loadServers(orgId);
        if (l.error) return { success: false, error: l.error };
        const s = l.servers.find((x) => x.host_id === host);
        if (!s) return { success: true, host, registered: false, result: `${host} is not a registered dev server for this org, so there are no sessions to list.` };
        const enabled = Array.isArray(s.enabled_capabilities) ? s.enabled_capabilities : [];
        const seen = lastSeen(s);
        if (!enabled.includes('dev.sessions')) {
          return {
            success: true,
            host,
            sessions_enabled: false,
            enabled_capabilities: enabled,
            last_seen: seen.last_seen,
            result: `Sessions aren't enabled on ${host} (it has: ${enabled.join(', ') || 'nothing enabled'}). An admin enables them with \`quox dev enable ${host} --capabilities ${[...new Set([...enabled, 'dev.sessions'])].join(',')}\`.`,
          };
        }
        const r = await _deps.sessionsList(orgId, host);
        if (!r || r.status < 200 || r.status >= 300) {
          const detail = r && r.body && (r.body.error || r.body.message) ? (r.body.error || r.body.message) : `status ${r && r.status}`;
          return { success: false, host, sessions_enabled: true, error: `Could not list sessions on ${host} (${detail}). ${seen.last_seen}. Nothing is known about its sessions right now.` };
        }
        const body = r.body || {};
        const sessions = Array.isArray(body.sessions) ? body.sessions : [];
        return {
          success: true,
          host,
          sessions_enabled: true,
          count: sessions.length,
          sessions,
          last_seen: seen.last_seen,
          checked: 'asked the host live for its tmux sessions just now',
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },
};

module.exports = { DEV_SERVER_TOOLS, configureDevServers, runHandler };
