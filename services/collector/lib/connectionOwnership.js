'use strict';

/**
 * connectionOwnership.js: who may read a mail account or a calendar connection
 * (AQ-9H LADON Phase 1c, plan v6.2 sections 2 and 3.1.2).
 *
 * inboxq_accounts and calendarq_connections carry owner_user_id (NULL = unclaimed) and
 * readers_json (explicit user ids). A person may read a connection only when they own it
 * or are listed as a reader. An UNCLAIMED connection returns nothing personal to anyone;
 * an org admin claims it explicitly (the claim leaf, separate work). Never guessed.
 *
 * "Authorize before retrieval": callers compute the readable id set FIRST, from the
 * principal, and only then touch mail or calendar rows for those ids.
 *
 * The principal comes ONLY from the authenticated ctx (ctx.userId) or the server-minted
 * trusted delegation invocation (ctx.delegationInvocation.initiating_user_id). It is never
 * read from a request body, query or tool input; a body/query/input that tries to name one
 * is refused (400 principal_from_invocation_only). Same rule and the same principal
 * function as the commitments store (lib/commitments/capture.js principalFromCtx).
 */

const { principalFromCtx } = require('./commitments/capture.js');

const PRINCIPAL_ERROR = 'principal_from_invocation_only';
const PRINCIPAL_MESSAGE = 'the person comes from your sign-in or the trusted invocation, never from the request';
// The keys a caller might use to try to name the person. Deliberately excludes plain
// userId/user_id: those are not accepted on these surfaces and some existing bodies
// carry unrelated fields, so only the principal-shaped names are refused.
const PRINCIPAL_KEYS = ['principal_user_id', 'principalUserId', 'principal'];

function readersOf(row) {
  if (!row) return [];
  if (Array.isArray(row.readers)) return row.readers.filter((r) => typeof r === 'string' && r);
  const raw = row.readers_json;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((r) => typeof r === 'string' && r) : [];
  } catch {
    return [];
  }
}

function ownerOf(row) {
  if (!row) return null;
  const o = row.ownerUserId !== undefined ? row.ownerUserId : row.owner_user_id;
  return typeof o === 'string' && o ? o : null;
}

/** True when userId owns the row or is listed as a reader. Unclaimed + no reader = nobody. */
function canRead(row, userId) {
  if (!row || typeof userId !== 'string' || !userId) return false;
  if (ownerOf(row) === userId) return true;
  return readersOf(row).includes(userId);
}

function filterReadable(rows, userId) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((r) => canRead(r, userId));
}

