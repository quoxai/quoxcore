/**
 * Inbox / HITL commands: list, get, respond
 */

import { formatOutput, formatDetail, printSuccess, wantsHumanView, ageText, clipWords } from '../core/output.js';
import { resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { attachWalkthrough } from './walkthrough.js';
import { getApprovalContext, formatApprovalContext, approvalListColumns } from '../core/approvalContext.js';
import { QuoxUserError } from '../core/errors.js';
import { resolutionFromItem, alreadyResolvedError } from '../core/inboxResolution.js';
import { withStepUp } from '../core/stepUpPrompt.js';
import { announce, announceFailure } from '../core/announce.js';
import chalk from 'chalk';

// `inbox list --q`: pages of the server list scanned for title words (the server list has no text filter).
const Q_PAGE_SIZE = 100;
const Q_MAX_PAGES = 10;

function matchesWords(item, words) {
  const p = (item && item.payload) || {};
  const text = [item && item.title, p.summary, p.description]
    .filter((v) => typeof v === 'string').join(' ').toLowerCase();
  return words.every((w) => text.includes(w));
}

export function registerInboxCommands(program, ctx) {
  const { client, auth } = ctx;

  // An agent hands back a tool approvalId (tool_approvals.approval_id), stored on the card as
  // aee_correlation_id. The server now resolves it on GET and respond (CLI-ERRORS); this client-side
  // scan stays as the fallback for an older server. A failed scan is reported, never read as "no card".
  async function findByApprovalId(orgId, id) {
    const list = resolveEndpoint('inbox.list', { orgId });
    const data = await client.get(list.path, { service: list.service, query: { status: 'all', kind: 'approval', limit: 200 } });
    const items = (data && (data.items || data)) || [];
    const hit = Array.isArray(items) && items.find((it) => it.aee_correlation_id === id || (it.payload && it.payload.approval_id === id));
    return hit ? hit.id : null;
  }

  function notFound(id, cause) {
    const err = new QuoxUserError(`No inbox item or approval with id ${id} in this org, open or resolved.`, {
      next: "if it came from another org, switch with `quox org switch <org>`; `quox inbox list --status all` lists this org's items.",
      exitCode: 5, code: 'not_found', status: 404, body: cause?.body,
    });
    return err;
  }

  async function resolveItemId(orgId, id) {
    const direct = resolveEndpoint('inbox.get', { orgId, itemId: id });
    try {
      const data = await client.get(direct.path, { service: direct.service });
      // the server resolves an approvalId to its card; post to the card's own id
      return (data && data.item && data.item.id) || id;
    } catch (err) {
      if (!err || err.status !== 404) throw err;
      const hit = await findByApprovalId(orgId, id);
      if (hit) return hit;
      throw notFound(id, err);
    }
  }

  const inbox = program
    .command('inbox')
    .description('Manage inbox and approval requests');
  attachWalkthrough(inbox, ctx, program);

  inbox
    .command('list')
    .description('List inbox items')
    .option('--status <status>', 'filter: one status, a comma list (resolved,cancelled,expired,withdrawn), or all (includes answered approvals). Default: active only')
    .option('--decision <decision>', 'with resolved/all: approved or rejected')
    .option('--page <n>', 'page number (newest first)')
    .option('--priority <priority>', 'filter: low, normal, high, urgent')
    .option('--awaiting-human', 'org-wide: approvals waiting for a human (see-only, cannot act)')
    .option('--limit <n>', 'max results', '50')
    .option('--q <text>', 'filter: items whose title or summary contains every word of <text>')
    .action(async (options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const query = { limit: options.limit };
      if (options.status) query.status = options.status;
      if (options.decision) query.decision = options.decision;
      if (options.page) query.page = options.page;
      if (options.priority) query.priority = options.priority;
      if (options.awaitingHuman) query.awaiting_human = 'true';
      const ep = resolveEndpoint('inbox.list', { orgId });
      const words = typeof options.q === 'string' ? options.q.toLowerCase().split(/\s+/).filter(Boolean) : [];
      let data;
      if (words.length > 0) {
        // The server list has no text filter: page through it (same filters), match client side, then apply --limit.
        const matches = [];
        for (let page = 1; page <= Q_MAX_PAGES; page++) {
          const res = await client.get(ep.path, { service: ep.service, query: { ...query, limit: Q_PAGE_SIZE, page } });
          const rows = (res && (res.items || res)) || [];
          if (!Array.isArray(rows)) break;
          for (const it of rows) if (matchesWords(it, words)) matches.push(it);
          const more = res && res.pagination ? res.pagination.has_more !== false : rows.length >= Q_PAGE_SIZE;
          if (!more || rows.length < Q_PAGE_SIZE) break;
        }
        const max = Number(options.limit);
        data = { items: Number.isFinite(max) && max > 0 ? matches.slice(0, max) : matches, total: matches.length };
      } else {
        data = await client.get(ep.path, { service: ep.service, query });
      }
      // HITL-CONTEXT: Source + Reason columns from payload.approval_context so a
      // stale approval still says who asked and why without opening it.
      const items = (data.items || data || []).map((it) => ({ ...it, ...approvalListColumns(it) }));
      if (wantsHumanView(program) && items.length > 0) {
        // QUOXON-OUTPUT (owner 2026-11-20): a person at a terminal gets no full-id column (it pushed the title off the
        // row), a relative age, and the title fitted at a word. Piped output, -o table and --json keep the ids.
        const cols = ['kind', 'priority', 'source', 'reason', 'status', 'age'];
        const rows = items.map((it) => ({ ...it, age: ageText(it.created_at) || it.created_at || '' }));
        const others = cols.reduce((n, c) => n + Math.min(60, Math.max(c.length, ...rows.map((r) => String(r[c] ?? '-').length))) + 2, 0);
        const tw = Math.max(24, Math.min(80, (process.stdout.columns || 120) - others - 2));
        formatOutput({
          columns: ['kind', 'priority', 'title', 'source', 'reason', 'status', 'age'],
          headers: ['Kind', 'Priority', 'Title', 'Source', 'Reason', 'Status', 'Age'],
          rows: rows.map((r) => ({ ...r, title: clipWords(r.title, tw) })),
        }, { format: 'table', full: true });
        console.log(chalk.dim('ids: quox inbox list -o table, or --json'));
      } else formatOutput({
        columns: ['id', 'kind', 'priority', 'title', 'source', 'reason', 'status', 'created_at'],
        headers: ['ID', 'Kind', 'Priority', 'Title', 'Source', 'Reason', 'Status', 'Created'],
        rows: items,
      }, {
        format: program.opts().output,
        emptyMessage: words.length > 0
          ? `No inbox items with every word of "${options.q}" in the title. Try fewer words, or \`--status all\` to include answered items.`
          : 'Nothing waiting for you. Try `--status all` for answered items, or `--awaiting-human` for approvals waiting on a human org-wide.',
      });
      const limit = Number(options.limit);
      if (program.opts().output !== 'json' && items.length > 0 && Number.isFinite(limit) && items.length >= limit) {
        const total = typeof data.total === 'number' ? data.total : null;
        console.log(`showing ${items.length}${total && total > items.length ? ` of ${total}` : ''} · --limit to see more`);
      }
    });

  inbox
    .command('get')
    .alias('show')
    .description('Get inbox item details (alias: show), including the approval context: source, on behalf of, reason, method, why approval')
    .argument('<itemId>', 'inbox item ID, or a tool approvalId from an agent')
    .action(async (givenId) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const itemId = await resolveItemId(orgId, givenId);
      const data = await client.get(resolveEndpoint('inbox.get', { orgId, itemId }).path, { service: resolveEndpoint('inbox.get', { orgId, itemId }).service });
      const item = data.item || data;
      const format = program.opts().output;
      const context = getApprovalContext(item);
      if (context && format !== 'json') {
        // Lead with the context block: it is what a human needs to decide.
        console.log(formatApprovalContext(context));
        console.log('');
        const { payload, ...rest } = item;
        const { approval_context: _omit, ...payloadRest } = payload || {};
        formatDetail({ ...rest, payload: payloadRest }, { format });
        return;
      }
      formatDetail(item, { format });
    });

  inbox
    .command('respond')
    .description('Respond to an inbox item')
    .argument('<itemId>', 'inbox item ID, or a tool approvalId from an agent')
    .option('--action <action>', 'action: approve, reject, defer, resolve')
    .option('--comment <text>', 'response comment')
    .option('--unclear <note>', 'hand a card a session or agent filed back as unclear, with what was unclear (1-500 characters); the filer is told to rewrite it')
    .action(async (givenId, options) => {
      // READ-COLD: --unclear is its own answer (never an approve or deny), so it stands instead of --action.
      if (options.unclear !== undefined) {
        if (options.action) throw new QuoxUserError('Use --unclear or --action, not both.', { exitCode: 2, code: 'usage' });
        const note = String(options.unclear).trim();
        if (!note) throw new QuoxUserError('Say what was unclear: --unclear "<note>" (1 to 500 characters).', { exitCode: 2, code: 'usage' });
        if (note.length > 500) throw new QuoxUserError(`The note is ${note.length} characters; keep it to 500.`, { exitCode: 2, code: 'usage' });
        options.action = 'unclear'; options.comment = note;
      }
      if (!options.action) throw new QuoxUserError("required option '--action <action>' not specified (or --unclear \"<note>\")", { exitCode: 2, code: 'usage' });
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const format = program.opts().output;
      // DS-010 / #1335: a step-up sink answers 403 step_up_required; ask the person for their PIN (hidden, TTY only) and retry once.
      const post = (itemId) => {
        const ep = resolveEndpoint('inbox.respond', { orgId, itemId });
        return withStepUp(
          (headers) => client.post(ep.path, { service: ep.service, headers, body: { action: options.action, comment: options.comment } }),
          { client, orgId, io: ctx.stepUpIO, what: 'This approval' },
        );
      };
      // Resolve an approvalId to its card (server-side on a current server, else the client scan). When
      // this profile cannot see the card, still ask the server: it knows WHY (an agent login, another
      // org, already decided) and says so, where "not found" would hide it.
      let itemId = givenId;
      try { itemId = await resolveItemId(orgId, givenId); } catch (err) { if (err?.code !== 'not_found') throw err; }
      let result;
      try {
        result = await post(itemId);
      } catch (err) {
        if (err?.status === 404) throw notFound(givenId, err);
        if (!result) {
          const resolution = await alreadyResolvedFrom(err, orgId, itemId, options.action);
          if (!resolution) throw err;
          if (!resolution.matches) throw alreadyResolvedError(resolution, err);
          if (format === 'json') console.log(JSON.stringify({ success: true, already_resolved: true, ...resolution }));
          else if (format !== 'quiet') console.log(chalk.green(`✔ ${resolution.message}`));
          return;
        }
      }
      if (result?.item?.status === 'expired') {
        throw new QuoxUserError(result.message || 'This approval had expired, so nothing ran.', {
          next: 're-run the original command to ask for a fresh approval.', exitCode: 1, code: 'approval_expired',
        });
      }
      if (options.action === 'unclear') { printSuccess('Returned as unclear. The filer is told to rewrite it so it reads cold and file it again.'); return; }
      const PAST = { approve: 'approved', reject: 'rejected', deny: 'denied', defer: 'deferred', resolve: 'resolved', answer: 'answered' };
      printSuccess(`Item ${PAST[options.action] || `${options.action} recorded`}.`);
    });

  // A respond on a closed card: the server's structured answer, else (older server) read the card.
  async function alreadyResolvedFrom(err, orgId, givenId, action) {
    if (!err || err.status !== 400) return null;
    const body = err.body || {};
    if (body.code === 'already_resolved' && body.resolution) return { ...body.resolution, message: body.message };
    if (!/not open for response/i.test(`${body.error || ''} ${err.message || ''}`)) return null;
    try {
      const ep = resolveEndpoint('inbox.get', { orgId, itemId: givenId });
      const data = await client.get(ep.path, { service: ep.service });
      return resolutionFromItem(data.item || data, action);
    } catch { return null; }
  }

  inbox
    .command('unread')
    .description('Mark inbox items unread again (undo a mark-as-read), for you only')
    .argument('<itemId...>', 'one or more inbox item IDs')
    .action(async (ids) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      let done = 0;
      for (const id of ids) {
        try {
          await client.patch(`${resolveEndpoint('inbox.get', { orgId, itemId: encodeURIComponent(id) }).path}/read`, { service: resolveEndpoint('inbox.get', { orgId, itemId: id }).service, body: { is_read: false } });
          done++;
        } catch (err) {
          announceFailure('inbox', `unread ${id}`, err);
          throw err.status === 404 ? notFound(id, err) : err;
        }
      }
      announce('inbox', `marked ${done} unread`, { result: ids.length === 1 ? ids[0] : `${done} items` });
    });

  inbox
    .command('delete')
    .description('Delete an inbox item (a soft delete: it is cancelled and hidden from every list; an org admin can restore it)')
    .argument('<itemId>', 'inbox item ID')
    .option('--reason <text>', 'why it is being deleted (kept on the item)')
    .action(async (id, opts) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('inbox.get', { orgId, itemId: encodeURIComponent(id) });
      try {
        await client.delete(ep.path, { service: ep.service, body: opts.reason ? { reason: opts.reason } : {} });
      } catch (err) {
        announceFailure('inbox', `delete ${id}`, err);
        throw err.status === 404 ? notFound(id, err) : err;
      }
      announce('inbox', `deleted ${id}`, { result: 'cancelled, hidden from lists' });
    });

  inbox
    .command('stats')
    .description('Show inbox statistics')
    .action(async () => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const data = await client.get(resolveEndpoint('inbox.stats.list', { orgId }).path, { service: resolveEndpoint('inbox.stats.list', { orgId }).service });
      formatDetail(data.stats || data, { format: program.opts().output, title: 'Inbox Stats' });
    });
}
