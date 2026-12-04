/** `quox approvals walkthrough` and `quox inbox walkthrough`: the waiting questions, one card at a time. */
import { createInterface } from 'node:readline';
import { resolveEndpoint } from '../api/endpoints.js';
import { resolveOrgId } from './helpers.js';
import { runWalkthrough } from '../core/walkthrough.js';
import { otherOrgsWaiting, crossOrgLines, clientForTarget } from '../core/crossOrgApprovals.js';

export function attachWalkthrough(parent, { client: baseClient, auth, clientForOrg }, program) {
  parent
    .command('walkthrough')
    .description('Walk through the questions waiting for you one at a time: what it does, why, my advice, then your choice')
    .action(async () => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const sessionOrg = auth.getOrgId();
      const client = await clientForTarget({ client: baseClient, clientForOrg, sessionOrgId: sessionOrg, orgId });
      const lp = resolveEndpoint('inbox.list', { orgId });
      const data = await client.get(lp.path, { service: lp.service, query: { status: 'open', limit: 200 } });
      const items = (data && (data.items || data)) || [];
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const lines = []; let waiting = null; let closed = false;
      rl.on('line', (l) => { if (waiting) { const w = waiting; waiting = null; w(l); } else lines.push(l); });
      rl.on('close', () => { closed = true; if (waiting) { const w = waiting; waiting = null; w(null); } });
      const readLine = (prompt) => new Promise((res) => { if (lines.length) return res(lines.shift()); if (closed) return res(null); process.stdout.write(prompt); waiting = res; });
      try {
        await runWalkthrough(Array.isArray(items) ? items : [], {
          readLine, write: (l) => console.log(l),
          answer: async (it, key, note) => {
            const ep = resolveEndpoint('inbox.respond', { orgId, itemId: it.id });
            const comment = note ? { comment: String(note).slice(0, 4000) } : {};
            if (it.__approval) { // a policy-held approval: the same respond path as `quox approvals approve|deny`
              // No PIN prompt here (the walk owns stdin): a server step-up refusal leaves it open, `quox approvals approve <id>` takes the PIN.
              await client.post(ep.path, { service: ep.service, body: { action: key === 'y' ? 'approve' : 'reject', ...comment } });
              return;
            }
            await client.post(ep.path, { service: ep.service, body: { action: 'answer', option: key, ...comment } });
          },
        });
      } finally { rl.close(); }
      // Approvals waiting in the user's OTHER orgs: a count and the command, never the cards.
      const more = crossOrgLines(await otherOrgsWaiting({ client: baseClient, currentOrgId: orgId }), 'walkthrough');
      for (const l of more) console.log(l);
    });
}
