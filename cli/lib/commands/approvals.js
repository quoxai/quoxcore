/**
 * Approvals commands: result (quox#791), grants list|create|revoke (fleet standing grants, 2026-10-13)
 *
 * After a human approves a held tool call (e.g. a gated ssh_exec) the collector
 * runs it and stores the outcome. `quox approvals result <id>` reads it back.
 */

import { resolveEndpoint } from '../api/endpoints.js';

import { attachWalkthrough } from './walkthrough.js';
import { resolveOrgId } from './helpers.js';
import { confirmInteractive, askTyped } from '../core/confirm.js';
import { QuoxUserError } from '../core/errors.js';
import { announce, announceFailure, announceOnFail } from '../core/announce.js';
import { withStepUp, isStepUpRequired } from '../core/stepUpPrompt.js';
import { formatOutput, printSuccess, wantsHumanView, ageText, clipWords } from '../core/output.js';
import { needsPin } from '../quoxon/approvalsView.js';
import { describeInboxItem, approvalSourceLabel } from '../quoxon/events.js';
import { runCallMe, statusLines } from '../core/callMe.js';
import { runRunTtl, runTtlLines } from '../core/runTtl.js';
import { isDestructive, destructiveObject } from '../quoxon/destructive.js';
import { otherOrgsWaiting, crossOrgLines, clientForTarget } from '../core/crossOrgApprovals.js';

