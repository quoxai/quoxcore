'use strict';

/**
 * InboxQ governed HTTP surface.
 *
 * Design: pure handler functions (async (reqCtx, deps) -> { status, json }) so
 * every path is unit-testable without express or a live server, plus a thin
 * registerInboxqRoutes(app, deps) that wires them onto the collector app with
 * the standard gate stack (requireServiceOrUserAuth -> resolve caller org ->
 * per-org licence check -> handler -> AEE witness).
 *
 * INVARIANTS enforced here:
 *  - org is ALWAYS the server-resolved caller org (resolveOrgId), NEVER a body
 *    field. A client cannot ask for another org's mail.
 *  - every route is licence-gated on 'inboxq' for that org.
 *  - v1 performs NO external mail effects EXCEPT the one P1 adds: an approved
 *    'file' proposal executes a real, safe IMAP UID MOVE (never COPY+EXPUNGE)
 *    to the target folder's real IMAP path. 'block'/'draft' proposals remain
 *    decision-only (approving records the human decision; no mail effect) —
 *    sender-blocking-as-a-rule and draft-send are separate, deferred work.
 *  - consequential actions emit an AEE envelope (quox.inbox.*).
 */

const store = require('./store');
const { classify, ZONES } = require('./classify');
const { fetchSince, fetchByUids, fetchByMessageId, listFolders, listFoldersDetailed, createImapFolder, moveMessages, setMessageFlags, normalizeTlsPin } = require('./providers'); // AQ-9H LADON-P1B: imap.js or the gated fixture provider
const { resolveEmailCredential } = require('./credential');
const { makeXoauth2Pass, isXoauth2Pass } = require('./xoauth2');
const { buildReport } = require('./report');
const { syncAccount, backfillAccount, reconcileAccountFolders, reconcileAccountPresence } = require('./syncWorker');

// FIX-2 (owner 2026-10-07): the manual Sync button used to run only a forward
// pull of INBOX (none of the folder-discovery / full-import / reflection the
// background scheduler does) AND block the event loop for ~12s. In-flight guard
// so a user mashing Sync can't stack full-pipeline runs on one account.
const inFlightSync = new Set();
// ContactsQ P3b: additive, fail-soft sender identity (lib/contactsq/identity.js never throws; absent => no-op).
const contactIdentity = require('../contactsq/identityShim.js');
const { MATCH_TYPES: RULE_MATCH_TYPES, matchRule, findMatchingRule } = require('./rules');

function ok(json) { return { status: 200, json }; }
function bad(msg, status = 400) { return { status, json: { error: msg } }; }

/**
 * AQ-9E-9 (folder read surface): resolve a `folder` request that is EITHER a
 * literal stored mailbox path OR a logical role (inbox | sent | archive,
 * case-insensitive) to the real stored path, SHARED by hListMessages and
 * hSearchMessages so "sent" means the same \Sent mailbox on both read paths.
 * Pure resolution — returns a discriminated result the caller shapes into its
 * own HTTP response (list and search word their empty/400 bodies differently):
 *   { kind: 'none' }               — no folder requested, read is unscoped by folder
 *   { kind: 'path', folder }       — a literal path (INBOX for the inbox role, the
 *                                    getSpecialFolder path for sent/archive, or a
 *                                    verbatim stored path for anything else)
 *   { kind: 'need-account' }       — a role was given with no accountId AND the org
 *                                    has zero or several accounts (ambiguous which)
 *   { kind: 'unknown-role', role } — a known role, but this account has no such
 *                                    special-use folder yet (-> explicit empty result)
 */
function resolveFolderRequest(orgId, accountId, folder, readableAccountIds = null) {
  const folderReq = folder != null && String(folder).trim() !== '' ? String(folder).trim() : null;
  if (!folderReq) return { kind: 'none' };
  const role = folderReq.toLowerCase();
  if (role === 'inbox') return { kind: 'path', folder: 'INBOX' };
  if (role === 'sent' || role === 'archive') {
    let acct = accountId;
    if (!acct) {
      // AQ-9E-9: a single-mailbox user runs `quox mail list --folder sent` with
      // no --account (the proof-case ground truth does exactly this). Resolve the
      // role against the SOLE connected account; zero or many accounts stays a
      // clear need-account error (genuinely ambiguous which mailbox's Sent).
      // AQ-1C: when the caller's readable mailbox set is known, the sole-account
      // fallback only ever considers mailboxes that person may read.
      let accts = store.listAccounts(orgId) || [];
      if (Array.isArray(readableAccountIds)) {
        const readable = new Set(readableAccountIds.map(String));
        accts = accts.filter((a) => readable.has(String(a.id)));
      }
      if (accts.length === 1) acct = accts[0].id;
      else return { kind: 'need-account' };
    }
    const resolved = store.getSpecialFolder(orgId, acct, role);
    if (!resolved) return { kind: 'unknown-role', role };
    return { kind: 'path', folder: resolved };
  }
  return { kind: 'path', folder: folderReq }; // literal stored folder path, used as-is
}

// --- AQ-1C connection ownership (LADON Phase 1c, plan v6.2 sections 2 and 3.1.2) ----------
//
// Every exported handler (the HTTP routes AND the agent tools in lib/inboxqTools.js, which
// call _handlers) runs behind withOwnership. "Authorize before retrieval": the readable
// mailbox set is computed FIRST from the principal (ctx.userId or the trusted delegation
// invocation, never the body), and any mailbox the request addresses (accountId, or the
// mailbox a message / proposal / folder / rule / watch / move id belongs to, looked up by
// its account_id column alone) must be in it, else the answer is the same 404 a missing
// one gets. Cross-mailbox lists only span the readable set. No person (a service caller
// with no invocation) = an empty readable set = no personal content. An unclaimed mailbox
// is in nobody's set.
const ownership = require('../connectionOwnership.js');
// AQ-9E-14: the auth edges of the shared Approvals queue (mint / re-fetch / close).
const approvalsQueue = require('./approvalsQueue.js');

const OWNED_ID_TARGETS = [
  // [where, key, kind, not-found message]
  ['params', 'id', 'message', 'message not found'],
  ['params', 'proposalId', 'proposal', 'proposal not found'],
  ['params', 'folderId', 'folder', 'folder not found'],
  ['params', 'ruleId', 'rule', 'rule not found'],
  ['params', 'watchId', 'watch', 'watch not found'],
  ['body', 'moveId', 'move', 'move not found'],
  // AQ-9E-13 H1 (VULCAN 2026-11-14, 13b as second lander after 1c): bulk cleanup.
  // apply addresses its mailbox by the previewId, undo by the runId; both resolve to
  // the mailbox's account_id so apply/undo are owner-only like every other write.
  ['params', 'previewId', 'cleanup_preview', 'cleanup preview not found'],
  ['params', 'runId', 'cleanup_run', 'cleanup run not found'],
];

function ownershipRefusal(ctx, readable, principal) {
  const accountIds = [ctx.params?.accountId, ctx.query?.accountId, ctx.body?.accountId]
    .filter((v) => v != null && v !== '').map(String);
  // A mailbox that EXISTS in this org but is not readable is refused before the handler reads
  // anything. An id naming no mailbox in this org (unknown, or another org's) passes to the
  // handler, whose own validation / org-scoped not-found answers it: nothing exists to protect.
  for (const id of accountIds) if (!readable.has(id) && store.getAccount(ctx.orgId, id)) return bad('account not found', 404);
  for (const [where, key, kind, msg] of OWNED_ID_TARGETS) {
    const v = ctx[where] && ctx[where][key];
    if (v == null || v === '') continue;
    const { found, accountId } = store.accountIdOf(ctx.orgId, kind, v);
    if (!found) continue; // the handler answers its own honest 404
    if (accountId == null) {
      // Only an org-wide watch has no mailbox: it is org config, never mail content, but it
      // still needs a person behind the call.
      if (!principal) return bad(msg, 404);
      continue;
    }
    if (!readable.has(String(accountId)) && store.getAccount(ctx.orgId, String(accountId))) return bad(msg, 404);
  }
  return null;
}

/**
 * AQ-1C (VULCAN 1c review): reading a mailbox is not changing it. A handler marked ownerWrite
 * changes a mailbox (or mail in it), so every mailbox the request addresses that EXISTS in this
 * org must be OWNED by the principal; a reader gets 403. Runs after ownershipRefusal, so a
 * person who cannot even read it has already had the 404.
 */
function ownerWriteRefusal(ctx, principal, handler = null) {
  const ids = [ctx.params?.accountId, ctx.query?.accountId, ctx.body?.accountId]
    .filter((v) => v != null && v !== '').map(String);
  for (const [where, key, kind] of OWNED_ID_TARGETS) {
    const v = ctx[where] && ctx[where][key];
    if (v == null || v === '') continue;
    const { found, accountId } = store.accountIdOf(ctx.orgId, kind, v);
    if (found && accountId != null) ids.push(String(accountId));
  }
  // A watch on no mailbox (org-wide) has no owner to check: only the person who made it may
  // change or delete it (VULCAN 1c re-review).
  const watchId = ctx.params && ctx.params.watchId;
  if (watchId != null && watchId !== '') {
    const w = store.getWatch(ctx.orgId, String(watchId));
    // A legacy watch with no creator would otherwise be stuck for good: the org OWNER (a person,
    // not an admin, never an agent) may delete it, and nothing else (VULCAN 1c round 3).
    const ownerClearsLegacy = Boolean(handler && handler.clearsLegacyWatch && w && w.createdBy == null && ctx.isHumanOrgOwner === true);
    if (w && w.accountId == null && !ownerClearsLegacy && (!principal || w.createdBy !== principal)) {
      return { status: 403, json: { error: 'owner_required', message: 'only the person who made this watch can change it' } };
    }
  }
  for (const id of ids) {
    const account = store.getAccount(ctx.orgId, id);
    if (!account) continue; // the handler answers its own honest 404
    if (!principal || ownership.ownerOf(account) !== principal) {
      return { status: 403, json: { error: 'owner_required', message: 'only the mailbox owner can change it; a shared reader can read it but not change it' } };
    }
  }
  return null;
}

function withOwnership(handler) {
  return async function ownershipGuarded(ctx = {}, deps = {}, ...rest) {
    if (ownership.namesPrincipal(ctx.body) || ownership.namesPrincipal(ctx.query)) {
      return { status: 400, json: { error: ownership.PRINCIPAL_ERROR, message: ownership.PRINCIPAL_MESSAGE } };
    }
    const principal = ownership.principalFromCtx(ctx);
    const readableAccountIds = principal && ctx.orgId ? store.listReadableAccountIds(ctx.orgId, principal) : [];
    // The ownership write leaves (share / unshare / claim) authorize themselves (owner or org
    // admin); every other handler is gated on the readable set first, and a mutating one
    // (ownerWrite) also on ownership.
    if (!handler.ownershipWrite) {
      const refused = ownershipRefusal(ctx, new Set(readableAccountIds), principal);
      if (refused) return refused;
      if (handler.ownerWrite) {
        const notOwner = ownerWriteRefusal(ctx, principal, handler);
        if (notOwner) return notOwner;
      }
    }
    return handler({ ...ctx, principal, readableAccountIds }, deps, ...rest);
  };
}

/** The readable mailbox ids a guarded handler was handed (fail closed: none when absent). */
function readableIds(ctx) {
  return Array.isArray(ctx && ctx.readableAccountIds) ? ctx.readableAccountIds : [];
}

/** A row tied to a mailbox that EXISTS in this org and the person cannot read. Rows tied to no
 * live mailbox (the mailbox was never connected here) carry nothing of anyone's to hide. */
// FND_01M85CPBHD6C8D59XQDGBQ40N8: fail closed. Any row tied to a mailbox the caller cannot read is foreign,
// whether or not that mailbox still exists (rows left by a disconnected mailbox used to reach every member).
// Rows with no account (org-wide) are not foreign.
function foreignAccountFilter(ctx) {
  const readable = new Set(readableIds(ctx));
  return (accountId) => Boolean(accountId) && !readable.has(accountId);
}

// GMAIL labels-as-folders (owner 2026-10-05). A Gmail account syncs the single
// [Gmail]/All Mail archive and presents its LABELS as "folders". isGmailAccount
// keys off that: reconcileAccountFolders points a detected Gmail account at
// '[Gmail]/All Mail'. gmailLabelName turns raw IMAP label tokens into the names
// a human expects (the leading backslash system labels).
const GMAIL_ALL_MAIL = '[Gmail]/All Mail';
const GMAIL_LABEL_NAMES = {
  '\\Inbox': 'Inbox', '\\Sent': 'Sent', '\\Draft': 'Drafts', '\\Drafts': 'Drafts',
  '\\Starred': 'Starred', '\\Important': 'Important', '\\Trash': 'Trash',
  '\\Junk': 'Spam', '\\Spam': 'Spam', '\\All': 'All Mail', '\\Flagged': 'Starred',
};
function isGmailAccount(account) {
  return Boolean(account && Array.isArray(account.folders) && account.folders.includes(GMAIL_ALL_MAIL));
}
function gmailLabelName(label) {
  if (GMAIL_LABEL_NAMES[label]) return GMAIL_LABEL_NAMES[label];
  // Gmail category labels come as "CATEGORY_PROMOTIONS" etc.
  if (/^CATEGORY_/.test(label)) return label.replace(/^CATEGORY_/, '').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  return label; // a user's own custom label — show as-is
}

// --- pure handlers ---------------------------------------------------------

async function hListAccounts(ctx) {
  // A member sees the mailboxes they own or read; a human org admin also sees every mailbox's
  // OWNERSHIP (never its mail), so unclaimed ones can be claimed. Each row says owner,
  // readers and `unclaimed` plainly.
  // yourAccess says each row's relation to the ASKER (owner | reader | none), so a reader of the
  // list (chat included) never has to guess whether ownerUserId is them (SEER Lane A 2026-11-20:
  // chat told a builder their own mailbox was owned by someone else).
  const readable = new Set(readableIds(ctx));
  const principal = ctx.principal || null;
  // AQ-9E (VULCAN option b): ?scope=mine asks for the person's own and shared mailboxes only, the same list the
  // member-scoped chat hop gives; it can only narrow an org admin's view, never widen anyone's.
  const orgScope = ctx.isHumanOrgAdmin === true && ctx.query?.scope !== 'mine';
  const accounts = store.listAccounts(ctx.orgId)
    .filter((a) => readable.has(a.id) || orgScope)
    .map((a) => {
      const view = ownership.ownershipView(a);
      const yourAccess = principal && view.ownerUserId === principal ? 'owner' : (readable.has(a.id) ? 'reader' : 'none');
      return { ...redactAccount(a), ...view, yourAccess };
    });
  // SEER Lane A (2026-11-20): a member's list holds only their own and shared mailboxes, and chat read it as the whole
  // org ("the only mailbox connected to this org"). Say what the list covers so a request for someone else's mailbox
  // is answered as not shared, never as not existing.
  if (orgScope) return ok({ accounts, scope: 'org' });
  return ok({
    accounts,
    scope: 'yours_and_shared',
    note: 'This lists only mailboxes you own or that are shared with you. Other people in this org may have mailboxes you cannot see; a mailbox you ask for that is not listed here is not shared with you (or not connected), and only its owner can share it. Say exactly that and stop: never open, search or summarise a different mailbox in its place, not even your own closest or similar-named one. An org admin sees every mailbox in the org with `quox mail accounts list`.',
  });
}

/** AQ-1C part 2: POST /accounts/:accountId/share|unshare|claim. Witnessed with ids only. */
function makeAccountOwnershipHandler(action) {
  const handler = async function hAccountOwnership(ctx, deps) {
    const account = store.getAccount(ctx.orgId, ctx.params?.accountId);
    const d = ownership.decideOwnershipWrite(account, ctx, action, ctx.body || {}, { noun: 'account' });
    if (d.refuse) return d.refuse;
    if (action !== 'unshare') {
      const notMember = await ownership.refuseUnlessOrgMember(ctx.orgId, d.target, deps);
      if (notMember) return notMember;
    }
    if (action === 'claim') {
      const notTheirs = await ownership.claimIdentityRefusal(account.emailAddress, ctx, d.target, deps, { noun: 'mailbox' });
      if (notTheirs) return notTheirs;
    }
    // Share / unshare: the membership lookup above is slow, so the one reader is added or
    // removed on a fresh read in one transaction (a concurrent unshare is never undone).
    const updated = action === 'claim'
      ? store.setAccountOwnership(ctx.orgId, account.id, d.patch)
      : store.changeAccountReader(ctx.orgId, account.id, { [action === 'share' ? 'add' : 'remove']: d.target, expectedOwner: ownership.ownerOf(account) });
    if (!updated) return { status: 409, json: { error: 'changed_meanwhile', message: 'its ownership changed while this was being checked; nothing was changed, try again' } };
    deps.audit?.({ type: 'action', intent: `quox.inbox.account.${action}`, corr: account.id, payload: {
      orgId: ctx.orgId, accountId: account.id, by: ctx.principal || null,
      actorKind: ctx.isHumanActor ? 'human' : 'other', viaAdmin: Boolean(ctx.isHumanOrgAdmin && ctx.principal !== ownership.ownerOf(account)),
      ...(action === 'claim' ? { ownerUserId: d.target } : { targetUserId: d.target, readersCount: updated.readers.length }),
    } });
    return ok({ account: { id: updated.id, ...ownership.ownershipView(updated) } });
  };
  handler.ownershipWrite = true;
  return handler;
}
const hShareAccount = makeAccountOwnershipHandler('share');
const hUnshareAccount = makeAccountOwnershipHandler('unshare');
const hClaimAccount = makeAccountOwnershipHandler('claim');

/** AQ-1C: connecting an address someone else already holds is refused, never a hand-over of
 * their mailbox (sharing is explicit). The caller learns only that it is already connected. */
function refuseForeignMailbox(ctx, existed) {
  if (!existed) return null;
  if (ownership.canRead(existed, ctx.principal)) return null;
  return { status: 409, json: { error: 'mailbox_already_connected', message: 'this mailbox is already connected in your organisation; its owner can share it with you (quox mail accounts share)' } };
}

/**
 * AQ-9H LADON-P1B: { provider: 'fixture', seed, run? } connects a seeded fixture mailbox, for scratch-org
 * proof runs only. The fixture gate (instance setting FIXTURE_PROVIDERS on AND a platform-admin scratch mark) is
 * checked here and again on every provider call; a refusal is a 403 naming the failed condition(s).
 * A raw credentialId of the form "fixture:..." takes the same path, so the gate cannot be sidestepped.
 */
async function hCreateFixtureAccount(ctx, deps, { seed, run, credentialId }) {
  const { checkFixtureProviderGate } = require('../fixtureProviderGate');
  const verdict = checkFixtureProviderGate(ctx.orgId, { surface: 'inboxq' });
  if (!verdict.allowed) {
    console.warn(`[inboxq] fixture account REFUSED for org ${ctx.orgId}: failed ${verdict.failed.join(' + ')}`);
    return { status: 403, json: { error: verdict.code, failed: verdict.failed, message: verdict.message } };
  }
  let fixtureCredentialId = credentialId;
  if (!fixtureCredentialId) {
    if (!seed || typeof seed !== 'string') return bad('seed required for provider fixture');
    fixtureCredentialId = `fixture:${seed}${run ? `:${run}` : ''}`;
  }
  let cred;
  try {
    cred = require('./credential').resolveFixtureCredential(ctx.orgId, fixtureCredentialId);
  } catch (e) {
    if (e && e.code === 'fixture_provider_refused') return { status: 403, json: { error: e.code, failed: e.failed, message: e.message } };
    return bad(e && e.message ? e.message : 'fixture credential failed', 422);
  }
  const existed = store.getAccountByAddress(ctx.orgId, cred.username);
  const foreign = refuseForeignMailbox(ctx, existed);
  if (foreign) return foreign;
  const account = store.createAccount({
    orgId: ctx.orgId,
    credentialId: fixtureCredentialId,
    emailAddress: cred.username,
    displayName: (ctx.body && ctx.body.displayName) || `Fixture ${cred.seed} (${cred.run})`,
    folders: ['INBOX'],
    createdBy: ctx.userId || ctx.principal || null,
    // AQ-1C: the authenticated person connecting owns it (ctx / trusted invocation, never the body).
    ownerUserId: ctx.principal || null,
  });
  if (existed) store.clearRetirement(ctx.orgId, account.id);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.account.connect', corr: account.id, payload: { orgId: ctx.orgId, emailAddress: cred.username, provider: 'fixture', seed: cred.seed, run: cred.run } });
  return ok({ account: { ...redactAccount(account), provider: 'fixture', seed: cred.seed, run: cred.run } });
}

/**
 * VAULT-OAUTH P2: a real IMAP sign-in (LOGIN + LIST), storing nothing. Used by account create and by
 * the connect form's live test. -> { ok: true, folders } | { ok: false, reason } where reason is plain
 * words for the person and never carries the password (the server's own error text is not passed on).
 */
async function probeImapLogin({ host, port, user, pass, tlsPin = null } = {}, deps = {}) {
  if (!host || !user || !pass) return { ok: false, reason: 'The mail server address, email address and app password are all needed.' };
  try {
    const folders = await (deps.listFolders || listFolders)({ host, port: Number(port) || 993, user, pass, tlsPin });
    return { ok: true, folders: Array.isArray(folders) ? folders.length : 0 };
  } catch (e) {
    const code = String((e && e.code) || '');
    const msg = String((e && e.message) || '');
    if (e && e.authenticationFailed && isXoauth2Pass(pass)) return { ok: false, reason: 'Google refused the sign-in for this mailbox. Check that IMAP is on for it, then connect again.' };
    if (e && e.authenticationFailed) return { ok: false, reason: 'The mail server refused the sign-in. Check the email address and use an app password, not your normal password.' };
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { ok: false, reason: `Quox could not find the mail server ${host}.` };
    if (code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'ECONNRESET' || /timed? ?out/i.test(msg)) return { ok: false, reason: `The mail server ${host} did not answer on port ${Number(port) || 993}.` };
    if (/^TLS: /.test(msg)) return { ok: false, reason: `The mail server ${host} presented a certificate Quox does not trust.` };
    return { ok: false, reason: `Quox could not sign in to ${host}.` };
  }
}

async function hCreateAccount(ctx, deps) {
  const { credentialId, emailAddress, displayName, folders, provider, seed, run } = ctx.body || {};
  if (provider != null && provider !== 'imap' && provider !== 'fixture') return bad(`unknown provider "${provider}" (imap or fixture)`);
  if (provider === 'fixture' || (typeof credentialId === 'string' && credentialId.startsWith('fixture:'))) {
    return hCreateFixtureAccount(ctx, deps, { seed, run, credentialId: provider === 'fixture' && !credentialId ? null : credentialId });
  }
  if (!credentialId) return bad('credentialId required');
  // Verify the credential resolves for this org BEFORE persisting the account,
  // so a mis-typed credential id fails fast instead of silently never syncing.
  // The email address is DERIVED from the resolved credential when the caller
  // does not supply one, so the onboarding "connect" flow only needs a picked
  // credential (the browser never sees the secret username, so it cannot send it).
  //
  // Safe-by-default: a new account is NEVER auto-populated with every
  // discovered mailbox folder. For a crucial inbox, silently pulling Sent,
  // Archive, and every custom folder on first connect is a bigger blast
  // radius than the human asked for. The default is INBOX only; the human
  // opts into more folders afterwards via hAvailableFolders/hUpdateAccountFolders.
  // An explicit `folders` array on the request body is still honoured (a
  // caller who already knows what it wants is not "everything by default").
  let explicitFolders = Array.isArray(folders) && folders.length ? folders : null;
  let finalEmail = (emailAddress || '').trim() || null;
  let cred;
  try {
    cred = await (deps.resolveCredential || defaultResolve)(ctx.orgId, credentialId);
    if (!cred.imap_host || !cred.username || !cred.password) return bad('credential_incomplete: email_account needs imap_host, username, password', 422);
    if (!finalEmail) finalEmail = cred.username || cred.from || null;
    if (!finalEmail) return bad('credential has no username/from to derive the mailbox address; pass emailAddress', 422);
  } catch (e) {
    return bad(`credential check failed: ${e.message}`, 422);
  }
  const existed = store.getAccountByAddress(ctx.orgId, finalEmail);
  const foreign = refuseForeignMailbox(ctx, existed);
  if (foreign) return foreign;
  // VAULT-OAUTH P2: a REAL sign-in (LOGIN + LIST) before the account is stored, not fields only,
  // so a wrong password fails here instead of as a mailbox that silently never syncs.
  const login = await (deps.checkLogin || probeImapLogin)({ host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256 || null });
  if (!login || !login.ok) return bad(`imap_login_failed: ${(login && login.reason) || 'the mail server did not accept the sign-in'}`, 422);
  const account = store.createAccount({
    orgId: ctx.orgId,
    credentialId,
    emailAddress: finalEmail,
    displayName: displayName || null,
    folders: explicitFolders || ['INBOX'],
    createdBy: ctx.userId || ctx.principal || null,
    // AQ-1C: the authenticated person connecting owns it (ctx / trusted invocation, never the body).
    ownerUserId: ctx.principal || null,
  });
  // codex F15: reconnecting (e.g. after a credential repair) must clear any
  // retirement/backoff so sync can resume — otherwise retired folders stay dead
  // with no recovery path.
  if (existed) store.clearRetirement(ctx.orgId, account.id);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.account.connect', corr: account.id, payload: { orgId: ctx.orgId, emailAddress: finalEmail } });
  return ok({ account: redactAccount(account) });
}

async function hDeleteAccount(ctx, deps) {
  const removed = store.deleteAccount(ctx.orgId, ctx.params.accountId);
  if (!removed) return bad('account not found', 404);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.account.disconnect', corr: ctx.params.accountId, payload: { orgId: ctx.orgId } });
  return ok({ removed: true });
}

/**
 * List the REAL mailbox folders available on the account's IMAP server (not
 * the account's currently-synced `folders` list). This is the picker source
 * for the human to opt into more folders after the safe INBOX-only default —
 * resolves the credential the SAME way hSync does, so a bad/rotated
 * credential fails with a clear error rather than a silent empty list.
 */
async function hAvailableFolders(ctx, deps) {
  const account = store.getAccount(ctx.orgId, ctx.params.accountId);
  if (!account) return bad('account not found', 404);
  let cred;
  try {
    cred = await resolveAccountCred(deps, ctx.orgId, account);
    if (!cred.imap_host || !cred.username || !cred.password) return bad('credential_incomplete', 422);
  } catch (e) {
    return bad(`credential check failed: ${e.message}`, 422);
  }
  let folders;
  try {
    folders = await (deps.listFolders || listFolders)({ host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256 });
  } catch (e) {
    return bad(`imap folder list failed: ${e.message}`, 502);
  }
  deps.audit?.({ type: 'action', intent: 'quox.inbox.folders.list', corr: account.id, payload: { orgId: ctx.orgId, count: folders.length } });
  return ok({ folders });
}

