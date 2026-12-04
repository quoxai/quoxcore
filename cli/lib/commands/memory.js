/**
 * Memory commands: CRUD, search, stats, export, batch
 *
 * FINDING F5 (SEER first-test, QuoxIdentity): `memory search` used to hit
 * the memory service DIRECTLY at :3103 (fragile cert/port, and a different
 * code path from everything else). It now routes through the collector's
 * governed POST /api/v1/tools/execute (tool_name memory_search), matching
 * how nucleus.js and fleet.js already call that endpoint, so the op is
 * org-scoped and audited exactly like every other tool call.
 *
 * `list` and `create` stay on the direct memory-service path: the collector
 * only exposes memory_save/memory_search/memory_update/entity_note as
 * governed tools (services/collector/lib/agentTools.js MEMORY_TOOLS): there
 * is no memory_list tool, and the memory service search route 400s without
 * a non-empty `q` (services/memory/server.js), so it cannot stand in for an
 * unfiltered list. quox#1711: `memory search` with NO query no longer exits
 * 1; it reads that same direct list path (same caller scoping as `memory
 * list`) and prints the most recent memories, labelled "recent" so they are
 * never mistaken for search hits. memory_save's type enum (fact/preference/
 * decision/constraint/observation) also does not match `create`'s documented enum (which
 * includes `entity`, not `constraint`), and it has no input for targeting
 * an arbitrary --agent the way the direct endpoint's body.agent_id does.
 * Converting either would be a silent behaviour change, not a port fix, so
 * they were left as-is. See the F5 task report for the full note.
 */

import { formatOutput, formatDetail, printSuccess } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxError } from '../core/errors.js';
import { resolveOrgId } from './helpers.js';
import { resolveMyAttach } from './agentAttach.js';
import { hasExplicitProfile } from '../core/actingAs.js';
import { line as glyphLine, printEvent } from '../core/quoxglyph.js';
import { syncMemoryFiles, expandPaths, defaultMemoryDir } from './memorySync.js';
import { announce, announceFailure } from '../core/announce.js';

// QUOXIDENTITY P9: which agent this session acts as is resolved session-scoped
// (QUOX_T subtree / QUOX_ATTACH_AGENT override / single-attach fallback), so
// two sessions on one box no longer collide. See agentAttach.js resolveMyAttach.
const detectSoleAttachLease = resolveMyAttach;

// Short, single-line form of a memory's text for the announce line.
const clip = (t) => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > 28 ? x.slice(0, 27) + '…' : x; };

/**
 * Call a governed collector memory tool (POST /api/v1/tools/execute).
 * Lease-aware: when exactly one attach lease is active, the call is made
 * AS that agent (its attach token, no caller org_id override) so the op is
 * witnessed under the agent's own identity and scoped server-side to its
 * namespace (services/collector/lib/memoryToolHandlers.js already scopes
 * memory_search to attachLeaseId's agent_id). Otherwise it runs as the
 * caller's own identity, org-scoped like nucleus.js's tool calls.
 */
async function callMemoryTool({ client, auth, program }, toolName, input) {
  const ep = resolveEndpoint('v1.tools.execute');
  const body = { tool_name: toolName, input };
  const requestOptions = { service: ep.service, body };

  // An explicit -p/--profile (or QUOX_PROFILE) is the caller saying "as me":
  // it wins over the session's attach lease, same precedence as
  // core/actingAs. Before this, `quox -p moo memory search` inside an attached
  // session went out on the lease token and 401'd (proof engine 2026-10-14).
  const argv = (program.rawArgs || process.argv).slice(2);
  const lease = hasExplicitProfile(argv) ? null : detectSoleAttachLease();
  if (lease) {
    requestOptions.noAuth = true;
    requestOptions.headers = { Authorization: `Bearer ${lease.token}` };
  } else {
    const orgId = resolveOrgId(auth, program);
    if (orgId) body.org_id = orgId;
  }

  return client.post(ep.path, requestOptions);
}

