/**
 * QUOXON objective offer (owner, live 2026-10-25 19:47). Attached to SEER (advisory, no image/X/site tools) the owner asked
 * for a blog article, an image, a publish and a tweet draft, and got "I couldn't". Offer, don't give up: the server sends
 * turn.objective_suggested (from the turn's tool selection and the shape of the ask, never the answer text) and the TUI
 * asks once. It REPLACES the single-turn handoff card (one ask, not two):
 *
 *   ⚠ SEER asks: Make this an objective that runs until done?
 *     do     create objective "<the user's words>"; you approve the plan, then each publish/post step
 *     why    SEER can't run x post.
 *   ▶ Make this an objective that runs until done? y yes · n no
 *
 * y = `quox objective create <goal>` + start (the plan decomposes and lands as an approval card). n does nothing.
 */
import { askText } from './ask.js';

/** NO-TRUNCATE: the goal on one logical line, whole; the card wraps it (never clipped with an ellipsis). */
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The suggestion from a turn event, when it applies to THIS window (attached to the agent it names). Else null. */
export function objectiveFromEvent(ev, attachedAgent) {
  if (!ev || ev.type !== 'turn.objective_suggested') return null;
  const o = ev.objective_suggested;
  const at = String(attachedAgent || '').toLowerCase();
  if (!o || typeof o !== 'object' || !o.from || !o.goal || !at) return null;
  if (String(o.from).toLowerCase() !== at) return null; // a suggestion about some other agent
  const loop = o.mode === 'loop' && o.loop && Array.isArray(o.loop.capability_scope) && o.loop.capability_scope.length ? { goal_condition: String(o.loop.goal_condition || o.goal), capability_scope: o.loop.capability_scope.map(String), ...(o.loop.plain ? { plain: true } : {}), ...(Number.isInteger(o.loop.max_iterations) ? { max_iterations: o.loop.max_iterations } : {}), ...(o.loop.summary ? { summary: String(o.loop.summary) } : {}), ...(o.loop.until ? { until: String(o.loop.until) } : {}), ...(Number.isInteger(o.loop.every_seconds) ? { every_seconds: o.loop.every_seconds } : {}), ...(Number.isInteger(o.loop.max_duration_seconds) ? { max_duration_seconds: o.loop.max_duration_seconds } : {}), ...(Array.isArray(o.loop.done_check) && o.loop.done_check.length ? { done_check: o.loop.done_check } : {}) } : null; // QLOOP: a ready, engine-valid loop spec
  return { from: at, fromName: String(o.from_name || at.toUpperCase()), goal: String(o.goal), reason: String(o.reason || '').trim(), tools: Array.isArray(o.tools) ? o.tools : [], ...(loop ? { loop } : {}) };
}

/** The ask line (drawn as the approval-style card). The goal is clipped for the card only, never in what yes creates. */
export function objectiveAskText(o, cols = 100) {
  if (o.loop && o.loop.plain) { // the user never said "loop": say what it does, in plain words, whole (it wraps; never clipped)
    const mins = o.loop.max_duration_seconds ? Math.max(1, Math.round(o.loop.max_duration_seconds / 60)) : null;
    const q = o.loop.summary ? `${o.loop.summary}?` : `This needs repeated checks: keep going until ${String(o.loop.goal_condition || o.goal).replace(/\s+/g, ' ').trim()}${mins ? `, up to ${mins} minute${mins === 1 ? '' : 's'}` : ''}?`;
    return askText(q, { keys: 'y yes · n just once', who: o.fromName, reason: '', action: `keep going${o.loop.every_seconds ? `, checking about every ${o.loop.every_seconds} seconds,` : ''} using only ${o.loop.capability_scope.join(', ')}; you approve it before it starts` });
  }
  if (o.loop) return askText('Run this as a loop until it is done?', { keys: 'y/N', who: o.fromName, reason: o.reason, action: `create a loop "${oneLine(o.goal)}" that may use only ${o.loop.capability_scope.join(', ')}; you approve it before it starts` });
  const action = `create objective "${oneLine(o.goal)}"; you approve the plan, then each publish/post step`;
  return askText('Make this an objective that runs until done?', { keys: 'y/N', who: o.fromName, reason: o.reason, action });
}

export const objectiveStartedNote = (id) => `▶ Objective ${id} started. The plan will land as an approval card.`;
export const objectiveWatchLine = (id) => `Watch it: quox objective get ${id}`;
export const objectiveFailedNote = (goal, err) => `Objective not created: ${String(err?.message || err || 'unknown error')}. Retry: quox objective create ${JSON.stringify(goal)} --checkpoint`;

// ---- report back into the conversation (owner 2026-10-26) ----
const TERMINAL = new Set(['completed', 'completed_with_errors', 'failed', 'cancelled', 'aborted']);
// A finished step's result is the node output JSON; its text is completion.value.
const textOf = (r) => { const s = String(r ?? ''); if (!s.trimStart().startsWith('{')) return s; try { const o = JSON.parse(s); return typeof o?.completion?.value === 'string' ? o.completion.value : s; } catch { return s; } };
const reportOf = (tasks) => {
  const done = (tasks || []).filter(t => t.status === 'completed' && textOf(t.result).trim()).sort((a, b) => (a.sequence_num || 0) - (b.sequence_num || 0));
  const pick = [...done].reverse().find(t => /report/i.test(String(t.title || ''))) || done[done.length - 1];
  const text = pick ? textOf(pick.result).trim() : '';
  return text; // NO-TRUNCATE (owner 2026-11-17): the report comes back whole; the conversation wraps it
};

/** The lines the chat prints when an objective ends: the glyph line, then its report (or what did not complete). */
export function objectiveFinishedLines(o) {
  const tasks = Array.isArray(o.tasks) ? o.tasks : [];
  const done = tasks.filter(t => t.status === 'completed').length;
  const title = String(o.title || o.id || '').replace(/\s+/g, ' ').slice(0, 80);
  const lines = [`◎ OBJECTIVE │ ${title} │ ${o.status}, ${done}/${tasks.length} steps`];
  const report = reportOf(tasks);
  if (report) lines.push(...report.split('\n').map(l => l.trimEnd()).filter(Boolean));
  if (o.status !== 'completed' && o.error_message) lines.push(String(o.error_message).slice(0, 400));
  return lines;
}

/**
 * Poll an objective while this window is open and say how it ended. get() -> the objective with its tasks; a failed read is
 * retried, never fatal. Resolves { finished, status }. Gives up quietly at maxMs or when stopped() (the inbox item covers a closed window).
 */
export async function watchObjective({ get, say, intervalMs = 8000, maxMs = 6 * 3600 * 1000, stopped = () => false } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs && !stopped()) {
    try {
      const o = await get();
      if (o && TERMINAL.has(o.status)) { for (const l of objectiveFinishedLines(o)) say(l); return { finished: true, status: o.status }; }
    } catch { /* a transient read: try again */ }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return { finished: false };
}
