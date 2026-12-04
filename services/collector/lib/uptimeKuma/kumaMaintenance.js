/**
 * Governed Uptime Kuma maintenance windows (NQ-KUMA P8): planned work does not page people.
 *
 *   list : read (no approval)
 *   open : kuma_maintenance_open  -> one-off 'single' window over chosen monitors   (MEDIUM, quox.kuma.maintenance.open)
 *   end  : kuma_maintenance_end   -> end a window early (paused, history kept)       (MEDIUM, quox.kuma.maintenance.end)
 *
 * Writes use the same approval gate and credential resolution as P2 (kumaGated.runGated, which wraps
 * withApprovalGate; both tool names are in AGENT_ALWAYS_PROPOSE_TOOLS). Monitor selection ('all' or a tag)
 * is resolved to concrete ids BEFORE the approval is filed, so the human approves exactly the monitors
 * that will be silenced and the fingerprint-bound input cannot drift.
 *
 * kumaDeployWindow() is the opt-in helper a deploy script (or the CLI `quox kuma maintenance open --for`)
 * calls to open a window around a deploy. It files the same approval; it never bypasses it.
 */

'use strict';

const { KumaAdminError } = require('./adminClient');
const { resolveClient, VIGIL_AGENT_ID } = require('./kumaMonitors');
const { validateWindow, validateMaintenanceId, ProtocolError, MAX_WINDOW_MINUTES } = require('./maintenanceProtocol');
const gated = require('./kumaGated');
const protocol = require('./maintenanceProtocol');

const MAINT_OPS = Object.freeze({
  open: { tool: 'kuma_maintenance_open', intent: 'quox.kuma.maintenance.open', risk: 'MEDIUM', corr: 'KUMA_MAINT_OPEN' },
  end: { tool: 'kuma_maintenance_end', intent: 'quox.kuma.maintenance.end', risk: 'MEDIUM', corr: 'KUMA_MAINT_END' },
});
const TOOL_TO_OP = Object.freeze(Object.fromEntries(Object.entries(MAINT_OPS).map(([op, d]) => [d.tool, op])));

const invalid = (m) => new KumaAdminError('invalid_input', m);
const toKuma = (fn) => { try { return fn(); } catch (e) { if (e instanceof ProtocolError) throw invalid(e.message); throw e; } };

async function maintenanceList(ctx, deps = {}) {
  try {
    const r = await resolveClient(ctx, deps);
    if (r.error) return r.error;
    const nowMs = deps.now ? deps.now() : Date.now();
    let meta = {}; let raw;
    if (typeof r.client.listMaintenanceWithMeta === 'function') {
      const got = await r.client.listMaintenanceWithMeta();
      raw = got.windows; meta = got;
    } else raw = await r.client.listMaintenance();
    // Times as ISO UTC with the zone used, and a plain state (scheduled|running|ended|paused): `active` stays true on an ended window.
    const windows = raw.map((w) => protocol.enrichWindow(w, meta, nowMs));
    return { success: true, count: windows.length, server_timezone: meta.serverTimezone || null, windows };
  } catch (err) { return gated.errorResult(err); }
}

/**
 * Resolve a monitor selection to concrete ids. selection: 'all' | number[] | {tag:'name'}.
 * Reads the org's monitor list (credential scoped to ctx.orgId).
 */
async function resolveMonitorIds(selection, ctx, deps) {
  if (Array.isArray(selection)) return selection;
  if (selection !== 'all' && !(selection && typeof selection === 'object' && typeof selection.tag === 'string' && selection.tag.trim())) {
    throw invalid("monitors must be 'all', a list of monitor ids, or {tag: '<name>'}");
  }
  const r = await resolveClient(ctx, deps);
  if (r.error) throw new KumaAdminError(r.error.error_code, r.error.error);
  const monitors = await r.client.listMonitors();
  const picked = selection === 'all' ? monitors : monitors.filter((m) => (m.tags || []).some((t) => t.name === selection.tag.trim()));
  const ids = picked.map((m) => m.id).filter((i) => Number.isInteger(i));
  if (!ids.length) throw invalid(selection === 'all' ? 'this Uptime Kuma has no monitors to cover' : `no monitor carries the tag "${selection.tag}"`);
  return ids;
}

/**
 * Turn the approved input into absolute times at EXECUTION (post-approval) time.
 * Relative (duration_minutes): starts now, runs for the duration. Absolute: a past end is refused, a past start clamps to now.
 */
function resolveWindowAtExecution(input, now) {
  const { duration_minutes: dur, ...rest } = input;
  if (Number.isInteger(dur)) {
    return { ...rest, start: new Date(now).toISOString(), end: new Date(now + dur * 60000).toISOString() };
  }
  const endMs = new Date(rest.end).getTime();
  if (!Number.isFinite(endMs) || endMs <= now) throw invalid('window already over; propose a new one');
  const startMs = new Date(rest.start).getTime();
  return { ...rest, start: Number.isFinite(startMs) && startMs > now ? rest.start : new Date(now).toISOString() };
}

