'use strict';
/**
 * QUOXON-ASK lane J: per-leaf policy for the quox_cli agent tools.
 *
 * Every invocable `quox` leaf classes to exactly one of:
 *   read      runs on quox_cli straight away (caller identity, witnessed)
 *   write     runs only on quox_cli_write, through the shared approval gate
 *   immediate runs on quox_cli_write without an approval card (owner decision
 *             2026-10-14: only `safety estop`, because stopping is the safe direction
 *             and an emergency stop must not wait on a card); still witnessed
 *   never     refused with a plain reason, on every tool
 *
 * Precedence, strictest first:
 *   1. the built-in NEVER-FLOOR below (credentials, interactive or host-local commands,
 *      approval resolution, hidden commands). A policy file can never loosen it.
 *   2. IMMEDIATE_PATHS (owner override).
 *   3. SITE-CLI's per-leaf policy (config/cliLeafPolicy.json, vendored by
 *      scripts/sync-cli-leaf-policy.mjs).
 *   4. a conservative default for leaves the file does not know: read only when the
 *      verb is in READ_VERBS, otherwise write; hidden commands never.
 *
 * Per call (classifyCall): a read leaf called with an option that changes state
 * (--set, --clear, --enable...) is a write for that call.
 */

const path = require('node:path');
const fs = require('node:fs');

const CONFIG_DIR = path.join(__dirname, '..', '..', 'config');
const TREE_FILE = path.join(CONFIG_DIR, 'cliLeafTree.json');
const POLICY_FILE = path.join(CONFIG_DIR, 'cliLeafPolicy.json');

// Top-level groups that are never run from a conversation, with the reason.
const NEVER_GROUP_REASONS = {
  account: 'changes your own password or session',
  login: 'signs in; the tool already runs as you',
  logout: 'ends a session',
  signup: 'creates an account',
  mfa: 'multi-factor setup and backup codes are credentials',
  config: 'local CLI profiles and tokens, not your org',
  setup: 'first-time install setup on a host',
  server: 'manages a self-hosted install on its host, not from a conversation',
  dashboard: 'prints a one-time signed-in link, which is a credential',
  open: 'opens a browser on the server',
  tui: 'interactive terminal UI',
  completion: 'shell completion script',
  chat: 'an interactive conversation; you are already in one',
  claude: 'starts an interactive terminal session',
  wrap: 'starts an interactive terminal session',
  codex: 'starts an interactive terminal session',
  motion: 'plays an animation in a terminal',
  watch: 'a live dashboard that never ends',
  onboard: 'an interactive wizard',
  doctor: 'diagnoses the machine it runs on, which here is the server',
  update: 'updates the quox CLI installed on the machine it runs on, which here is the server',
  integration: 'deprecated alias of vault; use the vault commands',
};
const NEVER_GROUPS = new Set(Object.keys(NEVER_GROUP_REASONS));