/**
 * Human opts an account into a specific set of folders to sync (the write
 * side of the safe-by-default INBOX-only connect flow). Replaces the whole
 * set rather than appending, matching the picker UI (checked = synced).
 */
async function hUpdateAccountFolders(ctx, deps) {
  const { folders } = ctx.body || {};
  const account = store.getAccount(ctx.orgId, ctx.params.accountId);
  if (!account) return bad('account not found', 404);
  let updated;
  try {
    updated = store.updateAccountFolders(ctx.orgId, ctx.params.accountId, folders);
  } catch (e) {
    return bad(e.message, 422);
  }
  if (!updated) return bad('account not found', 404);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.account.folders_update', corr: account.id, payload: { orgId: ctx.orgId, folders } });
  return ok({ account: redactAccount(updated) });
}

/**
 * quox#1504: set or clear an account's TLS certificate pin (SHA-256 of the
 * server's leaf certificate). Admin-only at the route (the ONE requireHuman
 * gate), org-scoped here (a cross-org accountId is a 404 and writes nothing),
 * audited like every other account change. A pin is the ONLY way to trust a
 * self-signed / private-CA server: there is no "skip verification" option.
 */
async function hSetAccountTlsPin(ctx, deps) {
  const account = store.getAccount(ctx.orgId, ctx.params?.accountId);
  if (!account) return bad('account not found', 404);
  const body = ctx.body || {};
  let pin;
  if (body.clear === true) pin = null;
  else if (body.sha256 != null && String(body.sha256).trim() !== '') {
    try { pin = normalizeTlsPin(body.sha256); } catch (e) { return bad(e.message, 400); }
  } else return bad('sha256 (64 hex characters, colons optional) or clear:true required', 400);
  const previous = account.tlsPinSha256 ?? null;
  const updated = store.setAccountTlsPin(ctx.orgId, account.id, pin);
  if (!updated) return bad('account not found', 404);
  // A new trust decision deserves an immediate retry, not a wait out the backoff.
  store.clearRetirement(ctx.orgId, account.id);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.account.tls_pin', corr: account.id, payload: { orgId: ctx.orgId, sha256: pin, previous, by: ctx.userId || null } });
  return ok({ account: redactAccount(updated) });
}

async function hListMessages(ctx) {
  const { accountId = null, zone = null, folder = null, limit = 50, offset = 0, sort = 'newest' } = ctx.query || {};
  // AQ-1C: a named accountId was authorized by withOwnership (or names no mailbox in this
  // org: an honest 404, never an empty page that hides whether it exists elsewhere); with
  // none, only readable mailboxes.
  if (accountId && !store.getAccount(ctx.orgId, accountId)) return bad('account not found', 404);
  const accountIds = accountId ? null : readableIds(ctx);
  // AQ-9E-9 (folder read surface): `folder` is either a literal stored path or a
  // logical role (sent | archive | inbox, case-insensitive). Resolve a role to a
  // real path HERE, before the store query, so listMessages only ever sees a
  // literal equality. An unmapped role returns an explicit empty result with a
  // note, never a 500, and never a silent all-folders read.
  const fr = resolveFolderRequest(ctx.orgId, accountId, folder, readableIds(ctx));
  if (fr.kind === 'need-account') return bad('accountId is required to resolve the logical folder role', 400);
  if (fr.kind === 'unknown-role') {
    return ok({ messages: [], zones: store.countByZone(ctx.orgId, accountId, { accountIds }), folderResolved: null, note: `no ${fr.role} folder known for this account yet` });
  }
  const folderResolved = fr.kind === 'path' ? fr.folder : null;
  // A zone view with no explicit folder is a triage read, incoming-only, so
  // Sent/Archive mail never shows under focus/fyi/auto/screened. When a folder
  // IS requested (incl. folder:"sent") the user asked for that folder verbatim.
  const excludeSpecialFolders = Boolean(zone) && fr.kind === 'none';
  const messages = store.listMessages(ctx.orgId, { accountId, accountIds, zone, folder: folderResolved, excludeSpecialFolders, limit: Number(limit), offset: Number(offset), sort });
  const zones = store.countByZone(ctx.orgId, accountId, { accountIds });
  const resp = { messages: contactIdentity.enrichMessages(ctx.orgId, messages), zones };
  if (fr.kind !== 'none') resp.folderResolved = folderResolved;
  return ok(resp);
}

/**
 * INBOXQ-AGENT (P2b): bounded keyword/field search, the one query path BOTH
 * the UI and the `inbox_search` agent tool use (INBOXQ_AGENT_DESIGN.md §A) —
 * so "find wordfence mail" always means the same thing regardless of who
 * asked. Echoes a normalised `matchSpec` back so a caller (the tool) can hand
 * the EXACT same spec to `inbox_propose_move`, which re-runs this search at
 * propose time and freezes the result — the batch-approval mechanism.
 */
async function hSearchMessages(ctx, deps) {
  const { accountId, from, fromDomain, subject, text, zone, folder, flag, sinceTs, beforeTs, limit, sort = 'newest' } = ctx.query || {};
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  // GMAIL: the UI's folder rows ARE labels, so a `folder` selection on a Gmail
  // account is a LABEL filter, not a physical-folder filter (every Gmail message
  // lives in [Gmail]/All Mail). Route it to the label filter instead.
  const gmail = isGmailAccount(account);
  let labelFilter = null;
  let folderFilter = null;
  if (gmail) {
    labelFilter = folder || null;
  } else {
    // Non-Gmail: resolve a logical folder role ('sent'|'archive'|'inbox') to its
    // real stored path via the SAME helper hListMessages uses, so inbox_search
    // folder:"sent" filters the real \Sent mailbox. An unmapped role is an
    // explicit empty result (never a silent all-folders read), matching list.
    const fr = resolveFolderRequest(ctx.orgId, accountId, folder);
    if (fr.kind === 'unknown-role') {
      return ok({ total: 0, messages: [], folderResolved: null, note: `no ${fr.role} folder known for this account yet`, matchSpec: { accountId, from: from || null, fromDomain: fromDomain || null, subject: subject || null, text: text || null, zone: zone || null, folder: null, label: null, flag: flag || null } });
    }
    folderFilter = fr.kind === 'path' ? fr.folder : null;
  }
  // The date window uses ABSOLUTE epoch-ms bounds, so carrying it in matchSpec is
  // freeze-safe: a later inbox_propose_move re-runs this exact search and gets the
  // identical set (a relative "this week" would drift, an absolute bound never does).
  const sinceBound = sinceTs == null ? null : Number(sinceTs);
  const beforeBound = beforeTs == null ? null : Number(beforeTs);
  const matchSpec = {
    accountId,
    from: from || null, fromDomain: fromDomain || null, subject: subject || null,
    text: text || null, zone: zone || null, folder: folderFilter, label: labelFilter, flag: flag || null,
    sinceTs: Number.isFinite(sinceBound) ? sinceBound : null,
    beforeTs: Number.isFinite(beforeBound) ? beforeBound : null,
  };
  const { total, messages } = store.searchMessages(ctx.orgId, {
    accountId, from, fromDomain, subject, text, zone, folder: folderFilter, label: labelFilter, flag, sort,
    sinceTs: matchSpec.sinceTs, beforeTs: matchSpec.beforeTs,
    limit: limit !== undefined ? Number(limit) : 50,
  });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.search', corr: accountId, payload: { orgId: ctx.orgId, total, matchSpec } });
  return ok({ total, messages: contactIdentity.enrichMessages(ctx.orgId, messages), matchSpec });
}

/**
 * AQ-9E-12 "waiting on reply": GET /inboxq/waiting. Mail the person SENT more
 * than `days` (default 3) days ago that no inbound message has answered (see
 * store.waitingOnReply for the reply match). `accountId` is optional: named,
 * it was authorized by withOwnership (a mailbox in this org the person cannot
 * read is a 404 before this runs) and an unknown one is an honest 404; omitted,
 * the read spans ONLY the person's readable mailboxes (a single-mailbox user
 * gets theirs, nobody gets a mailbox they cannot read).
 */
const WAITING_DEFAULT_DAYS = 3;
const WAITING_MAX_DAYS = 3650;
async function hWaitingOnReply(ctx, deps = {}) {
  const { accountId = null, days, limit } = ctx.query || {};
  let olderThanDays = WAITING_DEFAULT_DAYS;
  if (days != null && String(days).trim() !== '') {
    olderThanDays = Number(days);
    if (!Number.isFinite(olderThanDays) || olderThanDays < 0 || olderThanDays > WAITING_MAX_DAYS) {
      return bad(`days must be a number from 0 to ${WAITING_MAX_DAYS}`);
    }
  }
  let safeLimit = 50;
  if (limit != null && String(limit).trim() !== '') {
    safeLimit = Number(limit);
    if (!Number.isInteger(safeLimit) || safeLimit <= 0) return bad('limit must be a positive whole number');
  }
  if (accountId && !store.getAccount(ctx.orgId, accountId)) return bad('account not found', 404);
  const accountIds = accountId ? [String(accountId)] : readableIds(ctx);
  const now = Date.now();
  const { total, messages } = store.waitingOnReply(ctx.orgId, {
    accountIds, olderThanTs: now - olderThanDays * 86400000, limit: safeLimit, now,
  });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.waiting', corr: accountId || null, payload: { orgId: ctx.orgId, total, olderThanDays } });
  return ok({ total, messages, olderThanDays });
}

/**
 * Fetch a single message's full detail, INCLUDING the (bounded) body captured
 * at sync time. Distinct from hListMessages, whose store.listMessages call
 * deliberately excludes body_html/body_text so list responses stay
 * snippet-sized — this is the only read path that returns the body.
 */
async function hGetMessage(ctx, deps) {
  const msg = store.getMessage(ctx.orgId, ctx.params.id);
  if (!msg) return bad('message not found', 404);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.message.read', corr: msg.id, payload: { orgId: ctx.orgId } });
  return ok({ message: contactIdentity.enrichMessage(ctx.orgId, msg) });
}

/**
 * P1c: on-demand body fetch for a single stored message that has none —
 * either it was ingested before P1b shipped body capture, or synced before
 * that column existed. INSERT OR IGNORE means a plain re-sync never
 * backfills these rows, so this route re-opens IMAP for the ONE message the
 * human is actually reading right now, resolving the credential the SAME way
 * hSync does. A message that already has a body is a no-op (no IMAP call).
 *
 * AQ-9E P1 (move-identity fix): a stored row's (folder, uid) pair is only
 * trustworthy for a direct uid fetch when uid is resolved. When an
 * interactive move left it unresolved (uid: null — see updateMessageFolder),
 * the message is re-resolved within its stored folder by its stable RFC
 * Message-ID instead of guessing a uid. Either way, once a candidate body is
 * fetched its Message-ID is checked against the row's own message_id (when
 * one is known): a mismatch (or a case where identity cannot be confirmed
 * after a move) is refused rather than risked — never store or return a body
 * that might belong to a different message.
 */
async function hFetchMessageBody(ctx, deps) {
  const msg = store.getMessage(ctx.orgId, ctx.params.id);
  if (!msg) return bad('message not found', 404);
  if (msg.bodyHtml || msg.bodyText) {
    return ok({ message: msg });
  }
  const account = store.getAccount(ctx.orgId, msg.accountId);
  if (!account) return bad('account not found', 404);
  let cred;
  try {
    cred = await resolveAccountCred(deps, ctx.orgId, account);
    if (!cred.imap_host || !cred.username || !cred.password) return bad('credential_incomplete', 422);
  } catch (e) {
    return bad(`credential check failed: ${e.message}`, 422);
  }

  let found;
  if (msg.uid == null) {
    // The location is unresolved (an interactive move whose server gave no
    // COPYUID mapping). Never guess a uid after a move; a message_id is
    // REQUIRED to safely re-resolve it, otherwise this is an honest dead end.
    if (!msg.messageId) {
      return bad('message location unresolved after a move, and no message_id to re-resolve by; a resync is needed', 409);
    }
    try {
      const results = await (deps.fetchByMessageId || fetchByMessageId)({
        host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
        folder: msg.folder, messageId: msg.messageId,
      });
      found = (results || [])[0] || null;
    } catch (e) {
      return bad(`fetch failed: ${e.message}`, 502);
    }
  } else {
    let fetched;
    try {
      fetched = await (deps.fetchByUids || fetchByUids)({
        host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
        folder: msg.folder, uids: [msg.uid],
      });
    } catch (e) {
      return bad(`fetch failed: ${e.message}`, 502);
    }
    found = fetched.find((m) => Number(m.uid) === Number(msg.uid)) || null;
  }

  if (!found || (!found.bodyHtml && !found.bodyText)) {
    return bad('message body not available from the mail server', 502);
  }
  // Identity check: when the row carries a message_id, the fetched message's
  // message_id MUST match exactly, or the body is refused (never a
  // wrong-but-successful result). A row with no message_id and an already-
  // resolved uid falls through unchecked, same pre-existing behaviour as
  // before this fix for messages genuinely lacking a Message-ID header.
  if (msg.messageId) {
    if (!found.messageId || found.messageId !== msg.messageId) {
      return bad('message identity could not be confirmed; refusing to return a possibly mismatched body', 409);
    }
  }
  store.updateMessageBody(ctx.orgId, msg.id, { bodyHtml: found.bodyHtml, bodyText: found.bodyText, attachments: found.attachments, security: found.security, phishingRisk: found.phishingRisk });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.message.fetch_body', corr: msg.id, payload: { orgId: ctx.orgId } });
  return ok({ message: store.getMessage(ctx.orgId, msg.id) });
}

/**
 * P1c: bulk backfill for an account's already-stored, still-bodyless
 * messages (the ~370 pre-P1b rows). Bounded per call (default 50, hard cap
 * 100) and grouped by folder so each folder is one IMAP connection/fetch
 * rather than one per message. A per-folder IMAP failure is caught so the
 * other folders still process; the failed rows simply stay in the
 * "remaining" count for a retry.
 */
async function hBackfillBodies(ctx, deps) {
  const { accountId, limit = 50 } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const safeLimit = Math.max(1, Math.min(Math.floor(Number(limit)) || 50, 100));

  const rows = store.listMessagesMissingBody(ctx.orgId, accountId, { limit: safeLimit });
  const byFolder = new Map();
  for (const r of rows) {
    if (!byFolder.has(r.folder)) byFolder.set(r.folder, []);
    byFolder.get(r.folder).push(r);
  }

  let backfilled = 0;
  if (byFolder.size > 0) {
    let cred;
    try {
      cred = await resolveAccountCred(deps, ctx.orgId, account);
    } catch {
      cred = null;
    }
    if (cred && cred.imap_host && cred.username && cred.password) {
      for (const [folder, folderRows] of byFolder) {
        try {
          const fetched = await (deps.fetchByUids || fetchByUids)({
            host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
            folder, uids: folderRows.map((r) => r.uid),
          });
          const byUid = new Map(fetched.map((m) => [Number(m.uid), m]));
          for (const r of folderRows) {
            const found = byUid.get(Number(r.uid));
            if (found && (found.bodyHtml || found.bodyText)) {
              store.updateMessageBody(ctx.orgId, r.id, { bodyHtml: found.bodyHtml, bodyText: found.bodyText, attachments: found.attachments, security: found.security, phishingRisk: found.phishingRisk });
              backfilled += 1;
            }
          }
        } catch (e) {
          // A single folder's IMAP failure must not abort the other folders —
          // its rows simply stay counted in `remaining` for a later retry.
          console.error(`[inboxq] backfill-bodies: folder "${folder}" failed:`, e?.message);
        }
      }
    }
  }

  const remaining = store.countMessagesMissingBody(ctx.orgId, accountId);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.messages.backfill_bodies', corr: accountId, payload: { orgId: ctx.orgId, backfilled, remaining } });
  return ok({ backfilled, remaining });
}

async function hZones(ctx) {
  const accountId = ctx.query?.accountId || null;
  return ok({ zones: store.countByZone(ctx.orgId, accountId, { accountIds: accountId ? null : readableIds(ctx) }) });
}

/**
 * FIX-2 (owner 2026-10-07): the FULL manual-sync pipeline for one account —
 * (1) discover every real folder, (2) forward-pull + classify new mail,
 * (3) a bounded backfill nudge toward the whole mailbox, (4) reflect external
 * deletes/moves/read-state. Each step is isolated so one failing never aborts
 * the rest. This is what the Sync button now runs (previously it did only step
 * 2 on INBOX). reconcileIntervalMs:0 forces reflection on an explicit sync.
 */
async function runFullSync(orgId, account, deps = {}) {
  const resolveCredential = (acc) => (deps.resolveCredential || defaultResolve)(acc.orgId, acc.credentialId);
  const llm = typeof deps.llmForOrg === 'function' ? deps.llmForOrg(orgId) : (deps.llm || null);
  let hydrated = account;
  const result = {};
  try {
    const disc = await reconcileAccountFolders({ store, account: hydrated, resolveCredential, listFoldersDetailed: deps.listFoldersDetailed });
    if (disc && Array.isArray(disc.folders)) hydrated = { ...hydrated, folders: disc.folders };
    result.discovery = disc;
  } catch (e) { result.discoveryError = e?.message || String(e); }
  try {
    result.summary = await syncAccount({
      store, account: hydrated, resolveCredential,
      fetchSince: deps.fetchSince || fetchSince, classify: deps.classify || classify, llm,
      budget: { remaining: deps.perSyncLlmBudget ?? 25 }, now: deps.now || Date.now(),
      moveMessages: deps.moveMessages || moveMessages,
    });
  } catch (e) { result.syncError = e?.message || String(e); }
  try { result.backfill = await backfillAccount({ store, account: hydrated, resolveCredential, indexOlder: deps.indexOlder, now: deps.now || Date.now() }); } catch (e) { result.backfillError = e?.message || String(e); }
  try { result.reconcile = await reconcileAccountPresence({ store, account: hydrated, resolveCredential, fetchFolderState: deps.fetchFolderState, reconcileIntervalMs: 0, now: deps.now || Date.now() }); } catch (e) { result.reconcileError = e?.message || String(e); }
  return result;
}

async function hSync(ctx, deps) {
  const accountId = ctx.body?.accountId || ctx.params?.accountId;
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);

  // Inline mode (tests / callers that need the result synchronously).
  if (deps.inline && deps.incremental) {
    // Search/watch path: fetch only UIDs newer than the stored cursor, store them with rule-based triage (no inline LLM),
    // and return. Discovery, LLM-budgeted triage, backfill and reflection run detached AFTERWARDS.
    const resolveCredential = (acc) => (deps.resolveCredential || defaultResolve)(acc.orgId, acc.credentialId);
    const pipeline = {};
    try {
      pipeline.summary = await syncAccount({
        store, account, resolveCredential,
        fetchSince: deps.fetchSince || fetchSince, classify: deps.classify || classify, llm: null,
        budget: null, now: deps.now || Date.now(), moveMessages: deps.moveMessages || moveMessages,
      });
    } catch (e) { pipeline.syncError = e?.message || String(e); }
    const bgKey = `${ctx.orgId}:${account.id}`;
    if (!pipeline.syncError && !inFlightSync.has(bgKey)) {
      inFlightSync.add(bgKey);
      setImmediate(() => {
        runFullSync(ctx.orgId, account, deps)
          .catch((e) => console.error('[inboxq] post-sync maintenance failed:', e?.message || e))
          .finally(() => inFlightSync.delete(bgKey));
      });
    }
    deps.audit?.({ type: 'action', intent: 'quox.inbox.sync', corr: account.id, payload: { orgId: ctx.orgId, incremental: true, folders: pipeline.summary?.folders } });
    return ok({ summary: pipeline.summary, pipeline });
  }
  if (deps.inline) {
    const result = await runFullSync(ctx.orgId, account, deps);
    deps.audit?.({ type: 'action', intent: 'quox.inbox.sync', corr: account.id, payload: { orgId: ctx.orgId, folders: result.summary?.folders } });
    return ok({ summary: result.summary, pipeline: result, lastError: store.getAccount(ctx.orgId, account.id)?.lastError ?? null });
  }

  // Prod: run the full pipeline DETACHED so the request returns at once — a big
  // mailbox (discovery + backfill + reflection) never hangs the request or holds
  // the event loop for the whole duration. In-flight guard stops stacked runs.
  const key = `${ctx.orgId}:${account.id}`;
  if (inFlightSync.has(key)) return ok({ started: false, status: 'already_syncing' });
  inFlightSync.add(key);
  runFullSync(ctx.orgId, account, deps)
    .catch((e) => console.error('[inboxq] manual full sync failed:', e?.message || e))
    .finally(() => inFlightSync.delete(key));
  deps.audit?.({ type: 'action', intent: 'quox.inbox.sync', corr: account.id, payload: { orgId: ctx.orgId, started: true } });
  return ok({ started: true, status: 'syncing' });
}

/**
 * Live sync progress (self-audit gap d). The detached full sync returns
 * {started:true} at once, so the UI had only blind timed reloads and the owner
 * saw no sign it was working ("I feel like it did nothing"). This read-only
 * endpoint lets the dashboard poll real progress: whether a run is in flight
 * (inFlightSync), how many messages are stored so far, and how many of the
 * account's folders have finished backfilling. Cheap counts, no IMAP calls.
 */
async function hSyncStatus(ctx) {
  const accountId = ctx.query?.accountId || ctx.params?.accountId;
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const syncing = inFlightSync.has(`${ctx.orgId}:${account.id}`);
  const stored = store.countMessages(ctx.orgId, accountId);
  const states = store.listFolderStates(ctx.orgId, accountId);
  const syncedFolders = Array.isArray(account.folders) ? account.folders.length : 0;
  const total = Math.max(syncedFolders, states.length);
  const backfilled = states.filter((s) => s.backfillDone).length;
  // quox#1504: never present a failing mailbox as merely empty.
  const folderErrors = states.filter((s) => s.lastError).map((s) => ({
    folder: s.folder, error: s.lastError, consecutiveFailures: s.consecutiveFailures ?? 0,
    retired: Boolean(s.retired), nextAttemptAt: s.nextAttemptAt ?? null,
  }));
  // AQ-9E-9 (folder read surface): ADDITIVE per-folder view — the stored count per
  // real folder merged with its reconcile state. Union of folders that have stored
  // mail and folders that have a sync-state row, so a folder that errored before it
  // stored anything still shows. The pre-existing fields above are left untouched.
  const storedByFolder = new Map(store.countMessagesByFolder(ctx.orgId, accountId).map((r) => [r.folder, r.count]));
  const stateByFolder = new Map(states.map((s) => [s.folder, s]));
  const perFolder = [...new Set([...storedByFolder.keys(), ...stateByFolder.keys()])]
    .sort((x, y) => String(x).localeCompare(String(y)))
    .map((folder) => {
      const s = stateByFolder.get(folder);
      return {
        folder,
        stored: storedByFolder.get(folder) ?? 0,
        backfillDone: Boolean(s && s.backfillDone),
        retired: Boolean(s && s.retired),
        lastError: (s && s.lastError) ?? null,
      };
    });
  return ok({
    syncing, stored, folders: { total, backfilled },
    lastError: account.lastError ?? null, lastErrorAt: account.lastErrorAt ?? null,
    waitingAlerts: account.waitingAlerts ?? null,
    tlsPinSha256: account.tlsPinSha256 ?? null, folderErrors, perFolder,
  });
}

async function hGenerateReport(ctx, deps) {
  const accountId = ctx.body?.accountId || ctx.params?.accountId;
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  // codex F11: sample the recent window, but ALSO pull every action-flagged
  // message regardless of date so future-dated spam can't push a real action
  // item out of the window and make the report falsely read "clear". Merge
  // unique by id, and tell buildReport the true total so it qualifies coverage.
  const recent = store.listMessages(ctx.orgId, { accountId, limit: 500 });
  const flagged = [
    ...store.listMessagesByFlag(ctx.orgId, { accountId, flag: 'needs_action', limit: 300 }),
    ...store.listMessagesByFlag(ctx.orgId, { accountId, flag: 'has_deadline', limit: 300 }),
    ...store.listMessagesByFlag(ctx.orgId, { accountId, flag: 'review', limit: 300 }),
  ];
  const byId = new Map();
  for (const m of [...recent, ...flagged]) byId.set(m.id, m);
  const messages = [...byId.values()];
  const totalStored = store.countMessages(ctx.orgId, accountId);
  const { bodyMd, counts, refs, structured } = buildReport({ account, messages, totalStored });
  const report = store.saveReport({ orgId: ctx.orgId, accountId, reportDate: new Date().toISOString().slice(0, 10), bodyMd, counts: { ...counts, refs }, structured });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.report', corr: report.id, payload: { orgId: ctx.orgId, counts } });
  return ok({ report });
}

async function hLatestReport(ctx) {
  const accountId = ctx.query?.accountId;
  if (!accountId) return bad('accountId required');
  const report = store.getLatestReport(ctx.orgId, accountId);
  return ok({ report: report || null });
}

/**
 * FND_01M7XZFFKP6SPH3S9PV9VGNNR6 (VULCAN): a watch says what one person tracks in their mail,
 * so it is shown by person, never by org. The creator (the verified principal, never a body
 * field) sees their own in full; a reader of the targeted mailbox sees watches on it in full; an
 * org-wide watch is otherwise shown only to a live HUMAN org owner/admin, as metadata only (no
 * match criteria, no notify channels, no hit counts); everyone else does not see it. A legacy
 * creatorless org-wide watch is therefore metadata for a human admin and hidden from all others.
 * -> the row to show, or null.
 */
function watchViewFor(ctx, w) {
  const principal = ctx.principal || null;
  if (!principal) return null;
  if (w.createdBy != null && w.createdBy === principal) return w;
  if (w.accountId != null) return readableIds(ctx).map(String).includes(String(w.accountId)) ? w : null;
  if (ctx.isHumanOrgAdmin === true) {
    return { id: w.id, label: w.label, createdBy: w.createdBy ?? null, active: w.active, accountId: null, metadataOnly: true };
  }
  return null;
}

async function hListWatches(ctx) {
  const watches = store.listWatches(ctx.orgId, { activeOnly: ctx.query?.activeOnly === '1' })
    .map((w) => watchViewFor(ctx, w))
    .filter(Boolean);
  return ok({ watches });
}

