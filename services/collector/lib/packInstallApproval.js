/**
 * packInstallApproval.js — DEVSUITE B′: one HITL approval per pack install.
 *
 * WHY: Bastion "risky" approval mode HITL-gates every SSH exec (403 unless the
 * caller presents a collector-signed X-Bastion-Approval-Grant). The skill-pack
 * installer used to call Bastion with no grant, so every install/update was
 * rejected fleet-wide (quox#608). A pack install is already heavily governed
 * (Ed25519-signed, verified, content-hashed, acceptance-gated), so demanding a
 * separate human approval for each of the ~35 install commands is unworkable.
 *
 * This folds the install into the EXISTING human-approval machinery with ONE
 * approval per install:
 *   - To START: mint a single kind='approval' inbox item (the auth POST dedups
 *     OPEN items on title+kind for 30 min, so repeated pre-approval syncs don't
 *     pile up duplicates). Return awaiting.
 *   - To RESUME after a human approves: the auth OPEN-item dedup deliberately
 *     does NOT match a RESOLVED item, so we cannot re-find the approved item by
 *     re-minting. Instead we QUERY the internal inbox for a RESOLVED approval
 *     carrying our stable `source` key, ask auth (read-only GET, signs nothing)
 *     whether it is approved for this host, and mint a fresh grant per clause
 *     against it.
 *   - VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the card carries a grant_scope
 *     listing the sha256 of every command the install will run on this host
 *     (installCommandsFor: status check + each clause). Auth mints a grant for
 *     each listed command at most once and for nothing else. The approval
 *     probe used to be a grant minted for `true` and discarded; a probe never
 *     signs anything now.
 *
 * The `source` key is (host, packId, version) — deliberately NOT the content
 * hash, which is read live from the shared skills tree and can shift between
 * calls; a version-keyed source is stable across a given install's sync
 * re-runs. Auth binds each grant to the card's grant_scope (see above).
 *
 * Contract: ensureApprovedInstallCallBastion() returns either
 *   { approved: false, itemId?, error? }   — caller returns awaiting_approval
 *   { approved: true, itemId, callBastion } — caller runs installSkillPack with it
 * It never throws; a mint/probe/query failure resolves to { approved:false }.
 */

'use strict';

const { mintInboxItem: defaultMintInboxItem } = require('./inboxMint.js');
const { scopedServiceKey } = require('./internalServiceHeaders.js'); // VULCAN #447

const DEFAULT_TIMEOUT_MS = 10000;

// mintApprovalGrant lives on bastionSshExecutor's _internal (it signs a grant
// against an approved inbox item via the auth mint route). Loaded lazily +
// defensively so this module never hard-crashes if that surface moves.
function defaultMintApprovalGrant(args) {
  const mod = require('./bastionSshExecutor.js');
  const fn = mod && mod._internal && mod._internal.mintApprovalGrant;
  if (typeof fn !== 'function') return Promise.resolve(null);
  return fn(args);
}

function authBase() {
  return process.env.AUTH_SERVICE_URL
    || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
}