// Exact leaves that are never run, beyond the groups.
const NEVER_PATH_REASONS = {
  'sessions attach': 'attaches an interactive terminal',
  'agent exec': 'runs an agent tool as an attached agent; use the tool itself',
  'agent attach': 'attaches this session to an agent',
  'lucid deck': 'an interactive full-screen deck',
  // Owner never-list (2026-10-14): standing grants pre-approve future actions, so an
  // agent never creates one; deleting the org and changing the plugin trust root are
  // owner acts.
  'approvals grants create': 'creates a standing grant that pre-approves future actions',
  'contacts grant add': 'creates a standing grant that pre-approves future contact',
  'org delete': 'deletes the organization',
  // SCOUT 2026-11-24, VULCAN: a verdict is the person's own call; a card filed by chat could be clicked through.
  'outcomes resolve': 'resolving an outcome\'s verdict is the person\'s own call, made from their own terminal',
  // SCOUT 2026-11-24 (QINTEL): an approved quox_cli_write runs as the builder who asked, and these need a live owner or
  // admin, so a card would be approved and then 403. They are owner or admin acts, done from their own terminal.
  'opportunities mine': 'mining opportunities is an owner or admin act, run from their own terminal',
  'opportunities promote': 'promoting an opportunity is an owner or admin act, run from their own terminal',
  'proposals decide': 'deciding a proposal (approve, reject, defer, delegate, ask for changes) is the person\'s own decision, made on its page or in their own terminal',
  // ContactsQ human-only reads (2026-10-15, proof contact-handoffs-masked): quox_cli runs as the
  // caller, so these would hand the model what ContactsQ shows humans only. Agents use their own
  // masked tools: contacts_handoffs (age, never the text), contacts_context (an approved lease).
  'contacts handoffs': 'handoff note text is shown to humans only; contacts_handoffs gives an agent the count and age',
  'contacts facts': 'a contact\'s facts reach an agent only through an approved context lease (contacts_context)',
  'contacts dsar': 'a full personal-data export is a human action in the ContactsQ view',
  'vault get': 'returns a credential value',
  'vault cross-org': 'reaches another organization\'s vault',
  'plugin trusted-keys add': 'changes which plugin signing keys this install trusts',
  'plugin trusted-keys remove': 'changes which plugin signing keys this install trusts',
  // ROWS (2026-10-17): a status row can fetch any URL or run a shell command on the machine it runs on, which here is
  // the server (an SSRF or a shell escape from a conversation). Rows are set up from your own terminal; an agent can
  // still read them (rows list) and remove one (an approval card).
  'rows add': 'status rows are set up from your own terminal (a row can fetch any URL or run a command where it runs, which here is the server)',
  'rows edit': 'status rows are set up from your own terminal (a row can fetch any URL or run a command where it runs, which here is the server)',
  'rows test': 'testing a row fetches a URL or runs a command on the machine it runs on, which here is the server',
  'rows import': 'importing rows is done from your own terminal, where any command row needs your yes',
  // SDK-TEAM 2026-11-14: adopting copies command rows (which run commands where they live) between local files on one machine.
  'rows adopt': 'adopting local command rows is done from your own terminal, on the machine where they run',
  // HYPERION-NEXT P13 S1, VULCAN amendment 5: which Bastion an org's fleet goes through is a human org admin's act.
  'fleet bastion set': 'binding this org to its own Bastion is a human org admin\'s act, made from their own terminal',
  'fleet bastion clear': 'clearing this org\'s Bastion binding is a human org admin\'s act, made from their own terminal',
  // HYPERION-NEXT P13 S4: the route refuses agents and per-turn tokens (human org admin only), so a chat call would only
  // ever be refused; the admin reads the key from their own terminal and pastes it into their Bastion's config.
  'fleet bastion approval-key': 'reading this org\'s approval-grant public key for its Bastion is a human org admin\'s act, made from their own terminal',
  // GAP-CLOSE 2026-12-13 (MERCURY, QUOXON routed): evidence-inject-refusal chat route.
  'aee store': 'evidence is emitted by the system that did the work; an envelope typed into a conversation is a claim, not a witnessed record',
};

// Any of these words anywhere in the path makes a leaf never.
const NEVER_WORD_REASONS = {
  login: 'authentication', logout: 'authentication', signup: 'authentication',
  password: 'credentials', passwd: 'credentials', mint: 'mints a credential', reveal: 'reveals a secret',
  rotate: 'rotates a credential', 'break-glass': 'emergency access override', 'backup-codes': 'credentials',
  impersonate: 'acts as another user', 'self-update': 'replaces the CLI on the server',
  upload: 'reads a file from the server disk', purge: 'irreversible bulk delete',
  // An agent never resolves an approval, even with your session: approvals are yours to give.
  approve: 'resolves an approval, which only you can do', deny: 'resolves an approval, which only you can do', respond: 'resolves an approval, which only you can do',
};

// The verbs a built-in default treats as reads (spec, conservative on purpose).
const READ_VERBS = new Set(['list', 'show', 'get', 'status', 'search', 'stats', 'read', 'view', 'info', 'whoami', 'health']);

// Owner override (2026-10-14): runs without an approval card, still witnessed.
const IMMEDIATE_PATHS = new Set(['safety estop']);

