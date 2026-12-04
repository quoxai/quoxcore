/**
 * Inline object views: one entry point for app.js. `runObjectCommand` fetches and returns either an
 * object item ({ type, data }) that history renders with <ObjectView/>, or a note ({ text, tone }).
 * The view itself is rebuilt from data at render width (resize reprints history), so items stay
 * pure data.
 */
import { skillCard } from './skill.js';
import { stepFlow } from './workflow.js';
import { crystalCard } from './crystal.js';
import { agentCard } from './agent.js';
import { memoryFacts } from './memory.js';
import { rulesLadder } from './ladder.js';
import { proofChain, reconcileView } from './proof.js';
import { wrapHang } from './model.js';
import { awayCard } from './away.js';
import { sitrepCard } from './sitrep.js';
import { fleetView } from './fleet.js';
import { healthCard } from './health.js';
import { proveView, lastTurnCalls } from './prove.js';
import { replayView, parseReplayArg } from './replay.js';
import { mirrorCard } from './mirror.js';
import { peekCard } from './peek.js';

export { skillCard, stepFlow, crystalCard, agentCard, memoryFacts, rulesLadder, proofChain, reconcileView, awayCard, sitrepCard };
export { createObjectsApi } from './fetch.js';
export { decodeRow, arrivalSeconds } from './model.js';

export const BUILDERS = { skill: skillCard, workflow: stepFlow, crystal: crystalCard, agent: agentCard, memory: memoryFacts, rules: rulesLadder, proof: proofChain, reconcile: reconcileView, away: awayCard, sitrep: sitrepCard, fleet: fleetView, health: healthCard, prove: proveView, replay: replayView, mirror: mirrorCard, peek: peekCard };

/** -> view { box?, rows } for an object item at this width (now injected for tests). */
export function buildObject(obj, cols, now = Date.now()) {
  const b = BUILDERS[obj?.type];
  if (!b) return { rows: [] };
  return b({ now, ...obj.data }, cols);
}

/** Tool blocks of this session that carry an envelope id, newest last. */
export function toolCalls(items) {
  return (items || []).filter(b => b && b.kind === 'tool' && b.status !== 'running');
}

const USAGE = {
  '/workflow': 'Usage: /workflow <name | workflow id | run id>',
  '/crystal': 'Usage: /crystal <workflow name or id>',
  '/memory': 'Usage: /memory <query>',
  '/agents': 'Usage: /agents <name>'
};

/**
 * cmd: '/skills' (with a name), '/workflow', '/crystal', '/agents' (with a name), '/memory', '/rules',
 * '/proof', '/reconcile'. ctx: { objects (createObjectsApi), rules, rulesOn, items (history + live
 * blocks) }. -> { object: { type, data } } | { note: text, tone } | null (not ours).
 */