// Query the internal inbox for RESOLVED approval items carrying our source key,
// newest first. Never throws — a query failure resolves to [] (⇒ awaiting).
async function defaultFindResolvedApprovalItemIds({ orgId, source }) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  if (!orgId || !serviceKey) return [];
  const url = `${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items`
    + `?kind=approval&status=resolved&source=${encodeURIComponent(source)}&scope=service`;
  try {
    const res = await fetch(url, { headers: { 'x-service-key': serviceKey }, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    const items = Array.isArray(data.items) ? data.items : [];
    const ids = items.map((i) => i && i.id).filter(Boolean);
    // Non-enumerable side channel so the stale log can say when it was approved.
    const resolvedAt = {};
    for (const i of items) if (i && i.id) resolvedAt[i.id] = i.resolved_at || i.responded_at || i.updated_at || null;
    Object.defineProperty(ids, 'resolvedAt', { value: resolvedAt, enumerable: false });
    return ids;
  } catch {
    return [];
  }
}

// Open cards for this source key (status=open only), for supersede.
async function defaultFindOpenApprovalItems({ orgId, source }) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  if (!orgId || !serviceKey) return [];
  const url = `${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items`
    + `?kind=approval&status=open&source=${encodeURIComponent(source)}&scope=service`;
  const res = await fetch(url, { headers: { 'x-service-key': serviceKey }, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data.items) ? data.items : [];
}

// Same internal resolve route the heartbeat auth watch uses (actor-type service).
async function defaultResolveInboxItem({ orgId, itemId, reason }) {
  if (!orgId || !itemId) return { ok: false, error: 'missing_org_or_item' };
  try {
    const res = await fetch(`${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/${encodeURIComponent(itemId)}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-service-key': scopedServiceKey('decision'), 'x-actor-type': 'service', 'x-actor-id': 'pack-install-approval' },
      body: JSON.stringify({ action: 'acknowledged', reason }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    return res.ok ? { ok: true } : { ok: false, error: `auth ${res.status}` };
  } catch (err) { return { ok: false, error: err && err.message }; }
}

// AWAY HOLD. The collector cannot read org_memberships (auth DB), so the
// approver set is approximated by the org's presence rows (humans who have ever
// set presence). Hold only when there is at least one such human and ALL of
// them are away; no rows, any present human, or any error means do not hold
// (fail open: an unknown approver set must never block the install path).
function defaultApproversAway({ orgId, store } = {}) {
  try {
    const st = store === undefined ? require('./userPresence.js').getDefaultStore() : store;
    if (!st || !orgId) return false;
    const rows = st.list({ orgId });
    return rows.length > 0 && rows.every((p) => p && p.away);
  } catch { return false; }
}

// A resolved approval whose grant mint is refused (409 approval_stale: older
// than the 15 min grant window) used to refile a card EVERY cycle. Cap fresh
// stale-refile cards at one per host per hour.
const STALE_REFILE_MIN_INTERVAL_MS = 60 * 60 * 1000;
const _lastStaleRefileByHost = new Map();
function _resetStaleRefileStateForTests() { _lastStaleRefileByHost.clear(); }

// VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: read-only approval probe. GET
// /api/internal/approval-grants/items/:id/approved?host= answers "is this item a
// fresh, non-denied approval whose grant_scope covers this host" and signs
// nothing. Never throws; any failure is { approved:false }.
async function defaultCheckItemApprovedForHost({ orgId, itemId, hostId }) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  if (!itemId || !hostId || !serviceKey) return { approved: false };
  const url = `${authBase()}/api/internal/approval-grants/items/${encodeURIComponent(itemId)}/approved?host=${encodeURIComponent(hostId)}`;
  try {
    // Org-scoped: auth 404s an item of another org.
    const res = await fetch(url, { method: 'GET', headers: { 'x-service-key': serviceKey, ...(orgId ? { 'x-org-id': orgId } : {}) }, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
    if (!res.ok) return { approved: false };
    const data = await res.json().catch(() => ({}));
    return { approved: !!(data && data.approved === true) };
  } catch {
    return { approved: false };
  }
}

// The install's full command list for the card's grant_scope (DI seam for tests).
function defaultInstallCommands(pack) {
  return require('./skillPackInstaller.js').installCommandsFor(pack);
}

function installGrantScope(hostId, commands) {
  const { sha256Hex } = require('./grantScope.js');
  return [{ action: 'exec', command_sha256s: commands.map(sha256Hex), targets: [hostId], multi_use: false }];
}

/** Stable source key for the query + payload. (host, packId, version) — NOT the
 *  content hash, which is read live and can shift between calls. */
function sourceKey(hostId, pack) {
  return `devsuite_pack_install:${hostId}:${pack.packId}:${pack.version}`;
}

/** Stable, human-readable approval title (dedup key for OPEN items). Keyed on
 *  (host, pack, version) so a pre-approval re-sync dedups to the same item. */
function approvalTitle(hostId, pack) {
  return `Approve DevSuite pack ${pack.packId} v${pack.version} install on ${hostId}`;
}

function approvalBody(hostId, pack, contentHash, fileCount, reason) {
  const filesPhrase = fileCount ? `${fileCount} pack files` : 'the pack files';
  return [
    `**${pack.packId} v${pack.version}** wants to install on **${hostId}**.`,
    '',
    ...(reason ? [`Why this host: ${reason}`, ''] : []),
    `This writes ${filesPhrase} under \`~/.claude\` (skills, rules, and the`,
    'DevSuite runtime tools) and runs the settings wiring on the host. Every command',
    'is delivered over the governed Bastion path; approving this authorises the',
    'whole install as one unit (a fresh grant is minted per command against this',
    'approval).',
    '',
    ...(contentHash ? [`Pack content hash: \`${contentHash}\``, ''] : []),
    `Approve: \`quox inbox respond <itemId> --action approve\` (or the dashboard inbox).`,
  ].join('\n');
}

function makeGrantCallBastion(itemId, mintApprovalGrant, baseCallBastion) {
  return async (hid, command) => {
    const grant = await mintApprovalGrant({ itemId, action: 'exec', command, targets: [hid] });
    if (!grant) {
      return {
        success: false,
        error: `pack-install approval grant mint failed for item ${itemId} (approval may have expired mid-install; re-approve and retry)`,
      };
    }
    return baseCallBastion(hid, command, grant);
  };
}

/**
 * @param {object} args
 * @param {string} args.orgId
 * @param {string} args.hostId
 * @param {object} args.pack            CORE_DEV_PACK (needs packId, version)
 * @param {string} [args.contentHash]   for the human-readable body only
 * @param {number} [args.fileCount]     for the human-readable body only
 * @param {string} [args.reason]        why this host was chosen (human-readable body only)
 * @param {Function} args.baseCallBastion  (hostId, command, grant) => result — the ungated executor
 * @param {Function} [args.mintInboxItem]             DI
 * @param {Function} [args.mintApprovalGrant]         DI
 * @param {Function} [args.findResolvedApprovalItemIds] DI: ({orgId, source}) => Promise<string[]>
 * @returns {Promise<{approved:boolean,itemId?:string,error?:string,callBastion?:Function}>}
 */
async function ensureApprovedInstallCallBastion(args) {
  const {
    orgId, hostId, pack, contentHash, fileCount, reason,
    baseCallBastion,
    mintInboxItem = defaultMintInboxItem,
    mintApprovalGrant = defaultMintApprovalGrant,
    findResolvedApprovalItemIds = defaultFindResolvedApprovalItemIds,
    checkOnly = false,
    explicit = false,
    now = Date.now,
    findOpenApprovalItems = defaultFindOpenApprovalItems,
    resolveInboxItem = defaultResolveInboxItem,
    approversAway = (a) => defaultApproversAway(a),
    checkItemApprovedForHost = defaultCheckItemApprovedForHost,
    installCommands = defaultInstallCommands,
  } = args || {};

  if (typeof baseCallBastion !== 'function') {
    return { approved: false, error: 'baseCallBastion is required' };
  }

  const source = sourceKey(hostId, pack);

  async function fileApprovalItem() {
  // The card names every command the install will run (grant_scope). If the pack
  // sources cannot be read here the install cannot run either; the card is filed
  // without a scope (auth then refuses to mint) and the reason is logged.
  let grantScope;
  try {
    grantScope = installGrantScope(hostId, installCommands(pack));
  } catch (err) {
    console.warn(`[packInstallApproval] grant_scope for ${hostId} could not be computed (${err && err.message}); the card cannot mint grants`);
  }
  const mint = await mintInboxItem({
    orgId,
    title: approvalTitle(hostId, pack),
    bodyMd: approvalBody(hostId, pack, contentHash, fileCount, reason) + require('./grantScope.js').renderGrantScopeMarkdown(grantScope),
    kind: 'approval',
    priority: 'normal',
    payload: {
      what: { action: 'install DevSuite pack', target: `host ${hostId}`, summary: `install pack ${pack.packId} v${pack.version}${fileCount != null ? ` (${fileCount} files)` : ''} on ${hostId}` },
      kind: 'devsuite_pack_install',
      source,
      hostId,
      packId: pack.packId,
      version: pack.version,
      contentHash: contentHash || null,
      ...(grantScope ? { grant_scope: grantScope } : {}),
    },
  }, { grantBinding: true });
    if (!mint || !mint.ok || !mint.itemId) return { ok: false, error: (mint && mint.error) || 'inbox_mint_failed' };
    // SUPERSEDE: close older OPEN cards for this host+pack so the owner sees one.
    // Only status=open without a response is touched; best-effort, never fatal.
    try {
      const open = await findOpenApprovalItems({ orgId, source });
      for (const it of Array.isArray(open) ? open : []) {
        if (!it || !it.id || it.id === mint.itemId) continue;
        if (it.status && it.status !== 'open') continue;
        if (it.responded_by || it.responded_at || it.response) continue;
        await resolveInboxItem({ orgId, itemId: it.id, reason: `superseded by ${mint.itemId}; this approval could no longer run` });
      }
    } catch { /* supersede is hygiene, not a gate */ }
    return { ok: true, itemId: mint.itemId };
  }

  // 1. Already approved? Find RESOLVED approval items for this install and ask
  //    auth, read-only, whether each (newest first) is a fresh, non-denied
  //    approval scoped to this host. Nothing is minted until a clause runs.
  let resolvedIds = [];
  try {
    resolvedIds = await findResolvedApprovalItemIds({ orgId, source });
  } catch {
    resolvedIds = [];
  }
  for (const itemId of resolvedIds) {
    let probe = null;
    try { probe = await checkItemApprovedForHost({ orgId, itemId, hostId }); } catch { probe = null; }
    if (probe && probe.approved === true) {
      return { approved: true, itemId, callBastion: makeGrantCallBastion(itemId, mintApprovalGrant, baseCallBastion) };
    }
  }

  // checkOnly (post-filing poll): never file anything, just report not yet.
  if (checkOnly) return { approved: false };

  // AWAY: no new card while the org's approvers are away (it would go stale
  // unseen). Placed before the stale rate-limit stamp so a held cycle spends no
  // budget; the first cycle after they are back files exactly one card.
  let away = false;
  try { away = !!(await approversAway({ orgId })); } catch { away = false; }
  if (away) return { approved: false, away: true };

  // Resolved approvals exist but none could mint: stale (older than the grant
  // window). Distinct outcome + at most one fresh card per host per hour.
  const stale = resolvedIds.length > 0;
  if (stale) {
    const last = _lastStaleRefileByHost.get(hostId);
    const base = {
      approved: false, stale: true, staleItemId: resolvedIds[0],
      staleApprovedAt: (resolvedIds.resolvedAt && resolvedIds.resolvedAt[resolvedIds[0]]) || null,
    };
    // The hourly cap exists to stop duplicate OPEN cards from the automatic
    // heartbeat path. It never applies to an explicit human sync, and never when
    // no card is open for this host+pack (it would block the only way forward).
    if (!explicit && last !== undefined && now() - last < STALE_REFILE_MIN_INTERVAL_MS) {
      let openCard = true; // fail closed: unknown open state keeps the cap
      try {
        const open = await findOpenApprovalItems({ orgId, source });
        openCard = (Array.isArray(open) ? open : []).some((it) => it && it.id && (!it.status || it.status === 'open'));
      } catch { openCard = true; }
      if (openCard) return { ...base, rateLimited: true };
    }
    _lastStaleRefileByHost.set(hostId, now());
    const fresh = await fileApprovalItem();
    return { ...base, ...(fresh.ok ? { itemId: fresh.itemId } : { error: fresh.error }) };
  }

  // 2. Not approved yet — ensure ONE open approval item exists (auth dedups
  //    open items on title+kind) and report awaiting.
  const fresh = await fileApprovalItem();
  if (!fresh.ok) return { approved: false, error: fresh.error };
  return { approved: false, itemId: fresh.itemId };
}
module.exports = { _resetStaleRefileStateForTests, STALE_REFILE_MIN_INTERVAL_MS, ensureApprovedInstallCallBastion, approvalTitle, sourceKey, defaultApproversAway, defaultCheckItemApprovedForHost };
