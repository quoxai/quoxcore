/**
 * Template Interpolation Helper
 *
 * Resolves `${...}` and `{{...}}` markers in human-facing step text (the title/message of human:task and
 * notification:deliver). Reference forms, all equivalent ways to read an earlier step:
 *
 *   ${input.status}               the previous step's output (what this node received)
 *   ${nodes.c1.output.status}     canonical: any earlier node, by id or name
 *   ${c1.output.status}           shorthand for the canonical form (also ${c1.input.x})
 *   ${c1.status}                  shorter shorthand: a bare field means c1's output
 *   {{c1.output.status}}          Handlebars-style markers are rewritten to ${...} first
 *   ${vars.x}                     workflow variables
 *
 * Contract (QUOXON, SEER automation journey wf-1793854076021-p8cz2q): an expression that cannot be
 * resolved (evaluation error, or a value of undefined) THROWS a TemplateUnresolvedError naming the
 * expression as the author wrote it. The old fail-soft path returned the original string, so an inbox
 * item said "HTTP status {{c1.output.status}}" and the run still completed. A literal placeholder is
 * never delivered. An explicit null value renders as an empty string.
 */
import { evaluateExpression } from './engine.js';
import type { ExecutionContext } from '../core/execution.js';
import type { ExpressionContext } from '../core/execution.js';

const RESERVED = new Set(['input', 'nodes', 'vars', 'variables', 'workflow', 'execution', 'env', '$', 'loop', 'item', 'index']);

/** Names an expression can start with that are not node refs: engine bindings plus standard JS globals. */
const KNOWN_GLOBALS = new Set([
  ...RESERVED,
  'Math', 'Date', 'JSON', 'String', 'Number', 'Boolean', 'Array', 'Object', 'RegExp', 'parseInt', 'parseFloat',
  'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
  'true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'typeof', 'new',
]);

/** The fields a `call` step's output has (src/executors/call.executor.ts). */
export const CALL_OUTPUT_FIELDS = ['status', 'statusText', 'headers', 'data'] as const;

export class TemplateUnresolvedError extends Error {
  readonly code = 'TEMPLATE_UNRESOLVED';
  constructor(readonly expression: string, readonly reason: string, readonly field?: string) {
    super(`${field ? `config.${field}: ` : ''}cannot resolve ${expression}: ${reason}. ` +
      'Read an earlier step as {{<nodeId>.output.<field>}} or ${nodes.<nodeId>.output.<field>}, the previous step as ${input.<field>}.');
    this.name = 'TemplateUnresolvedError';
  }
}

export type TemplateInterpolator = (value: string | undefined, field?: string) => string | undefined;

/** Matches `{{ X }}` (group 1) or `${X}` (group 2). */
const MARKER_RE = /\{\{\s*([^{}]+?)\s*\}\}|\$\{([^}]+)\}/g;

/** Rewrite a node-id head to the canonical nodes.<id>... path. `c1.output.x` and `c1.x` both work. */
function rewriteNodeRef(expr: string, nodeRefs: Set<string>): string {
  const m = /^\s*([A-Za-z_$][\w$]*)\s*\.\s*(.+)$/s.exec(expr);
  if (!m || !nodeRefs.has(m[1])) return expr.trim();
  const [, head, rest] = m;
  const r = rest.trim();
  if (/^(output|input)(\b|$)/.test(r)) return `nodes.${head}.${r}`;
  return `nodes.${head}.output.${r}`;
}

function nodeRefSet(nodes: ReadonlyArray<{ id?: string; name?: string }>): Set<string> {
  const set = new Set<string>();
  for (const n of nodes) {
    if (n?.id && !RESERVED.has(n.id)) set.add(n.id);
    if (n?.name && n.name !== n.id && !RESERVED.has(n.name)) set.add(n.name);
  }
  return set;
}

