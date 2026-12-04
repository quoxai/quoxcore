/**
 * Action Tracker commands (read-only): `quox actions list | get`.
 *
 * #839 / #891: the agent has action_list but the CLI had no verb, so Action
 * Tracker answers could not be checked against CLI truth. These verbs call the
 * SAME governed tool the Action Tracker UI and the agent use (POST
 * /api/v1/tools/execute, tool_name action_list), so chat, UI and CLI read one
 * source. `add` and `done` write through the collector route the dashboard
 * uses (POST/PATCH /api/v1/actions) as the logged-in user, via core/actionItems.js,
 * the same core the Quox TUI /todo uses. Move/update/delete stay in chat and the UI.
 */

import { formatOutput, formatDetail, printSuccess } from '../core/output.js';
import { QuoxError } from '../core/errors.js';
import { confirmDestructive } from '../core/confirm.js';
import { executeGovernedTool } from './tool.js';
import { addActionItem, completeActionItem, moveActionItem, deleteActionItem, STATUS_COLUMNS, PRIORITIES } from '../core/actionItems.js';

const STATUSES = ['todo', 'doing', 'done', 'all'];
const MAX_PAGES = 50;

async function listItems(ctx, { status = 'all', limit = 100, scope } = {}) {
  if (!STATUSES.includes(status)) {
    throw new QuoxError(`--status must be one of ${STATUSES.join(', ')}`);
  }
  const pageSize = Math.min(Math.max(Number(limit) || 20, 1), 100);
  // Page through everything: a silent cap at one page hid 4 of 24 items (owner, 2026-10-20).
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const input = { status, limit: pageSize };
    if (scope) input.scope_id = scope;
    if (page > 1) input.page = page;
    const data = await executeGovernedTool(ctx, 'action_list', input);
    const result = data && data.result !== undefined ? data.result : data;
    if (!result || result.success === false) {
      throw new QuoxError(`action_list failed: ${(result && (result.error || result.message)) || 'no result'}`);
    }
    all.push(...(Array.isArray(result.items) ? result.items : []));
    if (!result.hasMore) return all;
  }
  throw new QuoxError(`More than ${MAX_PAGES * pageSize} items; narrow with --status or --scope.`);
}

// Short ids, as `quox approvals` shows them: the last 6 characters of the ULID. --json keeps the full id.
const SHORT_LEN = 6;
export const shortActionId = (id) => String(id ?? '').slice(-SHORT_LEN);

// The width to fit: the terminal when there is one, else COLUMNS (the Quox TUI sets it for ! and /<verb> runs).
function outputWidth() {
  if (process.stdout.isTTY && process.stdout.columns) return process.stdout.columns;
  const env = Number(process.env.COLUMNS);
  return env > 0 ? env : 0;
}

/** An exact id, or a unique id suffix (the short id the list shows). -> item | null; ambiguous throws. */
function findByIdOrSuffix(items, given) {
  const want = String(given || '').trim().toUpperCase();
  if (!want) return null;
  const exact = items.find((i) => String(i.id).toUpperCase() === want);
  if (exact) return exact;
  const hits = items.filter((i) => String(i.id).toUpperCase().endsWith(want));
  if (hits.length > 1) {
    throw new QuoxError(`"${given}" matches ${hits.length} action items (${hits.map((h) => h.id).join(', ')}); use more of the id.`, 2);
  }
  return hits[0] || null;
}

// A short id (base32, shorter than a ULID) is resolved against the list; anything else goes to the server as given.
const looksShort = (id) => /^[0-9A-Z]{4,25}$/i.test(String(id || '').trim());
async function resolveActionId(ctx, given) {
  if (!looksShort(given)) return given;
  const item = findByIdOrSuffix(await listItems(ctx, { status: 'all', limit: 100 }), given);
  if (!item) throw new QuoxError(`No action item matches ${given}.`, 5);
  return item.id;
}