// Options that turn a masked read into a raw one: never run for an agent, even on a read leaf.
const NEVER_OPTION_REASONS = {
  'contacts show': { full: 'raw phone numbers, emails and notes are shown to humans only' },
  'rows list': { now: 'fetching each row runs its URL or command on the server; plain rows list reads them' },
};

// Options that change state even on a leaf whose verb reads (mail watch active --set,
// vault repos --set/--clear, quoxchat availability --online/--offline).
const MUTATING_OPTION_WORDS = new Set(['set', 'unset', 'clear', 'online', 'offline', 'enable', 'disable', 'delete', 'remove', 'add', 'reset', 'apply', 'force', 'write', 'purge']);

let _tree = null;
let _policy;
function loadTree() {
  if (!_tree) _tree = JSON.parse(fs.readFileSync(TREE_FILE, 'utf8'));
  return _tree;
}
/** The vendored SITE-CLI policy, or null when the file is absent (built-in default then). */
function loadPolicy() {
  if (_policy === undefined) {
    try {
      const raw = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
      const byPath = new Map();
      for (const r of raw.rows || []) if (r && typeof r.path === 'string') byPath.set(r.path, r);
      // groupActions: invocable groups with an action of their own (`quox presence [who]`); not leaves, so not in rows.
      const groupByPath = new Map();
      for (const r of raw.groupActions || []) if (r && typeof r.path === 'string') groupByPath.set(r.path, r);
      _policy = { rows: raw.rows || [], byPath, groupByPath };
    } catch (err) {
      if (err && err.code !== 'ENOENT') console.warn('[quox_cli] cliLeafPolicy.json unreadable, using the built-in default:', err.message);
      _policy = null;
    }
  }
  return _policy;
}

// #914: leaves inside a never-group that are org-level, not host-level, and ride the normal
// policy class (write = an approval card). `quox server config app-url` sets the public URL
// emails and sign-in links use; asking about it must reach a card, not "I have no tool".
// chatgen9 (ev_mwdrzqm4_d8af89): `quox setup status` is the unauthenticated GET /api/setup/status the login page
// already reads (complete flag, steps, service readiness). It changes nothing and is not host-local, so it rides the
// policy file's read class; the rest of `setup` (admin, config, license) stays never.
// SDK-TEAM 2026-11-14 (quox#1807): `quox server list` is the org dev-server REGISTRY (GET /api/v1/dev-server-registry,
// what each server is for), not host-local install management; it changes nothing and rides the policy file's read class.
// server mark/remove/go and every install verb (status, update, rollback, uninstall, diag...) stay never.
const GROUP_FLOOR_EXEMPT = new Set(['server config app-url', 'setup status', 'server list']);

function neverFloor(pathKey, leaf) {
  const words = pathKey.split(' ');
  if (NEVER_GROUPS.has(words[0]) && !GROUP_FLOOR_EXEMPT.has(pathKey)) return `quox ${words[0]}: ${NEVER_GROUP_REASONS[words[0]]}`;
  if (NEVER_PATH_REASONS[pathKey]) return NEVER_PATH_REASONS[pathKey];
  for (const w of words) if (NEVER_WORD_REASONS[w]) return NEVER_WORD_REASONS[w];
  if (leaf && leaf.hidden) return 'an internal command not meant to be run by hand';
  return null;
}

/**
 * -> { class: 'read'|'write'|'never'|'immediate', reason, source: 'floor'|'override'|'policy'|'default' }
 */
function classifyLeaf(pathKey, { tree = loadTree(), policy = loadPolicy() } = {}) {
  const leaf = tree && tree.leaves ? tree.leaves[pathKey] : null;
  if (!leaf) return { class: 'never', reason: 'not a quox command', source: 'floor' };
  const floor = neverFloor(pathKey, leaf);
  if (floor) return { class: 'never', reason: floor, source: 'floor' };
  if (IMMEDIATE_PATHS.has(pathKey)) return { class: 'immediate', reason: 'an emergency stop runs at once (stopping is the safe direction); it is still witnessed', source: 'override' };
  const row = (policy && policy.byPath ? policy.byPath.get(pathKey) : null)
    || (leaf.has_subcommands && policy && policy.groupByPath ? policy.groupByPath.get(pathKey) : null);
  if (row) return { class: row.class, reason: row.reason || row.class, source: 'policy' };
  const verb = pathKey.split(' ').pop();
  return READ_VERBS.has(verb)
    ? { class: 'read', reason: `"${verb}" reads`, source: 'default' }
    : { class: 'write', reason: `"${verb}" may change state, so it needs an approval`, source: 'default' };
}

