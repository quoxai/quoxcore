/**
 * Action Tracker item writes and open-item reads, shared by `quox actions
 * add|done` and the Quox TUI /todo and /todos. One core, so chat, CLI and TUI
 * create the same item through the same collector route
 * (POST /api/v1/actions, PATCH /api/v1/actions/:id), as the logged-in user.
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxError } from './errors.js';

export const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** "today", "tomorrow" or YYYY-MM-DD -> YYYY-MM-DD. Anything else is a usage error, never guessed. */
export function parseDue(value, now = new Date()) {
  if (value === undefined || value === null || value === '') return null;
  const v = String(value).trim().toLowerCase();
  if (v === 'today') return dayOf(now);
  if (v === 'tomorrow') return dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
  if (ISO_DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))) return v;
  throw new QuoxError(`--due must be YYYY-MM-DD, today or tomorrow (got "${value}")`, 2);
}

/** Words typed after the verb -> a title. Empty or blank is a usage error. */
export function titleFromWords(words) {
  const title = (Array.isArray(words) ? words.join(' ') : String(words || '')).trim();
  if (!title) throw new QuoxError('Usage: quox actions add <text...> [--due <date>] [--priority low|medium|high|urgent]', 2);
  return title;
}

/** Throw unless the response carries an item with an id: an error body is never a created item. */
function itemOf(res, what) {
  const item = res && res.item;
  if (!item || !item.id || res.success === false) {
    throw new QuoxError(`${what} failed: ${(res && (res.error || res.message)) || 'the server returned no item'}`);
  }
  return item;
}

/** Create one Action Tracker item (status todo) as the logged-in user. -> the item. */
export async function addActionItem(client, { title, due, priority, description } = {}) {
  const t = titleFromWords(title);
  if (priority && !PRIORITIES.includes(priority)) {
    throw new QuoxError(`--priority must be one of ${PRIORITIES.join(', ')}`, 2);
  }
  const body = { title: t };
  const dueDate = parseDue(due);
  if (dueDate) body.due_date = dueDate;
  if (priority) body.priority = priority;
  if (description) body.description = description;
  const ep = resolveEndpoint('actions.create');
  return itemOf(await client.post(ep.path, { service: ep.service, body }), 'Adding the action item');
}

export const STATUS_COLUMNS = ['todo', 'doing', 'done'];

/** Move one item to todo, doing or done. -> the item. */
export async function moveActionItem(client, id, status) {
  const clean = String(id || '').trim();
  if (!clean) throw new QuoxError('Usage: quox actions move <id> <todo|doing|done>', 2);
  if (!STATUS_COLUMNS.includes(status)) throw new QuoxError(`status must be one of ${STATUS_COLUMNS.join(', ')}`, 2);
  const ep = resolveEndpoint('actions.update', { id: clean });
  return itemOf(await client.patch(ep.path, { service: ep.service, body: { status } }), 'Moving the action item');
}

/** Mark one item done. -> the item. */
export async function completeActionItem(client, id) {
  if (!String(id || '').trim()) throw new QuoxError('Usage: quox actions done <id>', 2);
  return moveActionItem(client, id, 'done');
}

/** Every item in one column (or all), paged to the end; never a silent cap. -> [{id,title,status,priority,due_date}]. */
export async function listActionItems(client, status = 'all', { pageSize = 100, maxPages = 50 } = {}) {
  const ep = resolveEndpoint('actions.list');
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const query = { limit: pageSize, page };
    if (status !== 'all') query.status = status;
    const res = await client.get(ep.path, { service: ep.service, query, retries: 0 });
    if (!res || !Array.isArray(res.items)) {
      throw new QuoxError(`Listing action items failed: ${(res && (res.error || res.message)) || 'unexpected response'}`);
    }
    out.push(...res.items);
    if (!(res.pagination && res.pagination.has_more)) return out;
  }
  throw new QuoxError(`More than ${maxPages * pageSize} action items; narrow with quox actions list --status.`);
}

/** The board by column. -> { backlog (status todo), doing, done } each a full list. */
export async function listBoard(client) {
  const backlog = await listActionItems(client, 'todo');
  const doing = await listActionItems(client, 'doing');
  const done = await listActionItems(client, 'done');
  return { backlog, doing, done };
}

/** Open items (todo then doing), all of them. */
export async function listOpenActionItems(client) {
  return [...(await listActionItems(client, 'todo')), ...(await listActionItems(client, 'doing'))];
}

/** Delete one item (server soft-deletes; creator or admin only). Checks the status before trusting the body. -> { id, title }. */
export async function deleteActionItem(client, id) {
  const clean = String(id || '').trim();
  if (!clean) throw new QuoxError('Usage: quox actions delete <id> --yes', 2);
  const ep = resolveEndpoint('actions.delete', { id: clean });
  const res = await client.delete(ep.path, { service: ep.service });
  if (!res || res.success === false || res.deleted !== true) {
    throw new QuoxError(`Deleting the action item failed: ${(res && (res.error || res.message)) || 'the server did not confirm the delete'}`);
  }
  return { id: clean, title: res.title || '' };
}