async function hCreateWatch(ctx, deps) {
  const { accountId = null, label, match, notify } = ctx.body || {};
  if (!label || !match) return bad('label and match required');
  // AQ-9E phase 12: a waiting-on-reply rule (noReplyDays, optional to) watches your SENT mail, so it cannot be mixed
  // with the incoming-mail fields, and `to` means nothing without it.
  if (match && typeof match === 'object' && ('noReplyDays' in match || 'to' in match)) {
    const d = match.noReplyDays;
    if (!Number.isInteger(d) || d < 1 || d > 365) return bad('noReplyDays must be a whole number of days from 1 to 365');
    const extra = Object.keys(match).filter((k) => !['noReplyDays', 'to'].includes(k) && match[k] != null && match[k] !== '');
    if (extra.length) return bad(`a no-reply watch cannot also match ${extra.join(', ')}: it watches mail you sent, not mail that arrives`);
    if (match.to != null && (typeof match.to !== 'string' || !match.to.trim() || match.to.length > 200)) return bad('to must be a short address or name');
  }
  // The verified principal (the person a delegated hop acts for), never a service or agent id: the creator rules compare
  // against it (watch visibility, FND_01M7XZFFKP6SPH3S9PV9VGNNR6).
  const watch = store.createWatch({ orgId: ctx.orgId, accountId, label, match, notify, createdBy: ctx.principal || null });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.watch.create', corr: watch.id, payload: { orgId: ctx.orgId, label } });
  return ok({ watch });
}

async function hDeleteWatch(ctx, deps) {
  const removed = store.deleteWatch(ctx.orgId, ctx.params.watchId);
  if (!removed) return bad('watch not found', 404);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.watch.delete', corr: ctx.params.watchId, payload: { orgId: ctx.orgId } });
  return ok({ deleted: true });
}

async function hSetWatchActive(ctx) {
  const { active } = ctx.body || {};
  const changed = store.setWatchActive(ctx.orgId, ctx.params.watchId, active !== false);
  if (!changed) return bad('watch not found', 404);
  return ok({ updated: true });
}

async function hListProposals(ctx) {
  const foreign = foreignAccountFilter(ctx);
  const proposals = store.listProposals(ctx.orgId, { status: ctx.query?.status || null, accountId: ctx.query?.accountId || null })
    .filter((p) => !foreign(p.accountId));
  return ok({ proposals });
}

// INBOXQ-AGENT (P2b): 'rezone'/'folder_create'/'rule' join the original
// file|block|draft set — see store.js PROPOSAL_KINDS and hResolveProposal's
// execution switch below for what each kind actually does on approve.
const PROPOSAL_KINDS = ['file', 'block', 'draft', 'rezone', 'folder_create', 'rule', 'cleanup_apply'];

// AQ-9E-14: the shared Approvals queue edges. Inert until server.js wires them with
// configureApprovalsQueue (the HTTP routes AND the agent tools in lib/inboxqTools.js then
// both mirror); deps.createApprovalItem / deps.closeApprovalItem override per call (tests).
const approvalsQueueHooks = { createApprovalItem: null, closeApprovalItem: null, notifyApprovalNotApplied: null, closeApprovalItemAsWithdrawn: null };
function configureApprovalsQueue({ createApprovalItem = null, closeApprovalItem = null, notifyApprovalNotApplied = null, closeApprovalItemAsWithdrawn = null } = {}) {
  approvalsQueueHooks.createApprovalItem = typeof createApprovalItem === 'function' ? createApprovalItem : null;
  approvalsQueueHooks.closeApprovalItem = typeof closeApprovalItem === 'function' ? closeApprovalItem : null;
  approvalsQueueHooks.notifyApprovalNotApplied = typeof notifyApprovalNotApplied === 'function' ? notifyApprovalNotApplied : null;
  approvalsQueueHooks.closeApprovalItemAsWithdrawn = typeof closeApprovalItemAsWithdrawn === 'function' ? closeApprovalItemAsWithdrawn : null;
}

/** The internal path auth's /respond calls back on after a person decides the card. */
function proposalDecidedCallbackPath(proposalId) {
  return `/api/internal/inboxq/proposals/${encodeURIComponent(proposalId)}/decided`;
}

/**
 * AQ-9E-14: mint ONE Approvals card for a proposal and link it (approval_item_id). The card
 * is assigned to the mailbox OWNER (the only person InboxQ lets decide it) and carries the
 * callback that decides the same record. A mint failure never loses the proposal: it stays
 * visible in InboxQ with no card, and the failure is audited. -> the item id or null.
 */
async function mirrorProposalToApprovals(ctx, deps, account, proposal, { title, bodyMd, priority = 'normal', payload = {}, what }) {
  const mint = typeof deps.createApprovalItem === 'function' ? deps.createApprovalItem : approvalsQueueHooks.createApprovalItem;
  if (typeof mint !== 'function') return null;
  const failed = (reason) => {
    deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.approval_mirror_failed', corr: proposal.id, payload: { orgId: ctx.orgId, kind: proposal.kind, reason: String(reason || 'unknown').slice(0, 200) } });
    return null;
  };
  const owner = ownership.ownerOf(account);
  // An unclaimed mailbox has no owner, and only the owner may decide its proposals: a card
  // nobody can act on is noise, so none is filed.
  if (!owner) return failed('mailbox has no owner');
  let itemId = null;
  try {
    itemId = await mint({
      orgId: ctx.orgId, kind: 'approval', title, bodyMd, priority, assigneeUserId: owner,
      payload: {
        ...payload,
        source: 'inboxq', proposalId: proposal.id, kind: proposal.kind, what,
        callback_url: proposalDecidedCallbackPath(proposal.id),
        action_params: { org_id: ctx.orgId, proposal_id: proposal.id },
      },
    });
  } catch (e) {
    return failed(e && e.message);
  }
  if (!itemId) return failed('mint returned no item id');
  // Link only while still undecided (never flip a decided proposal back to 'proposed').
  if (!store.setProposalStatus(ctx.orgId, proposal.id, 'proposed', { approvalItemId: itemId, expectedStatus: 'proposed' })) {
    return failed('proposal was decided before its card was linked');
  }
  return itemId;
}

// AQ-9E-13b: a bulk cleanup apply moves the frozen set in internal batches so a
// large cleanup never issues one giant IMAP MOVE. Overridable via deps.chunkSize
// for tests. Undo reverses in the same chunk size.
const CLEANUP_CHUNK = 200;
// AQ-9E-13b: a cleanup run can be undone for 7 days after it was applied.
const CLEANUP_UNDO_WINDOW_MS = 7 * 86400000;

// AQ-9E-13 M1 (step-up gate): approving a cleanup_apply that moves a large batch
// (more than this many messages) OR targets a destructive Trash/Junk folder needs
// a human step-up PIN. A smaller move to a normal folder does not. The PIN is the
// gate, NOT a second approver — the mailbox owner (any org role) may self-approve with their PIN.
const CLEANUP_STEP_UP_COUNT = 100;

// AQ-9E-13 L3 (bounded audit): the durable WARD envelope for a cleanup carries
// COUNTS plus at most this many message ids — never the full skips/failures
// arrays (up to CLEANUP_MAX) and never any IMAP error string.
const AUDIT_ID_CAP = 50;

/**
 * AQ-9E-13 M1: reuse the SAME shared step-up verifier the proposals/checkpoint
 * paths use (services/shared/stepUpToken.cjs, or the image's services-shared
 * layout). FAILS CLOSED if the verifier cannot be loaded, exactly like
 * services/collector/utils/stepUp.js does.
 */
function loadStepUpVerifier() {
  for (const p of ['../../shared/stepUpToken.cjs', '../../services-shared/stepUpToken.cjs']) {
    try { return require(p); } catch (_e) { /* try the other layout */ }
  }
  return { verifyStepUpHeader: () => ({ ok: false, reason: 'verifier_unavailable' }), stepUpEnforced: () => true };
}

/**
 * AQ-9E-13 M1: verify the request's step-up token for the 'approve' scope and
 * report whether enforcement is on for this org. Request-bound (header + the
 * current principal), so it lives in the route wrapper and is passed to the
 * handler via ctx.verifyStepUp; unit tests inject a stub instead. Returns
 * { ok, reason, enforced } — never throws.
 */
function defaultVerifyStepUp({ req, orgId, userId, scope = 'approve' }) {
  const { verifyStepUpHeader, stepUpEnforced } = loadStepUpVerifier();
  const chk = verifyStepUpHeader(req, {
    userId, sessionId: (req && req.user && req.user.session_id) || null,
    orgId, scope, secret: process.env.JWT_SECRET,
  });
  let enforced = stepUpEnforced();
  try {
    const { orgStepUpSetting } = require('../../utils/stepUp.js');
    const s = orgStepUpSetting(orgId);
    if (s === 'true' || s === 'false') enforced = s === 'true';
  } catch (_e) { /* no org setting resolvable — the env/default decides */ }
  return { ok: Boolean(chk && chk.ok), reason: (chk && chk.reason) || null, enforced };
}

// AQ-9E-13 M1: a destination path that is a Trash / Junk / Spam / Deleted-items
// folder (incl. the Gmail [Gmail]/Trash and [Gmail]/Spam forms). Matching the
// path name is the signal we have at apply time: neither inboxq_folders nor the
// per-account special_folders map (which carries only sent/archive) persists the
// IMAP special-use \Trash / \Junk flags today. VULCAN 2026-11-14 LOW: the proper
// fix is to persist those flags during folder discovery and check them FIRST,
// keeping these names as a fallback — tracked as a 13-series follow-up (needs a
// schema column + discovery wiring, out of scope for 13b). Until then we widen
// the name match to the common localised Trash leaf names so a move into, e.g.,
// Papierkorb or Corbeille still trips the PIN. A false positive here only costs
// an extra (safe-side) PIN prompt; a false negative would skip the gate.
const TRASH_JUNK_LEAF = new Set([
  // English
  'trash', 'junk', 'spam', 'bin', 'deleted', 'deleted items', 'deleted messages',
  // German
  'papierkorb', 'gelöscht', 'geloescht', 'gelöschte elemente',
  // French
  'corbeille', 'indésirables', 'indesirables', 'courrier indésirable', 'pourriels',
  // Spanish
  'papelera', 'elementos eliminados', 'correo no deseado',
  // Italian
  'cestino', 'posta indesiderata',
  // Portuguese
  'lixeira', 'lixo', 'itens excluídos', 'itens excluidos',
  // Dutch
  'prullenbak', 'prullenmand', 'ongewenst',
  // Nordic
  'papperskorg', 'papirkurv', 'roskakori', 'skräp', 'skrap',
  // Russian (Cyrillic)
  'корзина', 'спам', 'удалённые', 'удаленные',
]);
function destIsTrashOrJunk(destFolder) {
  if (!destFolder) return false;
  const path = String(destFolder);
  const leaf = (path.split(/[\/.]/).filter(Boolean).pop() || path).trim().toLowerCase();
  return TRASH_JUNK_LEAF.has(leaf);
}

/**
 * AQ-9E-13 L3: a bounded view of a cleanup outcome for the durable WARD
 * envelope — counts plus at most AUDIT_ID_CAP message ids, and NO per-message
 * IMAP error text. The HTTP response to the admin still carries the full
 * failures/skips detail; only the receipt is capped.
 */
function boundedCleanupAudit({ moved = 0, failed = 0, skipped = 0, failures = [], skips = [] } = {}) {
  const failedIds = (Array.isArray(failures) ? failures : [])
    .slice(0, AUDIT_ID_CAP)
    .map((f) => f && (f.messageId || f.moveId))
    .filter(Boolean);
  const skippedIds = (Array.isArray(skips) ? skips : [])
    .slice(0, AUDIT_ID_CAP)
    .map((s) => s && (s.moveId || (s.folder != null && s.uid != null ? `${s.folder}:${s.uid}` : null)))
    .filter(Boolean);
  return { moved, failed, skipped, failedIds, skippedIds };
}

/**
 * EMAIL-Q CLI audit (2026-11-09): a block payload is checked at CREATION, so a malformed
 * block is refused with a 400 instead of being filed as an approval that can only fail when a
 * human approves it. Accepts exactly what executeBlockProposal can run: scope sender|domain and
 * a target (or the legacy fromAddr / domain fields it also reads). -> error string or null.
 */
function blockPayloadError(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  if (!['sender', 'domain'].includes(p.scope)) return 'block payload needs scope: "sender" or "domain" ({"scope":"sender","target":"<address>"})';
  const raw = p.scope === 'domain'
    ? (p.target || p.domain || (p.fromAddr ? String(p.fromAddr).split('@')[1] : ''))
    : (p.target || p.fromAddr);
  if (!String(raw || '').trim().replace(/^@/, '')) return `block payload needs target: the ${p.scope === 'domain' ? 'domain' : 'sender address'} to block`;
  return null;
}

// AQ-9E-13 cleanup ceiling: a single cleanup freezes the FULL matched set, not
// a silent 200/500 sample. The only bound is a HARD CEILING — a rule matching
// more than this is REFUSED ("narrow the rule"), never truncated, so the frozen
// preview is always complete and the later apply moves exactly what was shown.
// Apply moves the set in internal chunks; the ceiling bounds one cleanup's size.
// Overridable via deps.cleanupMax for tests.
const CLEANUP_MAX = 5000;

/**
 * AQ-9E-13a: READ-ONLY preview of a move-rule bulk cleanup. Resolves a rule
 * (from / zone / older-than) to the FULL matched set via store.cleanupMatch,
 * resolves the destination (the `archive` role -> the account's Archive
 * special folder, or a literal folder path used as-is), freezes the complete
 * matched {folder,uid} set plus a small display sample into a durable preview
 * record, and returns { previewId, count, dest, rule, sample }. A match larger
 * than the hard ceiling (CLEANUP_MAX) is REFUSED, never truncated.
 *
 * This is strictly read-only on the MAILBOX: it performs NO IMAP move, files
 * NO approval card and runs NO apply — the frozen preview is what a later 13b
 * apply (VULCAN-reviewed) replays and re-validates. The ONLY side effect here
 * is writing the preview row. At least one match criterion is REQUIRED; a
 * no-criteria preview is refused so it can never match the whole mailbox.
 */
async function hCleanupPreview(ctx, deps = {}) {
  const { accountId: bodyAccountId, from, zone, olderThanDays, to, limit } = ctx.body || {};

  // Resolve the account: explicit, or the sole connected account the caller may READ (AQ-1C, as resolveFolderRequest:
  // an org admin sees other people's mailboxes' ownership, never their mail, so those never make the default ambiguous).
  let accountId = bodyAccountId || null;
  if (!accountId) {
    let accts = store.listAccounts(ctx.orgId) || [];
    if (Array.isArray(ctx.readableAccountIds)) {
      const readable = new Set(ctx.readableAccountIds.map(String));
      accts = accts.filter((a) => readable.has(String(a.id)));
    }
    if (accts.length === 1) accountId = accts[0].id;
    else if (accts.length === 0) return bad('no mail account connected', 404);
    else return bad('accountId required: several accounts connected, name which with --account');
  }
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);

  // At least ONE match criterion is required — never match the whole mailbox.
  const fromReq = from != null && String(from).trim() !== '' ? String(from).trim() : null;
  const zoneReq = zone != null && String(zone).trim() !== '' ? String(zone).trim() : null;
  const olderNum = (olderThanDays == null || olderThanDays === '') ? null : Number(olderThanDays);
  const hasOlder = olderNum != null && Number.isFinite(olderNum) && olderNum > 0;
  if (!fromReq && !zoneReq && !hasOlder) {
    return bad('at least one match criterion is required (from, zone, or older-than); refusing to match the whole mailbox');
  }
  if (zoneReq && !ZONES.includes(zoneReq)) {
    return bad(`invalid zone "${zoneReq}" (expected one of ${ZONES.join(', ')})`);
  }

  // The destination is required: a cleanup preview previews a MOVE, so it needs
  // a target. `archive` resolves to the account's Archive special folder; a
  // literal name is used verbatim (via the shared resolveFolderRequest helper).
  const toReq = to != null && String(to).trim() !== '' ? String(to).trim() : null;
  if (!toReq) return bad('a destination is required: --to archive or --to <FolderName>');
  const fr = resolveFolderRequest(ctx.orgId, accountId, toReq);
  if (fr.kind === 'unknown-role') {
    return bad(`this account has no ${fr.role} folder mapped yet; name a literal destination folder with --to <FolderName>`);
  }
  if (fr.kind !== 'path') return bad(`could not resolve destination "${toReq}"`);
  const dest = fr.folder;

  // Build the frozen match spec. An @domain token -> exact-domain match;
  // otherwise a sender address-or-name substring. older-than N -> an ABSOLUTE beforeTs
  // (freeze-safe: a later 13b replay gets the identical window, a relative
  // "30 days" would drift). now is injectable for deterministic tests.
  const now = deps.now || Date.now();
  let fromSub = null; let fromDomain = null;
  if (fromReq) {
    if (fromReq.startsWith('@')) fromDomain = fromReq.replace(/^@/, '');
    else fromSub = fromReq;
  }
  const beforeTs = hasOlder ? now - Math.floor(olderNum) * 86400000 : null;
  const rule = { accountId, from: fromSub, fromDomain, zone: zoneReq, olderThanDays: hasOlder ? Math.floor(olderNum) : null, beforeTs };

  // cleanupMatch is the match engine: the honest full COUNT(*) as `total`, the
  // FULL matched {folder,uid} set oldest-first up to the hard ceiling, and a
  // small display sample (default 10). Oldest-first so a sample shows the
  // stalest mail the rule caught.
  const cleanupMax = Number.isFinite(Number(deps.cleanupMax)) && Number(deps.cleanupMax) > 0 ? Math.floor(Number(deps.cleanupMax)) : CLEANUP_MAX;
  const nLimit = Math.floor(Number(limit));
  const sampleLimit = (!Number.isFinite(nLimit) || nLimit <= 0) ? 10 : nLimit;
  const { total, uids, sample, senders } = store.cleanupMatch(ctx.orgId, {
    accountId, from: fromSub, fromDomain, zone: zoneReq, beforeTs, max: cleanupMax, sampleLimit,
  });

  // A set larger than the hard ceiling is REFUSED, never truncated — a cleanup
  // must freeze a COMPLETE set so the later apply moves exactly what was shown.
  // No preview row is written on a refusal.
  if (total > cleanupMax) {
    return bad(`this rule matches ${total} messages, more than the ${cleanupMax} a single cleanup can handle; narrow the rule (a tighter sender, a specific zone, or an older cut-off)`, 400);
  }

  // total <= cleanupMax, so `uids` is the COMPLETE matched set.
  const matchedUids = uids;

  const preview = store.createCleanupPreview({ orgId: ctx.orgId, accountId, rule, destFolder: dest, matchedUids, count: total, sample, senders });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.cleanup.preview', corr: preview.id, payload: { orgId: ctx.orgId, accountId, count: total, dest, rule } });
  return ok({ previewId: preview.id, count: total, dest, rule, sample, ...(senders ? { senders } : {}) });
}

/**
 * AQ-9E-13b: does a stored message STILL match a frozen cleanup rule? This
 * mirrors store.cleanupMatch's SQL WHERE exactly (sender address-or-name substring / exact
 * @domain / zone / date_ts < beforeTs) so re-validation at apply time uses the
 * identical criteria the preview froze. A message that has drifted out of the
 * rule (re-zoned, re-dated) is skipped, never moved, at apply time.
 */
function messageMatchesRule(msg, rule) {
  if (!msg || !rule) return false;
  const addr = String(msg.fromAddr || '').toLowerCase();
  const name = String(msg.fromName || '').toLowerCase();
  if (rule.from) { const f = String(rule.from).toLowerCase(); if (!addr.includes(f) && !name.includes(f)) return false; }
  if (rule.fromDomain && !addr.endsWith(`@${String(rule.fromDomain).toLowerCase().replace(/^@/, '')}`)) return false;
  if (rule.zone && msg.zone !== rule.zone) return false;
  if (rule.beforeTs != null && Number.isFinite(Number(rule.beforeTs))) {
    if (!(Number(msg.dateTs) < Number(rule.beforeTs))) return false;
  }
  return true;
}

/**
 * AQ-9E-13b: `quox mail cleanup apply <previewId>` — the WRITE core. Gates a
 * human-approved bulk cleanup behind the SAME proposal mechanism every InboxQ
 * write kind uses: it files ONE InboxQ cleanup_apply PROPOSAL (exact count +
 * rule + destination) and MOVES NOTHING. The move happens only when a human
 * ADMIN approves that proposal through the existing resolve path
 * (`quox mail resolve <proposalId> --decision approve` -> hResolveProposal ->
 * executeCleanupApplyProposal, with the M1 step-up PIN when the move is large
 * or destructive). AQ-9E-14: the same proposal is also ONE card in the shared
 * Approvals queue (when server.js wires the mint); deciding in either place
 * decides the same record (see decideFromApprovals).
 * Org-scoped; idempotent on an already-applied preview; refuses an
 * unknown/expired/non-previewed preview.
 */
async function hCleanupApply(ctx, deps = {}) {
  const previewId = ctx.params?.previewId || ctx.body?.previewId || null;
  if (!previewId) return bad('previewId required');
  const preview = store.getCleanupPreview(ctx.orgId, previewId);
  if (!preview) return bad('cleanup preview not found', 404);

  // Idempotent / lifecycle guards. An already-applied preview is a NO-OP that
  // names the run that moved it (not an error — a double apply must be safe).
  if (preview.status === 'applied') {
    return ok({ previewId, runId: preview.runId, status: 'applied', applied: true, note: `this cleanup was already applied (run ${preview.runId})` });
  }
  if (preview.status === 'pending_apply') {
    return { status: 409, json: { error: 'a cleanup proposal for this preview is already pending; approve or deny it with quox mail resolve before filing another', previewId } };
  }
  if (preview.status !== 'previewed') {
    return { status: 409, json: { error: `cleanup preview is ${preview.status}, not open for apply`, previewId } };
  }

  const account = store.getAccount(ctx.orgId, preview.accountId);
  if (!account) return bad('account not found', 404);

  // File the InboxQ cleanup_apply proposal. payload carries the previewId the
  // approve path replays, plus the human-readable count/rule/dest for the body.
  // A --from preview also carries the distinct sender addresses it matched, so the
  // person approving sees who the mail is really from (VULCAN follow-up).
  const senders = preview.senders && Array.isArray(preview.senders.addresses) ? preview.senders : null;
  const sendersPart = senders ? { senders } : {};
  const proposal = store.createProposal({
    orgId: ctx.orgId, accountId: preview.accountId, kind: 'cleanup_apply',
    payload: { previewId, count: preview.count, dest: preview.destFolder, rule: preview.rule, ...sendersPart },
    createdBy: ctx.userId || null, createdVia: ctx.body?.createdVia || 'ui',
  });

  // Hold the preview FIRST so a second apply before the decision is refused,
  // and so the preview is already held when the Approvals card can be decided.
  // MOVE NOTHING here: the mailbox is untouched until the human approves.
  store.setCleanupPreviewStatus(ctx.orgId, previewId, 'pending_apply', { expectedStatus: 'previewed' });

  // AQ-9E-14: the SAME proposal is one record in the shared Approvals queue too.
  // Deciding there runs decideFromApprovals (same CAS, same apply); deciding in
  // InboxQ closes the card. High priority so auth's step-up gate applies to it.
  const approvalItemId = await mirrorProposalToApprovals(ctx, deps, account, proposal, {
    title: `InboxQ cleanup: move ${preview.count} message(s) to ${preview.destFolder} (${proposal.id})`,
    bodyMd: `Approve to move ${preview.count} message(s) matching ${describeRule(preview.rule)} to ${preview.destFolder} in mailbox ${account.email || account.id || preview.accountId}.${senders ? ` ${describeSenders(senders, { markdown: true })}.` : ''} This is InboxQ proposal ${proposal.id}; deciding here or with quox mail resolve decides the same record.`,
    priority: 'high',
    payload: { previewId, count: preview.count, dest: preview.destFolder, rule: preview.rule, ...sendersPart },
    what: {
      action: 'InboxQ bulk cleanup',
      target: `mailbox ${account.email || account.id || preview.accountId}`,
      summary: `move ${preview.count} message(s) matching ${describeRule(preview.rule)} to ${preview.destFolder}${senders ? `. ${describeSenders(senders)}` : ''}`,
    },
  });

  deps.audit?.({ type: 'action', intent: 'quox.inbox.cleanup.apply.proposed', corr: proposal.id, payload: { orgId: ctx.orgId, previewId, count: preview.count, dest: preview.destFolder } });
  return ok({ proposalId: proposal.id, approvalItemId, previewId, count: preview.count, dest: preview.destFolder, rule: preview.rule, approveWith: `quox mail resolve ${proposal.id} --decision approve` });
}

/**
 * AQ-9E-13 (VULCAN follow-up): the matched sender addresses of a --from preview
 * for the Approvals card, e.g. "Sender addresses matched (N): a, b and K more".
 * The addresses are sender-controlled, so they are shown INERT: control chars
 * (line breaks included) become spaces, and in the markdown body each address
 * sits in its own code span whose backtick fence is longer than any backtick run
 * inside it, so no HTML, link, emphasis or email autolink is ever interpreted.
 * The plain-text form is rendered as text by the card, never as markup.
 */