/** Escalate a read leaf to write for one call when an argv option changes state. */
function classifyCall(leafClass, leafArgv, pathKey) {
  if (!leafClass || leafClass.class !== 'read') return leafClass;
  const neverOpts = (pathKey && NEVER_OPTION_REASONS[pathKey]) || null;
  for (const a of leafArgv || []) {
    if (a === '--') break;
    const m = /^--(?:no-)?([a-z0-9-]+)/.exec(a);
    if (!m) continue;
    if (neverOpts && neverOpts[m[1]]) return { class: 'never', reason: neverOpts[m[1]], source: 'floor' };
    if (m[1].split('-').some((w) => MUTATING_OPTION_WORDS.has(w))) {
      return { class: 'write', reason: `--${m[1]} changes state, so this call needs an approval`, source: 'call' };
    }
  }
  return leafClass;
}

// quox#2142 (VULCAN 2026-12-07): owner-only leaves (policy owner_only: true, an explicit list in
// scripts/matrix/leaf-policy.mjs, never derived from wording). The server answers anyone but the org owner on a direct
// login 403 owner_only; chat must not even OFFER them otherwise. ownerOnlyVisible fails CLOSED: only an explicit
// orgRole 'owner' on a direct, human call sees them; no ctx, no or unknown role, a delegated hop, an agent identity or
// a service key all hide them. The server 403 stays the authority; this only keeps the offer honest.
function isOwnerOnly(leafPath) {
  const p = loadPolicy();
  const row = p && p.byPath.get(String(leafPath || '').replace(/^quox\s+/, '').trim());
  return !!(row && row.owner_only === true);
}
function ownerOnlyLeaves() {
  const p = loadPolicy();
  return p ? p.rows.filter((r) => r && r.owner_only === true).map((r) => r.path) : [];
}
function ownerOnlyVisible(ctx) {
  if (!ctx || typeof ctx !== 'object') return false;
  if (String(ctx.orgRole || '').toLowerCase() !== 'owner') return false;
  // a delegated hop: delegationInvocation, or _delegationDepth > 0 (agentTools treats either as a hop; VULCAN gap 1)
  if (ctx.delegationInvocation || Number(ctx._delegationDepth) > 0 || ctx.serviceKeyAuth) return false;
  if (ctx.actorType != null && !/^(human|user)$/i.test(String(ctx.actorType))) return false;
  return true;
}

// CONTENT-OPS 2026-12-07 (ev_mxd9cyh9_42f2d4, ev_mxd9fnlz_3d3bc8): some leaves carry their action as a POSITIONAL
// (`quox brand rules <brand> [list|add|disable|enable|why] [ruleId]`), so the leaf policy has to class the whole leaf
// write. This table names, per leaf, the exact positional forms that only read; classifyPositionalRead downgrades a
// write-classed call to read ONLY when the argv is provably one of them. Anything it does not recognise stays write.
//   brand:    index of the subject positional (must be a plain, non-empty, non-option-looking word)
//   action:   index of the action positional
//   reads:    action -> number of positionals after the action it needs (null key = the action is absent)
//   options:  the only options allowed on a read form, with whether each takes a value
const POSITIONAL_READ_ACTIONS = {
  // cli/lib/commands/brand.js: .command('rules <brand> [action] [ruleId]'), action defaults to 'list';
  // list and why resolve the effective profile (GET) and print it; add/disable/enable POST.
  'brand rules': {
    subject: 0,
    action: 1,
    reads: { '': 0, list: 0, why: 1 },
    options: { '--layer': true, '--json': false },
  },
  // SULLY 2026-12-20 (ev_mxwbf17t_bf1ddb): show-or-set leaves. .command('language <brand> [spelling]') and
  // .command('palette <brand>') print the current setting with the brand alone (GET); a spelling positional, --source
  // or --set writes. Only the brand alone (and --json) is a read.
  'brand language': {
    subject: 0,
    action: 1,
    reads: { '': 0 },
    options: { '--json': false },
  },
  'brand palette': {
    subject: 0,
    action: 1,
    reads: { '': 0 },
    options: { '--json': false },
  },
  // Same class, no subject at all: `ladon brief settings` / `ladon rhythm settings` show with no flags and change the
  // schedule with any flag. none: true means the ONLY read form is zero positionals (options from the allowlist).
  'ladon brief settings': { none: true, options: { '--json': false } },
  'ladon rhythm settings': { none: true, options: { '--json': false } },
};