export function registerApprovalsCommands(program, ctx) {
  const { client: baseClient, auth, clientForOrg } = ctx;
  // The client for the org a verb targets: --org another org (a verb in CROSS_ORG, see core/org-override.js) uses that org's own token.
  const clientFor = (orgId) => clientForTarget({ client: baseClient, clientForOrg, sessionOrgId: auth.getOrgId(), orgId });
  const client = baseClient; // `result`, grants and the rest stay on the session org

  const approvals = program
    .command('approvals')
    .description('Tool approvals (held actions awaiting or past a human decision)');
  attachWalkthrough(approvals, ctx, program);

  approvals
    .command('result <approvalId>')
    .description('Show the status and stored output of an approved tool call')
    .option('--org <id>', 'org ID (service-key automation callers; defaults to active org / QUOX_ORG_ID)')
    .action(async (approvalId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.approvals.result', { id: approvalId });
      const orgId = auth.getOrgId(options.org || process.env.QUOX_ORG_ID);
      const query = orgId ? { org_id: orgId } : undefined;
      const data = await client.get(ep.path, { service: ep.service, ...(query ? { query } : {}) });

      if (program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      console.log(`Approval ${data.approval_id}  tool: ${data.tool}  status: ${data.status}`
        + (data.executed_at ? `  executed: ${data.executed_at}` : ''));
      if (data.decided_by) {
        const who = data.decided_by.name || data.decided_by.id;
        const via = data.decided_via && data.decided_via.channel ? ` via ${data.decided_via.channel}` : '';
        console.log(`decided by ${who} (${data.decided_by.actor_type || 'user'})${via} at ${data.decided_at || 'unknown time'}`);
      }
      if (data.human_decision) {
        const hd = { yes: 'yes (a person approved it with a verified step-up PIN)', no: 'no (not human-verified: denied, withdrawn, expired, approved by an agent, or approved without a verified PIN)', pending: 'pending' }[data.human_decision] || data.human_decision;
        console.log(`human decision: ${hd}`);
      }
      if (data.result === null || data.result === undefined) {
        if (data.status === 'pending') console.log('Still pending: a human has not decided yet.');
        else if (data.status === 'resuming') console.log('Approved, executing. Re-run shortly.');
        else console.log('No stored output.');
        return;
      }
      const r = data.result;
      if (typeof r === 'string') { console.log(r); return; }
      if (r.success === false) console.log(`Failed: ${r.error || 'unknown error'}`);
      const out = r.output ?? r.stdout ?? r.result;
      if (out !== undefined) console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
      else console.log(JSON.stringify(r, null, 2));
    });

  // Call-me: the switch for the ApprovalsQ watcher that phones a human when a high-risk
  // approval sits unanswered. It never approves anything; the call only asks the human.
  approvals
    .command('call-me [action]')
    .description('Phone me when a high-risk approval sits unanswered: status (default), on, off, or set to change a setting only (human org admin only)')
    .option('--after <minutes>', 'ring after this many minutes unanswered (1-1440)')
    .option('--quiet <HH:MM-HH:MM>', 'quiet hours, no calls in this window (e.g. 22:00-08:00)')
    .option('--questions', 'also ring about cards from sessions (quox ask --call) left unanswered')
    .option('--no-questions', 'do not ring about cards from sessions')
    .option('--now', 'ring at once (next check, about a minute) instead of waiting --after minutes')
    .option('--no-now', 'wait --after minutes before ringing')
    .action(announceOnFail('quox', 'approvals call-me', async (action, options) => {
      auth.requireAuth();
      const act = action || 'status';
      if (act === 'status' && (options.after || options.quiet || typeof options.questions === 'boolean' || typeof options.now === 'boolean')) {
        throw new QuoxUserError('--after, --quiet, --now and --questions change the policy: use `quox approvals call-me on --after 10` (or off, or set).', { code: 'bad_args' });
      }
      const { data, changed } = await runCallMe(client, { action: act, after: options.after, quiet: options.quiet, questions: options.questions, now: options.now });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const p = (data && data.policy) || {};
      announce('quox', 'approvals call-me', { result: `${changed ? 'set ' : ''}${p.enabled ? (p.ring_now === true ? 'ON, rings at once' : `ON after ${p.age_threshold_minutes} min`) : 'OFF'}` });
      for (const l of statusLines(data)) console.log(l);
    }));

  // CLI-QUOXON-13: how long a run request sent to a slot no person holds stays open (an org owner decides it).
  // Human org admin only, refused for agents and service keys by the server; every change is audited.
  approvals
    .command('run-ttl [action] [minutes]')
    .description('How long owner-routed run requests stay open: show (default) or set <minutes> (5-240, human org admin only)')
    .action(announceOnFail('quox', 'approvals run-ttl', async (action, minutes) => {
      auth.requireAuth();
      const act = action || 'show';
      const { data, changed } = await runRunTtl(client, { action: act, minutes });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const s = (data && data.setting) || {};
      announce('quox', 'approvals run-ttl', { result: `${changed ? 'set ' : ''}${s.owner_routed_min} min` });
      for (const l of runTtlLines(data)) console.log(l);
    }));

  // VULCAN #447 slice 2: the visible switch for when auth starts REFUSING a human decision a service relays without
  // an auth-minted proof (before it, such claims are recorded as unproven and can never mint a grant). Instance-wide,
  // instance admin only; enforce-now only ever brings enforcement earlier, nothing turns it off.
  approvals
    .command('human-proof [action]')
    .description('Human decision proof at the internal inbox resolve: status (default) or enforce-now (instance admin only)')
    .action(announceOnFail('quox', 'approvals human-proof', async (action) => {
      auth.requireAuth();
      const act = action || 'status';
      if (!['status', 'enforce-now'].includes(act)) {
        throw new QuoxUserError(`Unknown action "${act}": use status or enforce-now.`, { code: 'bad_args' });
      }
      const ep = resolveEndpoint(act === 'status' ? 'admin.instance.human_proof.get' : 'admin.instance.human_proof.enforce_now');
      let data;
      try {
        data = act === 'status'
          ? await client.get(ep.path, { service: ep.service, retries: 0 })
          : await client.post(ep.path, { service: ep.service, body: {} });
      } catch (e) {
        if (e && (e.status === 403 || e.status === 401)) {
          throw new QuoxUserError('Only a signed-in human instance admin can read or change human decision proof enforcement. Agent identities and service keys are refused.', { code: 'admin_only', status: e.status });
        }
        throw e;
      }
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      announce('quox', 'approvals human-proof', { result: data.enforced ? 'ENFORCED' : 'not enforced yet' });
      console.log(`human decision proof: ${data.enforced ? 'ENFORCED' : 'NOT ENFORCED yet'}`);
      console.log(`enforced from: ${data.enforced_since || 'unknown'}`);
      console.log(data.enforced
        ? 'A service relaying a human decision without an auth-minted proof is refused.'
        : 'Until then a relayed human decision without proof is recorded as unproven and can never mint a Bastion grant. Run `quox approvals human-proof enforce-now` to enforce now.');
    }));

  // Fleet standing grants: an org admin pre-approves ONE host + an anchored command
  // shape + a VMID range until an expiry, for ssh_exec. Every use still lands in
  // approvals history with an AEE envelope; anything outside the grant files HITL.
  const grants = approvals
    .command('grants')
    .description('Standing grants: org-admin pre-approved fleet command lanes (ssh_exec)');

  grants
    .command('list', { isDefault: true })
    .description('List active standing grants (--all includes revoked and expired)')
    .option('--all', 'include revoked and expired grants')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.approvals.grants.list');
      const data = await client.get(ep.path, { service: ep.service, ...(options.all ? { query: { all: '1' } } : {}) });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const rows = data.grants || [];
      if (!rows.length) { console.log('No standing grants.'); return; }
      for (const g of rows) {
        const state = g.revoked_at ? `revoked ${g.revoked_at}` : `expires ${g.expires_at}`;
        const range = g.vmid_min != null ? `  vmids ${g.vmid_min}-${g.vmid_max}` : '';
        console.log(`${g.tool} on ${g.host}${range}  ${g.preset || `${(g.patterns || []).length} patterns`}  uses ${g.use_count}  ${state}  [${g.grant_id}]`);
        console.log(`  reason: ${g.reason}  (by ${g.created_by})`);
      }
    });

  grants
    .command('create')
    .description('Create a standing grant (human org admin only)')
    .requiredOption('--host <hostId>', 'the ONE host the grant covers')
    .requiredOption('--reason <text>', 'why (shown in history and evidence)')
    .option('--preset <name>', 'proxmox-test-vm-lane (clone/power/destroy/guest-exec in a VMID range)')
    .option('--template <vmid>', 'template VMID the lane clones from (preset)')
    .option('--vmid-range <min-max>', 'VMID range, e.g. 9100-9199')
    .option('--name-prefix <prefix>', 'VM name prefix the lane may create (preset)', 'z2h')
    .option('--pattern <regex>', 'custom anchored command regex (repeatable; instead of --preset)', (v, a) => (a || []).concat([v]))
    .option('--days <n>', 'expiry in days (max 30)', '14')
    .action(async (options) => {
      auth.requireAuth();
      const body = { tool: 'ssh_exec', host: options.host, reason: options.reason, expires_in_days: Number(options.days) };
      if (options.vmidRange) {
        const m = /^(\d+)-(\d+)$/.exec(options.vmidRange);
        if (!m) { console.error('--vmid-range must look like 9100-9199'); process.exitCode = 1; return; }
        body.vmid_min = Number(m[1]); body.vmid_max = Number(m[2]);
      }
      if (options.preset) {
        body.preset = options.preset; body.template_vmid = Number(options.template); body.name_prefix = options.namePrefix;
      } else {
        body.patterns = options.pattern || [];
      }
      const ep = resolveEndpoint('v1.approvals.grants.create');
      // VULCAN: a standing grant pre-authorises ssh_exec for days, so the server asks for a step-up PIN (scope override).
      const data = await withStepUp(
        (headers) => client.post(ep.path, { service: ep.service, headers, body }),
        { client, orgId: auth.getOrgId?.(program.opts().org) || null, scope: 'override', io: ctx.stepUpIO, what: 'Creating a standing grant' },
      );
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      const g = data.grant || {};
      announce('approvals', `grant created ${g.tool || 'ssh_exec'}@${g.host || options.host}`, { result: g.grant_id });
      console.log(`Created ${g.grant_id}: ${g.tool}@${g.host}${g.vmid_min != null ? ` vmids ${g.vmid_min}-${g.vmid_max}` : ''}, expires ${g.expires_at}`);
      console.log(`Revoke any time: quox approvals grants revoke ${g.grant_id}`);
    });

  grants
    .command('revoke <grantId>')
    .description('Revoke a standing grant now (human org admin only)')
    .action(async (grantId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.approvals.grants.revoke', { id: grantId });
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); return; }
      announce('approvals', `grant revoked ${grantId}`);
      console.log(`Revoked ${data.grant?.grant_id || grantId} at ${data.grant?.revoked_at || 'now'}.`);
    });

  // ---- list | approve | deny: the verb people expect, over the SAME server path as `quox inbox respond`.
  const OPEN_QUERY = { status: 'open', kind: 'approval', limit: 200 };
  const listOpen = async (orgId, status, cl = client) => {
    const ep = resolveEndpoint('inbox.list', { orgId });
    const data = await cl.get(ep.path, { service: ep.service, query: { ...OPEN_QUERY, ...(status ? { status } : {}) } });
    const items = (data && (data.items || data)) || [];
    return Array.isArray(items) ? items : [];
  };
  const shortId = (id) => String(id).slice(-6);

  async function pickApproval(orgId, given, cl = client) {
    const want = String(given).trim().toUpperCase();
    const items = await listOpen(orgId, undefined, cl);
    const hits = items.filter((it) => {
      const id = String(it.id).toUpperCase();
      return id === want || id.endsWith(want) || String(it.aee_correlation_id || '').toUpperCase() === want;
    });
    const exact = hits.filter((it) => String(it.id).toUpperCase() === want);
    if (exact.length === 1) return exact[0];
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      throw new QuoxUserError(`"${given}" is ambiguous: it matches ${hits.length} open approvals (${hits.map((h) => shortId(h.id)).join(', ')}).`, {
        next: 'use more of the id, or the full id from `quox approvals list`.', exitCode: 2, code: 'ambiguous_id',
      });
    }
    throw new QuoxUserError(`No open approval matches "${given}" in this org.`, {
      next: '`quox approvals list` shows what is waiting; `quox inbox get <id>` finds an answered one.', exitCode: 5, code: 'not_found',
    });
  }

  function summaryLine(it) {
    const d = describeInboxItem(it);
    const what = [d.tool, d.target && d.target !== d.tool ? d.target : null].filter(Boolean).join(' on ') || d.title || it.title || it.id;
    const who = d.by || approvalSourceLabel(it);
    return `[${shortId(it.id)}] ${what}  (asked by ${who})`;
  }

  async function decide(verb, given, options) {
    auth.requireAuth();
    const orgId = resolveOrgId(auth, program);
    const client = await clientFor(orgId); // another org only when --org names one
    const it = await pickApproval(orgId, given, client);
    const approve = verb === 'approve';
    console.log(`${approve ? 'Approve' : 'Deny'}: ${summaryLine(it)}`);
    if (approve) {
      if (needsPin(it)) {
        throw new QuoxUserError('High risk: a yes needs your step-up PIN, which a plain command cannot take.', {
          next: 'answer it in `quox` with /approvals, or deny it here with `quox approvals deny`.', exitCode: 4, code: 'step_up_required',
        });
      }
      if (isDestructive(it)) {
        const { name } = destructiveObject(it);
        if (!process.stdin.isTTY) {
          throw new QuoxUserError(`This deletes "${name}": its name must be typed at a terminal. --yes does not cover it.`, {
            next: 'run this command in an interactive terminal.', exitCode: 2, code: 'no_terminal',
          });
        }
        const typed = await askTyped(`This is destructive. Type "${name}" to approve`);
        if (String(typed ?? '').trim() !== name) {
          throw new QuoxUserError(`What you typed did not match "${name}". Nothing was approved.`, { exitCode: 1, code: 'confirm_mismatch' });
        }
      } else if (!options.yes) {
        const ok = await confirmInteractive('Approve this?', { flag: '--yes', purpose: 'approve' });
        if (!ok) { console.log('Not approved. The request stays open.'); return; }
      }
    }
    const ep = resolveEndpoint('inbox.respond', { orgId, itemId: it.id });
    try {
      const body = { action: approve ? 'approve' : 'reject', ...(options.note ? { comment: options.note } : {}) };
      // DS-010 / #1335: only an approve can hit a step-up sink; ask for the PIN (hidden, TTY only) and retry once.
      if (approve) await withStepUp((headers) => client.post(ep.path, { service: ep.service, headers, body }), { client, orgId, io: ctx.stepUpIO, what: 'This approval' });
      else await client.post(ep.path, { service: ep.service, body });
    } catch (err) {
      announceFailure('approvals', `${approve ? 'approve' : 'deny'} ${shortId(it.id)}`, err);
      if (err && (err.status === 403 || err.status === 401) && !(err instanceof QuoxUserError)) {
        const msg = err.body?.message || err.body?.error || err.message;
        const denied = new QuoxUserError(String(msg), { exitCode: 4, code: err.body?.error || 'forbidden', status: err.status, body: err.body });
        Object.defineProperty(denied, 'quoxAnnounced', { value: true });
        throw denied;
      }
      throw err;
    }
    announce('approvals', `${approve ? 'approved' : 'denied'} ${shortId(it.id)}`, { result: summaryLine(it).replace(/^\[\w+\]\s*/, '').replace(/\s+\(asked by .*$/, '') });
    printSuccess(`${approve ? 'Approved' : 'Denied'} ${shortId(it.id)}.`);
  }

  approvals
    .command('list')
    .description('List approvals waiting for a human (same call as `quox inbox list`, approvals only)')
    .option('--status <status>', 'open (default), all, or a status list')
    .option('--limit <n>', 'max results', '50')
    .action(async (options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const cl = await clientFor(orgId);
      const ep = resolveEndpoint('inbox.list', { orgId });
      const data = await cl.get(ep.path, { service: ep.service, query: { ...OPEN_QUERY, limit: options.limit, ...(options.status ? { status: options.status } : {}) } });
      const items = ((data && (data.items || data)) || []).map((it) => ({ ...it, short: shortId(it.id), what: summaryLine(it).replace(/^\[\w+\]\s*/, '') }));
      // QUOXON-OUTPUT (owner 2026-11-20): a person at a terminal gets the short id (approve/deny take it), the whole
      // what fitted at a word, and a relative age; no Full id column. Piped output, -o table and --json keep the full ids.
      const human = wantsHumanView(program);
      const hrows = human ? items.map((it) => ({ ...it, age: ageText(it.created_at) || it.created_at || '' })) : [];
      const ww = Math.max(24, (process.stdout.columns || 120) - 8 - 2 - Math.max(6, ...hrows.map((r) => String(r.status ?? '').length)) - 2 - Math.max(3, ...hrows.map((r) => String(r.age ?? '').length)) - 4);
      formatOutput(human ? {
        columns: ['short', 'what', 'status', 'age'],
        headers: ['ID', 'What', 'Status', 'Age'],
        rows: hrows.map((r) => ({ ...r, what: clipWords(r.what, ww) })),
      } : {
        columns: ['short', 'what', 'status', 'created_at', 'id'],
        headers: ['ID', 'What', 'Status', 'Created', 'Full id'],
        rows: items,
      }, { format: program.opts().output, emptyMessage: 'No approvals are waiting.', full: human });
      // Waiting in the user's OTHER orgs: a count and the exact command, table output only (json stays pure data).
      if (program.opts().output === 'table' || !program.opts().output) {
        // PRAXIS: QuoxFlow workflow approvals never reach this inbox list; say where they are.
        if (items.length === 0) console.log('Workflow approvals are listed separately: quox approvals workflows');
        for (const l of crossOrgLines(await otherOrgsWaiting({ client: baseClient, currentOrgId: orgId }))) console.log(l);
      }
    });

  // PRAXIS (proven 2026-11-23, ev_mwtmtkl2_b830c5): chat's list_approvals reads QuoxFlow's workflow approvals,
  // which `approvals list` (the inbox) never shows. This leaf reads the same QuoxFlow route so a person can check
  // chat's answer. Read only: it never decides anything.
  const WORKFLOW_APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'expired', 'cancelled'];
  // #6294: QuoxFlow also stores held native tool calls (approvalGate.js) under this workflowId; they are inbox
  // cards in `approvals list`, so they are hidden here by default, counted, and shown again with --include-tools.
  const NATIVE_TOOL_WORKFLOW_ID = 'native-tool-execution';
  approvals
    .command('workflows')
    .description('List workflow approvals waiting in QuoxFlow (separate from the approval cards `quox approvals list` shows); held tool calls are hidden unless --include-tools; read only')
    .option('--status <status>', `pending (default), ${WORKFLOW_APPROVAL_STATUSES.slice(1).join(', ')}`, 'pending')
    .option('--workflow <id>', 'only approvals for this workflow id')
    .option('--limit <n>', 'max results', '50')
    .option('--include-tools', 'also show held native tool calls (normally listed as cards by `quox approvals list`)')
    .action(async (options) => {
      auth.requireAuth();
      const status = String(options.status || 'pending').toLowerCase();
      if (!WORKFLOW_APPROVAL_STATUSES.includes(status)) {
        throw new QuoxUserError(`Unknown status "${options.status}": use ${WORKFLOW_APPROVAL_STATUSES.join(', ')}.`, { code: 'bad_args' });
      }
      const ep = resolveEndpoint('workflows.approvalsList');
      const query = { status, limit: options.limit, ...(options.workflow ? { workflowId: options.workflow } : {}) };
      const data = await client.get(ep.path, { service: ep.service, query });
      const all = Array.isArray(data) ? data : (data && Array.isArray(data.data) ? data.data : []);
      const body = options.includeTools ? all : all.filter((a) => !(a && a.workflowId === NATIVE_TOOL_WORKFLOW_ID));
      const hidden = all.length - body.length;
      const hiddenNote = hidden > 0
        ? `${hidden} held tool call${hidden === 1 ? '' : 's'} not shown; see quox approvals list, or add --include-tools`
        : null;
      const rows = body.map((a) => ({
        id: a.id,
        status: a.status,
        title: (a.metadata && a.metadata.what && a.metadata.what.summary) || a.workflowName || a.nodeId || null,
        workflow: a.workflowName || a.workflowId || null,
        approvers: a.approvers || [],
        created_at: a.createdAt || null,
        expires_at: a.expiresAt || null,
        resolution: a.resolution || null,
      }));
      if (program.opts().output === 'json') {
        console.log(JSON.stringify({ total: rows.length, hidden_tool_approvals: hidden, approvals: rows }, null, 2));
        return;
      }
      const human = wantsHumanView(program);
      const untilText = (iso) => {
        const t = Date.parse(String(iso ?? ''));
        if (!Number.isFinite(t)) return '';
        const m = Math.round((t - Date.now()) / 60000);
        if (m <= 0) return ageText(iso) ? `expired ${ageText(iso)}` : '';
        return m < 60 ? `in ${m}m` : m < 2880 ? `in ${Math.round(m / 60)}h` : `in ${Math.round(m / 1440)}d`;
      };
      formatOutput({
        columns: ['id', 'title', 'workflow', 'expires', 'approvers'],
        headers: ['ID', 'What', 'Workflow', 'Expires', 'Approvers'],
        rows: rows.map((r) => ({
          ...r,
          title: r.title ?? '',
          workflow: r.workflow ?? '',
          expires: human ? (untilText(r.expires_at) || r.expires_at || '') : (r.expires_at || ''),
          approvers: Array.isArray(r.approvers) ? r.approvers.join(', ') : String(r.approvers ?? ''),
        })),
      }, { format: program.opts().output, emptyMessage: status === 'pending' ? 'No workflow approvals are waiting.' : `No ${status} workflow approvals.`, full: human });
      if (hiddenNote) console.log(hiddenNote);
    });

  // AQ-9H LADON Phase 5 (plan v6.2 3.7): several ids loop the SAME single-card decide call above, one card at a
  // time. There is no batch endpoint. Each card is re-read just before its decision; an expired, already-decided or
  // unknown card is skipped and said; a card that needs the step-up PIN or a typed name is never swept into the loop.
  const ACTIVE = new Set(['open', 'in_progress', 'waiting']);
  const isExpired = (it, now = Date.now()) => {
    const t = Date.parse(it?.due_at ?? it?.payload?.expires_at);
    return Number.isFinite(t) && t <= now;
  };
  /** A card that may join the loop, or the plain reason it may not. Reads the card fresh every call. */
  async function readForLoop(orgId, given, cl) {
    let it;
    try {
      it = await pickApproval(orgId, given, cl);
    } catch (err) {
      if (!(err instanceof QuoxUserError)) throw err;
      if (err.code === 'not_found' && String(given).trim().length >= 20) {
        try {
          const ep = resolveEndpoint('inbox.get', { orgId, itemId: String(given).trim() });
          const data = await cl.get(ep.path, { service: ep.service });
          const item = data && (data.item || (data.id ? data : null));
          if (item && item.status && !ACTIVE.has(item.status)) return { skip: `already decided (${item.status})` };
        } catch { /* an unreadable card is reported as not found below */ }
      }
      return { skip: err.code === 'ambiguous_id' ? `ambiguous: ${err.message}` : 'not found among your open approvals (already decided, or not in this org)' };
    }
    if (isExpired(it)) return { it, skip: 'expired, ask again' };
    if (needsPin(it)) return { it, skip: 'high risk: needs your step-up PIN, approve it on its own in `quox` with /approvals' };
    if (isDestructive(it)) return { it, skip: `deletes "${destructiveObject(it).name}": approve it on its own so its name is typed` };
    return { it };
  }

  /** The brief's batch rules for this person, read once per batch. Throws (nothing approved) when unreadable. */
  async function readBatchRules(cl) {
    let view;
    try {
      const ep = resolveEndpoint('ladon.approvals');
      view = await cl.get(ep.path, { service: ep.service });
    } catch (err) {
      throw new QuoxUserError('Could not read which approvals may be approved together, so none were approved.', {
        next: 'try again shortly, or approve each one on its own with `quox approvals approve <id>`.', exitCode: 1, code: 'batch_rules_unreadable',
      });
    }
    if (!view || !Array.isArray(view.approvals)) {
      throw new QuoxUserError('The batch check gave no answer, so no approvals were approved.', {
        next: 'approve each one on its own with `quox approvals approve <id>`.', exitCode: 1, code: 'batch_rules_unreadable',
      });
    }
    const m = view.batch && Number.parseInt(String(view.batch.max_items), 10);
    return { max: Number.isInteger(m) && m > 0 ? m : 20, byId: new Map(view.approvals.map((a) => [String(a.id), a])) };
  }

  async function approveMany(givens, options) {
    auth.requireAuth();
    const orgId = resolveOrgId(auth, program);
    const cl = await clientFor(orgId);
    const ids = [];
    for (const g of givens) { const k = String(g).trim().toUpperCase(); if (!ids.some((x) => x.k === k)) ids.push({ k, given: g }); }
    // VULCAN P5 review: a batch follows the SAME rules the brief offers. The collector's view (GET
    // /api/v1/ladon/approvals, lib/ladon/approvalBatch.js batchView, LADON_BATCH_MAX_ITEMS and
    // LADON_BATCH_RISK_CEILING) says which cards may be approved together; nothing is re-decided here.
    // Unreadable view = nothing approved (fail closed).
    const rules = await readBatchRules(cl);
    if (ids.length > rules.max) {
      const e = new QuoxUserError(`${ids.length} ids is over the batch limit of ${rules.max}. Nothing was approved.`, {
        next: `approve at most ${rules.max} together; \`quox ladon approvals --batchable\` lists the ones that may go together.`, exitCode: 1, code: 'batch_too_large',
      });
      throw e;
    }
    const batchSkip = (it) => {
      const row = rules.byId.get(String(it.id));
      if (!row) return 'not among the approvals that may be approved together (the batch check does not know it): approve it on its own';
      if (row.batchable !== true) return row.why_not_batchable || 'it may not be approved together: approve it on its own';
      return null;
    };
    const first = [];
    for (const { given } of ids) {
      const r = { given, ...(await readForLoop(orgId, given, cl)) };
      if (!r.skip && r.it) { const why = batchSkip(r.it); if (why) r.skip = why; }
      first.push(r);
    }
    const ready = first.filter((r) => !r.skip);
    for (const r of ready) console.log(`Approve: ${summaryLine(r.it)}`);
    if (ready.length && !options.yes) {
      const ok = await confirmInteractive(`Approve these ${ready.length}?`, { flag: '--yes', purpose: 'approve' });
      if (!ok) { console.log('Not approved. The requests stay open.'); return; }
    }
    let approved = 0;
    for (const r of first) {
      const label = r.it ? shortId(r.it.id) : r.given;
      if (r.skip) { console.log(`${label}  skipped: ${r.skip}`); continue; }
      // Re-read right before deciding: a card answered, expired or raised to high risk since the list is skipped.
      const now = await readForLoop(orgId, r.given, cl);
      if (now.skip) { console.log(`${label}  skipped: ${now.skip}`); continue; }
      { const why = batchSkip(now.it); if (why) { console.log(`${label}  skipped: ${why}`); continue; } }
      if (now.it.id !== r.it.id) { console.log(`${label}  skipped: the id now matches a different card`); continue; }
      const ep = resolveEndpoint('inbox.respond', { orgId, itemId: now.it.id });
      const body = { action: 'approve', ...(options.note ? { comment: options.note } : {}) };
      try {
        // VULCAN P5 review: a batch never asks for the step-up PIN inside the loop. A card the server says needs
        // it is not approved here; the person approves it on its own, where the PIN is asked for that one card.
        // Same call as a single card's first attempt (withStepUp runs it with empty headers), field for field.
        await cl.post(ep.path, { service: ep.service, headers: {}, body });
      } catch (err) {
        if (isStepUpRequired(err)) {
          console.log(`${label}  skipped: it needs your step-up PIN, so approve it on its own: quox approvals approve ${label}`);
          continue;
        }
        const msg = (err && (err.body?.message || err.body?.error || err.message)) || String(err);
        console.log(`${label}  skipped: ${msg}`);
        continue;
      }
      approved += 1;
      console.log(`${label}  approved`);
    }
    const failed = first.length - approved;
    announce('approvals', `approved ${approved} of ${first.length}`, { result: failed ? `${failed} not approved` : 'all approved', status: failed ? 'warn' : 'ok' });
    if (failed) {
      const e = new QuoxUserError(`${failed} of ${first.length} not approved (each is listed above with why).`, {
        next: '`quox approvals list` shows what is still waiting.', exitCode: 1, code: 'not_all_approved',
      });
      Object.defineProperty(e, 'quoxAnnounced', { value: true });
      throw e;
    }
  }

  approvals
    .command('approve <ids...>')
    .description('Approve waiting requests by id (full id or the short tail on its card). One id is decided on its own; a high-risk yes needs a PIN, so use `quox`. Several ids are a batch: only cards the office brief marks batchable (low risk, not stale, at most LADON_BATCH_MAX_ITEMS) are decided, the rest are listed with the reason, and no PIN is asked mid-batch.')
    .option('--note <text>', 'a note recorded with the decision')
    .option('-y, --yes', 'skip the y/N question (not a destructive delete, which needs its name typed)')
    .addHelpText('after', '\nExamples:\n  quox approvals list\n  quox approvals approve D05HQY\n  quox approvals approve D05HQY --yes --note "checked the host"\n  quox approvals approve D05HQY FJ340S -y\n')
    .action(announceOnFail('approvals', (ids) => `approve ${[].concat(ids).join(' ')}`, (ids, options) => {
      const list = [].concat(ids);
      return list.length === 1 ? decide('approve', list[0], options) : approveMany(list, options);
    }));

  approvals
    .command('deny <id>')
    .description('Deny one waiting request by id (full id or the short tail on its card)')
    .option('--note <text>', 'why, recorded with the decision')
    .addHelpText('after', '\nExamples:\n  quox approvals deny FJ340S --note "wrong host"\n')
    .action(announceOnFail('approvals', (id) => `deny ${id}`, (id, options) => decide('deny', id, options)));

  approvals
    .command('withdraw <id>')
    .description('Take back an approval request YOU raised (full id). It is marked withdrawn, never denied; the held call cannot run; only the identity that raised it may do this')
    .option('--note <text>', 'why, recorded with the withdrawal')
    .addHelpText('after', '\nExamples:\n  quox approvals withdraw 01KXYZ... --note "raised by mistake"\n')
    .action(announceOnFail('approvals', (id) => `withdraw ${id}`, async (given, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      // The full item id or approval id goes straight to the server, which checks you are the requester. A short tail is
      // looked up among the open approvals you can see; one you cannot see is not yours to withdraw by tail.
      let id = String(given).trim();
      if (id.length < 20) { const it = await pickApproval(orgId, id); id = it.id; }
      const ep = resolveEndpoint('inbox.withdraw', { orgId, itemId: id });
      try {
        await client.post(ep.path, { service: ep.service, body: { ...(options.note ? { reason: options.note } : {}) } });
      } catch (err) {
        if (err && (err.status === 403 || err.status === 404 || err.status === 400) && !(err instanceof QuoxUserError)) {
          const msg = err.body?.message || err.body?.error || err.message;
          throw new QuoxUserError(String(msg), { exitCode: err.status === 403 ? 4 : 5, code: err.body?.error || 'withdraw_refused', status: err.status, body: err.body });
        }
        throw err;
      }
      announce('approvals', `withdrew ${shortId(id)}`, { result: 'withdrawn, nothing ran' });
      printSuccess(`Withdrew ${shortId(id)}. It is marked withdrawn and cannot run.`);
    }));
}