const { hiddenCharsRe } = require('../hiddenChars.js');
function describeSenders(senders, { markdown = false } = {}) {
  // C0 controls and DEL (line breaks included) become spaces; every other hidden or bidi character (the shared
  // hiddenChars class: RLO, isolates, zero-width, C1) is shown visibly as <U+XXXX> so a spoofed address stands out
  // instead of being reordered or silently normalised on the card (VULCAN on 6da86cc4c).
  const list = (Array.isArray(senders?.addresses) ? senders.addresses : []).map((a) => String(a)
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(hiddenCharsRe(), (c) => `\u27E8U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}\u27E9`));
  const total = Number.isFinite(Number(senders?.total)) ? Number(senders.total) : list.length;
  const codeSpan = (a) => {
    const longest = Math.max(0, ...(a.match(/`+/g) || []).map((r) => r.length));
    const fence = '`'.repeat(longest + 1);
    const pad = /^`|`$/.test(a) || /^ .* $/.test(a) ? ' ' : '';
    return `${fence}${pad}${a}${pad}${fence}`;
  };
  const shown = markdown ? list.map(codeSpan) : list;
  const more = total > list.length ? ` and ${total - list.length} more` : '';
  return `Sender addresses matched (${total}): ${shown.join(', ')}${more}`;
}

/** A short human-readable description of a frozen cleanup rule for a card body. */
function describeRule(rule) {
  if (!rule) return 'the cleanup rule';
  const parts = [];
  if (rule.from) parts.push(`sender ~ "${rule.from}"`);
  if (rule.fromDomain) parts.push(`domain @${rule.fromDomain}`);
  if (rule.zone) parts.push(`zone ${rule.zone}`);
  if (rule.olderThanDays) parts.push(`older than ${rule.olderThanDays} day(s)`);
  return parts.length ? parts.join(' and ') : 'the cleanup rule';
}

/**
 * AQ-9E-13b: execute an APPROVED cleanup_apply proposal. Re-validates the frozen
 * matched set at apply time (each {folder,uid} still present AND still matching
 * the rule), moves the still-valid set to the destination in internal chunks via
 * the SAME safe UID MOVE every InboxQ move uses, records each move tagged with a
 * RUN-ID (so undo can reverse exactly this run), and keeps per-message
 * {moved,failed,skipped} accounting — one IMAP error fails only that chunk's
 * messages, the rest still move. Idempotent: an already-applied preview returns
 * its existing run without moving anything again. Emits the WARD receipt
 * (quox.inbox.cleanup.apply) with runId + counts.
 */
async function executeCleanupApplyProposal(orgId, proposal, deps) {
  const previewId = proposal.payload?.previewId;
  if (!previewId) throw new Error('cleanup_apply_missing_preview');
  const preview = store.getCleanupPreview(orgId, previewId);
  if (!preview) throw new Error('cleanup_preview_not_found');
  // Idempotent: a preview already applied returns its run, moving nothing.
  if (preview.status === 'applied') {
    return { runId: preview.runId, previewId, moved: 0, failed: 0, skipped: 0, failures: [], skips: [], alreadyApplied: true };
  }
  const account = store.getAccount(orgId, preview.accountId);
  if (!account) throw new Error('account_not_found');
  const cred = await resolveAccountCred(deps, orgId, account);
  if (!cred.imap_host || !cred.username || !cred.password) throw new Error('credential_incomplete');

  // Re-validate the frozen set: gone -> skipped, drifted out of the rule ->
  // skipped. Only the still-valid, still-matching messages are moved.
  const skips = [];
  const valid = [];
  for (const { folder, uid } of (preview.matchedUids || [])) {
    const msg = store.getMessageByUid(orgId, preview.accountId, folder, uid);
    if (!msg) { skips.push({ folder, uid, reason: 'gone' }); continue; }
    if (!messageMatchesRule(msg, preview.rule)) { skips.push({ folder, uid, reason: 'no_longer_matching' }); continue; }
    valid.push(msg);
  }

  // Create the run up front so each recorded move can carry its run id, then
  // group the valid set by CURRENT source folder and move in internal chunks.
  const run = store.createCleanupRun({ orgId, accountId: preview.accountId, previewId, destFolder: preview.destFolder, createdAt: deps.now || Date.now() });
  const doMove = deps.moveMessages || moveMessages;
  const chunkSize = Number.isFinite(Number(deps.chunkSize)) && Number(deps.chunkSize) > 0 ? Math.floor(Number(deps.chunkSize)) : CLEANUP_CHUNK;

  const bySourceFolder = new Map();
  for (const m of valid) {
    if (!bySourceFolder.has(m.folder)) bySourceFolder.set(m.folder, []);
    bySourceFolder.get(m.folder).push(m);
  }

  let moved = 0;
  const failures = [];
  for (const [sourceFolder, msgs] of bySourceFolder) {
    for (let i = 0; i < msgs.length; i += chunkSize) {
      const chunk = msgs.slice(i, i + chunkSize);
      const uids = chunk.map((m) => m.uid);
      try {
        const res = await doMove({
          host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
          folder: sourceFolder, uids, targetPath: preview.destFolder,
        });
        for (const m of chunk) {
          const destUid = destUidFor(res, m.uid);
          const destUidValidity = destUidValidityOf(res);
          store.updateMessageFolder(orgId, m.id, { folder: preview.destFolder, uid: destUid, uidvalidity: destUidValidity });
          store.recordMove(orgId, {
            accountId: preview.accountId, messageId: m.id, messageRef: m.messageId || null,
            fromFolder: sourceFolder, fromUid: m.uid, fromUidvalidity: m.uidvalidity || null,
            toFolder: preview.destFolder, toUid: destUid, toUidvalidity: destUidValidity,
            kind: 'cleanup', runId: run.id, movedAt: deps.now || Date.now(),
          });
          moved += 1;
        }
      } catch (e) {
        // Isolate the failure to this chunk's messages; the rest of the batch
        // keeps going. Distinct from a skip: this is a surfaced IMAP error.
        for (const m of chunk) failures.push({ messageId: m.id, folder: sourceFolder, uid: m.uid, error: e && e.message });
      }
    }
  }

  // AQ-9E-13 L1 (partial-result honesty): the run status must reflect reality —
  // 'applied' only when nothing failed, 'partial' when some moved and some
  // failed, 'failed' when it moved NOTHING while failing. (An all-skipped run
  // moved and failed nothing: that is a clean 'applied' no-op.)
  const failed = failures.length;
  const runStatus = failed === 0 ? 'applied' : (moved > 0 ? 'partial' : 'failed');
  store.setCleanupRunCounts(orgId, run.id, { moved, failed, skipped: skips.length, status: runStatus });
  if (runStatus === 'failed') {
    // Nothing landed; release the preview so the human can retry rather than
    // leaving it falsely marked applied/held.
    store.setCleanupPreviewStatus(orgId, previewId, 'previewed', { expectedStatus: 'pending_apply' });
  } else {
    store.setCleanupPreviewStatus(orgId, previewId, 'applied', { runId: run.id });
  }
  // L3 (bounded audit): the durable receipt carries counts + capped ids only,
  // never the full failures/skips arrays or any IMAP error string.
  deps.audit?.({ type: 'action', intent: 'quox.inbox.cleanup.apply', corr: run.id, payload: { orgId, accountId: preview.accountId, runId: run.id, previewId, dest: preview.destFolder, status: runStatus, ...boundedCleanupAudit({ moved, failed, skipped: skips.length, failures, skips }) } });
  return { runId: run.id, previewId, status: runStatus, moved, failed, skipped: skips.length, failures, skips };
}

/**
 * AQ-9E-13b: `quox mail cleanup undo <runId>` — reverse exactly one cleanup
 * run's moves, back to each message's source folder, within 7 days of the
 * apply. Same safe UID MOVE + per-message {moved,failed,skipped} accounting as
 * apply (a message that moved on again, or whose destination uid cannot be
 * resolved, is skipped, not failed). Org-scoped. Refuses an unknown run, an
 * already-undone run, or a run older than the 7-day window. Emits the WARD
 * receipt (quox.inbox.cleanup.undo).
 */
async function hCleanupUndo(ctx, deps = {}) {
  const runId = ctx.params?.runId || ctx.body?.runId || null;
  if (!runId) return bad('runId required');
  const run = store.getCleanupRun(ctx.orgId, runId);
  if (!run) return bad('cleanup run not found', 404);
  if (run.status === 'undone') return { status: 409, json: { error: 'this cleanup run was already undone', runId } };
  const now = deps.now || Date.now();
  if (now - Number(run.createdAt) > CLEANUP_UNDO_WINDOW_MS) {
    return { status: 409, json: { error: 'this cleanup run is older than 7 days and can no longer be undone', runId } };
  }
  const account = store.getAccount(ctx.orgId, run.accountId);
  if (!account) return bad('account not found', 404);
  let cred;
  try {
    cred = await resolveAccountCred(deps, ctx.orgId, account);
    if (!cred.imap_host || !cred.username || !cred.password) return bad('credential_incomplete', 422);
  } catch (e) {
    return bad(`credential check failed: ${e.message}`, 422);
  }

  const doMove = deps.moveMessages || moveMessages;
  const fetchById = deps.fetchByMessageId || fetchByMessageId;
  const moves = store.listRunMoves(ctx.orgId, runId, { includeUndone: false });

  // Resolve each move's CURRENT destination uid, skipping any that moved on or
  // cannot be located, then group by original source folder so the reverse is
  // one chunked MOVE per destination.
  const skips = [];
  const byTarget = new Map(); // fromFolder -> [{ move, curUid }]
  for (const mv of moves) {
    const stored = store.getMessage(ctx.orgId, mv.messageId);
    if (!stored) { skips.push({ moveId: mv.id, reason: 'gone' }); continue; }
    if (stored.folder !== mv.toFolder) { skips.push({ moveId: mv.id, reason: 'superseded' }); continue; }
    let curUid = mv.toUid;
    if (curUid == null) {
      if (!mv.messageRef) { skips.push({ moveId: mv.id, reason: 'unresolved_location' }); continue; }
      try {
        const hits = await fetchById({ host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256, folder: mv.toFolder, messageId: mv.messageRef });
        // AQ-9E-13 L4 (undo id safety): require EXACTLY ONE Message-ID match.
        // Zero -> cannot locate; two or more -> ambiguous (a duplicated
        // Message-ID). In either case SKIP and report it; never move an
        // arbitrary one of several matches.
        const matches = Array.isArray(hits) ? hits.filter((h) => h && h.messageId === mv.messageRef && h.uid != null) : [];
        if (matches.length !== 1) { skips.push({ moveId: mv.id, reason: matches.length === 0 ? 'unresolved_location' : 'ambiguous_message_id' }); continue; }
        curUid = matches[0].uid;
      } catch (e) { skips.push({ moveId: mv.id, reason: 'reresolve_failed', error: e && e.message }); continue; }
    }
    if (!byTarget.has(mv.fromFolder)) byTarget.set(mv.fromFolder, []);
    byTarget.get(mv.fromFolder).push({ move: mv, curUid });
  }

  const chunkSize = Number.isFinite(Number(deps.chunkSize)) && Number(deps.chunkSize) > 0 ? Math.floor(Number(deps.chunkSize)) : CLEANUP_CHUNK;
  let moved = 0;
  const failures = [];
  for (const [fromFolder, entries] of byTarget) {
    // every entry in a run shares the destination folder (run.destFolder); the
    // reverse source is that destination, the reverse target is fromFolder.
    const destFolder = run.destFolder;
    for (let i = 0; i < entries.length; i += chunkSize) {
      const chunk = entries.slice(i, i + chunkSize);
      const uids = chunk.map((e) => e.curUid);
      try {
        const res = await doMove({ host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256, folder: destFolder, uids, targetPath: fromFolder });
        for (const e of chunk) {
          const newUid = destUidFor(res, e.curUid);
          store.updateMessageFolder(ctx.orgId, e.move.messageId, { folder: fromFolder, uid: newUid, uidvalidity: destUidValidityOf(res) });
          store.markMoveUndone(ctx.orgId, e.move.id);
          moved += 1;
        }
      } catch (err) {
        for (const e of chunk) failures.push({ moveId: e.move.id, messageId: e.move.messageId, error: err && err.message });
      }
    }
  }

  // AQ-9E-13 L1 (partial-undo honesty): the run is 'undone' ONLY when every
  // reversal succeeded. If any failed, it is 'undo_partial' — the still-forward
  // moves stay for a retry (listRunMoves excludes the ones already reversed),
  // and the run is NOT reported as a clean, complete undo.
  const failed = failures.length;
  const fullyReversed = failed === 0;
  if (fullyReversed) {
    store.setCleanupRunUndone(ctx.orgId, runId, now);
  } else {
    store.setCleanupRunStatus(ctx.orgId, runId, 'undo_partial');
  }
  const undoStatus = fullyReversed ? 'undone' : 'undo_partial';
  // L3 (bounded audit): counts + capped ids only, no IMAP error strings.
  deps.audit?.({ type: 'action', intent: 'quox.inbox.cleanup.undo', corr: runId, payload: { orgId: ctx.orgId, accountId: run.accountId, runId, status: undoStatus, ...boundedCleanupAudit({ moved, failed, skipped: skips.length, failures, skips }) } });
  return ok({ runId, status: undoStatus, moved, failed, skipped: skips.length, retryable: !fullyReversed, failures, skips });
}

const READER_PROPOSAL_KINDS = ['file', 'rezone', 'block'];

async function hCreateProposal(ctx, deps) {
  const { accountId, kind, payload, createdVia } = ctx.body || {};
  if (!accountId || !kind) return bad('accountId and kind required');
  if (!PROPOSAL_KINDS.includes(kind)) return bad(`kind must be one of ${PROPOSAL_KINDS.join('|')}`);
  if (kind === 'block') {
    const err = blockPayloadError(payload);
    if (err) return bad(err);
  }
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  // AQ-9E-17: a shared reader may PROPOSE a file, rezone or block (nothing changes until the owner
  // approves). A reply draft would send from the owner's mailbox, and folder_create, rule and
  // cleanup_apply change its structure, so those stay owner-only.
  if (!READER_PROPOSAL_KINDS.includes(kind) && (!ctx.principal || ownership.ownerOf(account) !== ctx.principal)) {
    return { status: 403, json: { error: 'owner_required', message: `only the mailbox owner can propose a ${kind}; a shared reader may propose ${READER_PROPOSAL_KINDS.join(', ')}` } };
  }
  // FND_01MAAHNB1X2897222QF86Y3CRP: every message a proposal names must be in THIS mailbox.
  const p1 = payload || {};
  if (p1.messageIds != null) {
    if (!Array.isArray(p1.messageIds)) return bad('payload.messageIds must be an array');
    for (const id of p1.messageIds) {
      const m = store.getMessage(ctx.orgId, String(id));
      if (!m || m.accountId !== account.id) return bad('message not found for this account', 404);
    }
  }
  // quox#1514: a reply DRAFT is validated up front (org-scoped message, recipient, body)
  // and mirrored to Approvals as a held email_send below, so nothing ever sends here.
  // A contentless kind=draft (no body/to/messageId) is the legacy decision-only marker:
  // there is nothing to send, so it is not mirrored and approving it only records the decision.
  let draft = null;
  const p0 = payload || {};
  if (kind === 'draft' && (p0.body || p0.text || p0.to || p0.messageId)) {
    draft = resolveDraft(ctx.orgId, account, payload || {});
    if (draft.error) return bad(draft.error, draft.status || 400);
  }
  // createdVia distinguishes an agent-raised batch from a human-authored one
  // in the UI/audit trail (INBOXQ_AGENT_DESIGN.md §A item 4); createdBy stays
  // the human session's user id regardless — the chatting user is still the
  // actor of record, the agent id is only the "via".
  const proposal = store.createProposal({ orgId: ctx.orgId, accountId, kind, payload: draft ? draft.payload : (payload || {}), createdBy: ctx.principal || null, createdVia: createdVia || 'ui' });
  if (draft) return holdDraftSend(ctx, deps, account, proposal, draft);
  // AQ-9E-14: mirror into the shared Approvals (inbox_items) queue when wired, as ONE record:
  // deciding there runs decideFromApprovals, deciding here closes the card. A contentless
  // 'draft' is a decision-only marker and is never mirrored (a real draft is held above).
  if (kind !== 'draft') {
    await mirrorProposalToApprovals(ctx, deps, account, proposal, {
      title: `InboxQ ${kind} proposal ${proposal.id}`,
      bodyMd: `Approve to apply InboxQ ${kind} proposal ${proposal.id} to mailbox ${account.email || account.id || accountId}. Deciding here or with quox mail resolve decides the same record.`,
      priority: 'normal',
      payload: { payload },
      what: { action: `InboxQ ${kind}`, target: `mailbox ${account.email || account.id || accountId}`, summary: `apply the InboxQ ${kind} proposal ${proposal.id} to mailbox ${account.email || account.id || accountId}` },
    });
  }
  deps.audit?.({ type: 'action', intent: 'quox.inbox.propose', corr: proposal.id, payload: { orgId: ctx.orgId, kind } });
  return ok({ proposal: store.getProposal(ctx.orgId, proposal.id) });
}

/**
 * quox#1514: resolve a reply draft's recipient, subject and body. Given payload.messageId
 * (an inboxq message id in THIS org and THIS account) it replies to that message's sender
 * with "Re: <subject>"; explicit to/subject override. Never trusts a caller org.
 */
function resolveDraft(orgId, account, payload) {
  const body = typeof payload.body === 'string' ? payload.body : (typeof payload.text === 'string' ? payload.text : '');
  if (!body.trim()) return { error: 'draft body required (payload.body)' };
  let message = null;
  if (payload.messageId) {
    message = store.getMessage(orgId, String(payload.messageId));
    if (!message || message.accountId !== account.id) return { error: 'message not found for this account', status: 404 };
  }
  const to = payload.to || (message && message.fromAddr) || null;
  if (!to) return { error: 'draft needs a recipient: payload.to or payload.messageId' };
  const baseSubject = (message && message.subject) || '';
  const subject = payload.subject
    || (baseSubject ? (/^re:/i.test(baseSubject.trim()) ? baseSubject : `Re: ${baseSubject}`) : '(no subject)');
  const cc = payload.cc || null;
  if (!account.credentialId) return { error: 'account has no email credential to send from', status: 409 };
  const sendInput = { credential_id: account.credentialId, org_id: orgId, to, subject, text: body, ...(cc ? { cc } : {}) };
  return {
    sendInput,
    payload: {
      ...(message ? { messageId: message.id, inReplyTo: message.messageId || null } : {}),
      to, subject, body, ...(cc ? { cc } : {}),
      ...(payload.proposedBy ? { proposedBy: payload.proposedBy } : {}),
    },
  };
}

/**
 * quox#1514: mirror a queued draft to Approvals by filing the SAME held email_send every
 * gated send files (approvalGate.createApprovalRequest, with the email_send review card
 * from buildAgentGateProposal). Approving that item resumes email_send through
 * toolResume (the only path that sends); denying it discards the draft (see
 * syncDraftFromToolApproval). If the card cannot be filed the draft is marked failed:
 * a draft nobody can approve is never left looking queued.
 */
async function holdDraftSend(ctx, deps, account, proposal, draft) {
  const gate = (deps.createApprovalRequest && deps.buildAgentGateProposal) ? null : require('../approvalGate.js');
  const createApprovalRequest = deps.createApprovalRequest || gate.createApprovalRequest;
  const buildAgentGateProposal = deps.buildAgentGateProposal || (gate || require('../approvalGate.js')).buildAgentGateProposal;
  const input = draft.sendInput;
  const card = buildAgentGateProposal('email_send', input, { agentId: ctx.agentId || 'inboxq' });
  const gateCtx = { orgId: ctx.orgId, userId: ctx.userId || null, agentId: ctx.agentId || null, conversationId: ctx.conversationId || null };
  let approval;
  try {
    approval = await createApprovalRequest('email_send', input, {
      trigger: {
        policyId: 'inboxq-draft-reply',
        ruleId: 'draft-send-needs-human',
        condition: `InboxQ draft ${proposal.id} queued; a human must approve the send`,
      },
      approvers: ['admin'],
      timeout_ms: 3600000,
      title: card.title,
      bodyMd: `${card.bodyMd}\n\nQueued as InboxQ draft ${proposal.id} on mailbox ${account.email || account.emailAddress || account.id}. Denying discards the draft.`,
      targetId: card.targetId,
      reason: card.reason,
      payloadExtra: { inboxq_proposal_id: proposal.id, inboxq_account_id: account.id },
    }, ctx.orgId, gateCtx);
  } catch (e) {
    store.setProposalStatus(ctx.orgId, proposal.id, 'failed', { expectedStatus: 'proposed' });
    deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.failed', corr: proposal.id, payload: { orgId: ctx.orgId, kind: 'draft', error: e && e.message } });
    return { status: 502, json: { error: `draft not queued: the Approvals item could not be filed (${e && e.message}). Nothing was sent.`, proposal: store.getProposal(ctx.orgId, proposal.id) } };
  }
  if (!approval || !approval.id) {
    store.setProposalStatus(ctx.orgId, proposal.id, 'failed', { expectedStatus: 'proposed' });
    return { status: 502, json: { error: 'draft not queued: no Approvals item was filed. Nothing was sent.', proposal: store.getProposal(ctx.orgId, proposal.id) } };
  }
  // The gate reuses an identical pending send (same input, same conversation) instead of
  // minting a second card. One card, one draft: return the draft already on that card.
  if (approval.deduplicated) {
    const existing = store.findProposalBySendApproval(ctx.orgId, approval.id);
    if (existing) {
      store.setProposalStatus(ctx.orgId, proposal.id, 'denied', { expectedStatus: 'proposed', resolvedBy: 'dedupe' });
      return ok({ proposal: existing, sendApprovalId: approval.id, deduplicated: true });
    }
  }
  store.attachProposalSendApproval(ctx.orgId, proposal.id, { approvalItemId: approval.inbox_item_id || null, sendApprovalId: approval.id });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.propose', corr: proposal.id, payload: { orgId: ctx.orgId, kind: 'draft', sendApprovalId: approval.id, approvalItemId: approval.inbox_item_id || null } });
  return ok({ proposal: store.getProposal(ctx.orgId, proposal.id), sendApprovalId: approval.id });
}

/**
 * quox#1514: toolApprovalStore.onFinalized listener. When the held email_send behind a
 * draft reaches a terminal state, the draft follows: approved+sent -> applied, send
 * error -> failed, denied/expired/withdrawn -> denied (discarded). Scoped to the row's
 * own org; a finalize for any other tool or org is ignored. Never throws.
 */
function syncDraftFromToolApproval(row, status) {
  try {
    if (!row || row.tool_name !== 'email_send' || !row.org_id || !row.approval_id) return;
    const p = store.findProposalBySendApproval(row.org_id, row.approval_id);
    if (!p || !['proposed', 'approved'].includes(p.status)) return;
    if (status === 'approved') {
      store.setProposalStatus(row.org_id, p.id, 'applied', { resolvedBy: row.decided_by || null });
    } else if (status === 'error') {
      store.setProposalStatus(row.org_id, p.id, 'failed');
    } else if (['denied', 'expired', 'withdrawn'].includes(status)) {
      store.setProposalStatus(row.org_id, p.id, 'denied', { resolvedBy: row.decided_by || null });
    }
  } catch (e) {
    console.warn('[inboxq] draft sync on approval finalize failed (non-fatal):', e && e.message);
  }
}

async function hResolveProposal(ctx, deps) {
  const { decision } = ctx.body || {};
  if (!['approve', 'deny'].includes(decision)) return bad('decision must be approve|deny');
  const proposal = store.getProposal(ctx.orgId, ctx.params.proposalId);
  if (!proposal) return bad('proposal not found', 404);
  if (proposal.status !== 'proposed') {
    return bad(`proposal already ${proposal.status}`, 409);
  }
  // quox#1514: a reply draft is SENT only by approving its Approvals item (the held
  // email_send). Approving here would record a decision with no send, so it is refused
  // and pointed at that item; denying here discards the draft AND voids the held send.
  if (proposal.kind === 'draft' && decision === 'approve' && proposal.payload?.sendApprovalId) {
    return { status: 409, json: { error: 'a reply draft is sent by approving its Approvals item, not here', approvalItemId: proposal.approvalItemId || null, sendApprovalId: proposal.payload?.sendApprovalId || null } };
  }
  // AQ-9E-13 M1 (step-up gate): approving a cleanup_apply that moves a large
  // batch (> CLEANUP_STEP_UP_COUNT) OR targets a destructive Trash/Junk folder
  // ALWAYS requires a human step-up PIN, regardless of the org's step-up
  // enforcement setting (alwaysEnforce — the same posture as other destructive
  // governance ops; VULCAN 2026-11-14). An org that has not turned step-up on
  // can still approve a move of <= CLEANUP_STEP_UP_COUNT messages to a normal
  // folder with no PIN; the bulk/Trash case is the one we never let through
  // without one. Reuses the SAME step-up mechanism proposals/checkpoint use.
  // The gate is the PIN, not a second approver — the mailbox owner (any org
  // role) self-approves with their own PIN. It runs BEFORE the approval is recorded,
  // so a missing/invalid PIN records nothing (fails closed).
  if (decision === 'approve' && proposal.kind === 'cleanup_apply') {
    const { required, count, dest, trashDest } = cleanupStepUpRisk(ctx.orgId, proposal);
    if (required) {
      const verify = typeof ctx.verifyStepUp === 'function' ? ctx.verifyStepUp('approve') : { ok: false, reason: 'no_verifier', enforced: true };
      // Unconditional: step-up is required for this op even when verify.enforced
      // is false (org has not enabled step-up). We do NOT consult verify.enforced.
      if (!verify.ok) {
        const why = trashDest
          ? `moves message(s) to the ${dest} folder (Trash/Junk)`
          : `moves ${count} message(s) (more than ${CLEANUP_STEP_UP_COUNT})`;
        // An org with no PIN configured presents no token, so the reason is
        // 'missing' — point them at setting one up. Any other reason is a
        // bad/stale token, so point them at re-entering it.
        const reason = verify.reason || 'missing';
        const hint = reason === 'missing' || reason === 'no_verifier'
          ? 'Confirm with your step-up PIN. If you have not set one up yet, create it in Settings > Security, then retry.'
          : 'Re-enter your step-up PIN and try again.';
        return { status: 403, json: { error: 'step_up_required', reason, scope: 'approve', message: `This cleanup ${why}; it always needs your step-up PIN to approve.`, hint } };
      }
    }
  }
  // AQ-9E-14: after the CAS decides it here, the linked Approvals card is closed so the
  // shared queue never offers a second, conflicting decision on the same record.
  return decideProposal(ctx, proposal, decision, deps, {
    afterDecided: (status) => closeLinkedApprovalItem(ctx, proposal, status, deps),
  });
}

/**
 * AQ-9E-13 M1: does approving this cleanup_apply need the step-up PIN regardless of the
 * org's enforcement setting (a large batch, or a Trash/Junk destination)? Shared by the
 * InboxQ resolve and the Approvals callback so the bar is the same on both doors.
 */
function cleanupStepUpRisk(orgId, proposal) {
  const preview = proposal.payload?.previewId ? store.getCleanupPreview(orgId, proposal.payload.previewId) : null;
  const count = Number(preview?.count ?? proposal.payload?.count ?? 0) || 0;
  const dest = preview?.destFolder || proposal.payload?.dest || null;
  const trashDest = destIsTrashOrJunk(dest);
  return { required: count > CLEANUP_STEP_UP_COUNT || trashDest, count, dest, trashDest };
}

/** AQ-9E-14: close the proposal's Approvals card after InboxQ decided it. Never throws; a failed close is audited and never undoes the decision. */
async function closeLinkedApprovalItem(ctx, proposal, status, deps) {
  if (proposal.kind === 'draft' || !proposal.approvalItemId) return;
  const close = typeof deps.closeApprovalItem === 'function' ? deps.closeApprovalItem : approvalsQueueHooks.closeApprovalItem;
  if (typeof close !== 'function') return;
  try {
    const r = await close({
      orgId: ctx.orgId, itemId: proposal.approvalItemId,
      decision: status === 'approved' ? 'approve' : 'deny',
      userId: ctx.userId || null, userAuth: ctx.userAuth || null,
    });
    if (r && r.ok === false) {
      deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.approval_close_failed', corr: proposal.id, payload: { orgId: ctx.orgId, approvalItemId: proposal.approvalItemId, status: r.status ?? null } });
    }
  } catch (e) {
    deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.approval_close_failed', corr: proposal.id, payload: { orgId: ctx.orgId, approvalItemId: proposal.approvalItemId, error: String((e && e.message) || e).slice(0, 200) } });
  }
}

/**
 * Void a draft proposal's held email_send so its Approvals card can never send a draft that
 * was discarded (deny) or taken back (withdraw). claimForResume is the same single-use lock
 * the resume executor takes. Only a held send in THIS org is touched.
 */
function voidHeldDraftSend(ctx, proposal, deps, { reason, by = null }) {
  const sendApprovalId = proposal.payload?.sendApprovalId;
  if (!sendApprovalId) return false;
  const tas = deps.toolApprovalStore || require('../toolApprovalStore.js');
  const held = tas.getByApprovalId(sendApprovalId);
  if (held && held.org_id === ctx.orgId && tas.claimForResume(sendApprovalId)) {
    tas.finalize(sendApprovalId, 'denied', JSON.stringify({ reason, approver: by }));
    return true;
  }
  return false;
}

/** AQ-9E-13b: hand a cleanup_apply's held preview back to 'previewed' (nothing moved). */
function releaseCleanupPreview(orgId, proposal) {
  if (proposal.payload?.previewId) {
    store.setCleanupPreviewStatus(orgId, proposal.payload.previewId, 'previewed', { expectedStatus: 'pending_apply' });
  }
}

/** VULCAN: the optional withdraw reason, trimmed, control characters stripped, capped. */
const WITHDRAW_REASON_MAX = 200;
function cleanWithdrawReason(v) {
  const s = String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, WITHDRAW_REASON_MAX).trim();
  return s || null;
}

/**
 * AQ-9E (VULCAN bar 3): close the withdrawn proposal's Approvals card as 'withdrawn' (auth's
 * service-key withdraw route records no resolver and no decision). Never throws; a failed close
 * is audited and never undoes the withdraw: the card then stays open and a later click on it is
 * final with reason 'proposal_withdrawn' (decideFromApprovals). A draft's card is its held
 * email_send, which voidHeldDraftSend already finalised, so drafts are not closed here.
 * -> true when the card was closed.
 */
async function closeLinkedApprovalItemAsWithdrawn(ctx, proposal, deps, { reason, withdrawnBy, actorKind }) {
  if (proposal.kind === 'draft' || !proposal.approvalItemId) return false;
  const close = typeof deps.closeApprovalItemAsWithdrawn === 'function' ? deps.closeApprovalItemAsWithdrawn : approvalsQueueHooks.closeApprovalItemAsWithdrawn;
  if (typeof close !== 'function') return false;
  const failed = (extra) => {
    deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.approval_withdraw_close_failed', corr: proposal.id, payload: { orgId: ctx.orgId, approvalItemId: proposal.approvalItemId, ...extra } });
    return false;
  };
  try {
    const r = await close({ orgId: ctx.orgId, itemId: proposal.approvalItemId, proposalId: proposal.id, reason, withdrawnBy, actorKind });
    if (!r || r.ok === false) return failed({ status: (r && r.status) ?? null });
    return true;
  } catch (e) {
    return failed({ error: String((e && e.message) || e).slice(0, 200) });
  }
}

/**
 * AQ-9E (SEER gap): POST /proposals/:proposalId/withdraw. Takes back a still-pending proposal
 * WITHOUT deciding it: no executor runs, decideProposal is never called, nothing is recorded
 * as approved or denied. So it needs no human-actor gate, but (VULCAN) a non-human actor (agent
 * token, agent-operated session, delegated service call, proof run) may withdraw ONLY a proposal
 * whose createdBy is its own verified principal; the mailbox-owner path is for a HUMAN owner
 * only (ctx.isHumanActor, fail closed). Anyone else, an org admin included, gets 403 (a
 * non-reader already had withOwnership's 404, and a body-named principal its 400).
 * Optional body `reason` (string; trimmed, control characters stripped, capped at 200) is
 * stored on the proposal and carried by the audit with who (by) and actorKind.
 * A draft's held send is voided and a cleanup_apply's preview released, as a deny does. The
 * linked Approvals card is closed as 'withdrawn' (no decision) through
 * closeLinkedApprovalItemAsWithdrawn; if that close fails, a later click on the card applies
 * nothing (decideFromApprovals answers final:true reason 'proposal_withdrawn').
 */
async function hWithdrawProposal(ctx, deps = {}) {
  const proposal = store.getProposal(ctx.orgId, ctx.params?.proposalId);
  if (!proposal) return bad('proposal not found', 404);
  const rawReason = ctx.body?.reason;
  if (rawReason != null && typeof rawReason !== 'string') return bad('reason must be a string');
  const reason = rawReason == null ? null : cleanWithdrawReason(rawReason);
  const principal = ctx.principal || null;
  const human = ctx.isHumanActor === true;
  const actorKind = human ? 'human' : 'other';
  const account = store.getAccount(ctx.orgId, proposal.accountId);
  const isCreator = Boolean(principal) && proposal.createdBy === principal;
  const isHumanOwner = human && Boolean(principal) && Boolean(account) && ownership.ownerOf(account) === principal;
  if (!isCreator && !isHumanOwner) {
    return { status: 403, json: { error: 'withdraw_not_allowed', message: human
      ? 'only the person who made this proposal or the mailbox owner can withdraw it'
      : 'an agent or automated caller can withdraw only a proposal it made itself' } };
  }
  if (proposal.status !== 'proposed') return bad(`proposal already ${proposal.status}`, 409);
  if (!store.withdrawProposal(ctx.orgId, proposal.id, { withdrawnBy: principal, reason })) {
    return bad('proposal already resolved', 409);
  }
  deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.withdrawn', corr: proposal.id, payload: { orgId: ctx.orgId, withdrawnBy: principal, by: principal, actorKind, reason, kind: proposal.kind, approvalItemId: proposal.approvalItemId || null } });
  const approvalItemClosed = await closeLinkedApprovalItemAsWithdrawn(ctx, proposal, deps, { reason, withdrawnBy: principal, actorKind });
  const note = 'withdrawn; nothing was approved or denied';
  const base = { withdrawn: true, executed: false, approvalItemClosed };
  if (proposal.kind === 'draft') {
    voidHeldDraftSend(ctx, proposal, deps, { reason: 'draft_withdrawn_in_inboxq', by: principal });
    return ok({ proposal: store.getProposal(ctx.orgId, proposal.id), ...base, sent: false, note: `${note}; its held send was voided` });
  }
  if (proposal.kind === 'cleanup_apply') {
    releaseCleanupPreview(ctx.orgId, proposal);
    return ok({ proposal: store.getProposal(ctx.orgId, proposal.id), ...base, note: `${note}; preview released` });
  }
  return ok({ proposal: store.getProposal(ctx.orgId, proposal.id), ...base, note });
}

/**
 * The ONE decide path for an InboxQ proposal, whichever surface the person used (InboxQ
 * resolve, or the Approvals card's callback). Atomic: only a proposal still 'proposed' is
 * moved (the CAS); the loser gets 409 and runs nothing. Then the kind's executor runs.
 * ctx needs { orgId, userId } (userId = the deciding person). afterDecided(status) runs
 * once the CAS has decided it, before any executor.
 */
async function decideProposal(ctx, proposal, decision, deps, { afterDecided = null } = {}) {
  const status = decision === 'approve' ? 'approved' : 'denied';
  // codex F04: atomic transition from 'proposed' only — a concurrent/repeat
  // resolve changes 0 rows and returns 409 rather than flipping a decision.
  // Resolver identity is persisted. The human-actor gate is enforced at the
  // route layer (requireHumanDecider middleware) and the mailbox-owner gate by
  // withOwnership; on the Approvals door decideFromApprovals proves both. ctx.userId
  // is the deciding human's id.
  const changed = store.setProposalStatus(ctx.orgId, proposal.id, status, { expectedStatus: 'proposed', resolvedBy: ctx.userId || 'unknown' });
  if (!changed) return bad('proposal already resolved', 409);
  if (typeof afterDecided === 'function') await afterDecided(status);
  deps.audit?.({ type: 'action', intent: `quox.inbox.proposal.${status}`, corr: proposal.id, payload: { orgId: ctx.orgId, resolvedBy: ctx.userId || 'unknown' } });
  if (proposal.kind === 'draft' && status === 'denied') {
    voidHeldDraftSend(ctx, proposal, deps, { reason: 'draft_discarded_in_inboxq', by: ctx.userId || null });
    return ok({ proposal: store.getProposal(ctx.orgId, proposal.id), executed: false, sent: false, note: 'draft discarded; its held send was voided' });
  }

  // AQ-9E-13b: a denied cleanup apply releases its held preview back to
  // 'previewed' so the human can re-run it later; nothing moved.
  if (proposal.kind === 'cleanup_apply' && status === 'denied') {
    releaseCleanupPreview(ctx.orgId, proposal);
    return ok({ proposal: store.getProposal(ctx.orgId, proposal.id), executed: false, note: 'cleanup not applied; preview released' });
  }

  // INBOXQ-AGENT (P2b): an APPROVED proposal now executes for FOUR kinds —
  // 'file' (P1's real, safe IMAP UID MOVE, never COPY+EXPUNGE), 'rezone'
  // (Quox-side zone reassignment, no IMAP), 'block' (the SAME shared
  // executor the instant human "Block sender" route calls — see
  // runSenderBlock/runDomainBlock below), and 'folder_create' (the same IMAP
  // CREATE the direct hCreateFolder route runs). 'draft' and 'rule' stay
  // decision-only: draft-send is out of control-panel scope entirely, and
  // 'rule' is reserved for the P3 rules engine (INBOXQ_AGENT_DESIGN.md §F) —
  // no executor exists for it yet, so approving one only records the human
  // decision. Every executor here follows the SAME honesty contract: any
  // execution error marks the proposal 'failed' — NEVER 'applied' — and no
  // data is lost (a retry is always a new, safe proposal).
  if (status === 'approved') {
    let executed = null;
    try {
      if (proposal.kind === 'file') {
        const { moved } = await executeFileProposal(ctx.orgId, proposal, deps);
        executed = { moved };
      } else if (proposal.kind === 'rezone') {
        const { rezoned } = await executeRezoneProposal(ctx.orgId, proposal);
        executed = { rezoned };
      } else if (proposal.kind === 'block') {
        executed = await executeBlockProposal(ctx.orgId, proposal, deps);
      } else if (proposal.kind === 'folder_create') {
        const { folder } = await executeFolderCreateProposal(ctx.orgId, proposal, deps);
        executed = { folder };
      } else if (proposal.kind === 'cleanup_apply') {
        // AQ-9E-13b: re-validate the frozen set and move it in chunks, tagging
        // each move with a run id. Emits its own quox.inbox.cleanup.apply WARD.
        executed = await executeCleanupApplyProposal(ctx.orgId, proposal, deps);
      }
    } catch (e) {
      store.setProposalStatus(ctx.orgId, proposal.id, 'failed', { expectedStatus: 'approved' });
      // AQ-9E-13 L5 (no stuck state): a crash while applying a cleanup must
      // release the held preview from 'pending_apply' so a later retry is not
      // wedged — nothing moved, so returning it to 'previewed' is retry-safe.
      if (proposal.kind === 'cleanup_apply' && proposal.payload?.previewId) {
        store.setCleanupPreviewStatus(ctx.orgId, proposal.payload.previewId, 'previewed', { expectedStatus: 'pending_apply' });
      }
      deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.failed', corr: proposal.id, payload: { orgId: ctx.orgId, error: e.message } });
      return { status: 502, json: { proposal: store.getProposal(ctx.orgId, proposal.id), executed: false, error: e.message } };
    }
    if (executed) {
      // AQ-9E-13 L1: a cleanup that moved NOTHING while failing is not a clean
      // success — mark the proposal 'failed' and return 502, not 'applied'.
      const applyWhollyFailed = proposal.kind === 'cleanup_apply' && executed.status === 'failed';
      store.setProposalStatus(ctx.orgId, proposal.id, applyWhollyFailed ? 'failed' : 'applied', { expectedStatus: 'approved' });
      // L3 (bounded audit): the durable proposal.applied/failed receipt carries
      // counts + capped ids for a cleanup, never the full failures/skips arrays
      // or IMAP error text (the HTTP response below still carries full detail).
      const auditPayload = proposal.kind === 'cleanup_apply'
        ? { orgId: ctx.orgId, runId: executed.runId, previewId: executed.previewId, status: executed.status, ...boundedCleanupAudit(executed) }
        : { orgId: ctx.orgId, ...executed };
      deps.audit?.({ type: 'action', intent: `quox.inbox.proposal.${applyWhollyFailed ? 'failed' : 'applied'}`, corr: proposal.id, payload: auditPayload });
      if (applyWhollyFailed) {
        return { status: 502, json: { proposal: store.getProposal(ctx.orgId, proposal.id), executed: true, ...executed } };
      }
      return ok({ proposal: store.getProposal(ctx.orgId, proposal.id), executed: true, ...executed });
    }
  }

  return ok({
    proposal: store.getProposal(ctx.orgId, proposal.id),
    executed: false,
    ...(status === 'approved' ? { note: `${proposal.kind} decision recorded; execution for this kind is out of scope` } : {}),
  });
}

const APPROVALS_APPROVE = new Set(['approve', 'approved']);
const APPROVALS_DENY = new Set(['deny', 'denied', 'reject', 'rejected']);
const APPROVALS_NON_HUMAN_PROOFS = new Set(['service', 'agent_driven_test', 'human_unproven']);

/**
 * AQ-9E-14: core of POST /api/internal/inboxq/proposals/:proposalId/decided, the callback
 * auth's /respond dispatches after a person decides an InboxQ card in the shared Approvals
 * queue. The body is NEVER trusted: the item is re-fetched from auth by id AND the claimed
 * org, and must be an inboxq approval for THIS proposal, linked to it, resolved, with a
 * recorded decision matching the body. The decider must meet the same bar hResolveProposal
 * sets (a proven HUMAN who is the mailbox OWNER, whatever their org role; still an active
 * member of the org, read live), and a high-risk cleanup must carry the step-up PIN on the recorded decision whatever the org's
 * enforcement setting. Then the SAME decideProposal (same CAS) runs, so a proposal already
 * decided in InboxQ (or a repeat callback) is a 409 that applies nothing.
 * deps: fetchApprovalItem({orgId,itemId}), memberRole(orgId,userId), audit, executor deps.
 */
/**
 * AQ-9E-14: best effort info card to the person whose verified Approvals decision did not
 * apply. A notice failure is audited and never changes the refusal.
 */
async function tellDecisionNotApplied(deps, { orgId, userId, proposalId, approvalItemId, decision, reason }) {
  const notify = typeof deps.notifyApprovalNotApplied === 'function' ? deps.notifyApprovalNotApplied : approvalsQueueHooks.notifyApprovalNotApplied;
  if (typeof notify !== 'function' || !userId) return;
  const hint = `Nothing was changed in the mailbox. Check it with quox mail proposals, then decide it with quox mail resolve ${proposalId} --decision approve|deny.`;
  try {
    await notify({ orgId, userId, proposalId, approvalItemId, decision, reason, hint });
  } catch (e) {
    deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.not_applied_notice_failed', corr: proposalId, payload: { orgId, approvalItemId, reason: String((e && e.message) || e).slice(0, 200) } });
  }
}

async function decideFromApprovals({ proposalId, body } = {}, deps = {}) {
  const b = (body && typeof body === 'object') ? body : {};
  const ap = (b.action_params && typeof b.action_params === 'object') ? b.action_params : {};
  const claimedOrg = typeof ap.org_id === 'string' && ap.org_id ? ap.org_id : null;
  const itemId = typeof b.inbox_item_id === 'string' && b.inbox_item_id ? b.inbox_item_id : null;
  const refuse = (why, status = 403) => {
    deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.approvals_callback_refused', corr: proposalId || null, payload: { orgId: claimedOrg, approvalItemId: itemId, reason: why } });
    return { status, json: { error: 'approval_not_verified', detail: why } };
  };
  if (!proposalId) return refuse('proposalId is required', 400);
  if (!['approve', 'deny'].includes(b.action)) return refuse('action must be approve or deny', 400);
  if (!itemId) return refuse('inbox_item_id is required', 400);
  if (!claimedOrg) return refuse('action_params.org_id is required', 400);
  if (ap.proposal_id != null && ap.proposal_id !== proposalId) return refuse('callback names a different proposal');

  let item;
  try {
    const fetchItem = typeof deps.fetchApprovalItem === 'function' ? deps.fetchApprovalItem : approvalsQueue.fetchAuthInboxItem;
    item = await fetchItem({ orgId: claimedOrg, itemId });
  } catch (e) {
    return refuse(`could not verify the approval: ${(e && e.message) || e}`, 503);
  }
  if (!item) return refuse('approval item not found in that org');
  if (item.id !== itemId) return refuse('auth returned a different item');
  if (item.org_id !== claimedOrg) return refuse('approval item belongs to a different org');
  if (item.kind !== 'approval') return refuse('item is not an approval');
  const payload = (item.payload && typeof item.payload === 'object') ? item.payload : {};
  if (payload.source !== 'inboxq') return refuse('item is not an InboxQ approval');
  if (payload.proposalId !== proposalId) return refuse('item is for a different proposal');
  if (item.status !== 'resolved') return refuse(`item is not decided (status=${item.status})`);
  const response = (item.response && typeof item.response === 'object') ? item.response : {};
  const recorded = typeof response.action === 'string' ? response.action.trim().toLowerCase() : '';
  const decision = APPROVALS_APPROVE.has(recorded) ? 'approve' : (APPROVALS_DENY.has(recorded) ? 'deny' : null);
  if (!decision) return refuse(`recorded decision '${recorded || 'missing'}' is neither approve nor deny`);
  if (decision !== b.action) return refuse('recorded decision does not match the callback');
  const proof = typeof response.decision_proof === 'string' ? response.decision_proof : null;
  if (proof && APPROVALS_NON_HUMAN_PROOFS.has(proof)) return refuse(`decision was recorded as '${proof}', not a proven human decision`);
  const decider = typeof item.resolved_by === 'string' && item.resolved_by ? item.resolved_by : null;
  if (!decider || item.resolved_by_is_human !== true) return refuse('the decision was not made by a human user');

  const orgId = item.org_id;
  const proposal = store.getProposal(orgId, proposalId);
  if (!proposal) return refuse('proposal not found in that org', 404);
  if (proposal.kind === 'draft') return refuse('a reply draft is decided by its held send, not this callback', 409);
  if (proposal.approvalItemId !== item.id) return refuse('item is not the card linked to this proposal');
  // From here the card is verified as THIS proposal's own card, so a refusal means a person's
  // decision reads Approved/Denied in Approvals while nothing happened: tell them why (VULCAN
  // AQ-9E-14 follow-up). Before this point the callback is unverified and tells nobody.
  // The body carries final:true plus a machine reason code ONLY here: the decider has been told,
  // so auth records the refusal instead of minting a delivery-failure incident. Plain refuse()
  // (unverified) never sets final.
  const refuseAndTell = async (why, reasonCode, status = 403) => {
    const out = refuse(why, status);
    out.json = { ...out.json, final: true, reason: reasonCode };
    await tellDecisionNotApplied(deps, { orgId, userId: decider, proposalId, approvalItemId: item.id, decision, reason: why });
    return out;
  };
  const account = store.getAccount(orgId, proposal.accountId);
  if (!account) return refuseAndTell('mailbox not found', 'mailbox_not_found', 404);
  if (ownership.ownerOf(account) !== decider) return refuseAndTell('only the mailbox owner can decide its proposals', 'not_mailbox_owner');
  let member;
  try {
    const roleOf = typeof deps.memberRole === 'function' ? deps.memberRole : require('../orgOwnerLookup.js').memberRole;
    member = await roleOf(orgId, decider);
  } catch (e) {
    // The raw error stays in the audit/response; the person's card gets a fixed phrase (it can
    // carry internal hostnames).
    const out = refuse(`could not verify the decider's role: ${(e && e.message) || e}`, 503);
    await tellDecisionNotApplied(deps, { orgId, userId: decider, proposalId, approvalItemId: item.id, decision, reason: "your org role could not be checked just now" });
    return out;
  }
  // AQ-9E-14 (member decide): the mailbox owner decides whatever their org role; only a person
  // no longer an active member of the org is refused.
  if (!member || member.active !== true) {
    return refuseAndTell('the decider is not an active member of this org', 'not_active_member');
  }
  // AQ-9E: a withdrawn proposal was taken back without a decision. Its card is closed as
  // 'withdrawn' best effort; if that close failed (or the click raced it), a click on the card is
  // final: it applies nothing and mints no delivery incident; the decider is told why.
  if (proposal.status === 'withdrawn') {
    return refuseAndTell('the proposal was withdrawn before this decision, so nothing was approved or denied', 'proposal_withdrawn', 409);
  }
  if (decision === 'approve' && proposal.kind === 'cleanup_apply' && cleanupStepUpRisk(orgId, proposal).required && response.step_up_verified !== true) {
    return refuseAndTell('this cleanup always needs the step-up PIN; the recorded approval carries none', 'step_up_required');
  }
  if (proposal.status !== 'proposed') {
    // A late callback that AGREES with how the proposal was decided (InboxQ decided first and
    // closed this card) is routine; one that DISAGREES lost a race and the person must know.
    const agrees = decision === 'deny' ? proposal.status === 'denied' : proposal.status !== 'denied';
    if (!agrees) await tellDecisionNotApplied(deps, { orgId, userId: decider, proposalId, approvalItemId: item.id, decision, reason: `the proposal was already ${proposal.status} in InboxQ` });
    return bad(`proposal already ${proposal.status}`, 409);
  }

  deps.audit?.({ type: 'action', intent: 'quox.inbox.proposal.decided_in_approvals', corr: proposal.id, payload: { orgId, approvalItemId: item.id, decision, resolvedBy: decider } });
  return decideProposal({ orgId, userId: decider }, proposal, decision, deps);
}

/**
 * Resolve a proposal's payload.folder reference (an inboxq_folders id, name,
 * or imap_path) to the folder record. Thin delegation to store.js's
 * canonical implementation (also used by the rules engine — see
 * syncWorker.js / hApplyRules below) so every "resolve a folder reference"
 * path in InboxQ runs identical behaviour.
 */
function resolveFolderRef(orgId, accountId, folderRef) {
  return store.resolveFolderRef(orgId, accountId, folderRef);
}

/**
 * AQ-9E P1 (move-identity fix): resolve the REAL destination uid for one
 * moved message from imap.js moveMessages' result, or null when the server
 * reported no COPYUID mapping. Every updateMessageFolder call after a real
 * IMAP move goes through this (never the stale source uid), so a message
 * either lands on its true new location or is marked explicitly unresolved.
 */
function destUidFor(moveResult, srcUid) {
  if (!moveResult || !moveResult.uidMap) return null;
  const v = moveResult.uidMap[String(srcUid)];
  return Number.isFinite(Number(v)) ? Number(v) : null;
}

/** Companion to destUidFor: the destination mailbox's uidvalidity, or null. */
function destUidValidityOf(moveResult) {
  return (moveResult && moveResult.destUidValidity) || null;
}

/**
 * Execute an approved 'file' proposal: resolve the target folder + credential,
 * then move every referenced message from its CURRENT stored folder to the
 * target folder's real IMAP path via a safe UID MOVE, grouped by source
 * folder (a batch may span more than one). Throws on any failure — the caller
 * (hResolveProposal) is responsible for the applied/failed status transition.
 */
async function executeFileProposal(orgId, proposal, deps) {
  const { messageIds, folder: folderRef, createFolder: createFolderIfMissing } = proposal.payload || {};
  if (!Array.isArray(messageIds) || messageIds.length === 0) throw new Error('proposal_missing_message_ids');
  const account = store.getAccount(orgId, proposal.accountId);
  if (!account) throw new Error('account_not_found');
  let targetFolder = resolveFolderRef(orgId, account.id, folderRef);
  // INBOXQ-AGENT §A: inbox_propose_move may ask for a folder that does not
  // exist yet (createFolderIfMissing) — the IMAP CREATE runs INSIDE this same
  // approval, via the identical internal hCreateFolder uses, so one Approve
  // click covers both the folder creation and the move.
  if (!targetFolder && createFolderIfMissing && folderRef) {
    targetFolder = await createFolderInternal(orgId, account.id, String(folderRef), deps, proposal.createdBy || null);
    deps.audit?.({ type: 'action', intent: 'quox.inbox.folder.create', corr: targetFolder.id, payload: { orgId, accountId: account.id, name: targetFolder.name, imapPath: targetFolder.imapPath } });
  }
  if (!targetFolder) throw new Error('target_folder_not_found');

  // FND_01MAAHNB1X2897222QF86Y3CRP: apply-time bind, never touch mail outside the proposal's mailbox.
  const messages = messageIds.map((id) => store.getMessage(orgId, id)).filter((m) => m && m.accountId === proposal.accountId);
  if (messages.length === 0) throw new Error('no_messages_to_move');

  const cred = await resolveAccountCred(deps, orgId, account);
  if (!cred.imap_host || !cred.username || !cred.password) throw new Error('credential_incomplete');

  const doMove = deps.moveMessages || moveMessages;
  const bySourceFolder = new Map();
  for (const m of messages) {
    if (!bySourceFolder.has(m.folder)) bySourceFolder.set(m.folder, []);
    bySourceFolder.get(m.folder).push(m);
  }

  let moved = 0;
  for (const [sourceFolder, msgs] of bySourceFolder) {
    const uids = msgs.map((m) => m.uid);
    const res = await doMove({
      host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
      folder: sourceFolder, uids, targetPath: targetFolder.imapPath,
    });
    moved += (res && typeof res.moved === 'number') ? res.moved : uids.length;
    for (const m of msgs) {
      store.updateMessageFolder(orgId, m.id, { folder: targetFolder.imapPath, uid: destUidFor(res, m.uid), uidvalidity: destUidValidityOf(res) });
    }
  }
  return { moved, targetFolder };
}

/**
 * Execute an approved 'rezone' proposal: `store.updateMessageZone` +
 * `store.recordUserMove` reputation feedback for every frozen message id,
 * IDENTICAL to what a human drag-refile does (hMoveMessage), just applied to
 * a whole batch behind one approval. Quox-side only — no IMAP effect, per
 * INBOXQ_AGENT_DESIGN.md §A. Throws (never partially-silent) when no
 * message resolves, so the caller can mark the proposal 'failed' honestly.
 */
async function executeRezoneProposal(orgId, proposal) {
  const { messageIds, toZone } = proposal.payload || {};
  if (!Array.isArray(messageIds) || messageIds.length === 0) throw new Error('proposal_missing_message_ids');
  if (!toZone || !ZONES.includes(toZone)) throw new Error('proposal_invalid_zone');
  // FND_01MAAHNB1X2897222QF86Y3CRP: apply-time bind, never touch mail outside the proposal's mailbox.
  const messages = messageIds.map((id) => store.getMessage(orgId, id)).filter((m) => m && m.accountId === proposal.accountId);
  if (messages.length === 0) throw new Error('no_messages_to_rezone');
  let rezoned = 0;
  for (const m of messages) {
    const fromZone = m.zone;
    if (store.updateMessageZone(orgId, m.id, toZone)) {
      rezoned += 1;
      try {
        store.recordUserMove({ orgId, accountId: m.accountId, fromAddr: m.fromAddr, toZone, fromZone });
      } catch { /* reputation feedback is best-effort; the rezone itself must still count */ }
    }
  }
  return { rezoned };
}

// --- folders (P1) ------------------------------------------------------------

async function hListFolders(ctx) {
  const accountId = ctx.query?.accountId || null;
  if (!accountId) return bad('accountId required');
  return ok({ folders: store.listFolders(ctx.orgId, accountId) });
}

/**
 * AQ-9E U3 (P2 folder-first): the real IMAP folder tree, enriched so the human
 * can trust it. Each node carries hierarchy (depth/parent, built from the
 * server's own delimiter), the stored message count, coverage (watched = in the
 * account's synced-folders set), and reconcile state (lastReconcileAt + health).
 *
 * The live folder list is best-effort: if the IMAP LIST fails we do NOT pretend
 * the tree is verified — we fall back to the UNION of everything InboxQ already
 * knows (account folders, custom filing folders, folders holding stored mail,
 * folders with a sync cursor) and return live:false. Never infer that a folder
 * vanished from an interrupted scan.
 */
async function hFolderTree(ctx, deps) {
  const accountId = ctx.query?.accountId || ctx.body?.accountId || null;
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);

  // GMAIL: present labels AS the folder tree (owner 2026-10-05). Gmail has no
  // folders — one message lives in All Mail and carries labels. Each label is a
  // tree node the UI renders exactly like a folder; selecting it filters by
  // label (hSearchMessages). System labels get friendly names; Inbox is pinned
  // first. `gmail:true` lets the UI label the group ("Labels" not "Folders").
  if (isGmailAccount(account)) {
    const labels = store.listLabels(ctx.orgId, account.id);
    const order = (l) => (l === '\\Inbox' ? 0 : l === '\\Sent' ? 1 : l === '\\Starred' ? 2 : l === '\\Important' ? 3 : 10);
    const nodes = labels
      .sort((a, b) => (order(a.label) - order(b.label)) || (b.count - a.count))
      .map((l) => ({ path: l.label, name: gmailLabelName(l.label), depth: 0, stored: l.count, watched: true, label: true }));
    return ok({ live: true, gmail: true, folders: nodes });
  }

  // Facts from the store — always available, never a live dependency.
  const counts = store.countByFolder(ctx.orgId, account.id);
  const statesByFolder = Object.fromEntries(store.listFolderStates(ctx.orgId, account.id).map((s) => [s.folder, s]));
  const watched = new Set(account.folders || []);

  // Best-effort live folder set.
  let live = true;
  let detailed = [];
  try {
    const cred = await resolveAccountCred(deps, ctx.orgId, account);
    if (!cred.imap_host || !cred.username || !cred.password) throw new Error('credential_incomplete');
    const doList = deps.listFoldersDetailed || listFoldersDetailed;
    detailed = await doList({ host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256 });
  } catch (e) {
    live = false;
    detailed = [];
  }

  const delimByPath = new Map();
  for (const d of detailed) delimByPath.set(d.path, d.delimiter || null);

  let paths;
  if (live) {
    paths = detailed.map((d) => d.path).filter(Boolean);
  } else {
    const known = new Set();
    for (const f of (account.folders || [])) known.add(f);
    for (const f of store.listFolders(ctx.orgId, account.id)) known.add(f.imapPath);
    for (const f of Object.keys(counts)) known.add(f);
    for (const f of Object.keys(statesByFolder)) known.add(f);
    paths = Array.from(known).filter(Boolean);
  }

  // One fallback delimiter for paths the live list didn't annotate: '/' if any
  // path uses it, else '.' (the Dovecot/Plesk default our stored paths use).
  const fallbackDelim = paths.some((p) => p.includes('/')) ? '/' : '.';
  const folders = paths
    .slice()
    .sort()
    .map((path) => {
      const delim = delimByPath.get(path) || fallbackDelim;
      const parts = delim ? path.split(delim) : [path];
      const depth = parts.length - 1;
      const name = parts[parts.length - 1] || path;
      const parent = depth > 0 ? parts.slice(0, -1).join(delim) : null;
      const st = statesByFolder[path] || null;
      return {
        path,
        name,
        depth,
        parent,
        delimiter: delim,
        stored: counts[path] || 0,
        watched: watched.has(path),
        lastReconcileAt: st ? st.lastSyncAt : null,
        consecutiveFailures: st ? st.consecutiveFailures : 0,
        retired: st ? !!st.retired : false,
      };
    });

  return ok({ live, folders });
}

/**
 * Create a durable filing folder: infer the account's IMAP naming
 * convention, run the real IMAP CREATE, then persist the record. Shared by
 * the direct human route (hCreateFolder), an approved 'folder_create'
 * proposal (executeFolderCreateProposal), and inbox_propose_move's
 * createFolderIfMissing leg (executeFileProposal) — one implementation, so
 * every "create this folder" path runs identical IMAP behaviour. Throws on
 * any failure; each caller maps the error to its own surface (an HTTP status
 * for the route, a 'failed' proposal status for the executors).
 */
async function createFolderInternal(orgId, accountId, name, deps, createdBy = null) {
  const account = store.getAccount(orgId, accountId);
  if (!account) throw new Error('account_not_found');

  // Case-insensitive collision check BEFORE creating anything server-side.
  // Some IMAP servers (e.g. iCloud) are case-sensitive, so a naive create
  // would make a genuine duplicate mailbox when the user's requested name
  // differs only by case from a folder we already know about (either a
  // tracked inboxq_folders record, or a folder already synced from the
  // server that was never "created" via the app). Reuse the existing one
  // instead — never silently create a server duplicate.
  const wantLower = String(name).toLowerCase();
  const existingFolderRecord = store.listFolders(orgId, accountId)
    .find((f) => f.name.toLowerCase() === wantLower || f.imapPath.toLowerCase() === wantLower);
  if (existingFolderRecord) return existingFolderRecord;

  const existing = Array.isArray(account.folders) ? account.folders : [];
  const existingSyncedPath = existing.find((f) => String(f).toLowerCase() === wantLower);
  if (existingSyncedPath) {
    // A real server folder already exists under this name (case-insensitive)
    // but has no inboxq_folders row yet (never "created" via the app) —
    // persist a record pointing at the REAL path so future refs (and the
    // folders_json synced list) agree on one canonical casing, without
    // calling createImapFolder again.
    return store.createFolder({ orgId, accountId, name: existingSyncedPath, imapPath: existingSyncedPath, createdBy });
  }

  // Match the account's existing IMAP folder naming convention: Plesk-style
  // servers namespace custom folders as "INBOX.<name>"; other servers use a
  // bare top-level name. Infer from the account's already-discovered folders
  // rather than hardcoding one server's convention.
  const usesInboxPrefix = existing.some((f) => /^INBOX\./i.test(f));
  const imapPath = usesInboxPrefix ? `INBOX.${name}` : name;

  let cred;
  try {
    cred = await resolveAccountCred(deps, orgId, account);
  } catch (e) {
    throw new Error(`credential check failed: ${e.message}`);
  }
  if (!cred.imap_host || !cred.username || !cred.password) throw new Error('credential_incomplete');

  await (deps.createImapFolder || createImapFolder)({
    host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256, path: imapPath,
  });

  const folder = store.createFolder({ orgId, accountId, name, imapPath, createdBy });

  // Add the new folder to the account's synced folder list immediately. Every
  // dashboard destination dropdown (File, Rules, bulk move) reads
  // account.folders, so without this a just-created folder stays invisible until
  // the next full sync re-discovers it — the "folder I just created is not
  // listed" bug. Best-effort: the folder itself already exists if this fails.
  try {
    const current = Array.isArray(account.folders) ? account.folders : ['INBOX'];
    if (!current.includes(imapPath)) {
      store.updateAccountFolders(orgId, accountId, [...current, imapPath]);
    }
  } catch { /* non-fatal: the folder was created; the list refreshes on next sync */ }

  return folder;
}

async function hCreateFolder(ctx, deps) {
  const { accountId, name } = ctx.body || {};
  if (!accountId || !name) return bad('accountId and name required');
  let folder;
  try {
    folder = await createFolderInternal(ctx.orgId, accountId, name, deps, ctx.userId || null);
  } catch (e) {
    if (e.message === 'account_not_found') return bad('account not found', 404);
    if (e.message === 'credential_incomplete' || e.message.startsWith('credential check failed')) return bad(e.message, 422);
    return bad(`imap folder create failed: ${e.message}`, 502);
  }
  deps.audit?.({ type: 'action', intent: 'quox.inbox.folder.create', corr: folder.id, payload: { orgId: ctx.orgId, accountId, name, imapPath: folder.imapPath } });
  return ok({ folder });
}

/**
 * Execute an approved 'folder_create' proposal via the SAME internal
 * createFolderInternal the direct route uses. proposal.accountId carries the
 * target account (set at propose time); payload only needs the folder name.
 */
async function executeFolderCreateProposal(orgId, proposal, deps) {
  const { name } = proposal.payload || {};
  if (!name) throw new Error('proposal_missing_name');
  const folder = await createFolderInternal(orgId, proposal.accountId, name, deps, proposal.createdBy || null);
  return { folder };
}

async function hDeleteFolder(ctx, deps) {
  // v1/P1: this UNLINKS the InboxQ folder RECORD only. It does NOT delete the
  // real IMAP mailbox — a folder may still hold messages, and blind mailbox
  // deletion from a governance record with no UI confirmation of data loss is
  // unsafe. A guarded "also delete the IMAP mailbox" action is future work.
  const removed = store.deleteFolder(ctx.orgId, ctx.params.folderId);
  if (!removed) return bad('folder not found', 404);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.folder.delete', corr: ctx.params.folderId, payload: { orgId: ctx.orgId } });
  return ok({ removed: true });
}

/**
 * User refiles a message (drags it from one zone to another). This is the
 * feedback-loop write side of the learning layer (§3.3): it both updates the
 * stored message's zone AND records the move against the sender's reputation
 * row, so future mail from this sender inherits the correction.
 */
async function hMoveMessage(ctx, deps) {
  const { toZone } = ctx.body || {};
  if (!toZone || !ZONES.includes(toZone)) return bad(`toZone must be one of ${ZONES.join('|')}`);
  const msg = store.getMessage(ctx.orgId, ctx.params.id);
  if (!msg) return bad('message not found', 404);
  const fromZone = msg.zone;
  const updated = store.updateMessageZone(ctx.orgId, msg.id, toZone);
  if (!updated) return bad('message not found', 404);
  try {
    store.recordUserMove({ orgId: ctx.orgId, accountId: msg.accountId, fromAddr: msg.fromAddr, toZone, fromZone });
  } catch { /* reputation feedback is best-effort; the move itself must still succeed */ }
  deps.audit?.({ type: 'action', intent: 'quox.inbox.message.move', corr: msg.id, payload: { orgId: ctx.orgId, fromZone, toZone } });
  return ok({ message: { ...msg, zone: toZone } });
}

/**
 * Mark a message read or unread. Writes the \\Seen flag to the real mail server
 * (best-effort) AND the local store. An IMAP failure or missing uid/credential
 * never fails the request: the local state is updated and imap:false reported.
 */
async function hSetSeen(ctx, deps) {
  const seen = ctx.body && ctx.body.seen;
  if (typeof seen !== 'boolean') return bad('seen must be a boolean');
  const msg = store.getMessage(ctx.orgId, ctx.params.id);
  if (!msg) return bad('message not found', 404);
  let imap = false;
  if (msg.uid != null) {
    try {
      const account = store.getAccount(ctx.orgId, msg.accountId);
      if (account) {
        const cred = await resolveAccountCred(deps, ctx.orgId, account);
        if (cred && cred.imap_host && cred.username && cred.password) {
          const res = await (deps.setMessageFlags || setMessageFlags)({
            host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
            folder: msg.folder, uids: [msg.uid],
            add: seen ? ['\\Seen'] : [], remove: seen ? [] : ['\\Seen'],
          });
          imap = !!(res && res.ok);
        }
      }
    } catch { /* best-effort: local state still updates */ }
  }
  store.setSeen(ctx.orgId, msg.id, seen);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.message.seen', corr: msg.id, payload: { orgId: ctx.orgId, seen, imap } });
  return ok({ seen, imap });
}

/**
 * Re-run the classification pipeline (reputation verdict, then classify())
 * over an account's already-synced mail, so classifier improvements and
 * newly-learned reputation apply retroactively. Bounded to the store's
 * listMessages cap (500) per call — a large mailbox is reclassified across
 * multiple calls rather than loading everything into memory at once.
 */
async function hReclassify(ctx, deps) {
  const { accountId } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const doClassify = deps.classify || classify;
  const llm = typeof deps.llmForOrg === 'function' ? deps.llmForOrg(ctx.orgId) : (deps.llm || null);
  const messages = store.listMessages(ctx.orgId, { accountId, limit: 500 });
  const counts = {};
  let updated = 0;
  for (const m of messages) {
    const repVerdict = store.getReputationVerdict(ctx.orgId, { accountId, fromAddr: m.fromAddr });
    const cls = repVerdict.verdict
      ? { zone: repVerdict.verdict, flags: [], by: 'reputation' }
      : await doClassify(
        { folder: m.folder, fromAddr: m.fromAddr, fromName: m.fromName, subject: m.subject, snippet: m.snippet },
        { llm, budget: deps.budget || null },
      );
    if (cls.zone !== m.zone) {
      store.updateMessageZone(ctx.orgId, m.id, cls.zone);
      updated += 1;
    }
    counts[cls.zone] = (counts[cls.zone] || 0) + 1;
  }
  deps.audit?.({ type: 'action', intent: 'quox.inbox.reclassify', corr: accountId, payload: { orgId: ctx.orgId, counts, updated, total: messages.length } });
  return ok({ counts, updated, total: messages.length });
}

/**
 * Domain-scope block execution: mark the domain blocked + screen every
 * currently-stored message at that domain. Pure store mutation, no IMAP —
 * see the "no best-effort IMAP move for domain scope" note below. Shared by
 * the instant human route (hBlockSender) and an approved 'block' proposal
 * (executeBlockProposal) so both paths run IDENTICAL mutation logic.
 *
 * No best-effort IMAP move for domain scope: a domain block spans an
 * unbounded set of senders/messages, and blindly IMAP-moving all of them is
 * a bigger, riskier mail effect than the single-sender case below. The zone
 * re-classification above is the source of truth and is sufficient for the
 * request to succeed; a real IMAP move for a domain block is deferred work.
 */
/**
 * Resolve a real Junk/Spam folder to move blocked mail into (owner 2026-10-07).
 * Block was effectively a no-op on an account that had not synced a junk folder
 * (e.g. examplepools folders=["INBOX"]): the mail was re-zoned "screened" but NEVER
 * physically moved, so it stayed in INBOX and looked like the block "came back".
 * Now: (1) an already-synced junk folder; else (2) a real one on the server
 * (special-use \\Junk, or a spam/junk/bulk name), added to the synced set; else
 * (3) create one. Returns its imapPath, or null only if the server refuses both
 * discovery and creation.
 */
async function resolveJunkFolder(orgId, account, deps) {
  const synced = Array.isArray(account.folders) ? account.folders : [];
  const already = synced.find((f) => /\b(spam|junk|bulk)\b/i.test(f));
  if (already) return already;
  let detailed = [];
  try {
    const cred = await resolveAccountCred(deps, orgId, account);
    if (cred && cred.imap_host && cred.username && cred.password) {
      detailed = await (deps.listFoldersDetailed || listFoldersDetailed)({ host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256 });
    }
  } catch { /* fall through to create */ }
  const found = (detailed || []).find((f) => f && f.path && (f.specialUse === '\\Junk' || /\b(spam|junk|bulk)\b/i.test(f.path)));
  if (found) {
    try {
      if (!synced.includes(found.path)) store.updateAccountFolders(orgId, account.id, [...synced, found.path]);
    } catch { /* non-fatal: the move below still works against the real path */ }
    return found.path;
  }
  try {
    const folder = await createFolderInternal(orgId, account.id, 'Junk', deps, null);
    return folder.imapPath;
  } catch { return null; }
}

/**
 * Shared best-effort IMAP move of a block target's currently-stored mail into
 * the account's Junk/Spam folder, used by BOTH runSenderBlock and
 * runDomainBlock so sender and domain blocks physically move mail the same way.
 * Owner audit 2026-10-07: a domain block used to only re-zone to 'screened'
 * (no server move), so blocked mail "came back" in other clients and read as
 * unmoved. The caller's zone screening is the source of truth and must still
 * succeed, so every failure here is logged and surfaced via junkFailed, never
 * thrown. junkMoved is the REAL server move count, never the requested count.
 * `matcher` selects which stored messages belong to the block target.
 */
async function moveBlockedToJunk(orgId, account, matcher, deps) {
  let junkFolder = null;
  let junkMatched = 0;
  let junkMoved = 0;
  let junkFailed = false;
  try {
    junkFolder = await resolveJunkFolder(orgId, account, deps);
    if (junkFolder) {
      const matching = store.listMessages(orgId, { accountId: account.id, limit: 500 })
        .filter((m) => m.folder !== junkFolder && matcher(m));
      junkMatched = matching.length;
      if (matching.length) {
        const cred = await resolveAccountCred(deps, orgId, account);
        if (cred && cred.imap_host && cred.username && cred.password) {
          const doMove = deps.moveMessages || moveMessages;
          const bySourceFolder = new Map();
          for (const m of matching) {
            if (!bySourceFolder.has(m.folder)) bySourceFolder.set(m.folder, []);
            bySourceFolder.get(m.folder).push(m);
          }
          for (const [sourceFolder, msgs] of bySourceFolder) {
            const uids = msgs.map((m) => m.uid);
            const res = await doMove({
              host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
              folder: sourceFolder, uids, targetPath: junkFolder,
            });
            for (const m of msgs) {
              store.updateMessageFolder(orgId, m.id, { folder: junkFolder, uid: destUidFor(res, m.uid), uidvalidity: destUidValidityOf(res) });
            }
            junkMoved += (res && typeof res.moved === 'number') ? res.moved : uids.length;
          }
        } else {
          // A Junk folder exists and mail matched, but there is no usable
          // credential to move it: honestly a failed move, not a clean one.
          junkFailed = true;
        }
      }
    }
  } catch (e) {
    junkFailed = true;
    // Best-effort only: never fail the block on an IMAP or credential problem,
    // but record it so the caller reports the real outcome.
    console.error('[inboxq] block: best-effort IMAP move failed:', e?.message);
  }
  return { junkFolder, junkMatched, junkMoved, junkFailed };
}

/**
 * Domain-scope block execution. markBlocked sets the human-marked-bad
 * reputation signal (the next sync's fast-path screens future mail from this
 * domain), screenDomainMessages re-zones currently-stored mail to 'screened',
 * and moveBlockedToJunk physically moves that mail to Junk (best-effort),
 * matching the SAME `%@<domain>` set screenDomainMessages screens. providerRule
 * stays 'none': no server-side rule yet, so a blocked domain can still arrive
 * in other clients until the provider-rule work (P5) lands.
 */
async function runDomainBlock(orgId, account, normalizedDomain, deps = {}) {
  store.markBlocked({ orgId, accountId: account.id, target: normalizedDomain, type: 'domain' });
  const screened = store.screenDomainMessages(orgId, account.id, normalizedDomain);
  const suffix = '@' + normalizedDomain;
  const { junkFolder, junkMatched, junkMoved, junkFailed } = await moveBlockedToJunk(
    orgId, account,
    (m) => (m.fromAddr || '').toString().trim().toLowerCase().endsWith(suffix),
    deps,
  );
  return { screened, junkFolder, junkMatched, junkMoved, junkFailed, providerRule: 'none' };
}

/**
 * Sender-scope block execution:
 * 1. markBlocked sets the human-marked-bad reputation signal so the NEXT
 *    sync's fast-path (getReputationVerdict, consulted in syncWorker.js
 *    before classify()) screens future mail from this sender immediately.
 * 2. screenSenderMessages re-zones this sender's currently-stored messages to
 *    'screened' right away — the source of truth for why same-sender rows
 *    vanish from Focus/FYI; this alone makes the request succeed.
 * 3. moveBlockedToJunk performs the OPTIONAL best-effort IMAP move to a
 *    Junk/Spam folder; any failure is logged and surfaced via junkFailed.
 * Shared by the instant human route (hBlockSender) and an approved 'block'
 * proposal (executeBlockProposal) so an agent-initiated block runs the exact
 * same screen+junk-move the human "Block sender" button does.
 */
async function runSenderBlock(orgId, account, normalized, deps) {
  store.markBlocked({ orgId, accountId: account.id, target: normalized, type: 'sender' });
  const screened = store.screenSenderMessages(orgId, account.id, normalized);
  const { junkFolder, junkMatched, junkMoved, junkFailed } = await moveBlockedToJunk(
    orgId, account,
    (m) => (m.fromAddr || '').toString().trim().toLowerCase() === normalized,
    deps,
  );
  return { screened, junkFolder, junkMatched, junkMoved, junkFailed, providerRule: 'none' };
}

/**
 * Instant, human-authoritative "Block sender" — a HUMAN clicking Block
 * executes immediately, with NO approval queue. Separate from the
 * agent-initiated hCreateProposal(kind:'block') / hResolveProposal path (see
 * executeBlockProposal below), which still gates an agent's block suggestion
 * behind human approval; this route never touches inboxq_proposals. Both
 * paths call the SAME runDomainBlock/runSenderBlock mutation functions above,
 * so they can never diverge in what a block actually does.
 */
async function hBlockSender(ctx, deps) {
  const { fromAddr, accountId, scope = 'sender', domain: domainOverride } = ctx.body || {};
  if (!accountId) return bad('fromAddr and accountId required');
  if (!['sender', 'domain'].includes(scope)) return bad('scope must be sender|domain');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);

  if (scope === 'domain') {
    // Domain scope: derive the domain from fromAddr when no explicit domain
    // is supplied, so an existing "Block sender" UI can add a second button
    // that reuses the same fromAddr the user already selected.
    const derived = domainOverride || (fromAddr ? fromAddr.toString().split('@')[1] : '');
    const normalizedDomain = (derived || '').toString().trim().toLowerCase();
    if (!normalizedDomain) return bad('domain required (pass fromAddr or domain)');

    const outcome = await runDomainBlock(ctx.orgId, account, normalizedDomain, deps);
    deps.audit?.({ type: 'action', intent: 'quox.inbox.sender.block', corr: accountId, payload: { orgId: ctx.orgId, scope, target: normalizedDomain, screened: outcome.screened, junkMoved: outcome.junkMoved } });
    return ok({ ok: true, scope, target: normalizedDomain, ...outcome });
  }

  if (!fromAddr) return bad('fromAddr and accountId required');
  const normalized = fromAddr.toString().trim().toLowerCase();
  if (!normalized) return bad('fromAddr required');

  const outcome = await runSenderBlock(ctx.orgId, account, normalized, deps);

  deps.audit?.({ type: 'action', intent: 'quox.inbox.sender.block', corr: accountId, payload: { orgId: ctx.orgId, scope, fromAddr: normalized, screened: outcome.screened, junkMoved: outcome.junkMoved, junkFailed: outcome.junkFailed, providerRule: outcome.providerRule } });
  return ok({ ok: true, scope, target: normalized, sender: normalized, ...outcome });
}

