/**
 * Invitation commands (GRIPE-712): list and accept the caller's own pending
 * invitations without needing the emailed token.
 *
 * GAP-CLOSE: `sent`, `resend` and `revoke` manage the invites the ACTIVE org sent
 * (org admins). The invite token never prints; resend rotates it server-side.
 */
import { formatOutput, printSuccess } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { resolveOrgId } from './helpers.js';

function wantsJson(program) {
  const o = program.opts();
  return Boolean(o.json || o.output === 'json');
}

/** Only these invite fields ever print (the token never does). */
function sentInviteView(i) {
  return {
    id: i.id,
    email: i.email || '',
    role: i.role || '',
    status: i.status || '',
    invite_type: i.invite_type || 'regular',
    invited_by: i.invited_by_name || i.invited_by || '',
    created_at: i.created_at || '',
    expires_at: i.expires_at || '',
  };
}

export function registerInvitesCommands(program, ctx) {
  const { client, auth } = ctx;

  const invites = program.command('invites').description('Your pending organization invitations, and the invitations your org sent');

  invites
    .command('list')
    .description('List pending invitations addressed to your verified email')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('invites.mine.list');
      const data = await client.get(ep.path, { service: ep.service });
      const rows = (data.invites || []).map(i => ({
        id: i.id,
        organization: i.organization?.name || i.organization?.slug || '',
        role: i.role,
        invited_by: i.invited_by || '',
        expires_at: i.expires_at || '',
      }));
      formatOutput({
        columns: ['id', 'organization', 'role', 'invited_by', 'expires_at'],
        headers: ['ID', 'Organization', 'Role', 'Invited by', 'Expires'],
        rows,
      }, { format: program.opts().output });
    });

  invites
    .command('accept')
    .description('Accept a pending invitation by id (no emailed token needed)')
    .argument('<id>', 'invitation id from `quox invites list`')
    .action(async (id) => {
      auth.requireAuth();
      const ep = resolveEndpoint('invites.mine.accept', { inviteId: id });
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      const org = data.organization;
      printSuccess(`${data.message || 'Invite accepted'}${org?.name ? `: ${org.name}` : ''}. Run \`quox org switch ${org?.id || '<orgId>'}\` to use it.`);
    });

  invites
    .command('sent')
    .description('List invitations the active org sent (org admins)')
    .option('--status <status>', 'pending, accepted, expired, revoked or superseded')
    .action(async (options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('invites.sent.list', { orgId });
      const query = {};
      if (options.status) query.status = options.status;
      const data = await client.get(ep.path, { service: ep.service, query });
      formatOutput({
        columns: ['id', 'email', 'role', 'status', 'invited_by', 'expires_at'],
        headers: ['ID', 'Email', 'Role', 'Status', 'Invited by', 'Expires'],
        rows: (data.invites || []).map(sentInviteView),
      }, { format: wantsJson(program) ? 'json' : program.opts().output });
    });

  for (const a of [
    { verb: 'resend', endpoint: 'invites.sent.resend', description: 'Re-send a pending invitation from the active org (a new link; the old one stops working)', done: (v) => `Re-sent the invitation to ${v.email || v.id}; the new link expires ${v.expires_at || 'in 7 days'}. The old link no longer works.` },
    { verb: 'revoke', endpoint: 'invites.sent.revoke', description: 'Revoke a pending invitation from the active org so it can no longer be accepted', done: (v) => `Revoked the invitation to ${v.email || v.id}. It can no longer be accepted.` },
  ]) {
    invites
      .command(a.verb)
      .description(a.description)
      .argument('<inviteId>', 'invitation id (from quox invites sent)')
      .action(async (inviteId) => {
        auth.requireAuth();
        const orgId = resolveOrgId(auth, program);
        const ep = resolveEndpoint(a.endpoint, { orgId, inviteId });
        const data = await client.post(ep.path, { service: ep.service, body: {} });
        const view = sentInviteView({ id: inviteId, ...(data.invite || {}) });
        if (wantsJson(program)) {
          console.log(JSON.stringify({ ok: true, action: a.verb, invite: view }, null, 2));
          return;
        }
        printSuccess(a.done(view));
      });
  }
}