export async function runObjectCommand(cmd, arg, ctx) {
  const o = ctx.objects;
  const a = String(arg || '').trim();
  // A bare /skills or /agents is a list, not an object: leave it to its own handler.
  if (!['/workflow', '/crystal', '/memory', '/rules', '/proof', '/reconcile', '/fleet', '/prove', '/replay', '/health', '/core'].includes(cmd) && !((cmd === '/skills' || cmd === '/agents') && a)) return null;
  if (!o?.health && (cmd === '/health' || cmd === '/core')) return null; // no objects api (demo, local): app.js shows /status instead
  if (!o) return cmd === '/rules' || cmd === '/skills' ? null : { note: 'Object views are not available in this mode.', tone: 'warn' };
  const wrap = async (type, fn) => {
    try {
      const r = await fn();
      if (r?.error) return { note: r.error, tone: r.tone || 'warn' };
      return { object: { type, data: r.data } };
    } catch (e) {
      return { note: `${type}: ${e?.status ? `HTTP ${e.status}: ` : ''}${e?.message || 'failed'}`, tone: 'warn' };
    }
  };
  switch (cmd) {
    case '/skills': return a ? wrap('skill', () => o.skill(a)) : null;
    case '/agents': return a ? wrap('agent', () => o.agent(a)) : null;
    case '/workflow': return a ? wrap('workflow', () => o.workflowRun(a)) : { note: USAGE['/workflow'], tone: 'warn' };
    case '/crystal': return a ? wrap('crystal', () => o.crystal(a)) : { note: USAGE['/crystal'], tone: 'warn' };
    case '/memory': return a ? wrap('memory', () => o.memory(a)) : { note: USAGE['/memory'], tone: 'warn' };
    case '/replay': {
      const { ref, page } = parseReplayArg(a);
      if (!ref && !ctx.conversationId && !toolCalls(ctx.items).length) return { note: 'Nothing to replay yet: no turn in this conversation. /replay <run or conversation id> replays an earlier one.' };
      return wrap('replay', () => o.replay({ ref, page, conversationId: ctx.conversationId || null, calls: lastTurnCalls(ctx.items) }));
    }
    case '/prove': {
      const calls = lastTurnCalls(ctx.items);
      if (!calls.length) return { note: 'No tool calls in the last turn: nothing to prove.' };
      return wrap('prove', () => o.prove(calls));
    }
    case '/fleet': return wrap('fleet', () => o.fleet(a));
    case '/health': case '/core': return wrap('health', () => o.health()); // the Core dashboard summary (objects/health.js)
    case '/rules': {
      return wrap('rules', async () => {
        const r = await o.rules();
        return { data: { ...r.data, quoxmd: ctx.rules || null, enabled: ctx.rulesOn !== false } };
      });
    }
    case '/proof': {
      const all = toolCalls(ctx.items);
      const calls = all.filter(b => b.envelopeId);
      const newest = [...calls].reverse(); // 1 = newest
      const num = /^\d{1,3}$/.test(a) ? Number(a) : 0;
      const pick = (b) => wrap('proof', () => o.proof({ tool: b.tool, status: b.status, envelopeId: b.envelopeId, callId: b.callId }));
      if (num >= 1 && newest[num - 1]) return pick(newest[num - 1]);
      const t = a && !num ? calls.find(b => b.envelopeId === a || b.callId === a) : (calls.length === 1 ? calls[0] : null);
      if (t) return pick(t);
      if (a) return { note: `No tool call "${a}" with an envelope in this session. /proof lists them; /evidence exports the whole conversation.`, tone: 'warn' };
      if (!calls.length) {
        const ran = all.length ? ` ${all.length} tool call${all.length === 1 ? '' : 's'} ran, but the server reported no envelope id for ${all.length === 1 ? 'it' : 'them'}.` : '';
        return { note: `No tool call with an envelope id in this session yet.${ran} /evidence exports what the server filed for this conversation.`, tone: 'warn' };
      }
      // Several calls: list the envelope ids, newest first (ten), then how many more.
      const shown = newest.slice(0, 10);
      const W = Math.max(20, (ctx.cols || 1e9) - 4);
      const lines = [...wrapHang(`${calls.length} tool call${calls.length === 1 ? '' : 's'} with an envelope in this conversation (newest first):`, W, 2),
        ...shown.flatMap((b, i) => wrapHang(`  ${i + 1}. ${b.envelopeId}  ${b.tool || 'tool'} ${b.status || ''}`.trimEnd(), W, 5))];
      if (newest.length > shown.length) lines.push(`  ${newest.length - shown.length} more (older)`);
      lines.push(...wrapHang('/proof <number or id> shows one chain. /evidence exports the signed bundle of all of them.', W, 2));
      return { note: lines.join('\n'), lines, tone: 'dim' };
    }
    case '/reconcile': {
      const unk = toolCalls(ctx.items).filter(b => b.status === 'effect_unknown');
      if (!unk.length) return { note: 'Nothing to reconcile: no tool call in this session ended with effect unknown.' };
      return wrap('reconcile', () => o.reconcile(unk.map(b => ({ tool: b.tool, envelopeId: b.envelopeId }))));
    }
    default: return null;
  }
}