export function registerMemoryCommands(program, ctx) {
  const { client, auth } = ctx;

  const memory = program
    .command('memory')
    .description('Manage memories');

  memory
    .command('list')
    .description('List memories')
    .option('--type <type>', 'filter by type: fact, preference, decision, entity, observation')
    .option('--limit <n>', 'max results', '50')
    .option('--agent <agentId>', 'filter by agent')
    .action(async (options) => {
      auth.requireAuth();
      const query = { limit: options.limit };
      if (options.type) query.type = options.type;
      if (options.agent) query.agent_id = options.agent;
      const data = await client.get(resolveEndpoint('memory.list').path, { service: resolveEndpoint('memory.list').service, query });
      formatOutput({
        columns: ['id', 'type', 'content', 'tags', 'created_at'],
        headers: ['ID', 'Type', 'Content', 'Tags', 'Created'],
        rows: (data.memories || data).map(m => ({
          ...m,
          // fleet #373: the service stores/returns `memory_type`; this table
          // read `type` and so rendered "-" for every row even though
          // `--json` showed the value correctly.
          type: m.memory_type ?? m.type,
          content: (m.content || '').slice(0, 80),
          tags: Array.isArray(m.tags) ? m.tags.join(', ') : m.tags,
        })),
      }, { format: program.opts().output });
    });

  memory
    .command('get')
    .description('Get memory details')
    .argument('<id>', 'memory ID')
    .action(async (id) => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('memory.get', { id }).path, { service: resolveEndpoint('memory.get', { id }).service });
      formatDetail(data.memory || data, { format: program.opts().output });
    });

  // Codex cycle 4 #10: how beliefs changed, and undoing a wrong correction.
  memory
    .command('timeline')
    .description('Decisions that changed over time (newest change first)')
    .argument('[query]', 'only chains mentioning this text')
    .option('--limit <n>', 'max decisions', '20')
    .action(async (query, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('memory.timeline');
      const data = await client.get(ep.path, { service: ep.service, query: { q: query || '', limit: options.limit } });
      const decisions = data.decisions || [];
      formatOutput({
        columns: ['id', 'changes', 'last_change', 'now', 'was'],
        headers: ['Current ID', 'Changes', 'Last change', 'Now', 'Was'],
        rows: decisions.map((d) => ({
          id: d.current.id,
          changes: d.changes,
          last_change: d.last_change || '-',
          now: (d.current.content || '').slice(0, 70),
          was: (d.history[d.history.length - 2]?.content || '').slice(0, 70),
        })),
      }, { format: program.opts().output, raw: data });
    });

  memory
    .command('history')
    .description('Full change history of one belief, oldest first, with reasons')
    .argument('<id>', 'memory ID (any version in the chain)')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('memory.history', { id });
      const data = await client.get(ep.path, { service: ep.service });
      formatOutput({
        columns: ['id', 'state', 'created_at', 'content', 'reason'],
        headers: ['ID', 'State', 'Created', 'Content', 'Replaced because'],
        rows: (data.history || []).map((m) => ({
          id: m.id,
          state: m.valid ? 'current' : 'replaced',
          created_at: m.created_at,
          content: (m.content || '').slice(0, 80),
          reason: (m.superseded_reason || '').slice(0, 80),
        })),
      }, { format: program.opts().output, raw: data });
    });

  memory
    .command('reinstate')
    .description('Undo a wrong correction: make a replaced belief current again')
    .argument('<id>', 'ID of the replaced belief that was right')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('memory.reinstate', { id });
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      announce('memory', `reinstated ${data.reinstated?.id || id}`);
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(`Reinstated ${data.reinstated?.id}; retired ${data.retired?.id} (marked disputed, Dream will not re-apply it)`);
    });

  // QORTEX (owner option b, 2026-11-13): record that a decision changed, so `memory timeline` shows it.
  memory
    .command('supersede')
    .description('Mark a memory as replaced by a newer one (a decision changed); both stay, the old one is retired')
    .argument('<id>', 'ID of the memory that is no longer true')
    .requiredOption('--by <id>', 'ID of the memory that replaces it')
    .option('--reason <text>', 'why it changed, in a few words')
    .action(async (id, opts) => {
      auth.requireAuth();
      const ep = resolveEndpoint('memory.supersede', { id });
      const data = await client.post(ep.path, { service: ep.service, body: { by: opts.by, ...(opts.reason ? { reason: opts.reason } : {}) } });
      announce('memory', `superseded ${data.retired?.id || id}`);
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(`Retired ${data.retired?.id}; ${data.current?.id} is current. See it with: quox memory timeline`);
    });

  memory
    .command('create')
    .description('Save a new memory')
    .requiredOption('--type <type>', 'memory type: fact, preference, decision, entity, observation')
    .requiredOption('--content <text>', 'memory content')
    .option('--tags <tags>', 'comma-separated tags')
    .option('--agent <agentId>', 'agent ID')
    .action(async (options) => {
      auth.requireAuth();
      const body = {
        type: options.type,
        content: options.content,
      };
      if (options.tags) body.tags = options.tags.split(',').map(t => t.trim());
      if (options.agent) body.agent_id = options.agent;
      const label = `${options.type} "${clip(options.content)}"`;
      let data;
      try {
        data = await client.post(resolveEndpoint('memory.create').path, { service: resolveEndpoint('memory.create').service, body });
      } catch (err) { announceFailure('memory', `save ${label}`, err); throw err; }
      const id = data?.id || data?.memory?.id;
      announce('memory', `saved ${label}`, { result: id });
      // quox#1784: the id is what the next command needs (supersede, pin, update), so it is always shown.
      if (program.opts().output === 'json') { console.log(JSON.stringify(data?.memory || data, null, 2)); return; }
      printSuccess(id ? `Memory saved: ${id}` : 'Memory saved.');
    });

  // Owner order 2026-10-29: do not replace Claude's file memory, ALSO save it to Quox memory.
  // Additive and idempotent (see memorySync.js). One QuoxGlyph line per file saved or updated.
  memory
    .command('sync')
    .description("Also save Claude Code's file memory (default: this project's memory dir) into Quox memory. Idempotent, additive, secrets refused")
    .argument('[paths...]', 'memory files or directories (default: ~/.claude/projects/<this cwd>/memory)')
    .option('--dry-run', 'show what would be saved without writing')
    .action(async (paths, options) => {
      auth.requireAuth();
      const json = program.opts().output === 'json';
      const targets = paths && paths.length ? paths : [defaultMemoryDir()];
      const files = expandPaths(targets);
      const ep = resolveEndpoint('memory.create');
      const orgId = auth.getOrgId?.(program.opts().org) || 'default';
      const results = await syncMemoryFiles({ client, orgId, files, dryRun: !!options.dryRun, memoryEp: ep });
      const count = (a) => results.filter((r) => r.action === a).length;
      const summary = {
        created: count('created'), updated: count('updated'), unchanged: count('unchanged'),
        refused: count('refused'), errors: count('error') + count('missing'),
        would_create: count('would-create'), would_update: count('would-update'),
      };
      if (json) {
        console.log(JSON.stringify({ dry_run: !!options.dryRun, summary, results }, null, 2));
      } else {
        const q = (r) => `"${r.name}"`;
        for (const r of results) {
          if (r.action === 'created') printEvent(glyphLine('memory', `also saved to Quox ${q(r)}`, { status: 'ok' }));
          else if (r.action === 'updated') printEvent(glyphLine('memory', `updated in Quox ${q(r)}`, { status: 'ok' }));
          else if (r.action === 'would-create') printEvent(glyphLine('memory', `would save to Quox ${q(r)}`, { status: 'busy' }));
          else if (r.action === 'would-update') printEvent(glyphLine('memory', `would update in Quox ${q(r)}`, { status: 'busy' }));
          else if (r.action === 'refused') printEvent(glyphLine('memory', `refused ${r.file.split('/').pop()}`, { result: `secret shape: ${r.kinds.join(', ')}`, status: 'warn' }));
          else if (r.action === 'error' || r.action === 'missing') printEvent(glyphLine('memory', `sync ${r.file.split('/').pop()}`, { result: r.action === 'missing' ? 'file not found' : (r.error || 'failed').slice(0, 40), status: 'fail' }));
        }
        const bits = options.dryRun
          ? `${summary.would_create} to save, ${summary.would_update} to update, ${summary.unchanged} unchanged`
          : `${summary.created} saved, ${summary.updated} updated, ${summary.unchanged} unchanged`;
        console.log(`Memory sync: ${bits}${summary.refused ? `, ${summary.refused} refused (secret shapes)` : ''}${summary.errors ? `, ${summary.errors} failed` : ''}.`);
      }
      if (summary.errors) process.exitCode = 1;
    });

  memory
    .command('update')
    .description('Update a memory')
    .argument('<id>', 'memory ID')
    .option('--content <text>', 'new content')
    .option('--tags <tags>', 'new tags (comma-separated)')
    .action(async (id, options) => {
      auth.requireAuth();
      const body = {};
      if (options.content) body.content = options.content;
      if (options.tags) body.tags = options.tags.split(',').map(t => t.trim());
      try {
        await client.patch(resolveEndpoint('memory.update', { id }).path, { service: resolveEndpoint('memory.update', { id }).service, body });
      } catch (err) { announceFailure('memory', `update ${id}`, err); throw err; }
      announce('memory', `updated ${id}`, { result: options.content ? `"${clip(options.content)}"` : undefined });
      printSuccess('Memory updated.');
    });

  memory
    .command('delete')
    .description('Delete a memory')
    .argument('<id>', 'memory ID')
    .option('--hard', 'permanently delete (no soft-delete)')
    .action(async (id, options) => {
      auth.requireAuth();
      const query = {};
      if (options.hard) query.hard = 'true';
      try {
        await client.delete(resolveEndpoint('memory.delete', { id }).path, { service: resolveEndpoint('memory.delete', { id }).service, query });
      } catch (err) { announceFailure('memory', `delete ${id}`, err); throw err; }
      announce('memory', `deleted ${id}`, { result: options.hard ? 'permanent' : 'soft delete' });
      printSuccess('Memory deleted.');
    });

  // ONE-BRAIN CX6: the user-facing twin of the Cortex memory_forget tool.
  // Same endpoint as `delete`; confirmation is required, like `notes rm`.
  memory
    .command('forget')
    .description('Forget one of your memories (soft delete). Requires --yes. --permanent erases it for good (irreversible).')
    .argument('<id>', 'memory ID')
    .option('--permanent', 'permanently erase the memory (no soft-delete); cannot be undone')
    .option('--yes', 'confirm forgetting')
    .action(async (id, options) => {
      auth.requireAuth();
      if (!options.yes) throw new QuoxError(`Refusing to ${options.permanent ? 'permanently erase' : 'forget'} memory ${id} without --yes.`, 2);
      const ep = resolveEndpoint('memory.delete', { id });
      const query = {};
      if (options.permanent) query.hard = 'true';
      try {
        await client.delete(ep.path, { service: ep.service, query });
      } catch (err) { announceFailure('memory', `forget ${id}`, err); throw err; }
      announce('memory', `forgot ${id}`, { result: options.permanent ? 'erased for good' : 'soft delete' });
      printSuccess(options.permanent ? `Permanently erased memory ${id}.` : `Forgot memory ${id}.`);
    });

  memory
    .command('search')
    .description('Search memories')
    // #620: accept a positional query as shorthand; --query still works and
    // wins if both are given. quox#1711: with neither, list recent memories.
    .argument('[query]', 'search query (shorthand for --query); omit to list your most recent memories')
    .option('--query <q>', 'search query')
    .option('--limit <n>', 'max results', '20')
    .option('--type <type>', 'filter by type')
    .action(async (queryArg, options) => {
      auth.requireAuth();
      const query = String(options.query || queryArg || '').trim();
      let data;
      if (!query) {
        // quox#1711: no query = the caller's most recent memories, newest
        // first, via the same direct list path (and scoping) as `memory list`.
        const ep = resolveEndpoint('memory.list');
        const listQuery = { limit: options.limit };
        if (options.type) listQuery.memory_type = options.type;
        data = await client.get(ep.path, { service: ep.service, query: listQuery });
        const n = (data.memories || []).length;
        const format = program.opts().output;
        if (!format || format === 'table') {
          console.log(`Recent memories (no query given, newest first; not search hits): ${n}`);
        }
        announce('memory', 'recent memories', { result: `${n} newest, no query` });
      } else {
        // FINDING F5: governed path (POST /api/v1/tools/execute, tool_name
        // memory_search) instead of a direct GET against the memory service.
        // See the file header comment for why list/create stayed direct.
        const input = { query, limit: options.limit };
        if (options.type) input.type_filter = options.type;
        data = await callMemoryTool({ client, auth, program }, 'memory_search', input);
      }
      formatOutput({
        // The governed memory_search tool's result shape (services/collector
        // /lib/memoryToolHandlers.js memorySearch) has no `rank`/`score`
        // field (it drops the FTS bm25 rank), so this column shows '-'.
        // Recent listings carry no score either.
        columns: ['id', 'type', 'content', 'rank'],
        headers: ['ID', 'Type', 'Content', 'Score'],
        rows: (data.results || data.memories || []).map(m => ({
          ...m,
          type: m.memory_type ?? m.type, // fleet #373, same as list above
          content: (m.content || '').slice(0, 80),
          rank: typeof m.rank === 'number' ? m.rank.toFixed(2) : (m.rank ?? '-'),
        })),
      }, { format: program.opts().output, ...(query ? {} : { emptyMessage: 'No saved memories yet.' }) });
    });

  // QUOXMIND #1111: the old view counted only rows under YOUR user id, so an
  // org holding hundreds of agent-written memories looked nearly empty. Default
  // is now the org view (per agent, per writer), falling back honestly.
  memory
    .command('stats')
    .description('Show memory statistics: the whole org by agent and writer (org admins), else your own')
    .option('--mine', 'only memories written under your own login')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('memory.stats.list');
      let data;
      let note = '';
      if (options.mine) {
        data = await client.get(ep.path, { service: ep.service, query: {} });
      } else {
        try {
          data = await client.get(ep.path, { service: ep.service, query: { scope: 'org' } });
        } catch (err) {
          if (err?.status !== 403) throw err;
          data = await client.get(ep.path, { service: ep.service, query: {} });
          note = 'Org-wide counts need an org admin or owner. Showing only memories written under your own login; agents write under their own identities, so the org holds more.';
        }
      }
      const format = program.opts().output;
      if (format === 'json') { console.log(JSON.stringify(note ? { ...data, note } : data, null, 2)); return; }
      if (data?.scope !== 'org') {
        formatDetail(data.stats || data, { format, title: 'Memory Stats (your login only)' });
        console.log(note || 'Counts only memories written under your own login. `quox memory stats` without --mine shows the whole org (org admins).');
        return;
      }
      const m = data.memories || {};
      console.log(`Memory Stats (org): ${m.total ?? 0} valid memories, ${m.not_valid ?? 0} superseded or deleted (kept for history), ${data.pinned ?? 0} pinned, last write ${data.last_write_at || 'never'}`);
      if (m.by_type) console.log(`By type: ${Object.entries(m.by_type).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      formatOutput({
        columns: ['agent', 'count'], headers: ['Agent', 'Memories'],
        rows: Object.entries(data.by_agent || {}).map(([agent, count]) => ({ agent, count })),
      }, { format });
      formatOutput({
        columns: ['user_id', 'kind', 'count', 'agents'], headers: ['Writer', 'Kind', 'Memories', 'Agents'],
        rows: (data.by_user || []).map((u) => ({ ...u, agents: (u.agents || []).join(',') })),
      }, { format });
      console.log('Valid = not deleted and not superseded. A writer is the login a memory was saved under: your own, an agent identity, service/system (internal agents), or org-shared beliefs.');
    });

  memory
    .command('core')
    .description('Show the core set: memories loaded into every chat turn (pinned, plus auto-promoted decisions and facts rated high or critical)')
    .option('--limit <n>', 'max memories', '20')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('memory.core-set');
      const data = await client.get(ep.path, { service: ep.service, query: { limit: options.limit } });
      formatOutput({
        columns: ['id', 'core_reason', 'agent_id', 'memory_type', 'content'],
        headers: ['ID', 'Why', 'Agent', 'Type', 'Content'],
        rows: (data.memories || []).map((m) => ({ ...m, content: (m.content || '').slice(0, 80) })),
      }, { format: program.opts().output, raw: data });
    });

  memory
    .command('pin')
    .description('Pin a memory into the core set so every chat turn carries it')
    .argument('<id>', 'memory ID')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('memory.pin', { id });
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      announce('memory', `pinned ${id}`, { result: 'core set' });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(`Pinned ${id} into the core set.`);
    });

  memory
    .command('unpin')
    .description('Take a memory out of the core set (also stops it being auto-promoted)')
    .argument('<id>', 'memory ID')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('memory.unpin', { id });
      const data = await client.delete(ep.path, { service: ep.service });
      announce('memory', `unpinned ${id}`, { result: 'out of core set' });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      printSuccess(`Unpinned ${id}: it stays a memory, but is no longer in the core set.`);
    });

  memory
    .command('export')
    .description('Export all memories')
    .option('--format <fmt>', 'export format', 'json')
    .action(async (options) => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('memory.export.list').path, { service: resolveEndpoint('memory.export.list').service, query: { format: options.format } });
      console.log(JSON.stringify(data, null, 2));
    });
}
