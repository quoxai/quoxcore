/**
 * `quox fleet recipe ...` (BASTION-JANUS P3): the org's governed fleet recipe library.
 *
 * A recipe is a saved list of exact shell lines plus a risk tier, stored server-side per org.
 * `run` never runs anything itself: the collector renders the recipe and hands it to the same
 * ssh_exec gate as `quox fleet exec`, so a change raises one approval card (up to 25 hosts) and
 * an allowlisted read runs without one. Output of a held run: `quox approvals result <id>`.
 */
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { formatOutput, formatDetail, printInfo } from '../core/output.js';
import { printEvent, line as glyphLine } from '../core/quoxglyph.js';
import { resolveEndpoint } from '../api/endpoints.js';

/** Parse a recipe file (YAML or JSON) into a plain object. */
export function parseRecipeFile(text, filename = '') {
  let doc;
  if (/\.json$/i.test(filename)) doc = JSON.parse(text);
  else doc = yaml.load(text, { schema: yaml.JSON_SCHEMA });
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`${filename || 'recipe file'} must hold one recipe object (name, risk, commands, ...)`);
  }
  return doc;
}

/** `--param k=v` (repeatable) into { k: v }. */
export function parseParamFlags(list = []) {
  const out = {};
  for (const p of list) {
    const i = String(p).indexOf('=');
    if (i < 1) throw new Error(`--param ${JSON.stringify(p)} must be k=v`);
    const k = p.slice(0, i);
    if (Object.prototype.hasOwnProperty.call(out, k)) throw new Error(`--param ${k} given twice`);
    out[k] = p.slice(i + 1);
  }
  return out;
}

/** `--host a,b --host c` into ['a', 'b', 'c']. */
export function parseHostList(list = []) {
  const hosts = [].concat(list || []).flatMap((h) => String(h).split(',')).map((h) => h.trim()).filter(Boolean);
  if (!hosts.length) throw new Error('Give at least one --host <h>[,h...] (up to 25)');
  return hosts;
}

const collect = (v, prev) => (prev || []).concat([v]);

/** Org for automation callers, same precedence as `fleet exec`: --org > QUOX_ORG_ID > the profile's org. */
function orgFor(auth, program) {
  const orgId = auth.getOrgId(program.opts().org || process.env.QUOX_ORG_ID);
  if (!orgId && process.env.QUOX_SERVICE_KEY) {
    throw new Error('QUOX_SERVICE_KEY is set but no org could be resolved. Set QUOX_ORG_ID=<org> or pass --org <id>.');
  }
  return orgId || null;
}