const SPEC = {
  ops: MAINT_OPS,
  key: 'maintenance',
  async buildInput(op, args, ctx, deps) {
    if (op === 'end') return { id: toKuma(() => validateMaintenanceId(args.id)) };
    // open: minutes (relative) or an explicit end; start defaults to now.
    const a = args || {};
    const now = Date.now();
    let end = a.end;
    const minutesArg = a.minutes !== undefined && a.minutes !== null ? a.minutes : a.duration_minutes; // duration_minutes = the stored (approved) shape on resume
    if (minutesArg !== undefined && minutesArg !== null) {
      const m = typeof minutesArg === 'string' && /^\d+$/.test(minutesArg) ? Number(minutesArg) : minutesArg;
      if (!Number.isInteger(m) || m < 1 || m > MAX_WINDOW_MINUTES) throw invalid(`minutes must be a whole number 1..${MAX_WINDOW_MINUTES}`);
      if (end !== undefined) throw invalid('give minutes or end, not both');
      if (!a.start) {
        // Relative request: store the DURATION; start/end are computed when the effect executes (after approval).
        const ids = await resolveMonitorIds(a.monitors !== undefined ? a.monitors : a.monitor_ids, ctx, deps);
        const probe = toKuma(() => validateWindow({ title: a.title, description: a.description, end: new Date(now + m * 60000).toISOString(), monitor_ids: ids }, { now }));
        return { title: probe.title, description: probe.description, duration_minutes: m, monitor_ids: probe.monitor_ids };
      }
      const startMs = new Date(a.start).getTime();
      if (!Number.isFinite(startMs)) throw invalid('start must be an ISO date-time');
      end = new Date(startMs + m * 60000).toISOString();
    }
    const ids = await resolveMonitorIds(a.monitors !== undefined ? a.monitors : a.monitor_ids, ctx, deps);
    // On the approved resume the past-end check belongs to execution (resolveWindowAtExecution refuses it with a clear message).
    const endMs = new Date(end).getTime();
    const vNow = a._approvalId && Number.isFinite(endMs) && endMs <= now ? endMs - 1 : now;
    const w = toKuma(() => validateWindow({ title: a.title, description: a.description, start: a.start, end, monitor_ids: ids }, { now: vNow }));
    return w;
  },
  async card(op, input, ctx, deps) {
    if (op !== 'end') return {};
    try {
      const r = await resolveClient(ctx, deps);
      if (r.error) return {};
      const w = (await r.client.listMaintenance()).find((m) => Number(m.id) === input.id);
      return { windowTitle: (w && w.title) || null };
    } catch { return {}; }
  },
  perform: async (op, input, client, deps = {}) => {
    if (op !== 'open') return client.endMaintenance(input.id);
    const now = typeof deps.now === 'function' ? deps.now() : Date.now();
    return client.openMaintenance(resolveWindowAtExecution(input, now));
  },
  payload: (input, result) => ({
    maintenance_id: (result && result.id) ?? input.id ?? null,
    title: (result && result.title) || input.title || null,
    start: (result && result.start) || input.start || null,
    end: (result && result.end) || input.end || null,
    duration_minutes: input.duration_minutes || undefined,
    monitor_ids: input.monitor_ids || undefined,
    monitor_count: input.monitor_ids ? input.monitor_ids.length : undefined,
  }),
};

/** Gated write. op: 'open' | 'end'. Returns withApprovalGate's result (pending until a human approves). */
function maintenanceWrite(op, args, ctx, deps = {}) { return gated.runGated(SPEC, op, args, ctx, deps); }

/**
 * Open a maintenance window around a deploy. The caller is a deploy script or the CLI; the approval
 * is still filed and still needs a human. monitorIds | tag | 'all' selects what to cover.
 * @param {{orgId:string, monitorIds?:number[], tag?:string, all?:boolean, minutes?:number, title?:string, requestedBy?:string, userId?:string, actorAddress?:string}} p
 */
function kumaDeployWindow(p = {}, deps = {}) {
  const monitors = Array.isArray(p.monitorIds) && p.monitorIds.length ? p.monitorIds : (p.tag ? { tag: p.tag } : (p.all ? 'all' : null));
  if (!monitors) return Promise.resolve(gated.failure('invalid_input', 'give monitorIds, tag or all'));
  const ctx = { orgId: p.orgId, userId: p.userId, actorAddress: p.actorAddress, requestedBy: p.requestedBy || 'deploy-hook', agentId: VIGIL_AGENT_ID };
  return maintenanceWrite('open', { title: p.title || 'Planned deploy', minutes: p.minutes === undefined ? 15 : p.minutes, monitors }, ctx, deps);
}

module.exports = { resolveWindowAtExecution, MAINT_OPS, TOOL_TO_OP, maintenanceList, maintenanceWrite, kumaDeployWindow, resolveMonitorIds, setAuditFn: gated.setAuditFn };
