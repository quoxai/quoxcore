'use strict';

/**
 * inboxqTools.js — INBOXQ_AGENT_DESIGN.md §A: the agent tool surface InboxQ's
 * chat sidebar (and any agent that delegates to it) reasons and acts over
 * natural language with ("move all wordfence to that folder", "junk this
 * sender and block him"). Every handler builds the SAME
 * { orgId, userId, body, params, query } ctx shape the pure inboxq/api.js
 * handlers already take, and calls those exported `_handlers` (or
 * store functions directly for reads) IN-PROCESS — same collector process,
 * same org resolution, same audit envelope shapes as the REST surface. Org is
 * ALWAYS ctx.orgId (server-resolved by the chat dispatcher before any tool
 * runs); no tool here accepts an org argument.
 *
 * Read tools are free (no approval, no mail effect). EVERY mutating tool
 * terminates in the existing inboxq_proposals + requireHuman resolve path
 * (api.js hCreateProposal / hResolveProposal) — never in an execution route.
 * There is no tool that moves, blocks, sends, replies, deletes, or marks mail
 * read; a proposal is the only mutation shape this module can produce.
 *
 * Batch = ONE approval (design §A): inbox_propose_move/inbox_propose_rezone
 * accept EITHER explicit messageIds (from a prior inbox_search) or a
 * matchSpec (the object inbox_search echoes back). Given a matchSpec, the
 * server RE-RUNS that search right now (freezeMessageIds below) and freezes
 * the result — capped at MAX_BATCH_IDS — into the ONE proposal payload. The
 * approved authority is that frozen set; mail arriving after the call is not
 * covered, and the tool result says so when the match was capped.
 *
 * AEE audit: this module has no direct handle on the collector's
 * storeAuditEnvelope closure (a server.js-local function), so it takes the
 * SAME injected-callback shape actionToolHandlers.js/brainCitationTrace.js
 * already use for exactly this reason — setInboxqToolsAuditFn(fn), wired once
 * at server.js boot right next to registerInboxqRoutes's own `audit` dep — so
 * a tool-raised proposal emits the identical quox.inbox.* envelope shape a
 * UI-raised one does. Defaults to a no-op so the module works unwired in
 * tests.
 */

const store = require('./inboxq/store.js');
const { _handlers } = require('./inboxq/api.js');
const { ZONES } = require('./inboxq/classify.js');

// INBOXQ_AGENT_DESIGN.md §E.6 batch bound: a proposal's approved authority is
// its frozen id set, capped here so "move all X" can never silently balloon
// into an unbounded mail effect behind one click.
const MAX_BATCH_IDS = 200;
const MAX_SEARCH_LIMIT = 200;
// Triage needs the gist, not the whole payload in model context (design §A
// inbox_get row) — the InboxQ panel itself is the place to read a full email.
const BODY_TRUNCATE_CHARS = 4096;

let _storeAuditEnvelope = () => {};
/** Wire in the server's storeAuditEnvelope function. Call once at startup. */
function setInboxqToolsAuditFn(fn) {
  if (typeof fn === 'function') _storeAuditEnvelope = fn;
}

function auditDep(ctx) {
  return (e) => _storeAuditEnvelope({ from: `agent.${ctx.agentId || 'inboxq'}`, to: 'audit.system', ...e });
}

/**
 * Deps for the DIRECT-EXECUTE tools (inbox_move/inbox_rezone/inbox_block/
 * inbox_create_folder). They call the SAME instant human-authoritative handlers
 * the dashboard buttons call, so they need the IMAP/credential deps those
 * handlers take; in production the handlers default to the real imap.js +
 * credential resolver, so this only carries the audit sink. ctx.inboxDeps lets
 * a test inject mock moveMessages/createImapFolder/resolveCredential; it is
 * never set on a real request.
 */
function execDeps(ctx) {
  return { audit: auditDep(ctx), ...(ctx && ctx.inboxDeps ? ctx.inboxDeps : {}) };
}

/**
 * QUOXON owner decision (5), 2026-11-05: mailbox-changing inbox actions asked for in chat go through a
 * PROPOSAL. The direct-execute tools exist only for the human talking to InboxQ in its own sidebar (owner
 * 2026-10-02); a DELEGATED hop (quox, or any other agent, handing the ask to InboxQ) must propose, so
 * delegation is never a back door around quox's propose-only grant. Same signal approvalGate's
 * directRequestAuthorizes uses: depth on the API dispatchers' ctx; on the CLI path (no depth) the agent
 * the human is actually talking to (a human turn with no agent recorded talked to quox), or an aliased
 * specialist entry. Server-side ctx and the registry only; nothing in tool input can claim either.
 */
function isDelegatedHop(ctx = {}) {
  if (Number(ctx._delegationDepth) > 0) return true;
  // REGRESSIONS 2026-12-08 (journey-approve-from-brief ev_mxe4ijf2_3debf7): the CLI tool route (POST
  // /api/v1/tools/execute) sets the server-minted delegation invocation but never _delegationDepth, and its
  // registry lookup can miss, so a delegated inbox_move ran directly. An invocation is minted only for a
  // delegated hop (delegate_to_agent), never for the human's own sidebar turn, so its presence alone is a hop.
  if (ctx.delegationInvocation && typeof ctx.delegationInvocation === 'object') return true;
  const conv = ctx.conversationId || ctx.session_id;
  if (!conv || !ctx.orgId) return false;
  const driver = require('./directRequestRegistry.js').driverFor(conv, ctx.orgId);
  if (!driver) return false;
  if (driver.delegatedTo) return true;
  const agent = String(ctx.agentId || '').trim().toLowerCase();
  return !agent || agent !== String(driver.agentId || 'quox').toLowerCase();
}

/** A delegated hop's direct-execute call becomes the matching proposal (same input, same freeze rules). */
async function proposeInsteadForDelegate(proposeTool, input, ctx) {
  const res = await INBOXQ_TOOLS[proposeTool].execute(input, ctx);
  if (!res || res.success === false) return res;
  return {
    ...res,
    delegated: true,
    note: 'This ask reached InboxQ through another agent, so it was filed as a proposal (owner rule: mail changes asked for in chat go through a proposal). Nothing has changed until a human approves it.',
  };
}

/** Build the exact ctx shape inboxq/api.js's pure handlers take. Refuses
 * without an org — a tool that cannot resolve an org must never fall back to
 * a default (multi-tenant, fail closed). */
function baseCtx(ctx, { body = {}, params = {}, query = {} } = {}) {
  if (!ctx || !ctx.orgId) {
    throw new Error('org_context_required: InboxQ tools need an authenticated org context.');
  }
  // AQ-1C: the trusted delegation invocation travels with the ctx so the handlers' ownership
  // gate can name the person on a delegated hop; tool input never can.
  return { orgId: ctx.orgId, userId: ctx.userId || null, delegationInvocation: ctx.delegationInvocation || null, agentId: ctx.agentId || null, conversationId: ctx.conversationId || ctx.session_id || null, body, params, query };
}

/** Unwrap a pure handler's { status, json } into a tool result. An error body
 * is not data: any non-2xx status is reported as success:false, never parsed
 * as if it were a healthy answer. */
