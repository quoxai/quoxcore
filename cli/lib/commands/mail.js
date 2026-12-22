/**
 * InboxQ commands: connected mail accounts, triaged messages, zones,
 * sync, reports, watches and proposals. Governed proxy to the InboxQ
 * plugin (collector: /api/v1/inboxq/*, org resolved server-side from auth).
 *
 * `quox inbox` is the separate HITL approvals command group; this is
 * `quox mail`, InboxQ's own command group.
 */

import { readFileSync, statSync } from 'fs';
import { formatOutput, formatDetail, printSuccess } from '../core/output.js';
import { parseJSON, resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { announce, announceOnFail } from '../core/announce.js';
import { confirmInteractive } from '../core/confirm.js';
import { QuoxUserError } from '../core/errors.js';
import { parseSince } from './wazuh.js';

// --- minimal CSV parsing (quoted fields + escaped quotes, no deps) ----------
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else { inQuotes = false; }
      } else { cur += c; }
    } else if (c === '"') { inQuotes = true; }
    else if (c === ',') { out.push(cur); cur = ''; }
    else { cur += c; }
  }
  out.push(cur);
  return out;
}

function parseCsvFile(path) {
  const text = readFileSync(path, 'utf8');
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length);
  if (!lines.length) return { header: [], rows: [] };
  const header = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const rows = lines.slice(1).map((line) => {
    const cells = splitCsvLine(line);
    const row = {};
    header.forEach((h, i) => { row[h] = (cells[i] ?? '').trim(); });
    return row;
  });
  return { header, rows };
}

const VALID_ZONES = ['focus', 'fyi', 'auto', 'screened'];
// AQ-9E-10: the flags the classifier actually writes (inboxq/classify.js). The search
// route matches any string, so an unknown flag would just return 0 silently; refuse it here.
const VALID_SEARCH_FLAGS = ['needs_action', 'has_deadline', 'review'];
// store.js MESSAGE_ORDER_BY; an unknown sort silently falls back to newest server-side.
const VALID_SEARCH_SORTS = ['newest', 'oldest', 'sender', 'unread'];
// store.js searchMessages clamps limit to 200.
const SEARCH_LIMIT_CAP = 200;

/** --since/--before value -> epoch ms (relative 7d/24h/30m/2w, or ISO date/datetime). */
export function parseSearchDate(flagName, value, now = Date.now()) {
  const t = parseSince(value, now);
  if (t == null) throw new QuoxUserError(`invalid ${flagName} "${value}" (expected an ISO date like 2026-11-01, an ISO datetime, or a relative age like 7d, 24h, 30m, 2w)`);
  return t;
}

/** The echoed matchSpec as one readable line: only the fields that are set. */
export function matchSpecText(spec) {
  if (!spec || typeof spec !== 'object') return '';
  return Object.entries(spec)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => ((k === 'sinceTs' || k === 'beforeTs') && Number.isFinite(Number(v)) ? `${k}=${new Date(Number(v)).toISOString()}` : `${k}=${v}`))
    .join(' ');
}
// The server accepts file|block|draft|rezone|folder_create|rule (api.js PROPOSAL_KINDS).
// 'rule' is left out on purpose: it has no executor, so approving one only records the
// decision and nothing happens to the mailbox (api.js hResolveProposal). Offering it
// would let a user file an approval that can never do what it says.
const VALID_KINDS = ['file', 'block', 'draft', 'rezone', 'folder_create'];
const PROPOSE_PAYLOADS = `Payload per --kind (a JSON object):
  block          {"scope":"sender"|"domain","target":"<address or domain>"}
                 scope sender: target is the sender address (fromAddr is accepted too);
                 scope domain: target is the domain, e.g. "spam.test" (domain is accepted too).
                 Approving it runs the same block as \`quox mail block\`: stored mail is
                 screened and moved to Junk. \`quox mail block <addr|@domain> --propose\`
                 builds this payload for you.
  file           {"messageIds":["<id>",...],"folder":"<folder name, id or IMAP path>"}
  rezone         {"messageIds":["<id>",...],"toZone":"focus"|"fyi"|"auto"|"screened"}
  folder_create  {"name":"<folder name>"}
  draft          {"messageId":"<id to reply to>","body":"<text>"} (or "to" instead of messageId)
Kind "rule" is not offered: the server has no executor for it yet, so approving one would change nothing.`;

/**
 * Parse a block/unblock target: "@domain" is a domain, "a@b" a sender address.
 * --scope domain on an address blocks the address's domain.
 * -> { scope, target, fromAddr?, domain? } (all lower-cased).
 */
function parseBlockTarget(raw, scopeOpt) {
  const t = String(raw || '').trim().toLowerCase();
  if (scopeOpt && !['sender', 'domain'].includes(scopeOpt)) {
    throw new QuoxUserError(`invalid --scope "${scopeOpt}" (expected sender or domain)`, { exitCode: 2 });
  }
  if (t.startsWith('@')) {
    const domain = t.slice(1);
    if (!domain || domain.includes('@')) throw new QuoxUserError(`"${raw}" is not a domain. Use @example.com.`, { exitCode: 2 });
    if (scopeOpt === 'sender') throw new QuoxUserError(`--scope sender needs a sender address, not ${raw}. Drop --scope (an @domain is a domain block) or give the address.`, { exitCode: 2 });
    return { scope: 'domain', target: domain, domain };
  }
  const at = t.indexOf('@');
  if (at > 0 && at < t.length - 1 && t.indexOf('@', at + 1) === -1) {
    if (scopeOpt === 'domain') {
      const domain = t.slice(at + 1);
      return { scope: 'domain', target: domain, fromAddr: t, domain };
    }
    return { scope: 'sender', target: t, fromAddr: t };
  }
  throw new QuoxUserError(`"${raw}" is not a sender address or @domain. Give an address (tanya@example.com) or a domain (@example.com). To find an address by name: quox mail list --account <id>`, { exitCode: 2 });
}

/** The block proposal payload the server executor reads (api.js executeBlockProposal). */
function blockProposalPayload(t) {
  return t.scope === 'domain'
    ? { scope: 'domain', target: t.target, domain: t.domain }
    : { scope: 'sender', target: t.target, fromAddr: t.fromAddr };
}

/** Validate a block payload before it reaches the server (the server also checks). */
function checkBlockPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (!['sender', 'domain'].includes(p.scope)) {
    throw new QuoxUserError('block payload needs "scope": "sender" or "domain". Example: {"scope":"sender","target":"tanya@example.com"}', { exitCode: 2 });
  }
  const target = p.target || (p.scope === 'domain' ? (p.domain || (p.fromAddr ? String(p.fromAddr).split('@')[1] : '')) : p.fromAddr);
  if (!target || !String(target).trim()) {
    throw new QuoxUserError(`block payload needs "target" (the ${p.scope === 'domain' ? 'domain' : 'sender address'}). Example: {"scope":"${p.scope}","target":"${p.scope === 'domain' ? 'example.com' : 'tanya@example.com'}"}`, { exitCode: 2 });
  }
}

const JUNK_NAME = /\b(spam|junk|bulk)\b/i;

/** --yes (local or root -y) or an interactive y/N. Throws with no terminal. */
async function confirmWrite(program, options, message) {
  if (options.yes || (program.opts && program.opts().yes)) return true;
  return confirmInteractive(message, { flag: '--yes', purpose: 'confirm' });
}
const VALID_DECISIONS = ['approve', 'deny'];
// quox#1518: past tense comes from a map, never verb + 'd' ("denyd").
const DECISION_PAST_TENSE = { approve: 'approved', deny: 'denied', reject: 'rejected' };