/**
 * Execute an approved 'block' proposal via the SAME runDomainBlock/
 * runSenderBlock functions the instant human route calls — the whole point
 * of the refactor: an agent-proposed block, once approved, does exactly what
 * the big red Block button does, never a lesser or different action.
 * proposal.accountId carries the target account; payload carries scope +
 * target (or the legacy fromAddr shape hCreateProposal already accepted).
 */
async function executeBlockProposal(orgId, proposal, deps) {
  const { scope = 'sender', target, fromAddr, domain: domainOverride } = proposal.payload || {};
  if (!['sender', 'domain'].includes(scope)) throw new Error('proposal_invalid_scope');
  const account = store.getAccount(orgId, proposal.accountId);
  if (!account) throw new Error('account_not_found');

  if (scope === 'domain') {
    const derived = target || domainOverride || (fromAddr ? fromAddr.toString().split('@')[1] : '');
    const normalizedDomain = (derived || '').toString().trim().toLowerCase().replace(/^@/, '');
    if (!normalizedDomain) throw new Error('domain_required');
    const outcome = await runDomainBlock(orgId, account, normalizedDomain, deps);
    return { scope, target: normalizedDomain, ...outcome };
  }

  const raw = target || fromAddr;
  const normalized = (raw || '').toString().trim().toLowerCase();
  if (!normalized) throw new Error('fromAddr_required');
  const outcome = await runSenderBlock(orgId, account, normalized, deps);
  return { scope, target: normalized, ...outcome };
}