function toToolResult(res) {
  if (res && res.status >= 200 && res.status < 300) {
    return { success: true, ...res.json };
  }
  return { success: false, error: (res && res.json && res.json.error) || `request failed (${res && res.status})` };
}

/**
 * ContactsQ P3b: agent-visible payloads also carry sender_ref ('contact:<id>') beside the
 * handler's sender_contact, so an agent can call contacts_* tools by id. Additive and
 * fail-soft; messages without a resolved sender are returned untouched.
 * TODO(ContactsQ): full ingest tokenisation (replace raw sender emails in agent payloads with
 * refs) is a breaking change for InboxQ agent prompts and is deliberately NOT done here.
 */
// quox#900: the agent gets a compact row (what a triage answer needs) and a smaller
// default page, so a "what needs me" answer never spills past the model runtime's
// tool-result limit and pushes the model to Bash/jq. The HTTP API is unchanged.
const AGENT_SEARCH_DEFAULT_LIMIT = 20;
const AGENT_SNIPPET_CHARS = 160;
function compactForAgent(m) {
  if (!m) return m;
  const snippet = typeof m.snippet === 'string' && m.snippet.length > AGENT_SNIPPET_CHARS
    ? `${m.snippet.slice(0, AGENT_SNIPPET_CHARS)}…` : m.snippet;
  const out = {
    id: m.id, accountId: m.accountId, fromName: m.fromName, fromAddr: m.fromAddr, subject: m.subject,
    dateTs: m.dateTs, snippet, zone: m.zone, flags: m.flags, seen: m.seen, folder: m.folder,
  };
  if (m.attachmentCount) out.attachmentCount = m.attachmentCount;
  if (m.phishingRisk) out.phishingRisk = m.phishingRisk;
  if (m.sender_contact) out.sender_contact = m.sender_contact;
  if (m.sender_ref) out.sender_ref = m.sender_ref;
  return out;
}

function withSenderRef(m) {
  try {
    if (m && m.sender_contact && m.sender_contact.id) return { ...m, sender_ref: `contact:${m.sender_contact.id}` };
  } catch { /* fail-soft */ }
  return m;
}

/**
 * Resolve a propose call's target message ids per §A "Batch = ONE approval":
 * explicit messageIds win when given (capped at MAX_BATCH_IDS); otherwise a
 * matchSpec is RE-SEARCHED right now (never trusting an earlier read) and the
 * result frozen, also capped. Returns { success:false, error } when neither
 * is usable or the spec matches nothing — a propose call must never create an
 * empty or unbounded proposal.
 */
function freezeMessageIds(input, ctx) {
  const { accountId, messageIds, matchSpec } = input || {};
  if (Array.isArray(messageIds) && messageIds.length > 0) {
    // Dedupe BEFORE capping: a repeated id would otherwise count twice, inflate
    // the "moved N" total, and create duplicate undo-log records for one message.
    const unique = [...new Set(messageIds)];
    const capped = unique.slice(0, MAX_BATCH_IDS);
    return { success: true, messageIds: capped, matchSpec: null, total: unique.length, capped: unique.length > MAX_BATCH_IDS };
  }
  if (matchSpec && typeof matchSpec === 'object') {
    const spec = { ...matchSpec, accountId };
    let result;
    try {
      result = store.searchMessages(ctx.orgId, { ...spec, limit: MAX_BATCH_IDS });
    } catch (e) {
      return { success: false, error: `matchSpec search failed: ${e.message}` };
    }
    if (!result || result.total === 0) {
      return { success: false, error: 'matchSpec matched no messages — nothing to propose' };
    }
    return {
      success: true,
      messageIds: result.messages.map((m) => m.id),
      matchSpec: spec,
      total: result.total,
      capped: result.total > MAX_BATCH_IDS,
    };
  }
  return { success: false, error: 'either messageIds or matchSpec is required' };
}

function proposalSummary(kind, frozen, extra = {}) {
  const n = frozen.messageIds.length;
  const of = frozen.capped ? ` of ${frozen.total}` : '';
  if (kind === 'file') return `FILE ${n}${of} -> ${extra.folder}`;
  if (kind === 'rezone') return `REZONE ${n}${of} -> ${extra.toZone}`;
  return `${kind.toUpperCase()} ${n}${of}`;
}

/**
 * Shape a hCreateProposal result into the tool's honesty-enforced reply
 * (design §C "Honesty rules"): the propose tool's OWN result string contains
 * "PROPOSAL CREATED ... NOT EXECUTED. A human must approve it." so the model
 * is quoting its own tool result when it speaks, not paraphrasing into a
 * claim of completion.
 */
function proposeResult(res, frozen) {
  if (!res || res.status !== 200) {
    return { success: false, error: (res && res.json && res.json.error) || `propose failed (${res && res.status})` };
  }
  const proposal = res.json.proposal;
  let countNote = '';
  if (frozen && typeof frozen.total === 'number') {
    countNote = frozen.capped
      ? ` First ${frozen.messageIds.length} of ${frozen.total} matched — propose the rest after this one applies.`
      : ` ${frozen.total} matched.`;
  }
  // journey-approve-from-brief ev_mwp63c8j_1cf595 (2026-11-20): asked to approve it, chat named only terminal shortcuts,
  // because nothing in the conversation named the governed decide path. The result names it (same record either way).
  const approveWith = `quox mail resolve ${proposal.id} --decision approve`;
  return {
    success: true,
    proposal,
    executed: false,
    proposed: true,
    applied: false,
    approval_id: proposal.id,
    approveWith,
    result: `PROPOSAL CREATED (id ${proposal.id}), NOT EXECUTED (proposed: true, applied: false). Nothing has changed yet; it happens only when a human approves it in Approvals.${countNote} Only the person decides it (an agent never decides it): from their approvals page, or with ${approveWith} (or --decision deny).`,
  };
}

// QLOOP: sync one account before a search, at most once per SYNC_MIN_INTERVAL_MS, bounded by SYNC_TIMEOUT_MS.
const SYNC_MIN_INTERVAL_MS = 30 * 1000;
const SYNC_TIMEOUT_MS = 25 * 1000;
const _lastSync = new Map();
// In-flight syncs per account: a second caller joins the running promise instead of starting another IMAP session.
const _inFlight = new Map();
function interpretSync(res) {
  if (!res || res.status < 200 || res.status >= 300) return { error: `sync failed: ${res?.json?.error || `HTTP ${res?.status}`}` };
  const pipe = res.json?.pipeline || {};
  const err = pipe.syncError || pipe.discoveryError;
  if (err) return { error: `sync failed: ${err}` };
  const folders = Array.isArray(res.json?.summary?.folders) ? res.json.summary.folders : [];
  return { synced: true, folders, newMessages: folders.reduce((n, f) => n + (Number(f.new) || 0), 0) };
}
async function syncAccountBounded(bctx, accountId, { now = Date.now, syncHandler = null, timeoutMs = SYNC_TIMEOUT_MS } = {}) {
  const key = `${bctx.orgId}:${accountId}`;
  const last = _lastSync.get(key);
  if (last && now() - last < SYNC_MIN_INTERVAL_MS) return { skipped: true };
  let run = _inFlight.get(key);
  if (!run) {
    const handler = syncHandler || ((c, d) => _handlers.hSync(c, d));
    // Incremental: new UIDs only, no inline LLM triage; heavy maintenance runs detached after the response.
    run = (async () => {
      try {
        const out = interpretSync(await handler({ ...bctx, body: { accountId } }, { inline: true, incremental: true }));
        if (out.synced) _lastSync.set(key, now());
        return out;
      } catch (e) {
        return { error: `sync failed: ${e?.message || e}` };
      } finally { _inFlight.delete(key); }
    })();
    _inFlight.set(key, run);
  }
  let timer;
  const timedOut = Symbol('timeout');
  const first = await Promise.race([run, new Promise((res) => { timer = setTimeout(() => res(timedOut), timeoutMs); })]);
  clearTimeout(timer);
  // Still running is not a failure: callers search the store and say the newest mail may still be arriving.
  if (first === timedOut) return { ok: true, state: 'still_syncing', note: 'the sync is still running; newest mail may still be arriving' };
  return first;
}