// Small CLI-local copy of src/config/emailProviders.js's EMAIL_PROVIDERS.
// The cli/ package can't import from src/, so the host/port defaults for
// each named provider are duplicated here; keep the two in sync by hand
// when a provider's IMAP/SMTP settings change.
const PROVIDER_PRESETS = {
  gmail: { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpSecure: true },
  icloud: { imapHost: 'imap.mail.me.com', imapPort: 993, smtpHost: 'smtp.mail.me.com', smtpPort: 587, smtpSecure: true },
  outlook: { imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com', smtpPort: 587, smtpSecure: true },
  fastmail: { imapHost: 'imap.fastmail.com', imapPort: 993, smtpHost: 'smtp.fastmail.com', smtpPort: 465, smtpSecure: true },
};

function isJsonOutput(program) {
  return program.opts().output === 'json';
}

function printJson(data) {
  console.log(JSON.stringify(data, null, 2));
}

// quox#1504: a failure is printed as a failure (stderr, non-zero exit), never
// dressed up as an empty success.
function printFailure(message) {
  console.error(message);
  process.exitCode = 1;
}

function pinHint(accountId, error) {
  return /^TLS: /.test(error || '')
    ? `If this server's certificate is one you trust, an org admin can pin it: quox mail account pin ${accountId} --sha256 <fingerprint>`
    : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// AQ-1C part 2: ownership shown plainly. An unclaimed connection reads as `unclaimed`.
export function ownerLabel(row) {
  if (!row) return '';
  if (row.unclaimed || !row.ownerUserId) return 'unclaimed';
  return row.ownerName || row.ownerUserId;
}
export function readersText(row) {
  const r = row && Array.isArray(row.readers) ? row.readers : [];
  return r.length ? r.join(', ') : 'none';
}

export function registerMailCommands(program, ctx) {
  const { client, auth } = ctx;

  const mail = program
    .command('mail')
    .description('InboxQ: connected mail accounts, triaged messages, zones, sync, reports, watches, proposals');

  // ── accounts ─────────────────────────────────────────────────────────

  // AQ-1C part 2: `mail accounts` is a group; bare `mail accounts` still lists (default leaf).
  const accounts = mail
    .command('accounts')
    .description('Connected mail accounts and who can read them: list (default), share, unshare, claim');

  accounts
    .command('list', { isDefault: true })
    .description('List the mail accounts you can read (an org admin also sees every account\'s owner), with owner, readers and unclaimed')
    .option('--mine', 'only mailboxes you own or that are shared with you (what chat lists), even as an org admin')
    .action(async (options = {}) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.accounts.list');
      const data = await client.get(ep.path, { service: ep.service, ...(options.mine ? { query: { scope: 'mine' } } : {}) });
      if (isJsonOutput(program)) return printJson(data);
      formatOutput({
        columns: ['id', 'emailAddress', 'displayName', 'owner', 'readersList', 'pollEnabled', 'tlsPin', 'lastError'],
        headers: ['ID', 'Email', 'Name', 'Owner', 'Readers', 'Polling', 'TLS pin', 'Last error'],
        rows: (data.accounts || []).map((a) => ({
          ...a,
          owner: ownerLabel(a),
          readersList: Array.isArray(a.readers) && a.readers.length ? a.readers.join(', ') : '',
          tlsPin: a.tlsPinSha256 ? 'sha256 pinned' : '',
          lastError: a.lastError || '',
        })),
      }, { format: program.opts().output });
    });

  accounts
    .command('share')
    .description('Let another person in your org read a mailbox you own (only the owner can share; an org admin can only revoke)')
    .argument('<accountId>', 'account ID (quox mail accounts)')
    .requiredOption('--with <user>', 'user id of the person who may read it')
    .action(async (accountId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.accounts.share', { accountId });
      const data = await client.post(ep.path, { service: ep.service, body: { userId: options.with } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Shared ${accountId} with ${options.with}. Readers now: ${readersText(data.account)}.`);
    });

  accounts
    .command('unshare')
    .description('Stop another person reading a mailbox you own')
    .argument('<accountId>', 'account ID (quox mail accounts)')
    .requiredOption('--with <user>', 'user id of the reader to remove')
    .action(async (accountId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.accounts.unshare', { accountId });
      const data = await client.post(ep.path, { service: ep.service, body: { userId: options.with } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`${options.with} no longer reads ${accountId}. Readers now: ${readersText(data.account)}.`);
    });

  accounts
    .command('claim')
    .description("Org admin only: name the owner of an UNCLAIMED mailbox; the owner's sign-in email must be the mailbox address (an unclaimed mailbox returns nothing personal to anyone until claimed)")
    .argument('<accountId>', 'account ID (quox mail accounts shows unclaimed ones)')
    .requiredOption('--owner <user>', 'user id of the person who owns it')
    .action(async (accountId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.accounts.claim', { accountId });
      const data = await client.post(ep.path, { service: ep.service, body: { ownerUserId: options.owner } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`${accountId} is now owned by ${(data.account && data.account.ownerUserId) || options.owner}.`);
    });

  mail
    .command('connect')
    .description('Connect a mailbox. Reuse a stored credential (--credential), or create one inline from IMAP settings (--imap-host with --password-env, or --provider gmail|icloud|outlook to pre-fill host/port). Creating a credential needs a human/admin profile, e.g. quox -p moo mail connect ...')
    .option('--credential <id>', 'reuse a stored email_account credential ID')
    .option('--email <address>', 'mailbox address (also the IMAP username unless --username is given); required except with --provider fixture')
    .option('--username <user>', 'IMAP username, if different from --email')
    .option('--provider <name>', 'named email provider (gmail, icloud, outlook): pre-fills IMAP/SMTP host and port; fixture = a seeded scratch-org mailbox (needs --seed)')
    .option('--seed <name>', 'with --provider fixture: the fixture seed to load (e.g. scratch-office-day); scratch orgs on a fixture-enabled deployment only, the server decides')
    .option('--run <id>', 'with --provider fixture: proof run id substituted into the seed ({{run}})')
    .option('--imap-host <host>', 'IMAP host (creating a new credential; not required with --provider)')
    .option('--imap-port <n>', 'IMAP port', '993')
    .option('--smtp-host <host>', 'SMTP host (defaults to --imap-host)')
    .option('--smtp-port <n>', 'SMTP port', '465')
    .option('--password-env <VAR>', 'name of an env var holding the IMAP password (the password is read from it, never passed on the command line)')
    .option('--label <label>', 'vault label for the new credential')
    .option('--name <name>', 'display name for the account')
    .option('--folders <csv>', 'comma-separated folder list to watch')
    .action(async (options) => {
      auth.requireAuth();

      // Wrong-tenant guard. The InboxQ account is created in the caller's ACTIVE
      // org (the collector resolves org server-side from the token, ignoring
      // flags), while a --org would only retarget the vault credential path, so
      // a divergent --org splits the credential and account across tenants.
      // Refuse it and point at the one mechanism that moves both: org switch.
      const requestedOrg = program.opts && program.opts().org;
      const sessionOrg = typeof auth.getOrgId === 'function' ? auth.getOrgId() : null;
      if (requestedOrg && sessionOrg && requestedOrg !== sessionOrg) {
        throw new Error(
          `--org ${requestedOrg} differs from your active org ${sessionOrg}. `
          + `The mailbox account is created in your ACTIVE org (server-resolved from your token), `
          + `so --org would put the credential and the account in different tenants. `
          + `Run:  quox org switch ${requestedOrg}   then re-run connect.`,
        );
      }

      // AQ-9H LADON-P1B: a seeded fixture mailbox for scratch-org proof runs. No credential and no env
      // pre-check here: the collector's fixture gate (deployment env + platform-admin scratch mark) decides,
      // and its 403 names the condition that failed.
      if (options.provider === 'fixture') {
        if (!options.seed) throw new Error('--seed <name> is required with --provider fixture (e.g. --seed scratch-office-day).');
        const fbody = { provider: 'fixture', seed: options.seed };
        if (options.run) fbody.run = options.run;
        if (options.name) fbody.displayName = options.name;
        const fep = resolveEndpoint('inboxq.accounts.create');
        const fdata = await client.post(fep.path, { service: fep.service, body: fbody });
        if (isJsonOutput(program)) return printJson(fdata);
        const facc = fdata.account || fdata;
        printSuccess(`Connected fixture mailbox ${facc.emailAddress || ''} (${facc.id}) from seed ${options.seed} in org ${sessionOrg || '(active)'}`);
        return;
      }
      if (!options.email) throw new Error("required option '--email <address>' not specified");

      let credentialId = options.credential;

      // Inline credential creation: turns the ugly `vault create --credentials-stdin`
      // JSON one-liner into `quox mail connect --imap-host ... --password-env ...`.
      // Requires a profile with SECRETS_WRITE (a human/admin, e.g. -p moo); the
      // resident agent is denied by design.
      if (!credentialId) {
        let preset = null;
        if (options.provider) {
          preset = PROVIDER_PRESETS[options.provider];
          if (!preset) {
            throw new Error(`Unknown --provider "${options.provider}". Supported: ${Object.keys(PROVIDER_PRESETS).join(', ')}`);
          }
        }
        if (!options.imapHost && !preset) {
          throw new Error('Provide --credential <id> to reuse a stored credential, or --imap-host (with --password-env) or --provider gmail|icloud|outlook|fastmail to create one.');
        }
        if (!options.passwordEnv) {
          throw new Error('--password-env <VAR> is required when creating a credential (the password is read from that env var, never from the command line).');
        }
        const password = process.env[options.passwordEnv];
        if (!password) {
          throw new Error(`Env var ${options.passwordEnv} is empty or unset.`);
        }
        const imapHost = options.imapHost || preset?.imapHost;
        const imapPort = options.imapHost ? (Number(options.imapPort) || 993) : (preset?.imapPort ?? 993);
        const smtpHost = options.smtpHost || (options.imapHost ? options.imapHost : preset?.smtpHost);
        const smtpPort = options.smtpHost ? (Number(options.smtpPort) || 465) : (preset?.smtpPort ?? 465);
        const smtpSecure = preset ? preset.smtpSecure !== false : true;
        // When a named provider is given, label the credential's integration_type
        // by provider (e.g. 'gmail') so it shows up as that provider in the vault
        // UI; credential_kind stays 'email_account' either way.
        const orgId = resolveOrgId(auth, program);
        const vep = resolveEndpoint('vault.create', { orgId });
        const created = await client.post(vep.path, {
          service: vep.service,
          body: {
            integration_type: options.provider || 'smtp',
            credential_kind: 'email_account',
            label: options.label || `Mailbox ${options.email}`,
            credentials: {
              imap_host: imapHost,
              imap_port: imapPort,
              username: options.username || options.email,
              password,
              smtp_host: smtpHost,
              smtp_port: smtpPort,
              smtp_secure: smtpSecure,
              from: options.email,
            },
          },
        });
        credentialId = created.id || created.credential?.id || created.credentialId;
        if (!credentialId) throw new Error('Credential created but no id was returned; cannot connect the account.');
        if (!isJsonOutput(program)) printSuccess(`Vault credential created (${credentialId}).`);
      }

      const body = { credentialId, emailAddress: options.email };
      if (options.name) body.displayName = options.name;
      if (options.folders) body.folders = options.folders.split(',').map((f) => f.trim()).filter(Boolean);
      const ep = resolveEndpoint('inboxq.accounts.create');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      const account = data.account || data;
      printSuccess(`Connected ${account.emailAddress || options.email} (${account.id}) in org ${sessionOrg || '(active)'}`);
    });

  mail
    .command('import')
    .description('Batch-import mailboxes from a CSV. Header columns (case-insensitive): email (required), imap_host (required), imap_port, smtp_host, smtp_port, username, password_env OR password, label, name, folders (semicolon-separated). One credential + account is created per row. Needs a SECRETS_WRITE profile, e.g. quox -p moo mail import boxes.csv. A file with a password column is a secret: chmod 600 it.')
    .argument('<csvFile>', 'path to the CSV file')
    .option('--dry-run', 'parse and validate every row without creating anything')
    .option('--continue-on-error', 'keep going after a failed row (default: stop on first failure)')
    .action(async (csvFile, options) => {
      auth.requireAuth();
      const { header, rows } = parseCsvFile(csvFile);
      if (!rows.length) throw new Error('CSV has a header but no data rows.');
      if (!header.includes('email') || !header.includes('imap_host')) {
        throw new Error('CSV must have at least "email" and "imap_host" columns.');
      }

      // Secret hygiene: an inline password column makes the file a secret. Warn
      // loudly if it is group/other-readable. Never print the password itself.
      if (header.includes('password')) {
        try {
          const mode = statSync(csvFile).mode & 0o077;
          if (mode !== 0) console.error(`⚠ ${csvFile} has a plaintext password column and is group/other-readable. chmod 600 it, or use a password_env column instead.`);
        } catch { /* stat failure is non-fatal */ }
      }

      const orgId = resolveOrgId(auth, program);
      const results = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const where = `row ${i + 2} <${row.email || '?'}>`;
        try {
          if (!row.email) throw new Error('missing email');
          if (!row.imap_host) throw new Error('missing imap_host');
          const password = row.password_env ? process.env[row.password_env] : row.password;
          if (!password) throw new Error(row.password_env ? `env ${row.password_env} is empty/unset` : 'missing password or password_env');
          if (options.dryRun) { results.push({ row: where, status: 'ok (dry-run)' }); continue; }

          const vep = resolveEndpoint('vault.create', { orgId });
          const created = await client.post(vep.path, {
            service: vep.service,
            body: {
              integration_type: 'smtp',
              credential_kind: 'email_account',
              label: row.label || `Mailbox ${row.email}`,
              credentials: {
                imap_host: row.imap_host,
                imap_port: Number(row.imap_port) || 993,
                username: row.username || row.email,
                password,
                smtp_host: row.smtp_host || row.imap_host,
                smtp_port: Number(row.smtp_port) || 465,
                smtp_secure: true,
                from: row.email,
              },
            },
          });
          const credentialId = created.id || created.credential?.id || created.credentialId;
          if (!credentialId) throw new Error('credential created but no id returned');

          const body = { credentialId, emailAddress: row.email };
          if (row.name) body.displayName = row.name;
          // folders use ';' inside a cell so they do not collide with the CSV comma.
          if (row.folders) body.folders = row.folders.split(';').map((f) => f.trim()).filter(Boolean);
          const ep = resolveEndpoint('inboxq.accounts.create');
          await client.post(ep.path, { service: ep.service, body });
          results.push({ row: where, status: 'connected', credential: credentialId });
        } catch (e) {
          results.push({ row: where, status: `FAILED: ${e.message}` });
          if (!options.continueOnError && !options.dryRun) {
            if (isJsonOutput(program)) return printJson({ results, stoppedAt: where });
            formatOutput({ columns: ['row', 'status'], headers: ['Row', 'Status'], rows: results }, { format: program.opts().output });
            throw new Error(`Stopped at ${where}: ${e.message}. Re-run with --continue-on-error to skip failing rows.`);
          }
        }
      }

      if (isJsonOutput(program)) return printJson({ results });
      formatOutput({ columns: ['row', 'status'], headers: ['Row', 'Status'], rows: results }, { format: program.opts().output });
      const ok = results.filter((r) => r.status === 'connected' || r.status === 'ok (dry-run)').length;
      printSuccess(`${ok}/${results.length} rows ${options.dryRun ? 'valid' : 'imported'}.`);
    });

  mail
    .command('disconnect')
    .description('Disconnect a mail account')
    .argument('<accountId>', 'account ID')
    .action(async (accountId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.accounts.delete', { accountId });
      const data = await client.delete(ep.path, { service: ep.service });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Disconnected account ${accountId}.`);
    });

  // ── sync ─────────────────────────────────────────────────────────────

  mail
    .command('sync')
    .description('Sync a mail account now (fetch new messages, run triage). Waits for the result and shows the real cause if the mailbox cannot be reached (TLS, login, network).')
    .argument('<accountId>', 'account ID')
    .option('--wait <seconds>', 'how long to wait for a background sync to finish (0 = do not wait)', '120')
    .action(async (accountId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.sync');
      // A first full-mailbox pull can be slow; the collector usually runs it
      // detached and returns {started:true} at once. Keep a generous ceiling
      // for the inline shape (nginx allows 300s).
      const data = await client.post(ep.path, { service: ep.service, body: { accountId }, timeout: 240000 });

      // Detached run: poll sync-status until it finishes, then report the
      // OUTCOME. quox#1504: this used to print "No folders reported" while the
      // background run failed TLS and nobody saw why.
      if (data && (data.started || data.status === 'already_syncing')) {
        const sep = resolveEndpoint('inboxq.syncStatus');
        const deadline = Date.now() + Math.max(0, Number(options.wait) || 0) * 1000;
        let st = await client.get(sep.path, { service: sep.service, query: { accountId } });
        while (st && st.syncing && Date.now() < deadline) {
          await sleep(2000);
          st = await client.get(sep.path, { service: sep.service, query: { accountId } });
        }
        if (isJsonOutput(program)) return printJson({ ...data, status: st });
        if (st && st.lastError) {
          printFailure(`Sync of ${accountId} failed: ${st.lastError}`);
          for (const f of st.folderErrors || []) printFailure(`  ${f.folder}: ${f.error} (failures in a row: ${f.consecutiveFailures}${f.retired ? ', retired' : ''})`);
          const hint = pinHint(accountId, st.lastError);
          if (hint) console.error(hint);
          return;
        }
        if (st && st.syncing) {
          printSuccess(`Sync of ${accountId} is still running (${st.stored ?? 0} messages stored so far). Check: quox mail sync-status ${accountId}`);
          return;
        }
        printSuccess(`Synced ${accountId}. ${st?.stored ?? 0} messages stored.`);
        return;
      }

      if (isJsonOutput(program)) return printJson(data);
      const summary = data.summary || {};
      const folders = summary.folders || [];
      const failed = folders.filter((f) => f.failed);
      if (folders.length === 0) {
        if (data.lastError) { printFailure(`Sync of ${accountId} failed: ${data.lastError}`); return; }
        printSuccess(`Synced ${accountId}. No folders were eligible this pass (all in backoff or retired); see quox mail sync-status ${accountId}.`);
        return;
      }
      formatOutput({
        columns: ['folder', 'new', 'error'],
        headers: ['Folder', 'New', 'Error'],
        rows: folders.map((f) => ({ ...f, new: f.new ?? '', error: f.error || f.skipped || '' })),
      }, { format: program.opts().output });
      if (failed.length) {
        printFailure(`Sync of ${accountId}: ${failed.length} of ${folders.length} folder(s) failed: ${failed[0].error}`);
        const hint = pinHint(accountId, failed[0].error);
        if (hint) console.error(hint);
        return;
      }
      printSuccess(`Synced ${accountId}. LLM calls: ${summary.llmCalls ?? 0}`);
    });

  mail
    .command('sync-status')
    .description('Show whether an account is syncing, how many messages are stored, and the last connect/TLS/login error if any')
    .argument('<accountId>', 'account ID')
    .action(async (accountId) => {
      auth.requireAuth();
      const sep = resolveEndpoint('inboxq.syncStatus');
      const st = await client.get(sep.path, { service: sep.service, query: { accountId } });
      if (isJsonOutput(program)) return printJson(st);
      formatDetail({
        syncing: Boolean(st.syncing),
        stored: st.stored ?? 0,
        folders: st.folders ? `${st.folders.backfilled}/${st.folders.total} fully imported` : '',
        tlsPin: st.tlsPinSha256 || 'none (default certificate verification)',
        lastError: st.lastError || 'none',
        lastErrorAt: st.lastErrorAt || '',
        ...(st.waitingAlerts ? { waitingAlerts: `${st.waitingAlerts.watches} watch(es), ${st.waitingAlerts.fired} sent, ${st.waitingAlerts.failed} failed${st.waitingAlerts.retired ? `, ${st.waitingAlerts.retired} given up` : ''}${st.waitingAlerts.error ? ` (${st.waitingAlerts.error})` : ''}` } : {}),
      }, { format: program.opts().output });
      // AQ-9E-9: per-folder stored counts (additive to the existing output).
      if ((st.perFolder || []).length) {
        formatOutput({
          columns: ['folder', 'stored', 'backfillDone', 'retired'],
          headers: ['Folder', 'Stored', 'Imported', 'Retired'],
          rows: st.perFolder,
        }, { format: program.opts().output });
      }
      if ((st.folderErrors || []).length) {
        formatOutput({
          columns: ['folder', 'error', 'consecutiveFailures', 'retired', 'nextAttemptAt'],
          headers: ['Folder', 'Error', 'Failures', 'Retired', 'Next attempt'],
          rows: st.folderErrors,
        }, { format: program.opts().output });
      }
      const hint = pinHint(accountId, st.lastError);
      if (hint) console.error(hint);
    });

  // ── account (per-account settings) ───────────────────────────────────

  const account = mail
    .command('account')
    .description('Per-account settings for a connected mailbox');

  account
    .command('pin')
    .description('Pin the TLS certificate (SHA-256 fingerprint) an account trusts, for a mail server with a self-signed or private-CA certificate. Only that exact certificate is accepted; anything else still fails. Org admin only. Get the fingerprint with: openssl s_client -connect <host>:<port> </dev/null | openssl x509 -noout -fingerprint -sha256')
    .argument('<accountId>', 'account ID')
    .option('--sha256 <fingerprint>', 'SHA-256 certificate fingerprint (64 hex characters, colons optional; the openssl output line is accepted)')
    .option('--clear', 'remove the pin (back to default certificate verification)')
    .action(async (accountId, options) => {
      auth.requireAuth();
      if (Boolean(options.sha256) === Boolean(options.clear)) {
        printFailure('Give exactly one of --sha256 <fingerprint> or --clear.');
        return;
      }
      const ep = resolveEndpoint('inboxq.accounts.tlsPin', { accountId });
      const body = options.clear ? { clear: true } : { sha256: options.sha256 };
      const data = await client.put(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      const pin = data?.account?.tlsPinSha256;
      printSuccess(pin
        ? `Pinned ${accountId} to TLS certificate sha256 ${pin}. Run quox mail sync ${accountId} to retry now.`
        : `Removed the TLS pin from ${accountId}; it uses default certificate verification again.`);
    });

  // ── messages ─────────────────────────────────────────────────────────

  mail
    .command('list')
    .description('List triaged messages')
    .option('--account <id>', 'filter by account ID')
    .option('--zone <zone>', 'filter by zone: focus, fyi, auto, screened')
    .option('--folder <value>', 'filter to a folder: a literal folder path, or a role (sent, archive, inbox)')
    .option('--limit <n>', 'max results', '50')
    .option('--offset <n>', 'result offset', '0')
    .action(async (options) => {
      auth.requireAuth();
      if (options.zone && !VALID_ZONES.includes(options.zone)) {
        throw new Error(`invalid --zone "${options.zone}" (expected one of ${VALID_ZONES.join(', ')})`);
      }
      const query = { limit: options.limit, offset: options.offset };
      if (options.account) query.accountId = options.account;
      if (options.zone) query.zone = options.zone;
      // AQ-9E-9: the collector resolves a logical role (sent|archive|inbox) to a
      // real folder path; the CLI just passes the value through.
      if (options.folder) query.folder = options.folder;
      const ep = resolveEndpoint('inboxq.messages.list');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJsonOutput(program)) return printJson(data);
      // A role with no mapped folder yet is not an error — show the note.
      if (data.note) console.error(data.note);
      formatOutput({
        columns: ['from', 'subject', 'zone', 'flags'],
        headers: ['From', 'Subject', 'Zone', 'Flags'],
        // Stored rows carry fromAddr/fromName (store hydrateMessage), not `from`.
        rows: (data.messages || []).map((m) => ({ ...m, from: m.from || m.fromAddr || m.fromName || '' })),
      }, { format: program.opts().output });
    });

  // ── search (AQ-9E-10) ───────────────────────────────────────────────

  mail
    .command('search')
    .description('Search one account\'s stored mail (the same query the InboxQ UI and the inbox_search agent tool run). Every filter is optional and they are ANDed. Matching is case-insensitive. Reads what has been synced; it does not sync first.')
    .option('--account <id>', 'account ID (quox mail accounts); defaults to your only readable account')
    .option('--from <text>', 'substring of the sender address (not the display name)')
    .option('--domain <domain>', 'sender address ends with @<domain> (a leading @ is ignored; subdomains do not match)')
    .option('--subject <text>', 'substring of the subject')
    .option('--text <words>', 'one substring (the whole value, not separate words) matched in subject, snippet, sender address or sender name')
    .option('--zone <zone>', `exact triage zone: ${VALID_ZONES.join(', ')}`)
    .option('--folder <path|role>', 'a role (sent, archive, inbox) resolved to the real mailbox, else an exact stored folder path; on Gmail it is an exact label')
    .option('--flag <flag>', `messages carrying this flag: ${VALID_SEARCH_FLAGS.join(', ')}`)
    .option('--since <date>', 'dated at or after: ISO date/datetime, or a relative age like 7d, 24h, 30m, 2w')
    .option('--before <date>', 'dated strictly before: ISO date/datetime, or a relative age like 7d')
    .option('--sort <order>', `${VALID_SEARCH_SORTS.join(', ')}`, 'newest')
    .option('--limit <n>', `max messages to return (server cap ${SEARCH_LIMIT_CAP}); the total is never capped`, '50')
    .action(async (options) => {
      auth.requireAuth();
      if (options.zone && !VALID_ZONES.includes(options.zone)) {
        throw new QuoxUserError(`invalid --zone "${options.zone}" (expected one of ${VALID_ZONES.join(', ')})`);
      }
      if (options.flag && !VALID_SEARCH_FLAGS.includes(options.flag)) {
        throw new QuoxUserError(`invalid --flag "${options.flag}" (expected one of ${VALID_SEARCH_FLAGS.join(', ')})`);
      }
      if (options.sort && !VALID_SEARCH_SORTS.includes(options.sort)) {
        throw new QuoxUserError(`invalid --sort "${options.sort}" (expected one of ${VALID_SEARCH_SORTS.join(', ')})`);
      }
      const limit = Number(options.limit);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new QuoxUserError(`invalid --limit "${options.limit}" (expected a positive whole number, max ${SEARCH_LIMIT_CAP})`);
      }
      const now = Date.now();
      const sinceTs = options.since != null ? parseSearchDate('--since', options.since, now) : null;
      const beforeTs = options.before != null ? parseSearchDate('--before', options.before, now) : null;

      let accountId = options.account;
      if (!accountId) {
        // The route requires accountId (a search never spans every mailbox), so the CLI
        // picks one only when there is exactly one the caller can read.
        const aep = resolveEndpoint('inboxq.accounts.list');
        const adata = await client.get(aep.path, { service: aep.service });
        const accts = Array.isArray(adata && adata.accounts) ? adata.accounts : [];
        if (accts.length !== 1) {
          throw new QuoxUserError(accts.length === 0
            ? 'no readable mail account found; connect one with `quox mail connect`'
            : `--account is required: you can read ${accts.length} accounts (${accts.map((a) => a.id).join(', ')}). See \`quox mail accounts\`.`);
        }
        accountId = accts[0].id;
      }

      const query = { accountId, sort: options.sort, limit: String(limit) };
      if (options.from) query.from = options.from;
      if (options.domain) query.fromDomain = options.domain;
      if (options.subject) query.subject = options.subject;
      if (options.text) query.text = options.text;
      if (options.zone) query.zone = options.zone;
      if (options.folder) query.folder = options.folder;
      if (options.flag) query.flag = options.flag;
      if (sinceTs != null) query.sinceTs = String(sinceTs);
      if (beforeTs != null) query.beforeTs = String(beforeTs);

      const ep = resolveEndpoint('inboxq.messages.search');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJsonOutput(program)) return printJson(data);
      if (data.note) console.error(data.note);
      const messages = Array.isArray(data.messages) ? data.messages : [];
      formatOutput({
        columns: ['from', 'subject', 'zone', 'flags'],
        headers: ['From', 'Subject', 'Zone', 'Flags'],
        // Search rows carry fromAddr/fromName (store hydrateMessage), not `from`.
        rows: messages.map((m) => ({ ...m, from: m.from || m.fromAddr || m.fromName || '' })),
      }, { format: program.opts().output });
      const total = Number.isFinite(Number(data.total)) ? Number(data.total) : messages.length;
      console.log(`${total} match(es), showing ${messages.length}.`);
      const spec = matchSpecText(data.matchSpec);
      if (spec) console.log(`Match spec: ${spec}`);
    });

  // ── waiting on reply (AQ-9E-12) ─────────────────────────────────────

  mail
    .command('waiting')
    .description('List mail you sent more than N days ago that has had no reply since (a reply is matched by In-Reply-To or References, else by the same person writing back later on the same subject). Reads what has been synced; it does not sync first.')
    .option('--account <id>', 'account ID (quox mail accounts); defaults to every mailbox you can read')
    .option('--days <n>', 'only mail sent more than this many days ago', '3')
    .option('--limit <n>', 'max messages to return (server cap 200); the total is never capped', '50')
    .action(async (options) => {
      auth.requireAuth();
      const days = Number(options.days);
      if (String(options.days).trim() === '' || !Number.isFinite(days) || days < 0) {
        throw new QuoxUserError(`invalid --days "${options.days}" (expected a number of days, 0 or more)`);
      }
      const limit = Number(options.limit);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new QuoxUserError(`invalid --limit "${options.limit}" (expected a positive whole number, max 200)`);
      }
      const query = { days: String(options.days), limit: String(limit) };
      if (options.account) query.accountId = options.account;
      const ep = resolveEndpoint('inboxq.waiting');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJsonOutput(program)) return printJson(data);
      const messages = Array.isArray(data.messages) ? data.messages : [];
      formatOutput({
        columns: ['to', 'subject', 'sent', 'daysWaiting'],
        headers: ['To', 'Subject', 'Sent', 'Days waiting'],
        rows: messages.map((m) => ({
          ...m,
          to: Array.isArray(m.toAddrs) && m.toAddrs.length ? m.toAddrs.join(', ') : '(unknown)',
          sent: Number.isFinite(Number(m.dateTs)) ? new Date(Number(m.dateTs)).toISOString().slice(0, 16).replace('T', ' ') : '',
          daysWaiting: m.daysWaiting ?? '',
        })),
      }, { format: program.opts().output });
      const total = Number.isFinite(Number(data.total)) ? Number(data.total) : messages.length;
      const shownDays = data.olderThanDays ?? days;
      console.log(`${total} sent message(s) waiting more than ${shownDays} day(s) for a reply, showing ${messages.length}.`);
    });

  // ── zones ────────────────────────────────────────────────────────────

  mail
    .command('zones')
    .description('Show zone counts (focus, fyi, auto, screened)')
    .option('--account <id>', 'filter by account ID')
    .action(async (options) => {
      auth.requireAuth();
      const query = {};
      if (options.account) query.accountId = options.account;
      const ep = resolveEndpoint('inboxq.zones.get');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJsonOutput(program)) return printJson(data);
      formatDetail(data.zones || {}, { format: program.opts().output, title: 'InboxQ Zones' });
    });

  // ── report ───────────────────────────────────────────────────────────

  mail
    .command('report')
    .description('Show the latest triage report, or generate a fresh one')
    .argument('<accountId>', 'account ID')
    .option('--generate', 'generate a new report instead of reading the latest')
    .action(async (accountId, options) => {
      auth.requireAuth();
      let data;
      if (options.generate) {
        const ep = resolveEndpoint('inboxq.report.generate');
        data = await client.post(ep.path, { service: ep.service, body: { accountId } });
      } else {
        const ep = resolveEndpoint('inboxq.report.latest');
        data = await client.get(ep.path, { service: ep.service, query: { accountId } });
      }
      if (isJsonOutput(program)) return printJson(data);
      const report = data.report;
      if (!report) {
        console.log('No report available yet. Use --generate to create one.');
        return;
      }
      console.log(report.bodyMd || '(empty report)');
    });

  // ── watches ──────────────────────────────────────────────────────────

  const watch = mail
    .command('watch')
    .description('Manage standing watches (label + match rules)');

  watch
    .command('list')
    .description('List watches')
    .option('--active-only', 'only show active watches')
    .action(async (options) => {
      auth.requireAuth();
      const query = {};
      if (options.activeOnly) query.activeOnly = 1;
      const ep = resolveEndpoint('inboxq.watches.list');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJsonOutput(program)) return printJson(data);
      formatOutput({
        columns: ['id', 'label', 'accountId', 'active'],
        headers: ['ID', 'Label', 'Account', 'Active'],
        rows: data.watches || [],
      }, { format: program.opts().output });
    });

  watch
    .command('add')
    .description('Add a watch (awaited-mail alert). Give --match, or at least one of --from/--subject/--text/--zone. Or --unanswered-after <days> (with an optional --to) to be told when mail YOU sent has had no reply.')
    .requiredOption('--label <label>', 'watch label')
    .option('--match <json>', 'match rule as a JSON object (advanced; alternative to the --from/--subject/--text/--zone flags)')
    .option('--from <addr>', 'match: sender address/name contains this')
    .option('--subject <text>', 'match: subject contains this')
    .option('--text <keyword>', 'match: message text contains this')
    .option('--zone <zone>', 'match: only mail triaged into this zone (focus|fyi|auto|screened)')
    .option('--unanswered-after <days>', 'instead: alert once for each mail you sent that has had no reply after this many days (1-365)')
    .option('--to <addr>', 'with --unanswered-after: only mail you sent to this address or name')
    .option('--notify <csv>', 'alert channels, comma list of hitl,lucid,telegram,discord,call,sms', 'hitl')
    .option('--account <id>', 'restrict the watch to one account (omit to watch all your mailboxes)')
    .action(async (options) => {
      auth.requireAuth();
      let match;
      if (options.match) {
        match = parseJSON(options.match, '--match');
      } else {
        match = {};
        if (options.from) match.from = options.from;
        if (options.subject) match.subject = options.subject;
        if (options.text) match.text = options.text;
        if (options.zone) match.zone = options.zone;
        if (options.unansweredAfter !== undefined) {
          const d = Number(options.unansweredAfter);
          if (!Number.isInteger(d) || d < 1 || d > 365) throw new Error('--unanswered-after takes a whole number of days from 1 to 365.');
          if (Object.keys(match).length) throw new Error('--unanswered-after watches mail you sent, so it cannot be combined with --from, --subject, --text or --zone.');
          match.noReplyDays = d;
          if (options.to) match.to = options.to;
        } else if (options.to) {
          throw new Error('--to only works with --unanswered-after.');
        }
      }
      if (!match || typeof match !== 'object' || Object.keys(match).length === 0) {
        throw new Error('Give --match, or at least one of --from, --subject, --text, --zone (or --unanswered-after), or the watch would match nothing in particular.');
      }
      const notify = String(options.notify).split(',').map((s) => s.trim()).filter(Boolean);
      const body = { label: options.label, match, notify };
      if (options.account) body.accountId = options.account;
      const ep = resolveEndpoint('inboxq.watches.create');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      const created = data.watch || data;
      printSuccess(`Added watch "${options.label}" (${created.id}); alerts via ${notify.join(', ')}.`);
      const ext = notify.filter((c) => ['telegram', 'discord', 'call', 'sms'].includes(c));
      if (ext.length) console.log(`Note: ${ext.join(', ')} need a destination configured, or they report unconfigured; hitl and lucid work out of the box.`);
    });

  watch
    .command('rm')
    .description('Delete a watch')
    .argument('<watchId>', 'watch ID')
    .action(async (watchId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.watches.delete', { watchId });
      const data = await client.delete(ep.path, { service: ep.service });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Watch ${watchId} deleted.`);
    });

  watch
    .command('active')
    .description('Enable or disable a watch')
    .argument('<watchId>', 'watch ID')
    .requiredOption('--set <bool>', 'true or false')
    .action(async (watchId, options) => {
      auth.requireAuth();
      const active = String(options.set).toLowerCase() === 'true';
      const ep = resolveEndpoint('inboxq.watches.active', { watchId });
      const data = await client.post(ep.path, { service: ep.service, body: { active } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Watch ${watchId} is now ${active ? 'active' : 'inactive'}.`);
    });

  // ── senders: block / unblock / blocked / junk / trust ──────────────────
  // EMAIL-Q CLI audit (2026-11-09): the SAME routes the dashboard calls
  // (src/components/inboxq/lib/api.js). Blocking is the human-authoritative
  // instant path (POST /senders/block), exactly as the "Block sender" button;
  // --propose files a governed block proposal instead.

  mail
    .command('block')
    .description('Block a sender address or @domain on one account (stored mail screened and moved to Junk). --dry-run counts matches first; --propose files an approval instead')
    .addHelpText('after', `
Same action as the dashboard "Block sender" button (POST /senders/block). Future mail from it is
screened while Quox syncs the account; no rule is set on the mail server itself.
Examples:
  quox mail block tanya@example.com --account <id> --dry-run
  quox mail block tanya@example.com --account <id> --yes
  quox mail block @example.com --account <id> --propose
Proposal payload (--propose): {"scope":"sender"|"domain","target":"<address or domain>"}
`)
    .argument('<target>', 'sender address (tanya@example.com) or @domain (@example.com)')
    .requiredOption('--account <id>', 'account ID (quox mail accounts)')
    .option('--scope <scope>', 'sender or domain (default: sender for an address, domain for @domain)')
    .option('--dry-run', 'count the stored messages that match and what would move; change nothing')
    .option('--propose', 'file a block proposal for approval instead of blocking now (payload {scope, target, fromAddr|domain})')
    .option('--yes', 'confirm the block (refused without it when there is no terminal)')
    .action(announceOnFail('mail', (target) => `block ${target}`, async (rawTarget, options) => {
      auth.requireAuth();
      if (options.dryRun && options.propose) {
        throw new QuoxUserError('Use --dry-run or --propose, not both. Run the dry run first, then --propose.', { exitCode: 2 });
      }
      const t = parseBlockTarget(rawTarget, options.scope);
      const accountId = options.account;

      if (options.dryRun) {
        const ep = resolveEndpoint('inboxq.messages.search');
        const query = { accountId, limit: 200 };
        if (t.scope === 'domain') query.fromDomain = t.domain; else query.from = t.fromAddr;
        const data = await client.get(ep.path, { service: ep.service, query });
        const msgs = Array.isArray(data?.messages) ? data.messages : [];
        // The block executor matches the sender EXACTLY (domain: address ends with @domain);
        // the search is a substring match, so count only what the block would really touch.
        const hit = (m) => {
          const f = String(m.fromAddr || '').trim().toLowerCase();
          return t.scope === 'domain' ? f.endsWith(`@${t.domain}`) : f === t.fromAddr;
        };
        const matched = msgs.filter(hit);
        const alreadyInJunk = matched.filter((m) => JUNK_NAME.test(String(m.folder || ''))).length;
        const capped = Number(data?.total || 0) > msgs.length;
        const result = { dryRun: true, accountId, scope: t.scope, target: t.target, matched: matched.length, alreadyInJunk, wouldMove: matched.length - alreadyInJunk, capped };
        if (isJsonOutput(program)) return printJson(result);
        const atLeast = capped ? 'at least ' : '';
        console.log(`Dry run: blocking ${t.target} (${t.scope}) on ${accountId} would screen ${atLeast}${matched.length} stored message(s) and move ${atLeast}${result.wouldMove} to Junk (${alreadyInJunk} already there).`);
        if (capped) console.log('The search returns at most 200 messages, so the real count can be higher.');
        console.log('Nothing changed. Run it without --dry-run to block, or with --propose to file an approval.');
        announce('mail', `block ${t.target} dry run`, { result: `${atLeast}${matched.length} match, nothing changed`, status: 'ok' });
        return;
      }

      if (options.propose) {
        const ep = resolveEndpoint('inboxq.proposals.create');
        const body = { accountId, kind: 'block', payload: blockProposalPayload(t), createdVia: 'cli' };
        const data = await client.post(ep.path, { service: ep.service, body });
        if (isJsonOutput(program)) return printJson(data);
        const proposal = data.proposal || data;
        printSuccess(`Proposed blocking ${t.target} (${t.scope}) on ${accountId}: proposal ${proposal.id}. Nothing changes until it is approved.`);
        console.log(`Approve: quox mail resolve ${proposal.id} --decision approve`);
        announce('mail', `propose block ${t.target}`, { result: `proposal ${proposal.id}`, status: 'ok' });
        return;
      }

      const go = await confirmWrite(program, options, `Block ${t.target} (${t.scope}) on ${accountId}? Its stored mail is screened and moved to Junk.`);
      if (!go) {
        console.log('Not blocked. Nothing changed.');
        announce('mail', `block ${t.target}`, { result: 'cancelled, nothing changed', status: 'warn' });
        return;
      }
      const ep = resolveEndpoint('inboxq.senders.block');
      const body = t.scope === 'domain'
        ? { ...(t.fromAddr ? { fromAddr: t.fromAddr } : {}), accountId, scope: 'domain', domain: t.domain }
        : { fromAddr: t.fromAddr, accountId, scope: 'sender' };
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      const screened = data?.screened ?? 0;
      const moved = data?.junkMoved ?? 0;
      printSuccess(`Blocked ${data?.target || t.target} (${data?.scope || t.scope}) on ${accountId}: ${screened} stored message(s) screened, ${moved} moved to ${data?.junkFolder || 'Junk'}.`);
      if (data?.junkFailed) {
        console.error(`The move to Junk failed for ${Math.max(0, (data.junkMatched ?? 0) - moved)} message(s); they are screened in Quox but still in their folder on the mail server. Retry: quox mail sync ${accountId}, then block again.`);
      }
      if (!data?.providerRule || data.providerRule === 'none') {
        console.log('Future mail from it is screened while Quox syncs this account; no rule was set on the mail server itself.');
      }
      announce('mail', `block ${t.target}`, { result: `${screened} screened, ${moved} to Junk`, status: data?.junkFailed ? 'warn' : 'ok' });
    }));

  mail
    .command('unblock')
    .description('Lift a sender or domain block on one account (future mail is no longer screened for it). Mail already in Junk stays there; use quox mail trust <address> to move a sender\'s mail back. Example: quox mail unblock @example.com --account <id> --yes')
    .argument('<target>', 'sender address or @domain')
    .requiredOption('--account <id>', 'account ID')
    .option('--scope <scope>', 'sender or domain (default: sender for an address, domain for @domain)')
    .option('--yes', 'confirm (refused without it when there is no terminal)')
    .action(announceOnFail('mail', (target) => `unblock ${target}`, async (rawTarget, options) => {
      auth.requireAuth();
      const t = parseBlockTarget(rawTarget, options.scope);
      const go = await confirmWrite(program, options, `Unblock ${t.target} (${t.scope}) on ${options.account}?`);
      if (!go) {
        console.log('Not unblocked. Nothing changed.');
        announce('mail', `unblock ${t.target}`, { result: 'cancelled, nothing changed', status: 'warn' });
        return;
      }
      const ep = resolveEndpoint('inboxq.senders.unblock');
      const data = await client.post(ep.path, { service: ep.service, body: { target: t.target, type: t.scope, accountId: options.account } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Unblocked ${t.target} (${t.scope}) on ${options.account}.`);
      announce('mail', `unblock ${t.target}`, { result: t.scope, status: 'ok' });
    }));

  mail
    .command('blocked')
    .description('List the blocked senders and domains on one account')
    .requiredOption('--account <id>', 'account ID')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.senders.blocked');
      const data = await client.get(ep.path, { service: ep.service, query: { accountId: options.account } });
      if (isJsonOutput(program)) return printJson(data);
      const rows = data?.blocked || [];
      if (!rows.length) { console.log(`Nothing is blocked on ${options.account}.`); return; }
      formatOutput({
        columns: ['target', 'type', 'blockedAt'],
        headers: ['Blocked', 'Type', 'Since'],
        rows,
      }, { format: program.opts().output });
    });

  mail
    .command('junk')
    .description('Confirm messages are junk: each sender is blocked and the messages move to the account\'s Junk folder on the mail server. Example: quox mail junk <messageId> <messageId> --account <id> --yes')
    .argument('<messageIds...>', 'message IDs (quox mail list)')
    .requiredOption('--account <id>', 'account ID')
    .option('--yes', 'confirm (refused without it when there is no terminal)')
    .action(announceOnFail('mail', (ids) => `junk ${ids.length} message(s)`, async (messageIds, options) => {
      auth.requireAuth();
      const go = await confirmWrite(program, options, `Mark ${messageIds.length} message(s) as junk on ${options.account}? Their senders are blocked and the messages move to Junk.`);
      if (!go) {
        console.log('Nothing marked as junk.');
        announce('mail', `junk ${messageIds.length} message(s)`, { result: 'cancelled, nothing changed', status: 'warn' });
        return;
      }
      const ep = resolveEndpoint('inboxq.messages.confirmJunk');
      const data = await client.post(ep.path, { service: ep.service, body: { messageIds, accountId: options.account } });
      if (isJsonOutput(program)) {
        if ((data?.failed || []).length) process.exitCode = 1;
        return printJson(data);
      }
      const failed = data?.failed || [];
      printSuccess(`Moved ${data?.moved ?? 0} message(s) to Junk and blocked ${data?.blocked ?? 0} sender(s) on ${options.account}.`);
      if (failed.length) printFailure(`${failed.length} message(s) were not moved: ${failed.join(', ')} (not found on this account, or the mail server refused the move).`);
      announce('mail', `junk ${messageIds.length} message(s)`, { result: `${data?.moved ?? 0} to Junk${failed.length ? `, ${failed.length} failed` : ''}`, status: failed.length ? 'fail' : 'ok' });
    }));

  mail
    .command('trust')
    .description('Trust a sender (not junk): lifts their block, moves their stored mail into Focus (from Screened, FYI or Auto), and moves it out of Junk back to INBOX. Example: quox mail trust tanya@example.com --account <id> --yes')
    .argument('<address>', 'sender address')
    .requiredOption('--account <id>', 'account ID')
    .option('--yes', 'confirm (refused without it when there is no terminal)')
    .action(announceOnFail('mail', (a) => `trust ${a}`, async (rawAddress, options) => {
      auth.requireAuth();
      const t = parseBlockTarget(rawAddress);
      if (t.scope !== 'sender') throw new QuoxUserError('trust takes one sender address, not a domain.', { exitCode: 2 });
      const go = await confirmWrite(program, options, `Trust ${t.fromAddr} on ${options.account}? Their mail moves out of Junk back to INBOX.`);
      if (!go) {
        console.log('Not trusted. Nothing changed.');
        announce('mail', `trust ${t.fromAddr}`, { result: 'cancelled, nothing changed', status: 'warn' });
        return;
      }
      const ep = resolveEndpoint('inboxq.senders.trust');
      const data = await client.post(ep.path, { service: ep.service, body: { fromAddr: t.fromAddr, accountId: options.account } });
      if (isJsonOutput(program)) return printJson(data);
      const back = data?.movedBack;
      printSuccess(`Trusted ${t.fromAddr} on ${options.account}: ${data?.restored ?? 0} stored message(s) restored${back !== undefined ? `, ${back} moved back to INBOX` : ''}.`);
      if (data?.movedBackFailed) console.error('Some of their mail could not be moved out of Junk on the mail server; it is restored in Quox only.');
      announce('mail', `trust ${t.fromAddr}`, { result: `${data?.restored ?? 0} restored`, status: data?.movedBackFailed ? 'warn' : 'ok' });
    }));

  // ── proposals ────────────────────────────────────────────────────────

  mail
    .command('propose')
    .description('Propose a change for approval (file, block, draft, rezone, folder_create). Block payload: {"scope":"sender"|"domain","target":"<address or domain>"}')
    .requiredOption('--account <id>', 'account ID')
    .requiredOption('--kind <kind>', `proposal kind: ${VALID_KINDS.join(', ')} (not rule: no executor yet)`)
    .requiredOption('--payload <json>', 'proposal payload as a JSON object (shape per kind below)')
    .addHelpText('after', `\nNothing changes until a human approves it: quox mail resolve <id> --decision approve\n\n${PROPOSE_PAYLOADS}\n`)
    .action(async (options) => {
      auth.requireAuth();
      if (!VALID_KINDS.includes(options.kind)) {
        const why = options.kind === 'rule' ? ' Kind "rule" has no executor on the server yet, so approving it would change nothing.' : '';
        throw new Error(`invalid --kind "${options.kind}" (expected one of ${VALID_KINDS.join(', ')}).${why}`);
      }
      const payload = parseJSON(options.payload, '--payload');
      if (options.kind === 'block') checkBlockPayload(payload);
      const body = { accountId: options.account, kind: options.kind, payload };
      const ep = resolveEndpoint('inboxq.proposals.create');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      const proposal = data.proposal || data;
      printSuccess(`Created ${options.kind} proposal ${proposal.id} for account ${options.account}`);
    });

  mail
    .command('proposals')
    .description('List proposals')
    .option('--status <status>', 'filter by status')
    .option('--account <id>', 'filter by account ID')
    .action(async (options) => {
      auth.requireAuth();
      const query = {};
      if (options.status) query.status = options.status;
      if (options.account) query.accountId = options.account;
      const ep = resolveEndpoint('inboxq.proposals.list');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJsonOutput(program)) return printJson(data);
      formatOutput({
        columns: ['id', 'kind', 'accountId', 'status', 'createdAt'],
        headers: ['ID', 'Kind', 'Account', 'Status', 'Created'],
        rows: data.proposals || [],
      }, { format: program.opts().output });
    });

  mail
    .command('resolve')
    .description('Approve or deny a proposal')
    .argument('<proposalId>', 'proposal ID')
    .requiredOption('--decision <decision>', 'approve or deny')
    .action(async (proposalId, options) => {
      auth.requireAuth();
      if (!VALID_DECISIONS.includes(options.decision)) {
        throw new Error(`invalid --decision "${options.decision}" (expected approve or deny)`);
      }
      const ep = resolveEndpoint('inboxq.proposals.resolve', { proposalId });
      const data = await client.post(ep.path, { service: ep.service, body: { decision: options.decision } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Proposal ${proposalId} ${DECISION_PAST_TENSE[options.decision] || options.decision}.`);
    });

  // AQ-9E: take back a pending proposal WITHOUT deciding it (a proof run or agent may withdraw
  // only its own; the mailbox owner, as a person, may withdraw any on their mailbox). Never
  // approves or denies; the linked Approvals card closes as withdrawn.
  mail
    .command('withdraw')
    .description('Withdraw a pending proposal you made (or one on your mailbox) without approving or denying it')
    .argument('<proposalId>', 'proposal ID')
    .option('--reason <text>', 'why it is being withdrawn (recorded and audited; up to 200 characters)')
    .action(async (proposalId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.proposals.withdraw', { proposalId });
      const body = typeof options.reason === 'string' ? { reason: options.reason } : {};
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      // The server's note may add what else was undone (a draft's held send voided, a cleanup
      // preview released); the first clause is always this sentence.
      const extra = typeof data?.note === 'string' ? data.note.replace(/^withdrawn; nothing was approved or denied/, '') : '';
      printSuccess(`Proposal ${proposalId} withdrawn; nothing was approved or denied${extra}.`);
    });

  // ── folders (quox#2215: the names `quox mail move --to` takes) ─────────

  mail
    .command('folders')
    .description('List the folders on a mailbox (its real IMAP folders, or Gmail labels), with stored message counts. The paths are what quox mail move --to takes.')
    .requiredOption('--account <id>', 'account ID')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.folders.tree');
      const data = await client.get(ep.path, { service: ep.service, query: { accountId: options.account } });
      if (isJsonOutput(program)) return printJson(data);
      formatOutput({
        columns: ['path', 'stored', 'watched'],
        headers: [data.gmail ? 'Label' : 'Folder', 'Stored', 'Synced'],
        rows: (data.folders || []).map((f) => ({ ...f, watched: f.watched ? 'yes' : 'no' })),
      }, { format: program.opts().output });
      if (data.live === false) {
        printFailure('Could not reach the mail server, so this list is what Quox already knows (synced folders, filing folders and folders holding stored mail), not a live read.');
      }
    });

  // ── moves (AQ-9E U2: reversible moves) ─────────────────────────────────

  mail
    .command('moves')
    .description('List recent undoable moves (most recent first)')
    .option('--account <id>', 'filter by account ID')
    .option('--limit <n>', 'max results', '20')
    .action(async (options) => {
      auth.requireAuth();
      const query = { limit: options.limit };
      if (options.account) query.accountId = options.account;
      const ep = resolveEndpoint('inboxq.moves.recent');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJsonOutput(program)) return printJson(data);
      formatOutput({
        columns: ['id', 'fromFolder', 'toFolder', 'kind'],
        headers: ['Move ID', 'From', 'To', 'Kind'],
        rows: data.moves || [],
      }, { format: program.opts().output });
    });

  mail
    .command('move')
    .description('Move messages to a folder on the mail server (a real IMAP move, recorded so `quox mail undo <moveId>` can reverse it). Example: quox mail move <messageId> --to Archive --account <id> --yes')
    .argument('<messageIds...>', 'message IDs (quox mail list)')
    .requiredOption('--to <folder>', 'destination folder: its name, id or IMAP path (quox mail folders)')
    .requiredOption('--account <id>', 'account ID')
    .option('--yes', 'confirm (refused without it when there is no terminal)')
    .action(announceOnFail('mail', (ids) => `move ${ids.length} message(s)`, async (messageIds, options) => {
      auth.requireAuth();
      const go = await confirmWrite(program, options, `Move ${messageIds.length} message(s) to ${options.to} on ${options.account}? Each move can be undone with quox mail undo.`);
      if (!go) {
        console.log('Nothing moved.');
        announce('mail', `move ${messageIds.length} message(s)`, { result: 'cancelled, nothing changed', status: 'warn' });
        return;
      }
      const ep = resolveEndpoint('inboxq.messages.moveToFolder');
      const data = await client.post(ep.path, { service: ep.service, body: { messageIds, folder: options.to, accountId: options.account } });
      const failed = data?.failed || [];
      if (isJsonOutput(program)) {
        if (failed.length) process.exitCode = 1;
        return printJson(data);
      }
      const moves = data?.moves || [];
      printSuccess(`Moved ${(data?.moved || []).length} message(s) to ${options.to} on ${options.account}.${failed.length ? ` Not moved: ${failed.join(', ')}.` : ''}`);
      for (const m of moves) console.log(`  ${m.id}  ${m.messageId}  ${m.fromFolder} -> ${m.toFolder}   (undo: quox mail undo ${m.id})`);
      if (failed.length) {
        process.exitCode = 1;
        printFailure(`${failed.length} message(s) were not moved: ${failed.join(', ')} (not found on this account, or the mail server refused the move).`);
      }
      announce('mail', `move ${messageIds.length} message(s)`, { result: `${(data?.moved || []).length} to ${options.to}${failed.length ? `, ${failed.length} failed` : ''}`, status: failed.length ? 'fail' : 'ok' });
    }));

  mail
    .command('undo')
    .description('Undo a recorded move: reverse the IMAP move back to its source folder')
    .argument('<moveId>', 'move ID (from `quox mail moves`)')
    .action(async (moveId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.moves.undo');
      const data = await client.post(ep.path, { service: ep.service, body: { moveId } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Move ${moveId} undone; message restored to ${data.restoredTo || 'its source folder'}.`);
    });

  // ── cleanup (AQ-9E-13a: move-rule bulk cleanup) ───────────────────────────

  const cleanup = mail
    .command('cleanup')
    .description('Bulk clean-up by rule (from / zone / older-than). 13a ships the read-only preview only.');

  cleanup
    .command('preview')
    .description('Preview a move-rule bulk cleanup: show how many messages match and where they would go. READ-ONLY, moves nothing. At least one of --from/--zone/--older-than is required.')
    .option('--from <addr|@domain>', 'match a sender address or display-name substring, or @domain for an exact domain')
    .option('--zone <zone>', `match a triage zone: ${VALID_ZONES.join(', ')}`)
    .option('--older-than <days>', 'match messages older than N days')
    .requiredOption('--to <archive|FolderName>', 'destination: the archive role, or a literal folder name')
    .option('--account <id>', 'account ID (defaults to the sole connected account)')
    .option('--limit <n>', 'sample size to display', '10')
    .action(async (options) => {
      auth.requireAuth();
      if (options.zone && !VALID_ZONES.includes(options.zone)) {
        throw new Error(`invalid --zone "${options.zone}" (expected one of ${VALID_ZONES.join(', ')})`);
      }
      const olderThanDays = options.olderThan != null ? Number(options.olderThan) : null;
      if (options.olderThan != null && (!Number.isFinite(olderThanDays) || olderThanDays <= 0)) {
        throw new Error(`invalid --older-than "${options.olderThan}" (expected a positive number of days)`);
      }
      // Refuse a no-criteria preview locally too, before the endpoint — a cleanup
      // must never be allowed to match the whole mailbox.
      if (!options.from && !options.zone && olderThanDays == null) {
        throw new Error('at least one match criterion is required: --from, --zone or --older-than');
      }
      const body = { to: options.to };
      if (options.account) body.accountId = options.account;
      if (options.from) body.from = options.from;
      if (options.zone) body.zone = options.zone;
      if (olderThanDays != null) body.olderThanDays = olderThanDays;
      if (options.limit != null) body.limit = Number(options.limit);
      const ep = resolveEndpoint('inboxq.cleanup.preview');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      console.log(`${data.count} message(s) match. They would move to: ${data.dest}`);
      console.log(`Preview id: ${data.previewId} (nothing has moved; this is a preview only)`);
      if (data.senders && data.senders.total) {
        const more = data.senders.total - data.senders.addresses.length;
        console.log(`Sender addresses matched (${data.senders.total}): ${data.senders.addresses.join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
      }
      formatOutput({
        columns: ['from', 'subject', 'date', 'folder'],
        headers: ['From', 'Subject', 'Date', 'Folder'],
        // The sample's date is epoch ms; print it readable (overnight CLI drive 2026-11-21: raw 1794821073225 shipped).
        rows: (data.sample || []).map((m) => {
          const t = Number(m.date);
          return { ...m, date: Number.isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : (m.date || '') };
        }),
      }, { format: program.opts().output });
    });

  cleanup
    .command('apply')
    .description('Apply a previewed cleanup: files an InboxQ cleanup proposal (exact count, rule and destination) and MOVES NOTHING until a human admin approves it with `quox mail resolve`. On approval the frozen set is re-validated and moved, recorded under a run id you can undo. A large move (over 100) or a move to Trash/Junk needs a step-up PIN at approval.')
    .argument('<previewId>', 'the preview id from `mail cleanup preview`')
    .action(async (previewId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.cleanup.apply', { previewId });
      const data = await client.post(ep.path, { service: ep.service });
      if (isJsonOutput(program)) return printJson(data);
      if (data.applied) {
        console.log(`This cleanup was already applied (run ${data.runId}). Nothing moved.`);
        return;
      }
      console.log(`Filed InboxQ cleanup proposal ${data.proposalId}: ${data.count} message(s) would move to ${data.dest}.`);
      console.log('Nothing has moved yet.');
      console.log(`Approve: ${data.approveWith || `quox mail resolve ${data.proposalId} --decision approve`}`);
    });

  cleanup
    .command('undo')
    .description('Undo a whole cleanup run within 7 days: move every message the run filed back to its source folder.')
    .argument('<runId>', 'the run id reported when the cleanup was applied')
    .action(async (runId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('inboxq.cleanup.undo', { runId });
      const data = await client.post(ep.path, { service: ep.service });
      if (isJsonOutput(program)) return printJson(data);
      console.log(`Undo run ${runId}: ${data.moved} moved back, ${data.failed} failed, ${data.skipped} skipped.`);
    });
}