/**
 * P1 manual sort: instant, human-authoritative "Move to folder" — a HUMAN
 * clicking/dragging a message onto a folder executes immediately, with NO
 * approval queue, mirroring hBlockSender's contract above. Distinct from the
 * agent-gated 'file' proposal path (hCreateProposal/hResolveProposal +
 * executeFileProposal): this route performs the real, safe IMAP UID MOVE
 * (never COPY+EXPUNGE, via the SAME imap.js moveMessages helper
 * executeFileProposal uses) directly, on the human's say-so alone.
 *
 * Per-message failure isolation: a messageId that does not resolve (unknown,
 * or belongs to another org) is skipped into `failed` without aborting the
 * batch; the resolved messages are grouped by their CURRENT stored folder
 * (a batch may span more than one source folder, same as executeFileProposal)
 * and each source folder's IMAP move is attempted independently — one
 * folder's IMAP error only fails the ids in that folder, the rest still move.
 */
async function hMoveToFolder(ctx, deps) {
  const { messageIds, folder: folderRef, accountId } = ctx.body || {};
  if (!accountId || !folderRef) return bad('folder and accountId required');
  if (!Array.isArray(messageIds) || messageIds.length === 0) return bad('messageIds required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const targetFolder = resolveFolderRef(ctx.orgId, account.id, folderRef);
  if (!targetFolder) return bad('target folder not found', 404);

  let cred;
  try {
    cred = await resolveAccountCred(deps, ctx.orgId, account);
    if (!cred.imap_host || !cred.username || !cred.password) return bad('credential_incomplete', 422);
  } catch (e) {
    return bad(`credential check failed: ${e.message}`, 422);
  }

  const failed = [];
  const bySourceFolder = new Map();
  for (const id of messageIds) {
    // org-scoped AND account-scoped lookup: a cross-org, cross-account (an id
    // belonging to a DIFFERENT mailbox in the same org), or unknown id simply
    // fails in isolation. Account-scoping matters because the move runs against
    // THIS account's credentials and source folder — a sibling account's uid
    // would move the wrong mail and then corrupt that account's stored location.
    const m = store.getMessage(ctx.orgId, id);
    if (!m || m.accountId !== accountId) { failed.push(id); continue; }
    if (!bySourceFolder.has(m.folder)) bySourceFolder.set(m.folder, []);
    bySourceFolder.get(m.folder).push(m);
  }

  const doMove = deps.moveMessages || moveMessages;
  // AQ-9E U2: `moved` is the ARRAY of moved message ids (the frontend needs the
  // ids to know WHICH rows to clear — a bare count can't tell success rows from
  // failed ones), and `moves` carries the undo-log entries this batch created.
  const moved = [];
  const moves = [];
  for (const [sourceFolder, msgs] of bySourceFolder) {
    const uids = msgs.map((m) => m.uid);
    try {
      const res = await doMove({
        host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
        folder: sourceFolder, uids, targetPath: targetFolder.imapPath,
      });
      for (const m of msgs) {
        const destUid = destUidFor(res, m.uid);
        const destUidValidity = destUidValidityOf(res);
        store.updateMessageFolder(ctx.orgId, m.id, { folder: targetFolder.imapPath, uid: destUid, uidvalidity: destUidValidity });
        moved.push(m.id);
        // Record a reversible move: pre-move identity (to put it back) + post-move
        // location (to find it). message_ref carries the RFC Message-ID so undo
        // can re-resolve when the destination uid was never confirmed.
        const moveId = store.recordMove(ctx.orgId, {
          accountId, messageId: m.id, messageRef: m.messageId || null,
          fromFolder: sourceFolder, fromUid: m.uid, fromUidvalidity: m.uidvalidity || null,
          toFolder: targetFolder.imapPath, toUid: destUid, toUidvalidity: destUidValidity,
          kind: 'move',
        });
        moves.push({ id: moveId, messageId: m.id, fromFolder: sourceFolder, toFolder: targetFolder.imapPath });
      }
    } catch (e) {
      // This source folder's IMAP move failed — isolate the failure to its
      // own ids and keep processing any other source folders in the batch.
      for (const m of msgs) failed.push(m.id);
    }
  }

  deps.audit?.({ type: 'action', intent: 'quox.inbox.messages.move_to_folder', corr: accountId, payload: { orgId: ctx.orgId, folder: targetFolder.imapPath, moved: moved.length, failed: failed.length } });
  return ok({ moved, failed, moves });
}

/**
 * AQ-9E U2: reverse a recorded move. Looks up the undo-log entry (org-scoped),
 * performs the reverse IMAP move from the destination folder back to the source
 * folder, updates the stored location, and marks the move undone. Idempotent-
 * safe: a move already undone 409s rather than moving anything a second time.
 * The destination UID to reverse is the recorded to_uid; when that was never
 * confirmed (null), it is re-resolved by Message-ID in the destination folder
 * (and a message that still cannot be located honestly 409s rather than moving
 * the wrong mail).
 */
async function hUndoMove(ctx, deps) {
  const { moveId } = ctx.body || {};
  if (!moveId) return bad('moveId required');
  const move = store.getMove(ctx.orgId, moveId);
  if (!move) return bad('move not found', 404);
  if (move.undone) return bad('move already undone', 409);
  const account = store.getAccount(ctx.orgId, move.accountId);
  if (!account) return bad('account not found', 404);

  // #3 stale-move guard: the recorded destination is only safe to reverse while
  // the message is still where this move left it. If it has since moved again
  // (its stored folder no longer matches move.toFolder), undoing would act on
  // the wrong mail — refuse rather than move whatever now sits at the old uid.
  const stored = store.getMessage(ctx.orgId, move.messageId);
  if (!stored) return bad('message not found', 404);
  if (stored.folder !== move.toFolder) return bad('move superseded by a later change', 409);

  let cred;
  try {
    cred = await resolveAccountCred(deps, ctx.orgId, account);
    if (!cred.imap_host || !cred.username || !cred.password) return bad('credential_incomplete', 422);
  } catch (e) {
    return bad(`credential check failed: ${e.message}`, 422);
  }

  // Find the message's CURRENT uid in the destination folder.
  let curUid = move.toUid;
  if (curUid == null) {
    if (!move.messageRef) return bad('unresolved_location', 409);
    try {
      const doFetch = deps.fetchByMessageId || fetchByMessageId;
      const hits = await doFetch({
        host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
        folder: move.toFolder, messageId: move.messageRef,
      });
      const hit = Array.isArray(hits) ? hits.find((h) => h && h.messageId === move.messageRef) : null;
      if (!hit || hit.uid == null) return bad('unresolved_location', 409);
      curUid = hit.uid;
    } catch (e) {
      return bad(`undo re-resolve failed: ${e.message}`, 422);
    }
  }

  const doMove = deps.moveMessages || moveMessages;
  let res;
  try {
    res = await doMove({
      host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
      folder: move.toFolder, uids: [curUid], targetPath: move.fromFolder,
    });
  } catch (e) {
    return bad(`undo move failed: ${e.message}`, 502);
  }

  const newUid = destUidFor(res, curUid);
  const newUidValidity = destUidValidityOf(res);
  store.updateMessageFolder(ctx.orgId, move.messageId, { folder: move.fromFolder, uid: newUid, uidvalidity: newUidValidity });
  store.markMoveUndone(ctx.orgId, moveId);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.move.undo', corr: move.accountId, payload: { orgId: ctx.orgId, moveId, messageId: move.messageId, restoredTo: move.fromFolder } });
  return ok({ ok: true, moveId, messageId: move.messageId, restoredTo: move.fromFolder, uid: newUid });
}

/** AQ-9E U2: recent undoable moves for an account (newest first). */
async function hListMoves(ctx) {
  const { accountId, limit } = ctx.query || {};
  const foreign = foreignAccountFilter(ctx);
  const moves = store.listRecentMoves(ctx.orgId, { accountId: accountId || null, limit: limit ? Number(limit) : 20 })
    .filter((m) => !foreign(m.accountId));
  return ok({ moves });
}

/**
 * Trust reverses block: move a trusted sender's messages out of the account's
 * Junk/Spam folder(s) back to INBOX (real UID MOVE). Matches by exact
 * lowercased from_addr and a Junk-named folder only. No creds / no uid /
 * IMAP error => isolated, counted as not moved, never thrown.
 */
async function moveTrustedOutOfJunk(orgId, account, normalizedAddr, deps) {
  const result = { matched: 0, movedBack: 0, failed: false };
  try {
    const inJunk = store.listMessages(orgId, { accountId: account.id, limit: 500 })
      .filter((m) => /\b(spam|junk|bulk)\b/i.test(m.folder || '')
        && (m.fromAddr || '').toString().trim().toLowerCase() === normalizedAddr);
    result.matched = inJunk.length;
    if (!inJunk.length) return result;
    const movable = inJunk.filter((m) => m.uid != null);
    if (movable.length < inJunk.length) result.failed = true;
    if (!movable.length) return result;
    const cred = await resolveAccountCred(deps, orgId, account);
    if (!(cred && cred.imap_host && cred.username && cred.password)) { result.failed = true; return result; }
    const doMove = deps.moveMessages || moveMessages;
    const byFolder = new Map();
    for (const m of movable) {
      if (!byFolder.has(m.folder)) byFolder.set(m.folder, []);
      byFolder.get(m.folder).push(m);
    }
    for (const [sourceFolder, msgs] of byFolder) {
      try {
        const res = await doMove({
          host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
          folder: sourceFolder, uids: msgs.map((m) => m.uid), targetPath: 'INBOX',
        });
        for (const m of msgs) {
          store.updateMessageFolder(orgId, m.id, { folder: 'INBOX', uid: destUidFor(res, m.uid), uidvalidity: destUidValidityOf(res) });
        }
        result.movedBack += (res && typeof res.moved === 'number') ? res.moved : msgs.length;
      } catch (e) {
        result.failed = true;
        console.error('[inboxq] trust: best-effort move out of Junk failed:', e?.message);
      }
    }
  } catch (e) {
    result.failed = true;
    console.error('[inboxq] trust: junk reverse move failed:', e?.message);
  }
  return result;
}

/**
 * P1 manual sort: instant, human-authoritative "Trust sender" — the ALLOW
 * mirror of hBlockSender above, with no approval queue. Sets the dedicated
 * `trusted` reputation flag (store.markSenderTrusted), which
 * getReputationVerdict now honours as its FIRST-checked fast path (wins over
 * a stale blocked/spam signal — see store.js), then re-zones this sender's
 * currently-stored Screened/FYI/Auto mail back to 'focus' right away
 * (store.restoreSenderMessages) — the source of truth for the human seeing
 * the sender's mail return to Focus immediately, independent of any future
 * sync/reclassify pass. Then (INBOXQ-POLISH) best-effort
 * moves the sender's mail out of Junk back to INBOX; the trust decision itself
 * never depends on that IMAP move succeeding.
 */
async function hTrustSender(ctx, deps) {
  const { fromAddr, accountId } = ctx.body || {};
  if (!fromAddr || !accountId) return bad('fromAddr and accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const normalized = fromAddr.toString().trim().toLowerCase();
  if (!normalized) return bad('fromAddr required');

  store.markSenderTrusted({ orgId: ctx.orgId, accountId: account.id, fromAddr: normalized });
  const restored = store.restoreSenderMessages(ctx.orgId, account.id, normalized);

  // INBOXQ-POLISH: reverse a block's physical Junk move. Every stored message
  // from THIS exact sender that currently sits in a Junk/Spam folder is moved
  // back to INBOX with a real UID MOVE. Best-effort and isolated per source
  // folder; a failure is reported (movedBackFailed), never thrown.
  const back = await moveTrustedOutOfJunk(ctx.orgId, account, normalized, deps);

  deps.audit?.({ type: 'action', intent: 'quox.inbox.sender.trust', corr: accountId, payload: { orgId: ctx.orgId, fromAddr: normalized, restored, movedBack: back.movedBack } });
  const out = { ok: true, restored };
  // Only present when the sender actually had mail in Junk, so the response
  // for a sender with nothing in Junk is unchanged.
  if (back.matched > 0) { out.movedBack = back.movedBack; if (back.failed) out.movedBackFailed = true; }
  return ok(out);
}

/** GET /senders/blocked?accountId= -> { blocked: [{target,type,blockedAt}] }. */
async function hListBlocked(ctx) {
  const accountId = ctx.query?.accountId || null;
  if (!accountId) return bad('accountId required');
  return ok({ blocked: store.listBlocked(ctx.orgId, accountId) });
}

/** POST /senders/unblock {target, type, accountId} -> { ok, target, type }. */
async function hUnblock(ctx, deps) {
  const { target, type = 'sender', accountId } = ctx.body || {};
  if (!target || !accountId) return bad('target and accountId required');
  if (!['sender', 'domain'].includes(type)) return bad('type must be sender|domain');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const changed = store.unblock(ctx.orgId, accountId, target, type);
  if (!changed) return bad('not blocked', 404);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.sender.unblock', corr: accountId, payload: { orgId: ctx.orgId, target, type } });
  return ok({ ok: true, target, type });
}

// --- rules (P3: user-defined auto-sort, the owner's "spamfilter-blocker") -----
//
// See lib/inboxq/rules.js for match semantics. Applied on every sync
// (syncWorker.js, BEFORE reputation-block, AFTER trusted-sender allow) and
// against a backlog of already-stored mail via hApplyRules below.

/** GET /rules?accountId= -> { rules }. */
async function hListRules(ctx) {
  const accountId = ctx.query?.accountId || null;
  if (!accountId) return bad('accountId required');
  return ok({ rules: store.listRules(ctx.orgId, accountId) });
}

/** POST /rules {accountId, matchType, matchValue, action, targetFolder?, priority?, enabled?} -> { rule }. */
async function hCreateRule(ctx, deps) {
  const { accountId, matchType, matchValue, action, targetFolder, priority, enabled } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  let rule;
  try {
    rule = store.createRule({
      orgId: ctx.orgId,
      accountId,
      matchType,
      matchValue,
      action,
      targetFolder: targetFolder || null,
      enabled: enabled !== undefined ? Boolean(enabled) : true,
      priority: priority !== undefined ? Number(priority) : 0,
      createdBy: ctx.userId || null,
    });
  } catch (e) {
    return bad(e.message, 422);
  }
  deps.audit?.({ type: 'action', intent: 'quox.inbox.rule.create', corr: rule.id, payload: { orgId: ctx.orgId, accountId, matchType, matchValue, action, targetFolder: targetFolder || null } });
  return ok({ rule });
}

/** PATCH /rules/:ruleId {matchType?, matchValue?, action?, targetFolder?, priority?, enabled?} -> { rule }. */
async function hUpdateRule(ctx, deps) {
  const ruleId = ctx.params.ruleId;
  const existing = store.getRule(ctx.orgId, ruleId);
  if (!existing) return bad('rule not found', 404);
  const { matchType, matchValue, action, targetFolder, priority, enabled } = ctx.body || {};
  let rule;
  try {
    rule = store.updateRule(ctx.orgId, ruleId, {
      matchType, matchValue, action,
      targetFolder: targetFolder !== undefined ? (targetFolder || null) : undefined,
      priority, enabled,
    });
  } catch (e) {
    return bad(e.message, 422);
  }
  if (!rule) return bad('rule not found', 404);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.rule.update', corr: rule.id, payload: { orgId: ctx.orgId, ruleId: rule.id, enabled: rule.enabled } });
  return ok({ rule });
}

/** DELETE /rules/:ruleId -> { removed }. */
async function hDeleteRule(ctx, deps) {
  const ruleId = ctx.params.ruleId;
  const removed = store.deleteRule(ctx.orgId, ruleId);
  if (!removed) return bad('rule not found', 404);
  deps.audit?.({ type: 'action', intent: 'quox.inbox.rule.delete', corr: ruleId, payload: { orgId: ctx.orgId } });
  return ok({ removed: true });
}

/**
 * POST /rules/preview {matchType, matchValue, accountId} -> { matchCount, sample }.
 * D4: a DRY-RUN over the account's already-STORED messages so the UI can show
 * "this would match N" before the human saves the rule — never touches IMAP,
 * never mutates anything. Same scan window as hReclassify/hApplyRules (the
 * account's most recent 500 stored messages, store.listMessages' own cap) —
 * matchCount and sample are honest counts within that window, not a claim
 * about the account's entire mail history.
 */
async function hPreviewRule(ctx) {
  const { matchType, matchValue, accountId } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  if (!RULE_MATCH_TYPES.includes(matchType)) return bad(`matchType must be one of: ${RULE_MATCH_TYPES.join(', ')}`);
  if (!matchValue || !matchValue.toString().trim()) return bad('matchValue required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const candidateRule = { matchType, matchValue, enabled: true };
  const rows = store.listMessages(ctx.orgId, { accountId, limit: 500 });
  const matches = rows.filter((m) => matchRule(candidateRule, m));
  return ok({
    matchCount: matches.length,
    sample: matches.slice(0, 10).map((m) => ({ id: m.id, fromAddr: m.fromAddr, fromName: m.fromName, subject: m.subject, dateTs: m.dateTs })),
  });
}

/**
 * POST /rules/apply {accountId, ruleId?} -> { applied, moved, screened, blocked }.
 * The user-triggered backlog pass: apply enabled rules (or just `ruleId`, if
 * given) to the account's already-stored mail, not just future sync ingest.
 * Same first-match-wins, highest-priority-first evaluation as the sync
 * path (findMatchingRule), over the same scanned window as hReclassify
 * (store.listMessages' 500-row cap). 'move' rules perform a real IMAP move
 * (best-effort: a credential failure downgrades to screen/block-only for
 * this pass, never a hard error); every message is failure-isolated by
 * grouping IMAP moves per (target folder, source folder) so one group's
 * failure never aborts the rest of the batch.
 */
async function hApplyRules(ctx, deps) {
  const { accountId, ruleId } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);

  let rules = store.listRules(ctx.orgId, accountId).filter((r) => r.enabled);
  if (ruleId) {
    rules = rules.filter((r) => r.id === ruleId);
    if (rules.length === 0) return bad('rule not found or disabled', 404);
  }
  if (rules.length === 0) return ok({ applied: 0, moved: 0, screened: 0, blocked: 0 });

  const messages = store.listMessages(ctx.orgId, { accountId, limit: 500 });

  // Resolving the credential is best-effort here: a screen/block-only backlog
  // pass must still succeed even when the mailbox credential is currently
  // broken — only 'move' rules need real IMAP access.
  let cred = null;
  try {
    cred = await resolveAccountCred(deps, ctx.orgId, account);
    if (!cred || !cred.imap_host || !cred.username || !cred.password) cred = null;
  } catch { cred = null; }

  const doMove = deps.moveMessages || moveMessages;
  const folderCache = new Map();
  const movesByTarget = new Map(); // targetPath -> matched messages
  let applied = 0;
  let screenedCount = 0;
  let blockedCount = 0;

  for (const m of messages) {
    const match = findMatchingRule(rules, m);
    if (!match) continue;
    applied += 1;
    if (match.action === 'block') {
      try { store.markBlocked({ orgId: ctx.orgId, accountId, target: m.fromAddr, type: 'sender' }); } catch { /* isolated — the zone update below is still attempted */ }
      if (store.updateMessageZone(ctx.orgId, m.id, 'screened')) blockedCount += 1;
    } else if (match.action === 'screen') {
      if (store.updateMessageZone(ctx.orgId, m.id, 'screened')) screenedCount += 1;
    } else if (match.action === 'move' && cred) {
      let targetFolder = folderCache.get(match.targetFolder);
      if (targetFolder === undefined) {
        targetFolder = resolveFolderRef(ctx.orgId, accountId, match.targetFolder);
        folderCache.set(match.targetFolder, targetFolder);
      }
      if (targetFolder) {
        if (!movesByTarget.has(targetFolder.imapPath)) movesByTarget.set(targetFolder.imapPath, []);
        movesByTarget.get(targetFolder.imapPath).push(m);
      }
    }
  }

  let movedCount = 0;
  for (const [targetPath, msgs] of movesByTarget) {
    const bySourceFolder = new Map();
    for (const m of msgs) {
      if (!bySourceFolder.has(m.folder)) bySourceFolder.set(m.folder, []);
      bySourceFolder.get(m.folder).push(m);
    }
    for (const [sourceFolder, msgs2] of bySourceFolder) {
      try {
        const uids = msgs2.map((m) => m.uid);
        const res = await doMove({
          host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
          folder: sourceFolder, uids, targetPath,
        });
        movedCount += (res && typeof res.moved === 'number') ? res.moved : uids.length;
        for (const m of msgs2) {
          store.updateMessageFolder(ctx.orgId, m.id, { folder: targetPath, uid: destUidFor(res, m.uid), uidvalidity: destUidValidityOf(res) });
        }
      } catch (e) {
        // This (target, source) group's move failed — isolated, the rest of
        // the batch (other groups, other actions) still applies.
      }
    }
  }

  deps.audit?.({ type: 'action', intent: 'quox.inbox.rule.apply', corr: accountId, payload: { orgId: ctx.orgId, ruleId: ruleId || null, applied, moved: movedCount, screened: screenedCount, blocked: blockedCount } });
  return ok({ applied, moved: movedCount, screened: screenedCount, blocked: blockedCount });
}

async function hGetSettings(ctx) {
  return ok({ settings: { ...store.getSettings(ctx.orgId), availableClassifierModels: store.AVAILABLE_CLASSIFIER_MODELS } });
}

async function hUpdateSettings(ctx, deps) {
  const { syncEnabled, syncIntervalMin, llmBudgetPerTick, classifierModel } = ctx.body || {};
  // Cost control: reject an out-of-list model rather than silently ignoring
  // or accepting an arbitrary (possibly expensive) model id. null/undefined
  // (disable) is always allowed.
  if (classifierModel !== undefined && classifierModel !== null) {
    const allowed = store.AVAILABLE_CLASSIFIER_MODELS.some((m) => m.id === classifierModel);
    if (!allowed) {
      return bad(`classifierModel must be one of: ${store.AVAILABLE_CLASSIFIER_MODELS.map((m) => m.id).join(', ')} (or null to disable)`);
    }
  }
  const settings = store.setSettings(ctx.orgId, { syncEnabled, syncIntervalMin, llmBudgetPerTick, classifierModel });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.settings.update', corr: ctx.orgId, payload: { orgId: ctx.orgId, settings } });
  return ok({ settings: { ...settings, availableClassifierModels: store.AVAILABLE_CLASSIFIER_MODELS } });
}

// --- P3 physical filing engine ----------------------------------------------
//
// Off by default, per-org opt-in (inboxq_settings.physical_filing_enabled —
// same shape as syncEnabled/classifierModel). NEVER runs on connect. Folder
// mapping is store.zoneToFolder (focus always stays in INBOX; screened is
// always a REVIEW folder, never auto-Junk; fyi/auto are confidence-gated,
// low-confidence going to the Unsure review folder rather than being
// misfiled or left to rot — see store.js's doc comment for the exact bar).

/**
 * Idempotent: creates the 4 InboxQ/* mailboxes on the account's real IMAP
 * server (skipping any that already exist) and unions them into the
 * account's SYNCED folder set (store.updateAccountFolders) so they are both
 * browsable in the app and resolvable by store.resolveFolderRef's raw-synced-
 * path fallback — the exact mechanism the rules engine's custom-folder move
 * targets already rely on. Throws on a hard failure (bad credential, no IMAP
 * access at all); a single folder's CREATE failing (e.g. a races-with-itself
 * "already exists" from the server) is isolated and does not abort the rest.
 */
async function ensureFilingFolders(orgId, accountId, deps) {
  const account = store.getAccount(orgId, accountId);
  if (!account) throw new Error('account_not_found');
  const cred = await resolveAccountCred(deps, orgId, account);
  if (!cred.imap_host || !cred.username || !cred.password) throw new Error('credential_incomplete');

  let existingRemote = [];
  try {
    existingRemote = await (deps.listFolders || listFolders)({ host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256 });
  } catch {
    // A listing failure is not fatal here — we simply attempt CREATE on all
    // 4 paths below and treat an "already exists"-shaped error as success.
    existingRemote = [];
  }
  const existingSet = new Set(existingRemote.map((f) => String(f).toLowerCase()));

  const created = [];
  for (const path of store.FILING_FOLDER_LIST) {
    if (existingSet.has(path.toLowerCase())) continue;
    try {
      await (deps.createImapFolder || createImapFolder)({ host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256, path });
      created.push(path);
    } catch (e) {
      // A folder that already exists (race, or the listing above missed it)
      // is not a failure; any other failure is isolated to this one folder
      // so the remaining 3 still get created.
      if (!/exist/i.test(e?.message || '')) {
        console.error(`[inboxq] filing: create folder "${path}" failed:`, e?.message);
      }
    }
  }

  const currentFolders = Array.isArray(account.folders) ? account.folders : ['INBOX'];
  const union = Array.from(new Set([...currentFolders, ...store.FILING_FOLDER_LIST]));
  if (union.length !== currentFolders.length) {
    store.updateAccountFolders(orgId, accountId, union);
  }

  return { created, folders: { ...store.FILING_FOLDERS } };
}

/**
 * The backlog counterpart of syncWorker.js's per-sync filing queue: scans the
 * account's already-STORED mail (store.listMessages' 500-row cap, same
 * window as hReclassify/hApplyRules), computes each message's filing target
 * via store.zoneToFolder(zone, confidence), and performs a real, safe IMAP
 * UID MOVE grouped by (target, source folder) so one group's failure never
 * aborts the rest — same failure-isolation shape as hApplyRules/
 * hMoveToFolder. A missing/broken credential fails every candidate message
 * in isolation (never throws) so the caller (hEnableFiling) can still report
 * enabled:true with an honest failed list.
 */
async function moveBacklogForFiling(orgId, accountId, deps) {
  const account = store.getAccount(orgId, accountId);
  if (!account) throw new Error('account_not_found');
  const messages = store.listMessages(orgId, { accountId, limit: 500 });
  const byTarget = new Map();
  for (const m of messages) {
    const target = store.zoneToFolder(m.zone, m.confidence);
    if (!target) continue;
    if (!byTarget.has(target)) byTarget.set(target, []);
    byTarget.get(target).push(m);
  }
  if (byTarget.size === 0) return { moved: 0, failed: [] };

  let cred = null;
  try {
    cred = await resolveAccountCred(deps, orgId, account);
    if (!cred || !cred.imap_host || !cred.username || !cred.password) cred = null;
  } catch { cred = null; }

  if (!cred) {
    const failed = [];
    for (const msgs of byTarget.values()) for (const m of msgs) failed.push(m.id);
    return { moved: 0, failed };
  }

  const doMove = deps.moveMessages || moveMessages;
  let moved = 0;
  const failed = [];
  for (const [targetPath, msgs] of byTarget) {
    const bySourceFolder = new Map();
    for (const m of msgs) {
      if (m.folder === targetPath) continue; // already filed there
      if (!bySourceFolder.has(m.folder)) bySourceFolder.set(m.folder, []);
      bySourceFolder.get(m.folder).push(m);
    }
    for (const [sourceFolder, msgs2] of bySourceFolder) {
      try {
        const uids = msgs2.map((m) => m.uid);
        const res = await doMove({
          host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
          folder: sourceFolder, uids, targetPath,
        });
        const movedCount = (res && typeof res.moved === 'number') ? res.moved : uids.length;
        moved += movedCount;
        for (const m of msgs2) {
          store.updateMessageFolder(orgId, m.id, { folder: targetPath, uid: destUidFor(res, m.uid), uidvalidity: destUidValidityOf(res) });
        }
      } catch (e) {
        for (const m of msgs2) failed.push(m.id);
      }
    }
  }
  return { moved, failed };
}

/** GET /filing/status?accountId= -> { enabled, folders: {fyi,auto,screened,unsure} }. */
async function hFilingStatus(ctx) {
  const accountId = ctx.query?.accountId || null;
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const settings = store.getSettings(ctx.orgId);
  return ok({ enabled: Boolean(settings.physicalFilingEnabled), folders: { ...store.FILING_FOLDERS } });
}

/**
 * POST /filing/preview {accountId} -> { plan: [{target, count}], total }.
 * DRY-RUN over the account's already-STORED mail only — for every stored
 * message, computes where store.zoneToFolder would file it and tallies
 * counts per target. NEVER touches IMAP, NEVER mutates anything: the human
 * sees exactly what enabling (or applying to backlog) WOULD do before it
 * happens. Same scan window as hPreviewRule/hReclassify (store.listMessages'
 * 500-row cap) — an honest count within that window, not a claim about the
 * account's entire mail history.
 */
async function hPreviewFiling(ctx) {
  const { accountId } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  const messages = store.listMessages(ctx.orgId, { accountId, limit: 500 });
  const counts = new Map();
  for (const m of messages) {
    const target = store.zoneToFolder(m.zone, m.confidence);
    if (!target) continue;
    counts.set(target, (counts.get(target) || 0) + 1);
  }
  const plan = [...counts.entries()].map(([target, count]) => ({ target, count }));
  const total = plan.reduce((sum, p) => sum + p.count, 0);
  return ok({ plan, total });
}

/**
 * POST /filing/enable {accountId, applyToExisting} -> { enabled, created, moved, failed }.
 * Creates the 4 InboxQ/* folders (idempotent) and unions them into the
 * account's synced set, THEN flips inboxq_settings.physical_filing_enabled
 * ON for the org — an explicit opt-in, never implied by anything else. When
 * applyToExisting is truthy, ALSO runs a real, failure-isolated backlog move
 * of the account's already-stored mail right now (moveBacklogForFiling);
 * otherwise enabling only takes effect on FUTURE syncs (syncWorker.js).
 */
async function hEnableFiling(ctx, deps) {
  const { accountId, applyToExisting } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);

  let setup;
  try {
    setup = await ensureFilingFolders(ctx.orgId, accountId, deps);
  } catch (e) {
    return bad(`filing folder setup failed: ${e.message}`, 502);
  }

  store.setSettings(ctx.orgId, { physicalFilingEnabled: true });

  let moved = 0;
  let failed = [];
  if (applyToExisting) {
    const backlog = await moveBacklogForFiling(ctx.orgId, accountId, deps);
    moved = backlog.moved;
    failed = backlog.failed;
  }

  deps.audit?.({ type: 'action', intent: 'quox.inbox.filing.enable', corr: accountId, payload: { orgId: ctx.orgId, applyToExisting: Boolean(applyToExisting), created: setup.created, moved, failed: failed.length } });
  return ok({ enabled: true, created: setup.created, moved, failed });
}

/**
 * POST /filing/disable {accountId} -> { enabled: false, note }.
 * Turns future physical filing OFF (org-scoped). Deliberately does NOT
 * un-move mail already physically filed — reversing a real mail move is a
 * second, unannounced mail effect nobody asked for; the response says so
 * explicitly rather than leaving the human to assume it happened.
 */
async function hDisableFiling(ctx, deps) {
  const { accountId } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);
  store.setSettings(ctx.orgId, { physicalFilingEnabled: false });
  deps.audit?.({ type: 'action', intent: 'quox.inbox.filing.disable', corr: accountId, payload: { orgId: ctx.orgId } });
  return ok({ enabled: false, note: 'already-filed mail was not moved back; only future syncs stop physically filing' });
}

