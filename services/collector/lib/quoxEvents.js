'use strict';
/**
 * QUOX-ANNOUNCE A2: the Quox effects of a chat turn as structured `quox_event` frames.
 *
 * Read-only reporting. Everything here is derived from frames the governed dispatcher
 * ALREADY emits (tool.finished carries the tool result and the receipt envelope id,
 * approval.requested / approval.resolved carry the approval). Nothing is executed or
 * decided here, so it is not a second enforcement path: if the governed door refused or
 * failed, the event says so; if it never ran, there is no event.
 *
 * Frame shape (SSE `data:` JSON, via turnStream.emit):
 *   { type: 'quox_event', turn_id, ts, kind, surface, verb, result?, status, tool?, call_id?, envelope_id? }
 *   kind    memory | approval | delegation | hat | workflow | evidence
 *   surface QuoxGlyph surface key (memory, approvals, quox, evidence ...); the client renders
 *           `<icon> NAME | verb | result status` with its one announce renderer
 *   status  ok | fail | busy | warn | block   (QuoxGlyph status names)
 *
 * The CLI renders the frame with the same renderer the verbs use (cli/lib/core/announce.js).
 */

const { isStateChangingTool } = require('./turnToolSelection.js');

const CLIP = 28;

// CLI-path tools arrive as mcp__quox__<name> (or dotted); the bare name is what the registry knows.
const bare = (tool) => String(tool || '').split(/__|\./).filter(Boolean).pop() || '';

const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const clip = (s, n = CLIP) => { const x = oneLine(s); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function statusOf(fields) {
  const r = fields.result;
  if (fields.status === 'denied') return 'block';
  if (fields.status === 'effect_unknown') return 'warn';
  if (fields.status === 'failed' || (r && typeof r === 'object' && (r.success === false || r.error))) return 'fail';
  return 'ok';
}

function failReason(fields) {
  const r = fields.result;
  return clip(str(r && r.error) || str(r && r.message) || 'failed', 60);
}

function base(kind, surface, fields, extra) {
  return {
    kind, surface,
    ...(fields.tool ? { tool: bare(fields.tool) } : {}),
    ...(fields.call_id ? { call_id: fields.call_id } : {}),
    ...(fields.envelope_id ? { envelope_id: fields.envelope_id } : {}),
    ...extra,
  };
}

function fromToolFinished(fields) {
  const name = bare(fields.tool);
  const input = (fields.input && typeof fields.input === 'object') ? fields.input : {};
  const result = (fields.result && typeof fields.result === 'object') ? fields.result : {};
  const status = statusOf(fields);
  const failed = status === 'fail' || status === 'block';
  const outcome = (okText, failText, okResult) => ({
    status,
    verb: failed ? failText : okText,
    ...(failed ? { result: failReason(fields) } : (okResult ? { result: okResult } : {})),
  });

  switch (name) {
    case 'memory_save': {
      const type = str(input.type) || str(input.memory_type) || 'memory';
      const what = `${type} "${clip(input.content)}"`;
      return base('memory', 'memory', fields, outcome(`saved ${what}`, `save ${what}`, str(result.memory_id) || str(result.id)));
    }
    case 'memory_update': {
      const id = str(input.memory_id) || 'memory';
      return base('memory', 'memory', fields, outcome(`updated ${id}`, `update ${id}`, str(input.content) ? `"${clip(input.content)}"` : null));
    }
    case 'memory_forget': {
      const id = str(input.memory_id) || 'memory';
      return base('memory', 'memory', fields, outcome(`forgot ${id}`, `forget ${id}`, null));
    }
    case 'entity_note':
      return base('memory', 'memory', fields, outcome('noted entity', 'note entity', str(input.entity) || str(input.name)));
    case 'delegate_to_agent': {
      const agent = str(input.agent_id) || 'agent';
      return base('delegation', 'quox', fields, outcome(`delegated to ${agent}`, `delegate to ${agent}`, null));
    }
    case 'hat_propose_switch': {
      const hat = str(input.hat) || 'hat';
      return base('hat', 'quox', fields, outcome(`proposed hat ${hat}`, `propose hat ${hat}`, null));
    }
    case 'execute_workflow': {
      const wf = str(input.workflow_id) || 'workflow';
      return base('workflow', 'quox', fields, outcome(`ran workflow ${wf}`, `run workflow ${wf}`, str(result.execution_id) || str(result.id)));
    }
    default:
      break;
  }
  // Every other consequential call that the governed door witnessed: the receipt, not the action text.
  if (!fields.envelope_id || failed) return null;
  if (!isStateChangingTool({ name })) return null;
  return base('evidence', 'evidence', fields, {
    status, verb: `${name} witnessed`, result: `envelope ${String(fields.envelope_id).slice(-8)}`,
  });
}

/**
 * Map one turn frame to a quox_event body, or null when the frame is not a Quox effect.
 * Never throws: a malformed frame is simply not reported.
 */
function quoxEventFor(type, fields) {
  try {
    const f = fields && typeof fields === 'object' ? fields : null;
    if (!f) return null;
    if (type === 'tool.finished') return fromToolFinished(f);
    if (type === 'approval.requested') {
      const tool = bare(f.tool) || 'action';
      return {
        kind: 'approval', surface: 'approvals', status: 'busy', verb: `held ${tool} for approval`,
        ...(f.approval_id ? { result: String(f.approval_id).slice(-6) } : {}),
        tool, ...(f.call_id ? { call_id: f.call_id } : {}),
      };
    }
    if (type === 'approval.resolved') {
      const d = String(f.decision || '');
      return {
        kind: 'approval', surface: 'approvals', status: d === 'approved' ? 'ok' : (d === 'denied' ? 'block' : 'warn'),
        verb: `approval ${d || 'resolved'}`,
        ...(f.tool ? { tool: bare(f.tool) } : {}), ...(f.call_id ? { call_id: f.call_id } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

module.exports = { quoxEventFor };
