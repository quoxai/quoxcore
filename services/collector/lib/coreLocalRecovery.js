'use strict';

/**
 * coreLocalRecovery.js — QLOOP durability (2026-10-25).
 *
 * A core-local loop is a child process of the collector, so any collector restart (a redeploy, a crash, a reboot) used
 * to orphan it: the session row stayed 'streaming' forever and the objective died with "ended without a result event".
 * On boot this sweeps core-local sessions that were mid-flight and, per session:
 *
 *   closed       a result event was already stored: just mark it done (nothing to re-run).
 *   resumed      claude can pick the conversation back up (`--resume <claude session id>`): re-spawn into the SAME
 *                session row with a fresh ingest token and the seq counter continuing from the last witnessed event,
 *                so the tasks consumer (which polls by seq) carries on as if nothing happened.
 *   interrupted  resuming is unsafe or impossible: end the session with a seam_error event that NAMES the reason.
 *
 * Unsafe: a mutating tool (Write/Edit/Bash/...) was mid-flight, so it may or may not have landed and re-running could
 * double it; no claude session id was ever captured; non-claude backends; a missing spawn record; the max duration
 * already elapsed; or it has already been resumed twice. No `retry` verb is offered: `quox objective retry` resets a
 * planned objective to 'decomposed', it is not a loop restart; the honest next step is to recreate the loop.
 */

const MAX_RESUMES = 2;
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'TodoWrite', 'ToolSearch', 'LS']);

function parse(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function blocks(o) {
  const c = o && o.message && o.message.content;
  return Array.isArray(c) ? c : [];
}

/** Name of the first non-read-only tool that was started but never answered, or null. */
function unsafeDanglingTool(events) {
  const open = new Map();
  for (const e of events) {
    const o = parse(e.raw);
    if (!o) continue;
    for (const b of blocks(o)) {
      if (o.type === 'assistant' && b && b.type === 'tool_use') open.set(b.id, b.name);
      if (o.type === 'user' && b && b.type === 'tool_result') open.delete(b.tool_use_id);
    }
  }
  for (const name of open.values()) {
    if (!READ_ONLY_TOOLS.has(name) && !/^mcp__.*__(?:get|list|read|search)/.test(String(name))) return String(name);
  }
  return null;
}

function inspectEvents(events) {
  let claudeSessionId = null;
  let hasResult = false;
  const messageIds = new Set();
  for (const e of events) {
    const o = parse(e.raw);
    if (!o) continue;
    if (o.type === 'system' && o.subtype === 'init' && o.session_id) claudeSessionId = o.session_id;
    if (o.type === 'result') hasResult = true;
    if (o.type === 'assistant' && o.message && o.message.id) messageIds.add(o.message.id);
  }
  return { claudeSessionId, hasResult, turnsSpent: messageIds.size };
}

async function recoverCoreLocalLoops({ db, collectorUrl, startFn, store, log = console, nowMs = Date.now() }) {
  const sessions = store || require('./devLoopSessionsStore.js');
  const out = { resumed: [], interrupted: [], closed: [] };
  let active;
  try {
    active = sessions.listActiveCoreLocalSessions(db);
  } catch (err) {
    log.error(`[CoreLoopRecovery] could not list core-local sessions: ${err.message}`);
    return out;
  }

  for (const s of active) {
    const interrupt = (reason) => {
      sessions.markLoopSessionError(db, s.id, `Loop interrupted: the collector restarted and ${reason}. Nothing further ran. Recreate the loop to run it again.`);
      out.interrupted.push(s.id);
      log.warn(`[CoreLoopRecovery] ${s.id} interrupted: ${reason}`);
    };
    try {
      const events = db.prepare('SELECT seq, type, raw FROM dev_loop_session_events WHERE session_id = ? ORDER BY seq ASC').all(s.id);
      const lastSeq = events.length ? events[events.length - 1].seq : 0;
      const info = inspectEvents(events);

      if (info.hasResult) {
        db.prepare("UPDATE dev_loop_sessions SET status = 'done', done_at = datetime('now') WHERE id = ?").run(s.id);
        out.closed.push(s.id);
        continue;
      }

      let params = null;
      try { params = s.spawn_params ? JSON.parse(s.spawn_params) : null; } catch { params = null; }
      if (!params) { interrupt(`this session has no spawn record to resume from (last witnessed seq ${lastSeq})`); continue; }
      if (s.backend !== 'claude' || params.backend !== 'claude') { interrupt(`${s.backend} loops cannot be resumed mid-conversation (last witnessed seq ${lastSeq})`); continue; }
      if ((params.resumes || 0) >= MAX_RESUMES) { interrupt(`it was already resumed ${params.resumes} times (last witnessed seq ${lastSeq})`); continue; }
      const createdMs = Date.parse(`${String(s.created_at).replace(' ', 'T')}Z`);
      if (params.maxDurationMs > 0 && Number.isFinite(createdMs) && nowMs - createdMs >= params.maxDurationMs) {
        interrupt(`its max duration had already elapsed (last witnessed seq ${lastSeq})`); continue;
      }
      if (!info.claudeSessionId) { interrupt(`no conversation id had been captured to resume from (last witnessed seq ${lastSeq})`); continue; }
      const dangling = unsafeDanglingTool(events);
      if (dangling) {
        interrupt(`'${dangling}' was mid-flight and may or may not have run (last witnessed seq ${lastSeq}), so resuming could repeat it`);
        continue;
      }

      const ingestToken = sessions.rotateIngestToken(db, s.id);
      const remaining = params.maxTurns > 0 ? Math.max(1, params.maxTurns - info.turnsSpent) : 0;
      const remainingMs = params.maxDurationMs > 0 && Number.isFinite(createdMs) ? Math.max(1000, params.maxDurationMs - (nowMs - createdMs)) : 0;
      const { agentSessionId } = startFn({
        sessionRef: s.id,
        ingestToken,
        backend: 'claude',
        payload: 'The service restarted while you were working. Carry on from exactly where you stopped and finish the original task. Do not repeat steps that already completed.',
        args: ['--resume', info.claudeSessionId].concat(Array.isArray(params.args) ? params.args : []),
        maxDurationMs: remainingMs,
        maxTurns: remaining,
        seqStart: lastSeq,
        workdir: params.workdir || null, // the same durable workspace: claude --resume only finds its conversation from the same cwd
        collectorUrl,
      });
      sessions.setAgentSessionId(db, s.id, agentSessionId);
      sessions.setSpawnParams(db, s.id, { ...params, resumes: (params.resumes || 0) + 1 });
      out.resumed.push(s.id);
      log.warn(`[CoreLoopRecovery] ${s.id} resumed from seq ${lastSeq} (claude session ${info.claudeSessionId})`);
    } catch (err) {
      try { interrupt(`resuming failed: ${err.message}`); } catch (e2) { log.error(`[CoreLoopRecovery] ${s.id}: ${e2.message}`); }
    }
  }
  return out;
}

module.exports = { recoverCoreLocalLoops, unsafeDanglingTool, MAX_RESUMES };