/**
 * POST /messages/confirm-junk {messageIds, accountId} -> { moved, blocked, failed }.
 * A human's escalation from InboxQ/Screened (a review folder, never
 * auto-Junk) to the mailbox's REAL Junk/Spam folder, for a message they have
 * looked at and confirmed IS junk. Two effects, both best-effort/isolated:
 * (1) markBlocked on each distinct sender — the SAME instant, human-
 * authoritative block hBlockSender uses, so future mail from that sender is
 * screened from the very next message; (2) a real IMAP move to the
 * account's Spam/Junk folder, resolved the SAME way a block does (prefer a
 * synced junk folder, else discover one on the server, else create 'Junk').
 * A message whose IMAP move fails is left in place — reported in `failed`,
 * never silently dropped; the sender block still applies.
 */
async function hConfirmJunk(ctx, deps) {
  const { messageIds, accountId } = ctx.body || {};
  if (!accountId) return bad('accountId required');
  if (!Array.isArray(messageIds) || messageIds.length === 0) return bad('messageIds required');
  const account = store.getAccount(ctx.orgId, accountId);
  if (!account) return bad('account not found', 404);

  const messages = [];
  const failed = [];
  for (const id of messageIds) {
    // Account-scoped as well as org-scoped: this blocks the sender and moves to
    // THIS account's Junk folder with THIS account's credentials, so a sibling
    // account's id must not be accepted (same reasoning as hMoveToFolder).
    const m = store.getMessage(ctx.orgId, id);
    if (!m || m.accountId !== accountId) { failed.push(id); continue; }
    messages.push(m);
  }

  const blockedSenders = new Set();
  for (const m of messages) {
    const normalized = (m.fromAddr || '').toString().trim().toLowerCase();
    if (!normalized || blockedSenders.has(normalized)) continue;
    try { store.markBlocked({ orgId: ctx.orgId, accountId: account.id, target: normalized, type: 'sender' }); } catch { /* isolated */ }
    blockedSenders.add(normalized);
  }

  // Resolve a real Junk folder the SAME way a block does: prefer a synced junk
  // folder, else discover one on the server (adding it to the synced set), else
  // create 'Junk'. Previously this only looked in account.folders, so an account
  // with no SYNCED junk folder failed the move for every message even when the
  // server had one (owner audit 2026-10-07, self-audit gap a).
  let junkFolder = null;
  try { junkFolder = await resolveJunkFolder(ctx.orgId, account, deps); } catch { junkFolder = null; }

  let moved = 0;
  if (!junkFolder) {
    for (const m of messages) failed.push(m.id);
  } else {
    let cred = null;
    try {
      cred = await resolveAccountCred(deps, ctx.orgId, account);
      if (!cred || !cred.imap_host || !cred.username || !cred.password) cred = null;
    } catch { cred = null; }

    if (!cred) {
      for (const m of messages) if (m.folder !== junkFolder) failed.push(m.id);
    } else {
      const doMove = deps.moveMessages || moveMessages;
      const bySourceFolder = new Map();
      for (const m of messages) {
        if (m.folder === junkFolder) continue; // already there
        if (!bySourceFolder.has(m.folder)) bySourceFolder.set(m.folder, []);
        bySourceFolder.get(m.folder).push(m);
      }
      for (const [sourceFolder, msgs] of bySourceFolder) {
        try {
          const uids = msgs.map((m) => m.uid);
          const res = await doMove({
            host: cred.imap_host, port: cred.imap_port, user: cred.username, pass: cred.password, tlsPin: cred.tls_pin_sha256,
            folder: sourceFolder, uids, targetPath: junkFolder,
          });
          const movedCount = (res && typeof res.moved === 'number') ? res.moved : uids.length;
          moved += movedCount;
          for (const m of msgs) {
            store.updateMessageFolder(ctx.orgId, m.id, { folder: junkFolder, uid: destUidFor(res, m.uid), uidvalidity: destUidValidityOf(res) });
          }
        } catch (e) {
          for (const m of msgs) failed.push(m.id);
        }
      }
    }
  }

  deps.audit?.({ type: 'action', intent: 'quox.inbox.confirm_junk', corr: accountId, payload: { orgId: ctx.orgId, moved, blocked: blockedSenders.size, failed: failed.length } });
  return ok({ moved, blocked: blockedSenders.size, failed });
}