export function registerActionsCommands(program, ctx) {
  const actions = program
    .command('actions')
    .description('Action Tracker items: list, get, add, done, move, delete (edit in chat or the dashboard)');

  actions
    .command('list')
    .description('List action items')
    .option('--status <status>', 'todo, doing, done or all', 'all')
    .option('--limit <n>', 'page size (1-100); every page is listed', '100')
    .option('--scope <scopeId>', 'only items in this team/department/division scope')
    .action(async (options) => {
      const items = await listItems({ ...ctx, program }, options);
      // Fit the terminal (owner 2026-11-07): short id, title cut with an ellipsis, no all-empty Due column.
      const hasDue = items.some((i) => i.dueDate);
      const columns = ['id', 'status', 'priority', 'title', ...(hasDue ? ['dueDate'] : [])];
      const headers = ['ID', 'Status', 'Priority', 'Title', ...(hasDue ? ['Due'] : [])];
      formatOutput({
        columns,
        headers,
        rows: items.map((i) => ({ ...i, fullId: i.id, id: shortActionId(i.id), dueDate: i.dueDate ? String(i.dueDate).slice(0, 10) : '' })),
      }, { raw: items, quietColumn: 'fullId', fit: { width: outputWidth(), flex: 'title' } });
    });

  actions
    .command('get')
    .description('Show one action item by id')
    .argument('<id>', 'action item id, or the short id `quox actions list` shows')
    .action(async (id) => {
      const items = await listItems({ ...ctx, program }, { status: 'all', limit: 100 });
      const item = findByIdOrSuffix(items, id);
      if (!item) throw new QuoxError(`No action item ${id} among the latest 100 items.`);
      formatDetail(item);
    });

  actions
    .command('add')
    .description('Add an Action Tracker item (todo) as the logged-in user')
    .argument('<text...>', 'what needs doing')
    .option('--due <date>', 'YYYY-MM-DD, today or tomorrow')
    .option('--priority <priority>', `one of ${PRIORITIES.join(', ')}`)
    .option('--description <text>', 'longer notes')
    .action(async (words, options) => {
      ctx.auth.requireAuth();
      const item = await addActionItem(ctx.client, { title: words, due: options.due, priority: options.priority, description: options.description });
      if (program.opts().output === 'json') return formatDetail(item);
      printSuccess(`Added action item ${item.id}: ${item.title}${item.due_date ? ` (due ${String(item.due_date).slice(0, 10)})` : ''}`);
      return undefined;
    });

  actions
    .command('done')
    .description('Mark an Action Tracker item done')
    .argument('<id>', 'action item id, or the short id `quox actions list` shows')
    .action(async (id) => {
      ctx.auth.requireAuth();
      const item = await completeActionItem(ctx.client, await resolveActionId({ ...ctx, program }, id));
      if (program.opts().output === 'json') return formatDetail(item);
      printSuccess(`Marked done ${item.id}: ${item.title}`);
      return undefined;
    });

  actions
    .command('move')
    .description('Move an Action Tracker item to todo, doing or done')
    .argument('<id>', 'action item id, or the short id `quox actions list` shows')
    .argument('<status>', STATUS_COLUMNS.join(', '))
    .action(async (id, status) => {
      ctx.auth.requireAuth();
      const item = await moveActionItem(ctx.client, await resolveActionId({ ...ctx, program }, id), status);
      if (program.opts().output === 'json') return formatDetail(item);
      printSuccess(`Moved ${item.id} to ${item.status}: ${item.title}`);
      return undefined;
    });

  actions
    .command('delete')
    .description('Delete one of your Action Tracker items (asks first; --yes skips, required without a terminal)')
    .argument('<id>', 'action item id, or the short id `quox actions list` shows')
    .option('-y, --yes', 'do not ask')
    .action(async (id, options) => {
      ctx.auth.requireAuth();
      const fullId = await resolveActionId({ ...ctx, program }, id);
      if (!(await confirmDestructive(program, { force: options.yes === true }, `Delete action item ${fullId}?`))) {
        console.log('Not deleted.');
        return undefined;
      }
      const r = await deleteActionItem(ctx.client, fullId);
      if (program.opts().output === 'json') return formatDetail(r);
      printSuccess(`Deleted ${r.id}${r.title ? `: ${r.title}` : ''}`);
      return undefined;
    });
}
