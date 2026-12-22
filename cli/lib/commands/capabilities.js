/**
 * quox capabilities [name]
 *
 * What this Quox can do for your org right now (QUOXON E1): ready, needs setup,
 * not available, planned, each with the server's honest reason and setup hint.
 * Backend: collector GET /api/v1/capabilities (org from your token; 30 s cache).
 * Same renderer as the terminal's /capabilities, so the two never disagree.
 *
 * quox capabilities find <words> (alias quox capability find), CLI-QUOXON-13: where a job lives in Quox. One card per
 * matching domain: its owning stream and agent, CLI leaves with their chat class (read, write, never), chat tools,
 * slash commands and plugins, from the vendored matrix snapshot (lib/quoxon/capabilitySnapshot.json, ranked by
 * lib/quoxon/capabilityIndex.cjs, the tokeniser chat's command lookup uses). Offline and read-only: readiness and
 * proof state print as unknown here. No match names the nearest domains; it never says Quox cannot do it.
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { capabilityLines, findCapability, offerFor, needsSetupNames } from '../quoxon/capabilities.js';
import { createRequire } from 'node:module';
import capabilityIndex from '../quoxon/capabilityIndex.cjs';

// The packaged snapshot loads through require (like slash/cliLeaves.json), never a runtime file read of any path, so
// `capabilities find` is not a filesystem leaf (cli/scripts/export-fs-leaves.mjs).
let _snapshot = null;
function loadSnapshot() {
  if (!_snapshot) _snapshot = createRequire(import.meta.url)('../quoxon/capabilitySnapshot.json');
  return _snapshot;
}

/** -> the text lines of one find() result. */
export function capabilityFindLines(r) {
  const out = [r.message];
  for (const h of r.hits) {
    out.push('', `${h.domain}: ${h.title}`);
    out.push(`  stream ${h.stream || 'not recorded'} · agent ${h.owner_agent || 'not recorded'}${h.plugin.length ? ` · plugin ${h.plugin.map((p) => (p.licence ? `${p.id} (${p.licence})` : p.id)).join(', ')}` : ''}`);
    if (h.cli.length) {
      out.push(`  CLI (${h.cli.length} of ${h.cli_total}, chat class in brackets):`);
      for (const c of h.cli) out.push(`    ${c.path} [${c.class}]`);
    }
    if (h.tools.length) out.push(`  chat tools (${h.tools.length} of ${h.tools_total}): ${h.tools.join(', ')}`);
    if (h.slash.length) out.push(`  slash: ${h.slash.join(' ')}`);
    out.push(`  readiness ${h.readiness} · proven ${h.proven} (\`quox capabilities\` shows live readiness)`);
    out.push(`  why: ${h.why.join('; ')}`);
  }
  if (r.stale.length) out.push('');
  for (const s of r.stale) out.push(`note: ${s.source} was collected ${s.collected_at.slice(0, 10)} (${s.days} days ago), so this part may be out of date`);
  return out;
}

export function registerCapabilitiesCommands(program, ctx) {
  const { client, auth } = ctx;
  const capabilities = program
    .command('capabilities [name]')
    .alias('capability')
    .description('What this Quox can do for your org: ready, needs setup, not available, planned')
    .addHelpText('after', '\nAdd --json for the full list (id, name, availability, reason, setup, permissions_ok).')
    .action(async (name) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.capabilities');
      const data = await client.get(ep.path, { service: ep.service });
      if (program.opts().output === 'json') { console.log(JSON.stringify({ needs_setup: needsSetupNames(data?.capabilities), ...data }, null, 2)); return; }
      const res = { ok: Array.isArray(data?.capabilities), capabilities: data?.capabilities, error: 'unexpected response' };
      if (name) {
        const c = findCapability(name, res);
        if (!c) { console.log(`Nothing called "${name}". quox capabilities lists them.`); process.exitCode = 1; return; }
        console.log(`${c.name}: ${c.intent}`);
        console.log(`Proof: ${c.evidence || 'not stated'}`);
        console.log(offerFor(c.id, res) || `✔ ${c.name} is ready here.`);
        return;
      }
      for (const [t] of capabilityLines(res)) console.log(t);
    });

  capabilities
    .command('find <words...>')
    .description('Where a job lives in Quox: the domain, its stream and agent, CLI leaves with their chat class, chat tools and slash commands')
    .addHelpText('after', '\nExample: quox capabilities find email\nAdd --json for the full result (hits, nearest, stale sources). Reads the bundled matrix snapshot; no sign-in needed.')
    .action((words) => {
      const r = capabilityIndex.find(loadSnapshot(), words);
      if (program.opts().output === 'json') { console.log(JSON.stringify(r, null, 2)); return; }
      for (const line of capabilityFindLines(r)) console.log(line);
      if (!r.hits.length) process.exitCode = 1;
    });
}