// --- helpers ---------------------------------------------------------------

function redactAccount(a) {
  // Never expose credential material; the credentialId reference is fine (it is
  // a vault handle, not a secret) but we do not echo it to reduce surface.
  return {
    id: a.id, emailAddress: a.emailAddress, displayName: a.displayName,
    folders: a.folders, pollEnabled: a.pollEnabled, createdAt: a.createdAt,
    // quox#1504: the pin is a public certificate fingerprint (not a secret);
    // lastError is a describeImapError() string or a code, never a raw message.
    tlsPinSha256: a.tlsPinSha256 ?? null, lastError: a.lastError ?? null, lastErrorAt: a.lastErrorAt ?? null,
  };
}

/** Resolve an account's IMAP credential (vault) and attach the account's own
 * TLS pin, so every IMAP call for this account verifies against it. */
async function resolveAccountCred(deps, orgId, account) {
  const cred = await (deps.resolveCredential || defaultResolve)(orgId, account.credentialId);
  if (!cred || typeof cred !== 'object') return cred;
  return { ...cred, tls_pin_sha256: account.tlsPinSha256 || null };
}

async function defaultResolve(orgId, credentialId) {
  return resolveEmailCredential(orgId, credentialId);
}

// --- express wiring --------------------------------------------------------

/**
 * @param {object} app express app
 * @param {object} deps { requireAuth, resolveOrgId, isPluginLicensed, audit, ...testOverrides }
 */
function registerInboxqRoutes(app, deps = {}) {
  const requireAuth = deps.requireAuth || ((req, res, next) => next());
  const resolveOrgId = deps.resolveOrgId || ((req) => req.headers['x-org-id'] || 'default');
  const isPluginLicensed = deps.isPluginLicensed || (() => true);
  // codex F04: the human ORG ADMIN gate for the governance leaves (claim, tls-pin, cleanup
  // apply/undo). It must reject agent tokens, agent-operated sessions and service keys.
  // server.js supplies requireHumanAdmin adapted to (req,res,next); the default here is
  // fail-CLOSED so a misconfiguration cannot silently let an agent through.
  const requireHuman = deps.requireHuman || ((req, res) => res.status(403).json({ error: 'human_actor_required' }));
  // AQ-9E-14 (member decide): deciding a proposal (approve/deny) needs a verified HUMAN, whatever
  // their org role; withOwnership (ownerWrite) then requires that human to OWN the mailbox. It
  // rejects agent tokens, attach leases, agent-operated sessions, MCP tokens and service keys.
  // server.js supplies requireHumanActor adapted to (req,res,next); fail-CLOSED by default.
  const requireHumanDecider = deps.requireHumanActor || ((req, res) => res.status(403).json({ error: 'human_actor_required' }));

  const wrap = (handler) => async (req, res) => {
    try {
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      if (!(await isPluginLicensed(orgId, 'inboxq'))) return res.status(402).json({ error: 'inboxq not licensed for this org' });
      // AQ-1C: the person is the authenticated user, or (service caller) the trusted delegation
      // invocation when it belongs to THIS org. Never a body field (withOwnership refuses one).
      const inv = req.delegationInvocation && typeof req.delegationInvocation === 'object' ? req.delegationInvocation : null;
      const userId = req.user?.id || req.auth?.userId || null;
      const ctx = {
        orgId,
        userId,
        delegationInvocation: (req.service && inv && String(inv.org_id || '') === String(orgId)) ? inv : null,
        // AQ-1C part 2: who may change ownership. Both fail closed when the dep is absent.
        isHumanOrgAdmin: typeof deps.isHumanAdmin === 'function' ? Boolean(deps.isHumanAdmin(req)) : false,
        isHumanActor: typeof deps.isHumanActor === 'function' ? Boolean(deps.isHumanActor(req)) : false,
        // The org OWNER as a person (a human admin whose role is owner); fails closed without isHumanAdmin.
        isHumanOrgOwner: Boolean(typeof deps.isHumanAdmin === 'function' && deps.isHumanAdmin(req) && req.user && req.user.dashboardRole === 'owner'),
        // The signed-in person's login email (authenticated user only, never a body field):
        // the identity an unclaimed mailbox claim is checked against.
        principalEmail: (!req.service && req.user && typeof req.user.email === 'string') ? req.user.email : null,
        body: req.body || {},
        params: req.params || {},
        query: req.query || {},
        // AQ-9E-13 M1: a request-bound step-up verifier for high-risk cleanup
        // approvals. deps.verifyStepUp overrides it in unit tests.
        verifyStepUp: (scope = 'approve') => (deps.verifyStepUp || defaultVerifyStepUp)({ req, orgId, userId, scope }),
        // AQ-9E-14: the person's own credentials (never a service key), so closing the linked
        // Approvals card can carry an auth-minted proof of THEIR decision.
        userAuth: approvalsQueue.userAuthFromRequest(req),
      };
      const { status, json } = await withOwnership(handler)(ctx, deps);
      res.status(status).json(json);
    } catch (e) {
      // Never leak internals; log server-side.
      console.error('[inboxq] route error:', e?.message);
      res.status(500).json({ error: 'internal_error' });
    }
  };

  app.get('/api/v1/inboxq/accounts', requireAuth, wrap(hListAccounts));
  app.post('/api/v1/inboxq/accounts', requireAuth, wrap(hCreateAccount));
  app.delete('/api/v1/inboxq/accounts/:accountId', requireAuth, wrap(hDeleteAccount));
  // AQ-1C part 2: ownership leaves. share/unshare: the owner (a person) or a human org admin,
  // decided in the handler; claim: human org admin only (route gate) on an unclaimed mailbox.
  app.post('/api/v1/inboxq/accounts/:accountId/share', requireAuth, wrap(hShareAccount));
  app.post('/api/v1/inboxq/accounts/:accountId/unshare', requireAuth, wrap(hUnshareAccount));
  app.post('/api/v1/inboxq/accounts/:accountId/claim', requireAuth, requireHuman, wrap(hClaimAccount));
  app.get('/api/v1/inboxq/accounts/:accountId/available-folders', requireAuth, wrap(hAvailableFolders));
  app.put('/api/v1/inboxq/accounts/:accountId/folders', requireAuth, wrap(hUpdateAccountFolders));
  // quox#1504: TLS trust is a governance write: human org admin only.
  app.put('/api/v1/inboxq/accounts/:accountId/tls-pin', requireAuth, requireHuman, wrap(hSetAccountTlsPin));
  app.get('/api/v1/inboxq/messages', requireAuth, wrap(hListMessages));
  // Registered BEFORE '/messages/:id' — Express matches route order, and
  // '/messages/:id' would otherwise swallow '/messages/search' as id='search'.
  app.get('/api/v1/inboxq/messages/search', requireAuth, wrap(hSearchMessages));
  app.get('/api/v1/inboxq/messages/:id', requireAuth, wrap(hGetMessage));
  // AQ-9E-12: sent mail nobody has replied to yet (read-only).
  app.get('/api/v1/inboxq/waiting', requireAuth, wrap(hWaitingOnReply));
  app.post('/api/v1/inboxq/messages/:id/move', requireAuth, wrap(hMoveMessage));
  app.post('/api/v1/inboxq/messages/:id/seen', requireAuth, wrap(hSetSeen));
  app.post('/api/v1/inboxq/messages/:id/fetch-body', requireAuth, wrap(hFetchMessageBody));
  app.post('/api/v1/inboxq/messages/backfill-bodies', requireAuth, wrap(hBackfillBodies));
  app.post('/api/v1/inboxq/messages/move-to-folder', requireAuth, wrap(hMoveToFolder));
  // AQ-9E U2: reversible moves
  app.get('/api/v1/inboxq/moves/recent', requireAuth, wrap(hListMoves));
  app.post('/api/v1/inboxq/moves/undo', requireAuth, wrap(hUndoMove));
  app.post('/api/v1/inboxq/messages/confirm-junk', requireAuth, wrap(hConfirmJunk));
  app.post('/api/v1/inboxq/senders/block', requireAuth, wrap(hBlockSender));
  app.post('/api/v1/inboxq/senders/trust', requireAuth, wrap(hTrustSender));
  app.get('/api/v1/inboxq/senders/blocked', requireAuth, wrap(hListBlocked));
  app.post('/api/v1/inboxq/senders/unblock', requireAuth, wrap(hUnblock));
  app.get('/api/v1/inboxq/rules', requireAuth, wrap(hListRules));
  app.post('/api/v1/inboxq/rules', requireAuth, wrap(hCreateRule));
  app.patch('/api/v1/inboxq/rules/:ruleId', requireAuth, wrap(hUpdateRule));
  app.delete('/api/v1/inboxq/rules/:ruleId', requireAuth, wrap(hDeleteRule));
  app.post('/api/v1/inboxq/rules/preview', requireAuth, wrap(hPreviewRule));
  app.post('/api/v1/inboxq/rules/apply', requireAuth, wrap(hApplyRules));
  app.post('/api/v1/inboxq/reclassify', requireAuth, wrap(hReclassify));
  app.get('/api/v1/inboxq/zones', requireAuth, wrap(hZones));
  app.post('/api/v1/inboxq/sync', requireAuth, wrap(hSync));
  app.get('/api/v1/inboxq/sync-status', requireAuth, wrap(hSyncStatus));
  app.post('/api/v1/inboxq/report/generate', requireAuth, wrap(hGenerateReport));
  app.get('/api/v1/inboxq/report/latest', requireAuth, wrap(hLatestReport));
  app.get('/api/v1/inboxq/watches', requireAuth, wrap(hListWatches));
  app.post('/api/v1/inboxq/watches', requireAuth, wrap(hCreateWatch));
  app.post('/api/v1/inboxq/watches/:watchId/active', requireAuth, wrap(hSetWatchActive));
  app.delete('/api/v1/inboxq/watches/:watchId', requireAuth, wrap(hDeleteWatch));
  app.get('/api/v1/inboxq/settings', requireAuth, wrap(hGetSettings));
  app.put('/api/v1/inboxq/settings', requireAuth, wrap(hUpdateSettings));
  app.get('/api/v1/inboxq/filing/status', requireAuth, wrap(hFilingStatus));
  app.post('/api/v1/inboxq/filing/preview', requireAuth, wrap(hPreviewFiling));
  app.post('/api/v1/inboxq/filing/enable', requireAuth, wrap(hEnableFiling));
  app.post('/api/v1/inboxq/filing/disable', requireAuth, wrap(hDisableFiling));
  // AQ-9E-13a: move-rule bulk cleanup PREVIEW — strictly read-only on the
  // mailbox (no move, no approval card, no apply). A plain read, no gate.
  app.post('/api/v1/inboxq/cleanup/preview', requireAuth, wrap(hCleanupPreview));
  // AQ-9E-13b: the WRITE core. apply files a human approval card and moves
  // nothing until approved (requireHuman — a human must file/own the card);
  // undo reverses one run within 7 days. The approve itself runs through the
  // /proposals/:id/resolve route below (the mailbox owner, a verified human).
  app.post('/api/v1/inboxq/cleanup/apply/:previewId', requireAuth, requireHuman, wrap(hCleanupApply));
  app.post('/api/v1/inboxq/cleanup/undo/:runId', requireAuth, requireHuman, wrap(hCleanupUndo));
  app.get('/api/v1/inboxq/proposals', requireAuth, wrap(hListProposals));
  app.post('/api/v1/inboxq/proposals', requireAuth, wrap(hCreateProposal));
  app.post('/api/v1/inboxq/proposals/:proposalId/resolve', requireAuth, requireHumanDecider, wrap(hResolveProposal));
  // AQ-9E: withdraw decides nothing, so no human-actor gate; the handler allows the proposal's
  // creator, or a HUMAN mailbox owner (VULCAN), behind the same withOwnership read gate.
  app.post('/api/v1/inboxq/proposals/:proposalId/withdraw', requireAuth, wrap(hWithdrawProposal));
  app.get('/api/v1/inboxq/folders', requireAuth, wrap(hListFolders));
  app.get('/api/v1/inboxq/folders/tree', requireAuth, wrap(hFolderTree)); // AQ-9E U3
  app.post('/api/v1/inboxq/folders', requireAuth, wrap(hCreateFolder));
  app.delete('/api/v1/inboxq/folders/:folderId', requireAuth, wrap(hDeleteFolder));

  // VAULT-OAUTH P2: the auth service's connect form reaches InboxQ here (service key only).
  // Fail CLOSED when server.js does not wire the gate.
  const requireServiceKey = deps.requireServiceKey || ((req, res) => res.status(403).json({ error: 'service_key_required' }));
  // Test a sign-in, store nothing. Never log the body (it carries the password).
  // Both check the org's InboxQ licence FIRST (no org = not licensed): a person is never asked to
  // prove a password for a mailbox InboxQ could not then hold.
  const licensed = async (orgId) => {
    if (!orgId) return false;
    try { return Boolean(await isPluginLicensed(orgId, 'inboxq')); } catch { return false; }
  };
  app.post('/api/internal/inboxq/connect/probe', requireServiceKey, async (req, res) => {
    try {
      const b = req.body || {};
      const orgId = typeof b.org_id === 'string' && b.org_id ? b.org_id : null;
      if (!(await licensed(orgId))) return res.status(402).json({ error: 'inboxq not licensed for this org' });
      // VAULT-OAUTH P6: the Google consent callback tests with an access token (XOAUTH2), not a password.
      const pass = typeof b.access_token === 'string' && b.access_token ? makeXoauth2Pass(b.access_token) : b.pass;
      const r = await probeImapLogin({ host: b.host, port: b.port, user: b.user, pass }, deps);
      res.status(200).json(r);
    } catch {
      res.status(500).json({ error: 'internal_error' });
    }
  });
  // Add the mailbox for the person. The auth service has already checked that person (signed in,
  // human, member, SECRETS_WRITE, live test); the person rides as the trusted invocation, the same
  // way a delegated call does, so withOwnership and hCreateAccount make them the owner.
  app.post('/api/internal/inboxq/connect/account', requireServiceKey, async (req, res) => {
    try {
      const b = req.body || {};
      const orgId = typeof b.org_id === 'string' && b.org_id ? b.org_id : null;
      const owner = typeof b.owner_user_id === 'string' ? b.owner_user_id : '';
      const invocation = { org_id: orgId, initiating_user_id: owner };
      if (!(await licensed(orgId))) return res.status(402).json({ error: 'inboxq not licensed for this org' });
      if (!ownership.principalFromCtx({ delegationInvocation: invocation })) {
        return res.status(400).json({ error: 'person_required', message: 'a mailbox is added for a person in an org' });
      }
      const ctx = {
        orgId, userId: null, delegationInvocation: invocation,
        body: { credentialId: b.credential_id, emailAddress: b.email_address || undefined },
        params: {}, query: {},
      };
      const { status, json } = await withOwnership(hCreateAccount)(ctx, deps);
      res.status(status).json(json);
    } catch (e) {
      // Name only: an error message here could echo a credential or the request.
      console.error('[inboxq] connect account error:', (e && e.name) || 'Error');
      res.status(500).json({ error: 'internal_error' });
    }
  });
  // AQ-9E-14: auth's /respond calls back here (service key only) after a person decides an
  // InboxQ card in the shared Approvals queue. decideFromApprovals re-fetches the item and
  // verifies it; the body is never trusted. Licence checked on the claimed org first.
  app.post('/api/internal/inboxq/proposals/:proposalId/decided', requireServiceKey, async (req, res) => {
    try {
      const b = req.body || {};
      const orgId = b.action_params && typeof b.action_params.org_id === 'string' && b.action_params.org_id ? b.action_params.org_id : null;
      if (!(await licensed(orgId))) return res.status(402).json({ error: 'inboxq not licensed for this org' });
      const { status, json } = await decideFromApprovals({ proposalId: req.params.proposalId, body: b }, deps);
      res.status(status).json(json);
    } catch (e) {
      console.error('[inboxq] approvals callback error:', (e && e.message) || 'Error');
      res.status(500).json({ error: 'internal_error' });
    }
  });
}

// AQ-1C (VULCAN 1c review): every handler that changes a mailbox or the mail in it needs the
// mailbox OWNER; a shared reader may only read. Reads, syncs, previews and org-wide settings
// are not listed.
for (const h of [
  hDeleteAccount, hSetAccountTlsPin, hUpdateAccountFolders,
  hMoveMessage, hSetSeen, hMoveToFolder, hUndoMove, hConfirmJunk, hReclassify,
  hBlockSender, hTrustSender, hUnblock,
  hCreateWatch, hSetWatchActive, hDeleteWatch,
  // Resolving (approving) a proposal acts on the mailbox by another door, so it needs the
  // owner too, on top of the human-actor route gate (any org role). Readers can still list proposals.
  // AQ-9E-17: hCreateProposal is not listed: a reader may file a file/rezone/block proposal and
  // the handler refuses every other kind to a non-owner itself.
  hResolveProposal,
  hCreateFolder, hDeleteFolder,
  hCreateRule, hUpdateRule, hDeleteRule, hApplyRules,
  hEnableFiling, hDisableFiling,
  // AQ-9E-13 H1: bulk cleanup apply (files the move card) and undo (reverses a run)
  // both change the mailbox, so only its owner may; a shared reader gets 403.
  hCleanupApply, hCleanupUndo,
]) h.ownerWrite = true;
// The one write the org owner may make on a legacy creatorless watch: deleting it.
hDeleteWatch.clearsLegacyWatch = true;

function guardAll(handlers) {
  const out = {};
  for (const [name, fn] of Object.entries(handlers)) out[name] = withOwnership(fn);
  return out;
}

module.exports = {
  registerInboxqRoutes,
  // AQ-9E-14: shared Approvals queue wiring (server.js) and the verified callback core.
  configureApprovalsQueue,
  decideFromApprovals,
  withOwnership,
  probeImapLogin,
  syncDraftFromToolApproval,
  // AQ-9E-13 M1/L3: pure helpers exported for unit tests.
  _cleanup: { destIsTrashOrJunk, boundedCleanupAudit, messageMatchesRule, CLEANUP_STEP_UP_COUNT, AUDIT_ID_CAP },
  // handlers exported for unit tests AND the agent tool satellite (lib/inboxqTools.js); every
  // one is wrapped in withOwnership (AQ-1C), the same gate the routes run.
  _handlers: guardAll({
    hListAccounts, hShareAccount, hUnshareAccount, hClaimAccount, hCreateAccount, hDeleteAccount, hSetAccountTlsPin, hAvailableFolders, hUpdateAccountFolders, hListMessages, hSearchMessages, hWaitingOnReply, hGetMessage, hFetchMessageBody, hBackfillBodies, hMoveMessage, hSetSeen, hMoveToFolder, hUndoMove, hListMoves, hFolderTree, hBlockSender, hTrustSender, hListBlocked, hUnblock, hReclassify, hZones, hSync, hSyncStatus,
    hGenerateReport, hLatestReport, hListWatches, hCreateWatch, hSetWatchActive, hDeleteWatch,
    hListProposals, hCreateProposal, hResolveProposal, hWithdrawProposal, hCleanupPreview, hCleanupApply, hCleanupUndo,
    hGetSettings, hUpdateSettings,
    hListFolders, hCreateFolder, hDeleteFolder,
    hListRules, hCreateRule, hUpdateRule, hDeleteRule, hPreviewRule, hApplyRules,
    // P3 physical filing engine
    hFilingStatus, hPreviewFiling, hEnableFiling, hDisableFiling, hConfirmJunk,
  }),
  // exported for the inboxqTools.js agent satellite module and unit tests —
  // the shared executors so a tool test can assert the SAME code path the
  // resolve route runs, and so an approved 'block'/'rezone'/'folder_create'
  // proposal never diverges from the instant human route's behaviour.
  _executors: {
    executeFileProposal, executeRezoneProposal, executeBlockProposal, executeFolderCreateProposal,
    runDomainBlock, runSenderBlock, createFolderInternal,
    // P3 physical filing engine — exported so tests can exercise folder
    // setup / backlog move in isolation from the full enable route.
    ensureFilingFolders, moveBacklogForFiling,
  },
};