/** True when an object (body, query, tool input) tries to name the principal. */
function namesPrincipal(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return PRINCIPAL_KEYS.some((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

/** True when a raw created_by value is a real person (not empty, service, system or an agent). */
function isRealUserId(value) {
  return typeof value === 'string' && value !== '' && principalFromCtx({ userId: value }) === value;
}

/**
 * The readable sets for a ctx, computed BEFORE any mail/calendar row is read. A ctx with no
 * person (service caller, non-person id) gets empty sets: no personal content.
 *   { principal, accountIds: string[], connectionIds: string[] }
 */
function accessFor(ctx, { mail = true, calendar = true } = {}) {
  const principal = principalFromCtx(ctx);
  const orgId = ctx && ctx.orgId;
  if (!principal || !orgId) return { principal: principal || null, accountIds: [], connectionIds: [] };
  return {
    principal,
    accountIds: mail ? require('./inboxq/store.js').listReadableAccountIds(orgId, principal) : [],
    connectionIds: calendar ? require('./calendarq/store.js').listReadableConnectionIds(orgId, principal) : [],
  };
}

/**
 * Same as accessFor, but the mailbox set is resolved only on first use (`.accountIds`), so a
 * calendar read that never joins mail never opens the mail store.
 */
function lazyAccessFor(ctx) {
  const base = accessFor(ctx, { mail: false });
  let accountIds = null;
  return {
    principal: base.principal,
    connectionIds: base.connectionIds,
    get accountIds() {
      if (accountIds === null) accountIds = base.principal ? accessFor(ctx, { calendar: false }).accountIds : [];
      return accountIds;
    },
  };
}

/**
 * AQ-1C part 2: decide an ownership write (share | unshare | claim) on one connection row.
 * Returns { refuse: {status, json} } or { patch: {ownerUserId?, readers?}, target }.
 *   claim   the ROUTE gates it to a human org admin; here: only an UNCLAIMED row, and the
 *           new owner comes from body.ownerUserId (the admin names the person explicitly).
 *   share    only the row's owner acting as a person (not an agent); an org admin who is not
 *            the owner gets 403 (VULCAN 1c review: an admin never grants read access).
 *   unshare  the row's owner acting as a person, or a human org admin (revoking is safe).
 *           A reader who is not the owner gets 403, anyone else the same 404 a missing row
 *           gets. An unclaimed row is claimed first (409). A claim also needs
 *           claimIdentityRefusal to pass (the claimant's own sign-in identity).
 * ctx carries principal, isHumanActor and isHumanOrgAdmin, all derived server-side.
 */
function decideOwnershipWrite(row, ctx, action, body = {}, { noun = 'connection' } = {}) {
  const refuse = (status, error, message) => ({ refuse: { status, json: { error, ...(message ? { message } : {}) } } });
  if (!row) return refuse(404, `${noun} not found`);
  const owner = ownerOf(row);
  const readers = readersOf(row);
  const principal = (ctx && ctx.principal) || null;
  if (action === 'claim') {
    if (owner) return refuse(409, 'already_claimed', `this ${noun} is already owned; its owner shares it, an admin cannot reassign it here`);
    const newOwner = typeof body.ownerUserId === 'string' ? body.ownerUserId.trim() : '';
    if (!newOwner || !isRealUserId(newOwner)) return refuse(400, 'owner_required', 'name the person who owns it: --owner <user id>');
    return { patch: { ownerUserId: newOwner }, target: newOwner };
  }
  const isOwner = Boolean(ctx && ctx.isHumanActor && principal && principal === owner);
  const isAdmin = Boolean(ctx && ctx.isHumanOrgAdmin);
  if (!isOwner && !isAdmin) {
    if (canRead(row, principal)) return refuse(403, 'owner_or_admin_required', `only the ${noun}'s owner (as a person) or an org admin can change who reads it`);
    return refuse(404, `${noun} not found`);
  }
  // VULCAN 1c review: only the OWNER grants read access. An org admin may revoke a share
  // (unshare) but never add a reader to someone else's connection, themselves included.
  if (action === 'share' && !isOwner) {
    return refuse(403, 'owner_required', `only the ${noun}'s owner can share it; an org admin can revoke a share but not grant one`);
  }
  if (!owner) return refuse(409, 'unclaimed', `this ${noun} is unclaimed; an org admin claims it first (claim <id> --owner <user>)`);
  const target = typeof body.userId === 'string' ? body.userId.trim() : '';
  if (!target || !isRealUserId(target)) return refuse(400, 'user_required', 'name the person: --with <user id>');
  if (action === 'share') {
    if (target === owner) return refuse(400, 'owner_already_reads', 'the owner already reads it');
    return { patch: { readers: [...new Set([...readers, target])] }, target };
  }
  if (action === 'unshare') return { patch: { readers: readers.filter((r) => r !== target) }, target };
  return refuse(400, 'unknown_action');
}

function normIdentity(v) {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

/**
 * VULCAN 1c review: claiming an UNCLAIMED connection needs proof it belongs to the NEW OWNER, not just
 * the admin role. The new owner's sign-in identity (their login email) must equal the connection's
 * identity (the mailbox address, or the calendar's connected account). An admin may so assign a
 * migrated mailbox to the person it belongs to, but never take one that is not theirs. The new
 * owner's email is ctx.principalEmail when they claim for themselves (authenticated user only),
 * else the org's member record (deps.memberEmail, or auth's user-audit). A lookup that cannot
 * answer refuses (fail closed). Returns a refusal { status, json } or null.
 */
const CLAIM_EMAIL_SETTLE_MS = 7 * 24 * 3600 * 1000;

function parseAuthTime(v) {
  if (typeof v !== 'string' || !v) return NaN;
  // SQLite datetime('now') has no zone and is UTC; ISO strings parse as they are.
  const t = /[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(' ', 'T')}Z`;
  return Date.parse(t);
}

/**
 * VULCAN 1c re-review: the new owner's identity comes from auth's member record, never the session
 * alone (the session carries an email but not whether it is verified or when it last changed).
 * The record must name the connection's identity, be VERIFIED, and be unchanged for 7 days, so a
 * SCIM email rewrite cannot be used to claim a mailbox. deps.memberIdentity(orgId, userId) ->
 * { email, emailVerified, emailChangedAt, emailVerifiedAt, createdAt } | null is the injectable lookup (default: user-audit).
 * A lookup that cannot answer refuses (503). Returns a refusal { status, json } or null.
 */
async function claimIdentityRefusal(connectionIdentity, ctx, targetUserId, deps = {}, { noun = 'connection' } = {}) {
  const theirs = normIdentity(connectionIdentity);
  let member;
  try {
    // An email-only member lookup (deps.memberEmail) names the person but proves nothing: it is
    // read as unverified, so it can refuse a mismatch but never grant a claim.
    const lookup = typeof deps.memberIdentity === 'function'
      ? deps.memberIdentity
      : typeof deps.memberEmail === 'function'
        ? async (o, u) => { const email = await deps.memberEmail(o, u); return email ? { email, emailVerified: false, emailChangedAt: null } : null; }
        : (o, u) => liveMemberIdentity(o, u, deps._membershipFetch ? { fetchImpl: deps._membershipFetch } : {});
    member = await lookup(ctx && ctx.orgId, targetUserId);
  } catch (e) {
    console.warn('[ownership] member identity lookup failed; refusing claim:', e && e.message);
    return { status: 503, json: { error: 'org_membership_unavailable', message: 'could not confirm who that person is; nothing was changed, try again' } };
  }
  const ownerEmail = normIdentity(member && member.email);
  if (!ownerEmail || !theirs || ownerEmail !== theirs) {
    return { status: 403, json: { error: 'claim_identity_mismatch', message: `a ${noun} can only be claimed for the person it is connected as (their sign-in email); its owner reconnects it to own it otherwise` } };
  }
  // The 7 days run from the LATEST thing that could have put this email on this account: its last
  // change, else its verification, else the account's creation (VULCAN 1c round 3: a guest-invite
  // account is verified and unchanged the moment it exists). Nothing to measure from = unproven.
  const times = [member.emailChangedAt, member.emailVerifiedAt, member.createdAt]
    .filter((t) => t != null).map((t) => parseAuthTime(t)).filter((t) => Number.isFinite(t));
  const anchorMs = times.length ? Math.max(...times) : NaN;
  const now = typeof deps.now === 'function' ? deps.now() : Date.now();
  const settled = Number.isFinite(anchorMs) && now - anchorMs >= CLAIM_EMAIL_SETTLE_MS;
  if (member.emailVerified !== true || !settled) {
    return { status: 403, json: { error: 'claim_identity_unproven', message: `that sign-in email is not verified, or changed in the last 7 days, so it cannot prove this ${noun} is theirs yet; another owner or an admin must approve this claim` } };
  }
  return null;
}

/** The ownership fields a list row shows: owner, readers, and `unclaimed` plainly. */
function ownershipView(row) {
  const owner = ownerOf(row);
  return { ownerUserId: owner, readers: readersOf(row), unclaimed: !owner };
}

/**
 * AQ-1C part 2: is userId a LIVE member of orgId (active membership, active user)? Asks the auth
 * service's service-key route GET /api/internal/orgs/:orgId/user-audit (the same route the
 * security user audit reads). THROWS when the answer cannot be had (no service key, auth
 * unreachable, non-2xx, malformed): the caller refuses rather than share blindly.
 */
async function isLiveOrgMember(orgId, userId, { fetchImpl = fetch, authBase = null, serviceKey = undefined } = {}) {
  const key = serviceKey !== undefined ? serviceKey : process.env.INTERNAL_SERVICE_KEY;
  if (!key) throw new Error('membership lookup has no service key');
  const base = authBase || process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
  const resp = await fetchImpl(`${base}/api/internal/orgs/${encodeURIComponent(orgId)}/user-audit`, {
    headers: { 'X-Service-Key': key },
    signal: AbortSignal.timeout(15000),
  });
  if (!resp || !resp.ok) throw new Error(`auth answered the membership lookup with HTTP ${resp && resp.status}`);
  const body = await resp.json();
  if (!body || !Array.isArray(body.users)) throw new Error('auth membership answer had no users list');
  return body.users.some((u) => u && String(u.id) === String(userId)
    && u.membership_status === 'active' && (u.user_status == null || u.user_status === 'active'));
}

/** The live member's login email from auth's user-audit, or null when not a live member. Throws when auth cannot answer. */
async function liveMemberEmail(orgId, userId, { fetchImpl = fetch, authBase = null, serviceKey = undefined } = {}) {
  const key = serviceKey !== undefined ? serviceKey : process.env.INTERNAL_SERVICE_KEY;
  if (!key) throw new Error('membership lookup has no service key');
  const base = authBase || process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
  const resp = await fetchImpl(`${base}/api/internal/orgs/${encodeURIComponent(orgId)}/user-audit`, {
    headers: { 'X-Service-Key': key },
    signal: AbortSignal.timeout(15000),
  });
  if (!resp || !resp.ok) throw new Error(`auth answered the membership lookup with HTTP ${resp && resp.status}`);
  const body = await resp.json();
  if (!body || !Array.isArray(body.users)) throw new Error('auth membership answer had no users list');
  const u = body.users.find((x) => x && String(x.id) === String(userId)
    && x.membership_status === 'active' && (x.user_status == null || x.user_status === 'active'));
  return u && typeof u.email === 'string' ? u.email : null;
}

/** The live member's identity proof from auth's user-audit: { email, emailVerified, emailChangedAt },
 * or null when not a live member. Throws when auth cannot answer. */
async function liveMemberIdentity(orgId, userId, { fetchImpl = fetch, authBase = null, serviceKey = undefined } = {}) {
  const key = serviceKey !== undefined ? serviceKey : process.env.INTERNAL_SERVICE_KEY;
  if (!key) throw new Error('membership lookup has no service key');
  const base = authBase || process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
  const resp = await fetchImpl(`${base}/api/internal/orgs/${encodeURIComponent(orgId)}/user-audit`, {
    headers: { 'X-Service-Key': key },
    signal: AbortSignal.timeout(15000),
  });
  if (!resp || !resp.ok) throw new Error(`auth answered the membership lookup with HTTP ${resp && resp.status}`);
  const body = await resp.json();
  if (!body || !Array.isArray(body.users)) throw new Error('auth membership answer had no users list');
  const u = body.users.find((x) => x && String(x.id) === String(userId)
    && x.membership_status === 'active' && (x.user_status == null || x.user_status === 'active'));
  if (!u || typeof u.email !== 'string') return null;
  return {
    email: u.email, emailVerified: u.email_verified === true, emailChangedAt: u.email_changed_at ?? null,
    emailVerifiedAt: u.email_verified_at ?? undefined, createdAt: u.created_at ?? undefined,
  };
}

/**
 * Before share (the new reader) or claim (the new owner) lands: the named person must be a live
 * member of the org. 400 user_not_in_org when not; 503 org_membership_unavailable when the
 * lookup cannot answer (fail closed). Unshare needs no check: taking access away from someone
 * who has left must always work. deps.isOrgMember(orgId, userId) is the injectable lookup.
 */
async function refuseUnlessOrgMember(orgId, userId, deps = {}) {
  const lookup = typeof deps.isOrgMember === 'function'
    ? deps.isOrgMember
    : (o, u) => isLiveOrgMember(o, u, deps._membershipFetch ? { fetchImpl: deps._membershipFetch } : {});
  let member;
  try { member = await lookup(orgId, userId); } catch (e) {
    console.warn('[ownership] org membership lookup failed; refusing:', e && e.message);
    return { status: 503, json: { error: 'org_membership_unavailable', message: 'could not confirm that person is in your organisation; nothing was changed, try again' } };
  }
  if (member !== true) return { status: 400, json: { error: 'user_not_in_org', message: 'that person is not an active member of your organisation' } };
  return null;
}

module.exports = {
  isLiveOrgMember,
  refuseUnlessOrgMember,
  decideOwnershipWrite,
  claimIdentityRefusal,
  liveMemberEmail,
  liveMemberIdentity,
  ownershipView,
  accessFor,
  lazyAccessFor,
  principalFromCtx,
  canRead,
  filterReadable,
  readersOf,
  ownerOf,
  namesPrincipal,
  isRealUserId,
  PRINCIPAL_KEYS,
  PRINCIPAL_ERROR,
  PRINCIPAL_MESSAGE,
};