export function registerFleetRecipeCommands(fleet, { client, auth, program }) {
  const isJson = () => (program.opts().output === 'json');
  const recipe = fleet
    .command('recipe')
    .description('Governed fleet recipe library: saved command sets, run through the ssh_exec approval gate');

  recipe
    .command('list')
    .description('List the built-in and org fleet recipes')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.recipes.list');
      const org = orgFor(auth, program);
      const data = await client.get(ep.path, { service: ep.service, ...(org ? { query: { org_id: org } } : {}) });
      if (isJson()) { console.log(JSON.stringify(data, null, 2)); return; }
      formatOutput({
        columns: ['name', 'risk', 'source', 'detached', 'commands', 'title'],
        headers: ['Name', 'Risk', 'Source', 'Detached', 'Lines', 'Title'],
        rows: (data.recipes || []).map((r) => ({
          name: r.name, risk: r.risk, source: r.builtin ? 'built-in' : 'org',
          detached: r.detached ? 'yes' : 'no', commands: r.command_count, title: r.title,
        })),
      }, { format: program.opts().output, emptyMessage: 'No fleet recipes.' });
    });

  recipe
    .command('show <name>')
    .description('Show one fleet recipe, every command line included')
    .action(async (name) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.recipes.get', { name });
      const org = orgFor(auth, program);
      const data = await client.get(ep.path, { service: ep.service, ...(org ? { query: { org_id: org } } : {}) });
      if (isJson()) { console.log(JSON.stringify(data, null, 2)); return; }
      const r = data.recipe || {};
      formatDetail({
        name: r.name, title: r.title, risk: r.risk, source: r.builtin ? 'built-in (read-only)' : 'org',
        detached: r.detached ? 'yes (systemd-run unit, log in the journal)' : 'no',
        params: (r.params || []).map((p) => `${p.name} (${p.kind})`).join(', ') || 'none',
        description: r.description || '',
      }, { format: program.opts().output });
      console.log('\nCommands:');
      for (const c of r.commands || []) console.log(`  ${c}`);
    });

  recipe
    .command('add')
    .description('Add an org fleet recipe from a YAML or JSON file (human org admin or operator)')
    .requiredOption('--file <path>', 'recipe file: name, title, description, risk (read|change|destructive), commands[], detached, params[]')
    .action(async (options) => {
      auth.requireAuth();
      const body = parseRecipeFile(readFileSync(options.file, 'utf8'), options.file);
      const ep = resolveEndpoint('v1.fleet.recipes.create');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJson()) { console.log(JSON.stringify(data, null, 2)); return; }
      const r = data.recipe || body;
      printEvent(glyphLine('bastion', 'recipe added', { result: `${r.name} (${r.risk})`, status: 'ok' }));
    });

  recipe
    .command('remove <name>')
    .description('Remove an org fleet recipe (human org admin or operator; built-ins cannot be removed)')
    .action(async (name) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.recipes.delete', { name });
      const data = await client.delete(ep.path, { service: ep.service });
      if (isJson()) { console.log(JSON.stringify(data, null, 2)); return; }
      printEvent(glyphLine('bastion', 'recipe removed', { result: data.removed || name, status: 'ok' }));
    });

  recipe
    .command('run <name>')
    .description('Run a fleet recipe on 1-25 hosts through the governed ssh_exec gate (a change waits on one approval card)')
    .requiredOption('--host <h[,h...]>', 'target host(s); repeat or comma-separate, up to 25', collect)
    .option('--param <k=v>', 'recipe parameter (repeatable)', collect)
    .option('--reason <text>', 'why you are running this; shown on the approval card')
    .option('--session-label <name>', 'name this session on approval cards (default: $QUOX_SESSION)')
    .action(async (name, options) => {
      auth.requireAuth();
      const body = { recipe: name, hosts: parseHostList(options.host), params: parseParamFlags(options.param || []) };
      if (options.reason) body.reason = String(options.reason);
      if (options.sessionLabel) body.session_label = String(options.sessionLabel);
      const org = orgFor(auth, program);
      if (org) body.org_id = org;
      const ep = resolveEndpoint('v1.fleet.recipes.run');
      const data = await client.post(ep.path, { service: ep.service, body, timeout: 180000 });
      const run = (data && data.recipe_run) || {};
      const heldId = data && data.pending && (data.approvalId || (data._approval && data._approval.id));
      const failed = data && data.success === false && !data.pending;
      if (isJson()) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        printEvent(glyphLine('bastion', `recipe ${name}`, {
          result: heldId ? `held ${heldId}` : (failed ? (data.error || 'failed') : `${run.mode || 'ran'} on ${body.hosts.length} host(s)`),
          status: heldId ? 'busy' : (failed ? 'fail' : 'ok'),
        }));
        if (Array.isArray(data.steps)) {
          for (const s of data.steps) {
            console.log(`$ ${s.command}`);
            const r = s.result !== undefined ? s.result : s;
            console.log(typeof r === 'string' ? r : JSON.stringify(r, null, 2));
          }
        } else if (data.result !== undefined) {
          console.log(typeof data.result === 'string' ? data.result : JSON.stringify(data.result, null, 2));
        } else if (failed) {
          console.error(data.error || JSON.stringify(data));
        }
        if (heldId) printInfo(`waiting on approval ${heldId}; after approval run: quox approvals result ${heldId}`);
        if (run.detached && run.detached.follow_up) {
          printInfo(`detached as unit ${run.detached.unit}; read its log (allowlisted, no card): `
            + `quox fleet exec --tool ssh_exec --host <h> --input '${JSON.stringify({ command: run.detached.follow_up })}'`);
        }
      }
      if (failed) process.exitCode = 1;
    });

  return recipe;
}