const INBOXQ_TOOLS = {

  // --- read tools: free, no approval, no mail effect ------------------------

  inbox_accounts: {
    name: 'inbox_accounts',
    description: "List the org's connected InboxQ mailboxes. Read-only, free, no approval. An empty list means no mailbox is connected yet — say so plainly. Each row's yourAccess says how it relates to the person asking: 'owner' (theirs), 'reader' (shared with them by its owner) or 'none' (an admin view of ownership only, no mail). Use yourAccess, never guess from ownerUserId. When scope is 'yours_and_shared', the list is NOT the whole org: never say a mailbox does not exist or that these are the only mailboxes in the org; say a mailbox that is not listed is not shared with you.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => toToolResult(await _handlers.hListAccounts(baseCtx(ctx))),
  },

  inbox_zones: {
    name: 'inbox_zones',
    description: 'Count of stored messages per triage zone (focus/fyi/auto/screened) for one account, or the whole org if accountId is omitted. Read-only, free.',
    input_schema: {
      type: 'object',
      properties: { accountId: { type: 'string', description: 'Optional: scope to one connected mailbox.' } },
      required: [],
    },
    execute: async (input, ctx) => {
      const { accountId } = input || {};
      return toToolResult(await _handlers.hZones(baseCtx(ctx, { query: { accountId: accountId || null } })));
    },
  },

  // AQ-9E (SEER proof fail mail-sync-status): the chat twin of `quox mail sync-status`.
  inbox_sync_status: {
    name: 'inbox_sync_status',
    description: "Sync health and stored-message count for one connected mailbox, the same read as `quox mail sync-status <accountId>`. Read-only, free, no approval, no IMAP call. `stored` is ALL stored messages across every synced folder (Sent included), unlike inbox_zones which counts triaged incoming mail only: quote `stored` (and perFolder for the breakdown) when asked how many messages are stored in total or whether the mailbox is up to date, never a sum of zone counts. `syncing` says a run is in flight, `folders` says how many folders have finished backfilling; report lastError and folderErrors plainly as sync problems, never as an empty mailbox. Omit accountId when the person can read exactly one mailbox.",
    input_schema: {
      type: 'object',
      properties: { accountId: { type: 'string', description: 'The connected mailbox id. Optional when you can read exactly one mailbox.' } },
      required: [],
    },
    execute: async (input, ctx) => {
      let { accountId } = input || {};
      let resolved = false;
      if (!accountId) {
        const bctx = baseCtx(ctx);
        // AQ-1C: only mailboxes this person owns or reads, never the whole org.
        const readable = new Set(readableAccountIdsFor(ctx));
        const accounts = store.listAccounts(bctx.orgId).filter((a) => readable.has(a.id));
        if (accounts.length === 0) return { success: false, error: 'no mailbox you can read is connected' };
        if (accounts.length > 1) {
          return {
            success: false,
            error: 'more than one mailbox you can read is connected; pass accountId to pick one',
            accounts: accounts.map((a) => ({ accountId: a.id, emailAddress: a.emailAddress || null })),
          };
        }
        accountId = accounts[0].id;
        resolved = true;
      }
      const out = toToolResult(await _handlers.hSyncStatus(baseCtx(ctx, { query: { accountId } })));
      return out.success ? { ...out, accountId, ...(resolved ? { resolvedSoleMailbox: true } : {}) } : out;
    },
  },

  // AQ-9E-12 chat rung: the chat twin of `quox mail waiting` (GET /inboxq/waiting).
  inbox_waiting: {
    name: 'inbox_waiting',
    description: "Mail the person SENT more than `days` days ago (default 3) that has had no reply since, the same read as `quox mail waiting`. Read-only, free, no approval, no IMAP call. Omit accountId to span every mailbox the person can read. For each row quote the recipient (toAddrs), the subject and how many days it has waited (daysWaiting), and the total. An empty list means nothing they sent is waiting on a reply: say so plainly. A row here means no reply was found in the stored mail; never claim a reply that is not shown, and never say someone replied unless a tool result shows it.",
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: 'Optional: scope to one connected mailbox. Omitted, every mailbox the person can read.' },
        days: { type: 'number', description: 'Only mail sent at least this many days ago (default 3).' },
        limit: { type: 'number', description: 'Most rows to return (default 50).' },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const { accountId, days, limit } = input || {};
      const query = { accountId: accountId || null };
      if (days != null && days !== '') query.days = days;
      if (limit != null && limit !== '') query.limit = limit;
      return toToolResult(await _handlers.hWaitingOnReply(baseCtx(ctx, { query })));
    },
  },

  inbox_folders: {
    name: 'inbox_folders',
    description: "List an account's durable custom filing folders (the destinations inbox_propose_move can file into). Read-only, free. This is NOT the mailbox's folder list: for what folders a mailbox has and how many messages each holds, use inbox_folder_tree.",
    input_schema: {
      type: 'object',
      properties: { accountId: { type: 'string', description: 'The connected mailbox id.' } },
      required: ['accountId'],
    },
    execute: async (input, ctx) => {
      const { accountId } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      return toToolResult(await _handlers.hListFolders(baseCtx(ctx, { query: { accountId } })));
    },
  },

  inbox_folder_tree: {
    name: 'inbox_folder_tree',
    description: "List the folders on one connected mailbox (its real IMAP folders, or Gmail labels) with the stored message count in each, the same read as `quox mail folders --account <id>`. Read-only, free, no approval. Use it whenever someone asks what folders a mailbox has or how many messages are in each folder; quote each folder's path and `stored` count. `live:false` means the mail server could not be reached and the list is what Quox already knows: say so plainly. The paths are what inbox_move / inbox_propose_move take. Omit accountId when the person can read exactly one mailbox.",
    input_schema: {
      type: 'object',
      properties: { accountId: { type: 'string', description: 'The connected mailbox id. Optional when you can read exactly one mailbox.' } },
      required: [],
    },
    execute: async (input, ctx) => {
      let { accountId } = input || {};
      let resolved = false;
      if (!accountId) {
        const bctx = baseCtx(ctx);
        // AQ-1C: only mailboxes this person owns or reads, never the whole org.
        const readable = new Set(readableAccountIdsFor(ctx));
        const accounts = store.listAccounts(bctx.orgId).filter((a) => readable.has(a.id));
        if (accounts.length === 0) return { success: false, error: 'no mailbox you can read is connected' };
        if (accounts.length > 1) {
          return {
            success: false,
            error: 'more than one mailbox you can read is connected; pass accountId to pick one',
            accounts: accounts.map((a) => ({ accountId: a.id, emailAddress: a.emailAddress || null })),
          };
        }
        accountId = accounts[0].id;
        resolved = true;
      }
      const out = toToolResult(await _handlers.hFolderTree(baseCtx(ctx, { query: { accountId } }), execDeps(ctx)));
      return out.success ? { ...out, accountId, ...(resolved ? { resolvedSoleMailbox: true } : {}) } : out;
    },
  },

  inbox_search: {
    name: 'inbox_search',
    description: "Search one account's stored mail by sender, sender domain, subject, free text, zone, folder or flag. Read-only, free — and the ONLY way to know what \"move all X\" or \"junk everything from Y\" actually matches BEFORE proposing anything. Always call this first and quote its exact `total` back to the human, never guess. For \"what needs me\" / \"what needs action\" asks about mail, pass flag:\"needs_action\" (and zone if asked) so the page is the real to-do list; never filter results with shell tools. For \"what did I send to <contact> this week\" pass folder:\"sent\" (the logical role resolves to the real Sent mailbox) with from/text set to the contact and withinDays:7 for the window — do NOT read the inbox for sent mail. folder also accepts \"archive\", \"inbox\", or a literal stored folder path. Rows are compact (default 20, raise limit if needed; total is never capped); use inbox_get for one message's body. Returns { total, messages, matchSpec }: hand matchSpec UNCHANGED to inbox_propose_move / inbox_propose_rezone so the server re-runs the identical search at propose time and freezes the same set.",
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: 'The connected mailbox id.' },
        from: { type: 'string', description: 'Substring match on the sender address.' },
        fromDomain: { type: 'string', description: 'Exact sender domain, e.g. "wordfence.com".' },
        subject: { type: 'string', description: 'Substring match on the subject.' },
        text: { type: 'string', description: 'Substring match across subject, snippet, sender address and sender name.' },
        zone: { type: 'string', enum: ZONES, description: 'Filter to one triage zone.' },
        folder: { type: 'string', description: 'Filter to one folder. A logical role ("sent", "archive", "inbox") resolves to the account\'s real special-use mailbox; anything else is matched as a literal stored folder path. Use folder:"sent" for "what did I send" asks.' },
        flag: { type: 'string', description: 'Filter to messages carrying this flag (e.g. needs_action).' },
        withinDays: { type: 'number', description: 'Only return mail dated within the last N days (e.g. 7 for "this week", 1 for "today"). Scopes the result to a recent window; omit for all time.' },
        sync_first: { type: 'boolean', description: 'Default true: sync the mailbox first so the answer is fresh (skipped if synced in the last 30s). Pass false for a pure stored-data read.' },
        limit: { type: 'number', description: `Max messages to return (default ${AGENT_SEARCH_DEFAULT_LIMIT}, hard cap ${MAX_SEARCH_LIMIT}). total is never capped.` },
      },
      required: ['accountId'],
    },
    execute: async (input, ctx) => {
      const { accountId } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      const query = { ...(input || {}) };
      // AQ-9E-9 Branch 3: withinDays is the agent-friendly "this week" window; convert it to an
      // absolute sinceTs (epoch ms) here so hSearchMessages/searchMessages only ever see a
      // concrete bound and a later propose-freeze re-runs the identical set. A non-positive or
      // non-finite value is ignored (unscoped), never an error.
      if (query.withinDays !== undefined) {
        const days = Number(query.withinDays);
        if (Number.isFinite(days) && days > 0) query.sinceTs = Date.now() - days * 86400000;
        delete query.withinDays;
      }
      // Fresh by default: a chat lookup like "has Jacob emailed me?" must never be answered from a stale store. The helper
      // skips the sync when one ran in the last 30s; pass sync_first:false for a pure stored-data read.
      const syncFirst = query.sync_first !== false;
      delete query.sync_first;
      if (query.limit === undefined || query.limit === null) query.limit = AGENT_SEARCH_DEFAULT_LIMIT;
      // QLOOP mail watch: the loop runner asks for a fresh sync so it never answers from a stale store. A failed sync
      // is reported as sync_error, never swallowed into an empty result.
      const sync = syncFirst ? await syncAccountBounded(baseCtx(ctx), accountId) : null;
      const out = toToolResult(await _handlers.hSearchMessages(baseCtx(ctx, { query }), { audit: auditDep(ctx) }));
      if (sync && sync.error) out.sync_error = sync.error;
      if (sync && sync.state === 'still_syncing') out.sync_note = sync.note;
      if (out.success && Array.isArray(out.messages)) out.messages = out.messages.map(withSenderRef).map(compactForAgent);
      return out;
    },
  },

  inbox_sync: {
    name: 'inbox_sync',
    description: "Sync a connected mailbox NOW (fetch new mail from the provider and triage it), the same path as `quox mail sync <accountId>`. Pass the mailbox address (\"admin@example.com\") or its id; omit to sync every connected mailbox. Free, no approval: it only pulls new mail in. Skipped (and says so) if that mailbox synced in the last 30 seconds. Returns new-message counts per folder; a failed sync is reported as an error, never as \"no new mail\".",
    input_schema: {
      type: 'object',
      properties: { account: { type: 'string', description: 'Mailbox address or id. Omit to sync all connected mailboxes.' } },
      required: [],
    },
    execute: async (input, ctx) => {
      const bctx = baseCtx(ctx);
      // AQ-1C: only mailboxes this person owns or reads, never the whole org.
      const readable = new Set(readableAccountIdsFor(ctx));
      let accounts = store.listAccounts(bctx.orgId).filter((a) => readable.has(a.id));
      const want = String((input && (input.account || input.accountId)) || '').trim().toLowerCase();
      if (want) accounts = accounts.filter(a => String(a.id || '').toLowerCase() === want || String(a.emailAddress || '').toLowerCase() === want);
      if (accounts.length === 0) return { success: false, error: want ? `no connected mailbox you can read matches "${want}"` : 'no mailbox you can read is connected' };
      const results = [];
      for (const a of accounts) {
        const r = await syncAccountBounded(bctx, a.id, { wantSummary: true });
        results.push({ account: a.emailAddress || a.id, accountId: a.id, ...(r.error ? { error: r.error } : r.state === 'still_syncing' ? { state: 'still_syncing', note: r.note } : r.skipped ? { skipped: true, note: 'synced within the last 30 seconds; nothing re-fetched' } : { synced: true, new: r.newMessages, folders: r.folders }) });
      }
      const failed = results.filter(r => r.error);
      return { success: failed.length === 0, results, ...(failed.length ? { error: failed.map(f => `${f.account}: ${f.error}`).join('; ') } : {}) };
    },
  },

  inbox_get: {
    name: 'inbox_get',
    description: `Full detail for one stored message, including its body (truncated to ${BODY_TRUNCATE_CHARS} characters here — triage needs the gist, use the InboxQ panel for the whole email). Read-only, free, and audited (quox.inbox.message.read).`,
    input_schema: {
      type: 'object',
      properties: { messageId: { type: 'string', description: 'The message id (from inbox_search).' } },
      required: ['messageId'],
    },
    execute: async (input, ctx) => {
      const { messageId } = input || {};
      if (!messageId) return { success: false, error: 'messageId is required' };
      const res = await _handlers.hGetMessage(baseCtx(ctx, { params: { id: messageId } }), { audit: auditDep(ctx) });
      if (res.status !== 200) return toToolResult(res);
      const message = withSenderRef({ ...res.json.message });
      for (const field of ['bodyText', 'bodyHtml']) {
        if (typeof message[field] === 'string' && message[field].length > BODY_TRUNCATE_CHARS) {
          message[field] = `${message[field].slice(0, BODY_TRUNCATE_CHARS)}\n...[truncated]`;
        }
      }
      return { success: true, message };
    },
  },

  inbox_proposals: {
    name: 'inbox_proposals',
    description: 'InboxQ mail-handling proposals only (filing, rezone, block, folder suggestions for email); for the org\'s decision proposals use proposals_list. List filing/rezone/block/folder proposals, optionally filtered by status (proposed|approved|denied|applied|failed|withdrawn; withdrawn = taken back by its creator or the mailbox owner, never a decision). Read-only, free — use this to report back a REAL outcome after a human has acted; never assume one happened.',
    input_schema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['proposed', 'approved', 'denied', 'applied', 'failed', 'withdrawn'] } },
      required: [],
    },
    execute: async (input, ctx) => {
      const { status } = input || {};
      return toToolResult(await _handlers.hListProposals(baseCtx(ctx, { query: { status: status || null } })));
    },
  },

  inbox_blocked: {
    name: 'inbox_blocked',
    description: 'List currently-blocked senders/domains for an account. Read-only, free.',
    input_schema: {
      type: 'object',
      properties: { accountId: { type: 'string' } },
      required: ['accountId'],
    },
    execute: async (input, ctx) => {
      const { accountId } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      return toToolResult(await _handlers.hListBlocked(baseCtx(ctx, { query: { accountId } })));
    },
  },

  inbox_watch_create: {
    name: 'inbox_watch_create',
    description: 'Create a watch (awaited-mail alert). Every sync checks new mail against it; a match raises an alert on the chosen channels. match fields (from, subject, text, zone) are substrings and ANDed; give at least one. OR, to be told when mail the person SENT has had no reply, give noReplyDays (1-365, optionally to = a recipient address or name) and none of the incoming-mail fields: it alerts once per unanswered sent mail. notify is a list of hitl, lucid, telegram, discord, call, sms (default hitl). Executes immediately, reversible with inbox_watch_delete or inbox_watch_set_active.',
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: 'Limit the watch to one mail account; omit to watch across all of this org\'s mailboxes' },
        label: { type: 'string', description: 'Short human name for the watch' },
        from: { type: 'string' },
        subject: { type: 'string' },
        text: { type: 'string' },
        zone: { type: 'string' },
        noReplyDays: { type: 'integer', minimum: 1, maximum: 365, description: 'Instead of matching incoming mail: alert once for each mail the person sent that has had no reply after this many days' },
        to: { type: 'string', description: 'With noReplyDays only: just mail sent to this address or name' },
        notify: { type: 'array', items: { type: 'string', enum: ['hitl', 'lucid', 'telegram', 'discord', 'call', 'sms'] } },
      },
      required: ['label'],
    },
    execute: async (input, ctx) => {
      const { accountId, label, notify } = input || {};
      if (!label) return { success: false, error: 'label is required' };
      const match = {};
      for (const k of ['from', 'subject', 'text', 'zone']) {
        const v = input[k];
        if (typeof v === 'string' && v.trim()) match[k] = v.trim();
      }
      if (input.noReplyDays !== undefined && input.noReplyDays !== null) {
        match.noReplyDays = input.noReplyDays; // validated by hCreateWatch (1-365, never with incoming-mail fields)
        if (typeof input.to === 'string' && input.to.trim()) match.to = input.to.trim();
      } else if (typeof input.to === 'string' && input.to.trim()) {
        return { success: false, error: 'to only works with noReplyDays (an alert on sent mail with no reply)' };
      }
      if (!Object.keys(match).length) {
        return { success: false, error: 'give at least one match field: from, subject, text or zone, or noReplyDays' };
      }
      const body = { accountId, label, match, notify: Array.isArray(notify) && notify.length ? notify : ['hitl'] };
      return toToolResult(await _handlers.hCreateWatch(baseCtx(ctx, { body }), execDeps(ctx)));
    },
  },

  inbox_watch_list: {
    name: 'inbox_watch_list',
    description: 'List watches (awaited-mail alerts), optionally for one account. Read-only, free.',
    input_schema: { type: 'object', properties: { accountId: { type: 'string' } } },
    execute: async (input, ctx) => {
      const { accountId } = input || {};
      const out = toToolResult(await _handlers.hListWatches(baseCtx(ctx)));
      if (out.success && accountId && Array.isArray(out.watches)) {
        out.watches = out.watches.filter((w) => !w.accountId || w.accountId === accountId);
      }
      return out;
    },
  },

  inbox_watch_set_active: {
    name: 'inbox_watch_set_active',
    description: 'Pause (active=false) or resume (active=true) a watch. Executes immediately.',
    input_schema: {
      type: 'object',
      properties: { watchId: { type: 'string' }, active: { type: 'boolean' } },
      required: ['watchId', 'active'],
    },
    execute: async (input, ctx) => {
      const { watchId, active } = input || {};
      if (!watchId) return { success: false, error: 'watchId is required' };
      if (typeof active !== 'boolean') return { success: false, error: 'active (true or false) is required' };
      return toToolResult(await _handlers.hSetWatchActive(baseCtx(ctx, { params: { watchId }, body: { active } })));
    },
  },

  inbox_watch_delete: {
    name: 'inbox_watch_delete',
    description: 'Delete a watch. A removal: when the person asks for it directly it runs at once; on a delegated hop (another agent passed the ask on) it is held for the person\'s approval and nothing is deleted until they approve. Say which it was; never claim it is deleted while it is held.',
    input_schema: { type: 'object', properties: { watchId: { type: 'string' } }, required: ['watchId'] },
    execute: async (input, ctx) => {
      const { watchId } = input || {};
      if (!watchId) return { success: false, error: 'watchId is required' };
      return toToolResult(await _handlers.hDeleteWatch(baseCtx(ctx, { params: { watchId } }), execDeps(ctx)));
    },
  },

  inbox_report_latest: {
    name: 'inbox_report_latest',
    description: 'The most recent generated daily InboxQ report for an account. Read-only, free.',
    input_schema: {
      type: 'object',
      properties: { accountId: { type: 'string' } },
      required: ['accountId'],
    },
    execute: async (input, ctx) => {
      const { accountId } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      return toToolResult(await _handlers.hLatestReport(baseCtx(ctx, { query: { accountId } })));
    },
  },

  // --- mutating: every one creates exactly ONE proposal, none executes ------

  inbox_propose_move: {
    name: 'inbox_propose_move',
    description: `Propose moving one or more messages into a folder. NEVER executes — it creates ONE proposal a human approves in the InboxQ Approvals card. Pass EITHER explicit messageIds (from a prior inbox_search) OR matchSpec (the object inbox_search echoed back) — given matchSpec, the server RE-RUNS that search now and freezes the matched ids (capped at ${MAX_BATCH_IDS}) into the ONE proposal: mail arriving after this call is NOT covered. Your reply after calling this MUST quote this tool's own result string (it already says "proposed" and "NOT EXECUTED") rather than paraphrasing into a claim that anything moved.`,
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        messageIds: { type: 'array', items: { type: 'string' }, description: 'Explicit message ids to file, from a prior inbox_search.' },
        matchSpec: { type: 'object', description: 'A matchSpec object echoed by inbox_search — the server re-runs this search now and freezes the result.' },
        folder: { type: 'string', description: 'Destination folder name, id, or IMAP path.' },
        createFolderIfMissing: { type: 'boolean', description: 'If the named folder does not exist yet, create it as part of the SAME approval when a human approves.' },
        note: { type: 'string', description: 'Optional human-readable context carried on the proposal.' },
      },
      required: ['accountId', 'folder'],
    },
    execute: async (input, ctx) => {
      const { accountId, folder, createFolderIfMissing, note } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      if (!folder) return { success: false, error: 'folder is required' };
      const frozen = freezeMessageIds(input, ctx);
      if (!frozen.success) return frozen;
      const proposedBy = `agent:${ctx.agentId || 'inboxq'}`;
      const res = await _handlers.hCreateProposal(baseCtx(ctx, {
        body: {
          accountId, kind: 'file', createdVia: proposedBy,
          payload: {
            messageIds: frozen.messageIds, folder, createFolder: !!createFolderIfMissing,
            matchSpec: frozen.matchSpec, summary: proposalSummary('file', frozen, { folder }),
            note: note || null, proposedBy,
          },
        },
      }), { audit: auditDep(ctx) });
      return proposeResult(res, frozen);
    },
  },

  inbox_propose_rezone: {
    name: 'inbox_propose_rezone',
    description: 'Propose re-classifying one or more messages to a different triage zone (focus/fyi/auto/screened). Quox-side only, no mail-server effect. NEVER executes on its own — creates ONE proposal a human approves. Same matchSpec-freeze rule as inbox_propose_move.',
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        messageIds: { type: 'array', items: { type: 'string' } },
        matchSpec: { type: 'object' },
        toZone: { type: 'string', enum: ZONES },
        note: { type: 'string' },
      },
      required: ['accountId', 'toZone'],
    },
    execute: async (input, ctx) => {
      const { accountId, toZone, note } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      if (!toZone || !ZONES.includes(toZone)) return { success: false, error: `toZone must be one of ${ZONES.join('|')}` };
      const frozen = freezeMessageIds(input, ctx);
      if (!frozen.success) return frozen;
      const proposedBy = `agent:${ctx.agentId || 'inboxq'}`;
      const res = await _handlers.hCreateProposal(baseCtx(ctx, {
        body: {
          accountId, kind: 'rezone', createdVia: proposedBy,
          payload: {
            messageIds: frozen.messageIds, toZone, matchSpec: frozen.matchSpec,
            summary: proposalSummary('rezone', frozen, { toZone }), note: note || null, proposedBy,
          },
        },
      }), { audit: auditDep(ctx) });
      return proposeResult(res, frozen);
    },
  },

  inbox_propose_block: {
    name: 'inbox_propose_block',
    description: "Propose blocking a sender or a whole domain: one approval screens their currently-stored mail, best-effort junk-moves it on the mail server where a Junk folder exists (sender scope only), and auto-screens everything they send in future. NEVER executes on its own — creates ONE proposal a human approves. State what one approval covers (screen count + best-effort junk move) before proposing, and never claim it happened until you read back an applied proposal via inbox_proposals.",
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        fromAddr: { type: 'string', description: 'Sender address (scope=sender).' },
        domain: { type: 'string', description: 'Domain (scope=domain).' },
        scope: { type: 'string', enum: ['sender', 'domain'] },
        note: { type: 'string' },
      },
      required: ['accountId', 'scope'],
    },
    execute: async (input, ctx) => {
      const { accountId, fromAddr, domain, scope = 'sender', note } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      if (!['sender', 'domain'].includes(scope)) return { success: false, error: 'scope must be sender|domain' };
      const target = scope === 'domain' ? domain : fromAddr;
      if (!target) {
        return { success: false, error: scope === 'domain' ? 'domain is required for scope=domain' : 'fromAddr is required for scope=sender' };
      }
      // Honest preview count (design Flow 2, "14 stored messages") — how many
      // currently-stored messages this would screen, read BEFORE proposing so
      // the reply quotes a real number, never a guess. Best-effort: a search
      // failure here must not block the proposal itself.
      let matchedCount = 0;
      try {
        const search = store.searchMessages(ctx.orgId, {
          accountId,
          from: scope === 'sender' ? target : null,
          fromDomain: scope === 'domain' ? target : null,
          limit: 1,
        });
        matchedCount = search.total;
      } catch { /* preview-only; the proposal below is unaffected */ }
      const proposedBy = `agent:${ctx.agentId || 'inboxq'}`;
      const res = await _handlers.hCreateProposal(baseCtx(ctx, {
        body: {
          accountId, kind: 'block', createdVia: proposedBy,
          payload: { scope, target: String(target).trim().toLowerCase(), matchedCount, note: note || null, proposedBy },
        },
      }), { audit: auditDep(ctx) });
      return proposeResult(res, { total: matchedCount, capped: false, messageIds: [] });
    },
  },

  inbox_propose_create_folder: {
    name: 'inbox_propose_create_folder',
    description: 'Propose creating a new durable filing folder (a real IMAP CREATE on approve). NEVER executes on its own — creates ONE proposal a human approves.',
    input_schema: {
      type: 'object',
      properties: { accountId: { type: 'string' }, name: { type: 'string' } },
      required: ['accountId', 'name'],
    },
    execute: async (input, ctx) => {
      const { accountId, name } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      if (!name) return { success: false, error: 'name is required' };
      const proposedBy = `agent:${ctx.agentId || 'inboxq'}`;
      const res = await _handlers.hCreateProposal(baseCtx(ctx, {
        body: { accountId, kind: 'folder_create', createdVia: proposedBy, payload: { name, proposedBy } },
      }), { audit: auditDep(ctx) });
      return proposeResult(res, null);
    },
  },

  // quox#1514: queue a reply DRAFT. Same handler as `quox mail propose --kind draft`
  // (hCreateProposal), which mirrors the draft to Approvals as a held email_send. It never
  // sends: the send happens only when a human approves that Approvals item.
  inbox_propose_draft: {
    name: 'inbox_propose_draft',
    description: 'Queue a reply DRAFT to one stored message for a human to approve. NEVER sends: it creates one draft proposal and one Approvals item showing the exact recipient, subject and body; the email is sent only if a human approves that item, and denying it discards the draft. Pass messageId (from inbox_search / inbox_get) and the reply body you wrote; the recipient defaults to the sender and the subject to "Re: <subject>". Use this for "draft a reply" / "queue a reply for my approval" asks. It cannot start a NEW email: a first or outreach email to a contact (no message to reply to) is contacts_send, which files its own approval card. Report it as "I\'ve queued a draft reply to X; it is sent only when you approve it in Approvals", never as sent.',
    input_schema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'The stored message being replied to (inboxq message id).' },
        body: { type: 'string', description: 'The reply text.' },
        subject: { type: 'string', description: 'Optional subject override (default "Re: <original subject>").' },
        to: { type: 'string', description: 'Optional recipient override (default the original sender).' },
        accountId: { type: 'string', description: 'Optional; derived from the message.' },
      },
      required: ['messageId', 'body'],
    },
    execute: async (input, ctx) => {
      const { messageId, body, subject, to } = input || {};
      if (!messageId) return { success: false, error: 'messageId is required' };
      if (!body || !String(body).trim()) return { success: false, error: 'body is required' };
      const bctx = baseCtx(ctx);
      const msg = store.getMessage(bctx.orgId, String(messageId));
      if (!msg) return { success: false, error: 'message not found' };
      const accountId = input.accountId || msg.accountId;
      const proposedBy = `agent:${ctx.agentId || 'inboxq'}`;
      const res = await _handlers.hCreateProposal(baseCtx(ctx, {
        body: {
          accountId, kind: 'draft', createdVia: proposedBy,
          payload: { messageId: msg.id, body, ...(subject ? { subject } : {}), ...(to ? { to } : {}), proposedBy },
        },
      }), execDeps(ctx));
      if (!res || res.status !== 200) {
        return { success: false, executed: false, sent: false, error: (res && res.json && res.json.error) || `draft failed (${res && res.status})` };
      }
      const proposal = res.json.proposal;
      return {
        success: true,
        proposal,
        executed: false,
        sent: false,
        proposed: true,
        applied: false,
        approval_id: proposal.id,
        approval_item_id: proposal.approvalItemId || null,
        result: `DRAFT QUEUED (proposal ${proposal.id}), NOT SENT. Reply to ${proposal.payload.to}, subject "${proposal.payload.subject}". It is sent only when a human approves Approvals item ${proposal.approvalItemId || res.json.sendApprovalId}; denying it discards the draft.`,
      };
    },
  },

  // --- direct-execute: the authenticated user commanding the agent IS the ----
  // authorization (owner 2026-10-02). These run the SAME instant
  // human-authoritative handlers the dashboard buttons call, with NO proposal
  // and NO separate approval screen, and report the REAL outcome (counts,
  // undo ids) read back from the handler. For the interactive sidebar agent
  // only; a future autonomous/scheduled worker keeps the inbox_propose_* tools.

  inbox_move: {
    name: 'inbox_move',
    description: `Move one or more messages into a folder, NOW. The user asking you to file mail IS the authorization — this executes immediately through the same path the "Move to folder" button uses; it does not create a proposal and does not wait for a second approval. Pass EITHER explicit messageIds (from a prior inbox_search) OR matchSpec (the object inbox_search echoed back): given matchSpec the server re-runs that search now and freezes the matched ids (capped at ${MAX_BATCH_IDS}). Set createFolderIfMissing to make the destination folder first if it does not exist. The result reports exactly how many moved and carries moveIds for Undo; quote the real counts, and note an Undo is available if that was not what they wanted.`,
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        messageIds: { type: 'array', items: { type: 'string' }, description: 'Explicit message ids to file, from a prior inbox_search.' },
        matchSpec: { type: 'object', description: 'A matchSpec object echoed by inbox_search — the server re-runs this search now and freezes the result.' },
        folder: { type: 'string', description: 'Destination folder name, id, or IMAP path.' },
        createFolderIfMissing: { type: 'boolean', description: 'Create the destination folder first if it does not exist yet.' },
      },
      required: ['accountId', 'folder'],
    },
    execute: async (input, ctx) => {
      const { accountId, folder, createFolderIfMissing } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      if (!folder) return { success: false, error: 'folder is required' };
      if (isDelegatedHop(ctx)) return proposeInsteadForDelegate('inbox_propose_move', input, ctx);
      const frozen = freezeMessageIds(input, ctx);
      if (!frozen.success) return frozen;

      if (createFolderIfMissing) {
        // Consider BOTH the custom-folder records and the account's synced IMAP
        // folders, case-insensitively: a destination that already exists as a
        // synced mailbox would otherwise miss this check and trigger a pointless
        // (and failing) CREATE that aborts the move.
        const existing = store.listFolders(ctx.orgId, accountId) || [];
        const acct = store.getAccount(ctx.orgId, accountId);
        const synced = Array.isArray(acct?.folders) ? acct.folders : [];
        const target = String(folder).trim().toLowerCase();
        const present = existing.some((f) => [f.name, f.imapPath, f.id].some((v) => String(v || '').toLowerCase() === target))
          || synced.some((p) => { const s = String(p || '').toLowerCase(); return s === target || s.endsWith(`.${target}`); });
        if (!present) {
          const cf = await _handlers.hCreateFolder(baseCtx(ctx, { body: { accountId, name: folder } }), execDeps(ctx));
          if (cf.status !== 200) return toToolResult(cf);
        }
      }

      const res = await _handlers.hMoveToFolder(baseCtx(ctx, {
        body: { accountId, folder, messageIds: frozen.messageIds },
      }), execDeps(ctx));
      if (res.status !== 200) return toToolResult(res);
      const { moved = [], failed = [], moves = [] } = res.json || {};
      const movedN = moved.length;
      const ofN = frozen.capped ? ` (first ${frozen.messageIds.length} of ${frozen.total} matched)` : '';
      const failNote = failed.length ? ` ${failed.length} could not be moved.` : '';
      return {
        success: true,
        executed: true,
        moved,
        failed,
        moveIds: moves.map((m) => m.id),
        result: `DONE: moved ${movedN}${ofN} to ${folder}.${failNote} Nothing was queued for approval — this already happened. An Undo is available if that was wrong.`,
      };
    },
  },

  inbox_rezone: {
    name: 'inbox_rezone',
    description: 'Re-classify one or more messages to a different triage zone (focus/fyi/auto/screened), NOW. Quox-side only, no mail-server effect. Executes immediately on the user\'s command — no proposal, no separate approval. Same explicit-ids-or-matchSpec rule as inbox_move. Reports how many were re-zoned.',
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        messageIds: { type: 'array', items: { type: 'string' } },
        matchSpec: { type: 'object' },
        toZone: { type: 'string', enum: ZONES },
      },
      required: ['accountId', 'toZone'],
    },
    execute: async (input, ctx) => {
      const { accountId, toZone } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      if (!toZone || !ZONES.includes(toZone)) return { success: false, error: `toZone must be one of ${ZONES.join('|')}` };
      if (isDelegatedHop(ctx)) return proposeInsteadForDelegate('inbox_propose_rezone', input, ctx);
      const frozen = freezeMessageIds(input, ctx);
      if (!frozen.success) return frozen;
      let moved = 0;
      const failed = [];
      for (const id of frozen.messageIds) {
        const r = await _handlers.hMoveMessage(baseCtx(ctx, { params: { id }, body: { toZone } }), execDeps(ctx));
        if (r.status === 200) moved += 1; else failed.push(id);
      }
      const ofN = frozen.capped ? ` (first ${frozen.messageIds.length} of ${frozen.total} matched)` : '';
      const failNote = failed.length ? ` ${failed.length} could not be re-zoned.` : '';
      return {
        success: true,
        executed: true,
        moved,
        failed,
        result: `DONE: re-zoned ${moved}${ofN} to ${toZone}.${failNote} Nothing was queued for approval.`,
      };
    },
  },

  inbox_block: {
    name: 'inbox_block',
    description: "Block a sender or a whole domain. ALWAYS held for human approval first (owner 2026-11-05): the call files ONE approval card and returns pending with its approvalId; say \"I've asked for approval to block X; it happens when you approve the card\" and never claim it is blocked until the approved run reports it. Pass `_reason` saying why. There is no separate InboxQ proposal: once a human approves the card it executes immediately and screens their currently-stored mail inside Quox, best-effort junk-moves it on the mail server where a Junk folder exists (sender scope only), and auto-screens everything they send in future. HONESTY: this installs NO server-side mail rule yet, so it holds inside Quox but a blocked sender can still arrive in other mail clients until the provider-rule work lands — say so. Quote the real screened/junk-moved counts from the result.",
    input_schema: {
      type: 'object',
      properties: {
        accountId: { type: 'string' },
        fromAddr: { type: 'string', description: 'Sender address (scope=sender).' },
        domain: { type: 'string', description: 'Domain (scope=domain).' },
        scope: { type: 'string', enum: ['sender', 'domain'] },
        _reason: { type: 'string', description: 'Why, in one short sentence the approver can act on later. This call is held for human approval; ALWAYS supply it.' },
      },
      required: ['accountId', 'scope'],
    },
    execute: async (input, ctx) => {
      const { accountId, fromAddr, domain, scope = 'sender' } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      if (!['sender', 'domain'].includes(scope)) return { success: false, error: 'scope must be sender|domain' };
      const target = scope === 'domain' ? (domain || (fromAddr ? String(fromAddr).split('@')[1] : '')) : fromAddr;
      if (!target) {
        return { success: false, error: scope === 'domain' ? 'domain is required for scope=domain' : 'fromAddr is required for scope=sender' };
      }
      baseCtx(ctx); // org first: no card is ever filed without an org context
      // QUOXON owner decision (6), 2026-11-05: a block always files an approval card through the SAME
      // governed gate every held action uses (inbox_block is in approvalGate.AGENT_ALWAYS_PROPOSE_TOOLS and
      // deliberately NOT in DIRECT_REQUEST_OK_TOOLS), even when InboxQ calls it on the human's direct ask.
      // The approved resume re-runs this tool with the bound input; nothing is screened before that.
      const { withApprovalGate } = require('./approvalGate.js');
      return withApprovalGate('inbox_block', input, () => runBlock(), ctx);
      async function runBlock() {
      const res = await _handlers.hBlockSender(baseCtx(ctx, { body: { accountId, fromAddr, domain, scope } }), execDeps(ctx));
      if (res.status !== 200) return toToolResult(res);
      const o = res.json || {};
      const junkNote = o.junkFailed
        ? ' The best-effort Junk move did not land.'
        : (o.junkMoved ? ` Junk-moved ${o.junkMoved} on the server.` : '');
      return {
        success: true,
        executed: true,
        scope,
        target: o.target,
        screened: o.screened,
        junkMoved: o.junkMoved,
        junkFailed: o.junkFailed,
        providerRule: o.providerRule,
        result: `DONE: blocked ${o.target}. Screened ${o.screened} in Quox and future mail from them is auto-screened.${junkNote} This holds inside Quox only — no provider-side mail rule exists yet, so they could still reach other mail clients.`,
      };
      }
    },
  },

  inbox_create_folder: {
    name: 'inbox_create_folder',
    description: 'Create a new durable filing folder (a real IMAP CREATE), NOW. Executes immediately on the user\'s command — no proposal, no separate approval.',
    input_schema: {
      type: 'object',
      properties: { accountId: { type: 'string' }, name: { type: 'string' } },
      required: ['accountId', 'name'],
    },
    execute: async (input, ctx) => {
      const { accountId, name } = input || {};
      if (!accountId) return { success: false, error: 'accountId is required' };
      if (!name) return { success: false, error: 'name is required' };
      if (isDelegatedHop(ctx)) return proposeInsteadForDelegate('inbox_propose_create_folder', input, ctx);
      const res = await _handlers.hCreateFolder(baseCtx(ctx, { body: { accountId, name } }), execDeps(ctx));
      if (res.status !== 200) return toToolResult(res);
      return { success: true, executed: true, folder: res.json.folder, result: `DONE: created folder ${name}.` };
    },
  },
};

