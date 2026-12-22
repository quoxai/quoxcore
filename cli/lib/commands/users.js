/**
 * GAP-CLOSE: `quox users` — an org admin manages the people in the ACTIVE org
 * (or --org). Org-scoped: disable suspends the membership in this org, it does
 * not disable the account everywhere.
 *
 *   quox users list                      members of the org, suspended ones included, with status
 *   quox users disable <userId>          suspend the membership (they lose this org at once)
 *   quox users enable <userId>           unsuspend it
 *   quox users reset-password <userId>   email them the normal password-reset link
 *
 * disable / enable / reset-password ask first; --yes (or the global -y) skips the
 * question, and with no terminal they send nothing without it.
 */
import { formatOutput, printSuccess, printInfo } from '../core/output.js';
import { confirmInteractive } from '../core/confirm.js';
import { resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';

function wantsJson(program) {
  const o = program.opts();
  return Boolean(o.json || o.output === 'json');
}

export function registerUsersCommands(program, ctx) {
  const { client, auth } = ctx;

  const users = program
    .command('users')
    .description('Manage the people in your organization (org admins): list, disable, enable, reset-password');

  users
    .command('list')
    .description('List members of the active org with their status (suspended members included)')
    .action(async () => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('members.list', { orgId });
      const data = await client.get(ep.path, { service: ep.service, query: { include: 'suspended' } });
      const rows = (data.members || []).map(m => ({
        id: m.id,
        email: m.email || '',
        display_name: m.display_name || '',
        role: m.role,
        status: m.status,
        joined_at: m.joined_at || '',
      }));
      formatOutput({
        columns: ['id', 'email', 'display_name', 'role', 'status', 'joined_at'],
        headers: ['User ID', 'Email', 'Name', 'Role', 'Status', 'Joined'],
        rows,
      }, { format: wantsJson(program) ? 'json' : program.opts().output });
    });

  const actions = [
    {
      verb: 'disable',
      endpoint: 'members.suspend',
      description: 'Suspend a member in the active org: they lose access to it at once (enable reverses it)',
      question: (userId, orgId) => `Suspend ${userId} in org ${orgId}? They lose access to this org until enabled again.`,
      done: (userId) => `Suspended ${userId} in this org. Run \`quox users enable ${userId}\` to restore access.`,
    },
    {
      verb: 'enable',
      endpoint: 'members.unsuspend',
      description: 'Unsuspend a member in the active org',
      question: (userId, orgId) => `Restore ${userId}'s access to org ${orgId}?`,
      done: (userId) => `Restored ${userId}'s access to this org.`,
    },
    {
      verb: 'reset-password',
      endpoint: 'members.password-reset',
      description: 'Email a member the normal password-reset link (no password is set or shown here)',
      question: (userId) => `Email ${userId} a password-reset link?`,
      done: (userId) => `Sent ${userId} a password-reset email. The link goes only to their inbox.`,
    },
  ];

  for (const a of actions) {
    users
      .command(a.verb)
      .description(a.description)
      .argument('<userId>', 'user ID (from quox users list)')
      .option('--yes', 'do it without asking (needed with no terminal)')
      .action(async (userId, options) => {
        auth.requireAuth();
        const orgId = resolveOrgId(auth, program);
        if (!options.yes && program.opts().yes !== true) {
          const ok = await confirmInteractive(a.question(userId, orgId), { flag: '--yes', purpose: `${a.verb} ${userId}` });
          if (!ok) { printInfo('Cancelled.'); return; }
        }
        const ep = resolveEndpoint(a.endpoint, { orgId, userId });
        const data = await client.post(ep.path, { service: ep.service, body: {} });
        if (wantsJson(program)) {
          const status = data?.member?.status;
          console.log(JSON.stringify({ ok: true, action: a.verb, user_id: userId, org_id: orgId, ...(status ? { status } : {}) }, null, 2));
          return;
        }
        printSuccess(a.done(userId));
      });
  }
}