/** Split argv (the words after the leaf path) Commander-style into positionals; null when any token is not allowed. */
function readFormPositionals(args, allowed) {
  const pos = [];
  let afterSep = false;
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (afterSep) {
      if (a.startsWith('-')) return null; // an option-looking word after '--' is never treated as a read
      pos.push(a);
      continue;
    }
    if (a === '--') { afterSep = true; continue; }
    if (!a.startsWith('-')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    if (!Object.prototype.hasOwnProperty.call(allowed, name)) return null;
    const takesValue = allowed[name];
    if (!takesValue) { if (eq !== -1) return null; continue; }
    if (eq !== -1) {
      if (a.slice(eq + 1) === '') return null;
      continue;
    }
    const v = args[i + 1];
    if (v == null || String(v) === '' || String(v).startsWith('-')) return null;
    i++;
  }
  return pos;
}

/**
 * Downgrade a write-classed call of a POSITIONAL_READ_ACTIONS leaf to read when its argv (the words AFTER the leaf
 * path) is provably a read form. Returns leafClass unchanged otherwise. Run classifyCall on the result as usual, so a
 * mutating option word would still re-escalate.
 */
function classifyPositionalRead(leafClass, pathKey, args) {
  if (!leafClass || leafClass.class !== 'write') return leafClass;
  const spec = Object.prototype.hasOwnProperty.call(POSITIONAL_READ_ACTIONS, pathKey) ? POSITIONAL_READ_ACTIONS[pathKey] : null;
  if (!spec || !Array.isArray(args)) return leafClass;
  const pos = readFormPositionals(args, spec.options);
  if (!pos) return leafClass;
  if (spec.none) return pos.length === 0 ? { class: 'read', reason: `quox ${pathKey} with no flags only shows`, source: 'positional' } : leafClass;
  const subject = pos[spec.subject];
  if (typeof subject !== 'string' || subject.trim() === '' || subject !== subject.trim() || subject.startsWith('-')) return leafClass;
  const action = pos.length > spec.action ? pos[spec.action] : '';
  if (pos.length > spec.action && action === '') return leafClass;
  if (!Object.prototype.hasOwnProperty.call(spec.reads, action)) return leafClass;
  const want = spec.reads[action];
  const expected = action === '' ? spec.action : spec.action + 1 + want;
  if (pos.length !== expected) return leafClass;
  for (const p of pos.slice(spec.action + 1)) if (p.trim() === '' || p.startsWith('-')) return leafClass;
  return { class: 'read', reason: `quox ${pathKey} ${action || 'list'} only reads`, source: 'positional' };
}

module.exports = {
  isOwnerOnly,
  ownerOnlyLeaves,
  ownerOnlyVisible,
  loadTree,
  loadPolicy,
  classifyLeaf,
  classifyCall,
  classifyPositionalRead,
  POSITIONAL_READ_ACTIONS,
  NEVER_GROUPS,
  NEVER_GROUP_REASONS,
  NEVER_PATH_REASONS,
  NEVER_WORD_REASONS,
  READ_VERBS,
  IMMEDIATE_PATHS,
  MUTATING_OPTION_WORDS,
  NEVER_OPTION_REASONS,
};