// --- AQ-1C connection ownership (LADON Phase 1c) -----------------------------------------
//
// Every tool runs behind one gate BEFORE its own code: a tool input that tries to name the
// person is refused (the person is ctx.userId or the trusted invocation, never input), and
// any mailbox the input addresses (accountId, or the mailbox a messageId belongs to) must be
// one this person owns or reads, else the same "not found" a missing one gets. That covers
// the tools' own direct store reads (freezeMessageIds, the block preview count, the draft
// source message, inbox_move's folder check) before they run; the _handlers they call carry
// the same gate (inboxq/api.js withOwnership).
const ownership = require('./connectionOwnership.js');

function readableAccountIdsFor(ctx) {
  const principal = ownership.principalFromCtx(ctx);
  return principal && ctx && ctx.orgId ? store.listReadableAccountIds(ctx.orgId, principal) : [];
}

function toolOwnershipRefusal(input, ctx) {
  if (ownership.namesPrincipal(input) || (input && ownership.namesPrincipal(input.matchSpec))) {
    return { success: false, error: ownership.PRINCIPAL_ERROR, detail: ownership.PRINCIPAL_MESSAGE };
  }
  if (!ctx || !ctx.orgId) return null; // the tool's own org check answers
  const accountId = input && input.accountId;
  const messageId = input && input.messageId;
  if ((accountId == null || accountId === '') && (messageId == null || messageId === '')) return null;
  const readable = new Set(readableAccountIdsFor(ctx));
  // A mailbox that exists in this org but is not this person's is refused here, before the
  // tool reads or files anything about it. An id that names no mailbox in this org passes
  // to the tool, which answers its own honest not-found (nothing exists to protect).
  if (accountId != null && accountId !== '' && !readable.has(String(accountId)) && store.getAccount(ctx.orgId, String(accountId))) {
    return { success: false, error: 'account not found' };
  }
  if (messageId != null && messageId !== '') {
    const { found, accountId: owner } = store.accountIdOf(ctx.orgId, 'message', messageId);
    if (found && !readable.has(String(owner))) return { success: false, error: 'message not found' };
  }
  return null;
}

for (const tool of Object.values(INBOXQ_TOOLS)) {
  const inner = tool.execute;
  tool.execute = async (input, ctx) => {
    const refused = toolOwnershipRefusal(input, ctx);
    if (refused) return refused;
    return inner(input, ctx);
  };
}

module.exports = {
  INBOXQ_TOOLS,
  setInboxqToolsAuditFn,
  // exported for unit tests
  _internal: { isDelegatedHop, syncAccountBounded, _lastSync, _inFlight, freezeMessageIds, proposalSummary, proposeResult, toToolResult, baseCtx },
};
