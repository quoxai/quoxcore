// A DESTRUCTIVE approval (owner 2026-10-27 16:15 UTC, after two delete_workflow cards were approved by one 'y' each)
// needs a stronger confirm: the human types the object's name. One place decides what is destructive.
import { describeInboxItem } from './events.js';

/**
 * Tools named delete_*, remove_*, purge_*, destroy_*, drop_* or wipe_*, or with that verb as the LAST word
 * (wazuh_agent_remove, host_delete: quox#1492, a one-key y approved wazuh_agent_remove). A whole word only:
 * "undelete_x" and "list_deleted" are not destructive.
 */
export const DESTRUCTIVE_TOOL = /^(delete|remove|purge|destroy|drop|wipe)_|_(delete|remove|purge|destroy|drop|wipe)$/i;
export const isDestructiveTool = (tool) => DESTRUCTIVE_TOOL.test(String(tool ?? '').trim());

const flagged = (o) => Boolean(o && (o.destructive === true || o.irreversible === true));

/** True when the server marks the item destructive or irreversible, else when its tool name follows the rule. */
export function isDestructive(it) {
  if (!it) return false;
  const p = it.payload || {}; const c = p.approval_context || {};
  if (flagged(it) || flagged(p) || flagged(c) || flagged(c.method) || flagged(p.what)) return true;
  return isDestructiveTool(describeInboxItem(it).tool);
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);
const argsOf = (it) => {
  const p = it?.payload || {}; const c = p.approval_context || {}; const m = c.method || {};
  const a = m.args ?? m.input ?? c.args ?? c.input ?? p.args ?? p.input ?? p.action_params ?? null;
  if (a && typeof a === 'object' && !Array.isArray(a)) return a;
  if (typeof a === 'string') { try { const j = JSON.parse(a); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch { /* not JSON */ } }
  return {};
};

/** What gets deleted: { label, name }. The human name when the input has one (name, workflow_name, host_name...), else the id from the input, else the short item id. name is what the human must type. */
export function destructiveObject(it) {
  const a = argsOf(it);
  const nameKey = Object.keys(a).find(k => /(^|_)name$/i.test(k) && str(a[k]));
  const idKey = Object.keys(a).find(k => /(^|_)id$/i.test(k) && str(a[k]));
  const v = (nameKey && str(a[nameKey])) || (idKey && str(a[idKey])) || String(it?.id ?? 'item').slice(0, 8);
  return { label: v, name: v };
}