export function createTemplateInterpolator(
  context: ExecutionContext,
  exprContext: ExpressionContext,
): TemplateInterpolator {
  const refs = nodeRefSet(context.workflow.nodes);
  return (value: string | undefined, field?: string): string | undefined => {
    if (typeof value !== 'string' || value.length === 0) return value;
    return value.replace(MARKER_RE, (marker, hb: string | undefined, dollar: string | undefined) => {
      const expr = rewriteNodeRef(hb ?? dollar ?? '', refs);
      let result: unknown;
      try {
        result = evaluateExpression(expr, exprContext);
      } catch (err) {
        const detail = (err as { details?: unknown })?.details ?? (err instanceof Error ? err.message : String(err));
        throw new TemplateUnresolvedError(marker, String(detail), field);
      }
      if (result === undefined) throw new TemplateUnresolvedError(marker, 'the value is undefined (no such field, or the step has not produced it)', field);
      if (result === null) return '';
      return typeof result === 'object' ? JSON.stringify(result) : String(result);
    });
  };
}

/** Config keys holding raw JS expressions, not templated text: `${...}` there is a JS template literal. */
const RAW_EXPRESSION_KEYS = new Set(['expression', 'condition', 'code', 'script', 'filter', 'where']);

/** Step types whose title/message go through createTemplateInterpolator (which also rewrites {{...}}). */
const TEMPLATED_TEXT_TYPES = new Set(['notification:deliver', 'human:task']);

export interface TemplateReferenceProblem { path: string; expression: string; message: string }

/**
 * Static check for create/update: flag template references that can never resolve. Only what is
 * provable without running: a head that is neither an engine binding, a JS global nor a node id/name;
 * nodes.<unknown>; and a field a call step's output never has.
 */
export function findTemplateReferenceProblems(nodes: unknown): TemplateReferenceProblem[] {
  if (!Array.isArray(nodes)) return [];
  const list = nodes as Array<{ id?: string; name?: string; type?: string; config?: unknown }>;
  const refs = nodeRefSet(list);
  const typeOf = new Map<string, string | undefined>();
  for (const n of list) { if (n?.id) typeOf.set(n.id, n.type); if (n?.name) typeOf.set(n.name, n.type); }
  const problems: TemplateReferenceProblem[] = [];

  const checkString = (s: string, path: string, handlebars: boolean) => {
    for (const m of s.matchAll(MARKER_RE)) {
      const marker = m[0];
      if (m[1] !== undefined && !handlebars) continue;
      const canonical = rewriteNodeRef(m[1] ?? m[2] ?? '', refs);
      const head = /^\s*([A-Za-z_$][\w$]*)/.exec(canonical)?.[1];
      if (!head) continue;
      if (head === 'nodes') {
        const nm = /^nodes\s*\.\s*([A-Za-z_$][\w$-]*)(?:\s*\.\s*(output|input))?(?:\s*\.\s*([A-Za-z_$][\w$]*))?/.exec(canonical)
          || /^nodes\s*\[\s*['"]([^'"]+)['"]\s*\](?:\s*\.\s*(output|input))?(?:\s*\.\s*([A-Za-z_$][\w$]*))?/.exec(canonical);
        if (!nm) continue;
        const [, nodeId, part, fieldName] = nm;
        if (!refs.has(nodeId) && !typeOf.has(nodeId)) {
          problems.push({ path, expression: marker, message: `${path}: ${marker} references node "${nodeId}", which is not in this workflow (nodes: ${[...refs].join(', ')})` });
        } else if (typeOf.get(nodeId) === 'call' && part === 'output' && fieldName && !(CALL_OUTPUT_FIELDS as readonly string[]).includes(fieldName)) {
          problems.push({ path, expression: marker, message: `${path}: ${marker} reads "${fieldName}" from call step "${nodeId}", whose output has only ${CALL_OUTPUT_FIELDS.join(', ')}` });
        }
      } else if (!KNOWN_GLOBALS.has(head)) {
        problems.push({ path, expression: marker, message: `${path}: ${marker} starts with "${head}", which is not a node in this workflow or an engine binding (input, nodes, vars, workflow, execution, $)` });
      }
    }
  };
  const walk = (v: unknown, path: string, hb: boolean) => {
    if (typeof v === 'string') { if (v.includes('${') || (hb && v.includes('{{'))) checkString(v, path, hb); return; }
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${path}[${i}]`, hb)); return; }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) { if (!RAW_EXPRESSION_KEYS.has(k)) walk(x, `${path}.${k}`, hb); }
    }
  };
  // {{...}} is only rewritten in the text of these steps; elsewhere it is literal text, not a reference.
  for (const n of list) walk(n?.config, `nodes.${n?.id ?? '?'}.config`, TEMPLATED_TEXT_TYPES.has(n?.type ?? ''));
  return problems;
}
