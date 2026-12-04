/**
 * APPROVALS (owner rule 2026-10-25: "approval cards must name the target"): the card for a governed loop tool names
 * the loop (title and id), what will happen, who asked and from which conversation. The facts come from trusted ctx
 * (`ctx._loop`, resolved by the tool from the loop snapshot, never from model-supplied input); when the lookup
 * failed the card says so instead of showing a bare id.
 * Every loop tool wrapped in withApprovalGate must be registered in LOOP_TOOL_DESCRIBERS
 * (test/loopApprovalCards.test.js scans lib/loop*.js and fails when one is missing).
 */
'use strict';

const oneLine = (v, n = 120) => {
  const s = String(v == null ? '' : v).replace(/[\r\n`]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const turns = (n) => `${n} witnessed turn${n === 1 ? ' is' : 's are'} kept`;

function describeLoopHalt(input, ctx) {
  const l = (ctx && ctx._loop) || {};
  const id = oneLine(l.objectiveId || (input && input.objective_id) || (input && input.session_id) || 'unknown', 60);
  const known = !!oneLine(l.title);
  const title = oneLine(l.title, 70);
  const target = known ? `loop '${title}' (${id})` : `loop ${id}: title unknown, could not look it up`;
  const n = Number.isFinite(Number(l.turn)) ? Number(l.turn) : null;
  const summary = known
    ? `stop the loop '${title}'${n != null ? ` after turn ${n}; its ${turns(n)}` : '; its witnessed turns are kept'}`
    : `stop the loop ${id} (title unknown)${n != null ? ` after turn ${n}; its ${turns(n)}` : '; its witnessed turns are kept'}`;
  const reason = oneLine(input && input.reason, 300);
  const asked = [
    l.askedBy ? `Asked by ${oneLine(l.askedBy, 80)}` : null,
    l.conversationId ? `from conversation \`${oneLine(l.conversationId, 80)}\`` : null,
    l.requestExcerpt ? `("${oneLine(l.requestExcerpt, 120)}")` : null,
  ].filter(Boolean).join(' ');
  const agent = ((ctx && ctx.agentId) || 'agent').toUpperCase();
  return {
    targetId: known ? `${title} (${id})` : id,
    reason: reason,
    title: `${agent} proposes: stop loop ${known ? `'${title}' ` : ''}[${id.slice(-6)}]`,
    bodyMd: `**${agent}** proposes to **stop the loop ${known ? `'${title}' ` : ''}(\`${id}\`)**${n != null ? ` after turn ${n}` : ''}. Its witnessed turns are kept; nothing already recorded is erased.\n\n` +
      (reason ? `Reason: ${reason}\n\n` : '') +
      (asked ? `${asked}.\n\n` : '') +
      (known ? '' : '**Title unknown: the loop could not be looked up. Check the id before approving.**\n\n') +
      'Approve to stop the whole loop, or deny to let it keep running.',
    what: { action: 'stop loop', target, summary },
  };
}

const LOOP_TOOL_DESCRIBERS = { loop_halt: describeLoopHalt };

module.exports = { LOOP_TOOL_DESCRIBERS, describeLoopHalt };
