/**
 * `quox lens`: QuoxLens, apply a declared-stance Lens to a target text.
 * Collector routes under /api/v1/lens (services/collector/routes/quoxlens.js), behind
 * requireServiceOrUserAuth + requirePluginEntitlement('quoxlens').
 *
 *   quox lens list                                   every Lens, its stance, measured lift, unproven flag
 *   quox lens show <id>                              one Lens in full (blind spots, finding classes, body); not a house
 *                                                    lens: the org library lens of that name or id
 *   quox lens apply <lensId> --file <path|->         apply one Lens to text from a file or stdin (-)
 *                       [--target-label <s>]         a human label for the target (artifact title)
 *   quox lens panel --file <path|->                  the Critic panel: several Lenses, repeated runs, run consensus
 *                       [--lenses a,b] [--runs N] [--min-agreement K] [--depth quick|standard|thorough]
 *                       [--target-label <s>] [--allow-unproven]
 *
 * Org lens sweeps (QINTEL, ROADY 2026-11-27), POST/GET /api/v1/lens/sweeps: findings written for YOUR org, durably,
 * so they can be listed, read and accepted as a risk. Cost-capped server-side per run and per org per UTC day.
 *   quox lens sweep run --sweep <name> --lens <id> [--lens <id> ...]
 *                       --file <path> [--file ...] | --url <u> [--url ...]   (a URL must be on your org's fetch allowlist)
 *                       [--depth quick|standard|thorough] [--allow-unproven]
 *   quox lens sweep list                             your org's sweeps, lifecycle counts, today's model calls vs the cap
 *   quox lens findings <sweep>                       every finding of one sweep, per target and lens, with its state
 *
 * The org's OWN lens library (QINTEL phase 1), at /api/v1/lens-library (services/collector/lib/lensLibrary/routes.js):
 *   quox lens add "<name>" "<question>"              a lens is a name plus ONE question (what to look for)
 *                       [--notes <s>] [--produces ideas|findings|digest|opportunities]   (default ideas)
 *   quox lens library                                the org's lenses: name, produces, version, question on one line
 *   quox lens edit <name> [--name ..] [--question ..] [--notes ..] [--produces ..]   every edit is a new version
 *   quox lens remove <name>                          soft remove: hidden from the library, every version kept;
 *                                                    a person only, the lens's creator or an org owner or admin
 *
 * All honour --json / -o json. An error body is not data: a non-2xx (400 unknown lens,
 * 402 LICENSE_REQUIRED, 404, 409, 422) is reported with its status and exits 1.
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { resolveEndpoint } from '../api/endpoints.js';
import { inertChars } from '../quoxon/hiddenChars.js';

const isJson = (program) => program.opts().output === 'json';
const printJson = (d) => console.log(JSON.stringify(d, null, 2));

async function readTarget(file, ctx) {
  if (file === '-') {
    const input = ctx.stdin || process.stdin;
    let buf = '';
    for await (const chunk of input) buf += chunk;
    return buf;
  }
  return readFileSync(file, 'utf-8');
}

// Stable per text, so finding fingerprints (lens + artifact.id + class + location) stay
// stable when the same target is re-checked.
export function artifactIdFor(text) {
  return `cli-${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

function describeError(err) {
  const body = err.body || {};
  const parts = [`HTTP ${err.status || err.statusCode}`];
  if (body.error && !String(err.message || '').includes(body.error)) parts.push(body.error);
  if (err.message) parts.push(err.message);
  const detail = body.detail || err.details;
  if (detail && typeof detail === 'string' && !String(err.message || '').includes(detail)) parts.push(`(${detail})`);
  if (body.plugin) parts.push(`[plugin: ${body.plugin}]`);
  return parts.join(' ');
}

const LIBRARY_PRODUCES = ['ideas', 'findings', 'digest', 'opportunities'];
const safe = (v) => inertChars(v == null ? '' : String(v));
const oneLine = (v, max = 100) => {
  const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return safe(t.length > max ? `${t.slice(0, max - 3)}...` : t);
};
function printLibraryLens(l, verb) {
  console.log(`${verb} lens "${safe(l.name)}" v${l.version} (${safe(l.id)}), produces ${safe(l.produces)}`);
  console.log(`question: ${safe(l.question)}`);
  if (l.notes) console.log(`notes:    ${safe(l.notes)}`);
}

const PANEL_DEPTHS = ['quick', 'standard', 'thorough'];
// One lens call can take up to 5 minutes server-side and a panel runs lenses x runs calls in sequence.
const PANEL_CALL_WAIT_MS = 5.5 * 60 * 1000;
const PANEL_WAIT_CAP_MS = 30 * 60 * 1000;

function parseWholeNumber(value, flag, min, max) {
  if (value === undefined) return { value: undefined };
  const n = Number(value);
  if (!/^\d+$/.test(String(value).trim()) || !Number.isInteger(n) || n < min || n > max) {
    return { error: `${flag} must be a whole number from ${min} to ${max}, got "${value}"` };
  }
  return { value: n };
}

function formatUsage(verdict) {
  const u = verdict && verdict.usage;
  if (!u) return `not available (${(verdict && verdict.usage_reason) || 'no reason given'})`;
  const parts = [`input ${u.input_tokens}`, `output ${u.output_tokens}`];
  if (u.cache_creation_input_tokens) parts.push(`cache write ${u.cache_creation_input_tokens}`);
  if (u.cache_read_input_tokens) parts.push(`cache read ${u.cache_read_input_tokens}`);
  const calls = `${u.calls} model call${u.calls === 1 ? '' : 's'}`;
  const price = typeof u.list_price_usd === 'number' ? `, list price $${u.list_price_usd.toFixed(4)}` : '';
  return `${parts.join(', ')} tokens over ${calls}${price}`;
}

export function registerLensCommands(program, ctx) {
  const { client, auth } = ctx;

  // An error body is not data: a non-2xx is reported with its status and exits 1 (returns null).
  async function guarded(request) {
    if (auth && typeof auth.requireAuth === 'function') auth.requireAuth();
    try {
      return await request();
    } catch (err) {
      if (err && (err.status || err.statusCode)) {
        console.error(`QuoxLens request failed: ${describeError(err)}`);
        process.exitCode = 1;
        return null;
      }
      throw err;
    }
  }

  const lens = program
    .command('lens')
    .description('QuoxLens: apply a declared-stance Lens to a target and get evidence-quoted findings');

  lens
    .command('list')
    .description('List every Lens with its stance, measured lift and unproven flag')
    .action(async () => {
      const ep = resolveEndpoint('lens.list');
      const data = await guarded(() => client.get(ep.path, { service: ep.service }));
      if (data === null) return;
      const lenses = Array.isArray(data.lenses) ? data.lenses : [];
      if (isJson(program)) { printJson(lenses); return; }
      if (!lenses.length) { console.log('No lenses installed.'); return; }
      for (const l of lenses) {
        if (l.error) { console.log(`${l.id}  [${l.category || '-'}]  ERROR: ${l.error}`); continue; }
        const proof = l.unproven ? 'unproven' : 'measured';
        const ver = l.version ? ` v${l.version}` : '';
        console.log(`${l.id}${ver}  [${l.category || '-'}]  ${proof}  ${l.name || ''}`);
        if (l.description) console.log(`    ${l.description}`);
      }
      console.log(`\n${lenses.length} lens${lenses.length === 1 ? '' : 'es'}`);
    });

  lens
    .command('show <id>')
    .description('Show one Lens in full: blind spots, finding classes, prohibited, eval results, body')
    .action(async (id) => {
      if (auth && typeof auth.requireAuth === 'function') auth.requireAuth();
      const ep = resolveEndpoint('lens.get', { id });
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        const status = err && (err.status || err.statusCode);
        if (status !== 404 && status !== 402) {
          if (status) { console.error(`QuoxLens request failed: ${describeError(err)}`); process.exitCode = 1; return; }
          throw err;
        }
        // QINTEL 2026-11-21: not a house lens, so it may be one of the org's own (quox lens add); a house lens id
        // always wins and never reaches here. Neither found = the 404 error, as before.
        // QINTEL 2026-12-21: without the QuoxLens plugin the house lookup answers 402, and the org library needs no
        // QuoxLens licence, so a 402 falls back too. If the library has no such lens, the 402 is what is reported.
        const lep = resolveEndpoint('lens.library.get', { idOrName: id });
        let lib;
        try {
          lib = await client.get(lep.path, { service: lep.service });
        } catch (libErr) {
          const libStatus = libErr && (libErr.status || libErr.statusCode);
          if (!libStatus) throw libErr;
          const shown = status === 402 && libStatus === 404 ? err : libErr;
          console.error(`QuoxLens request failed: ${describeError(shown)}`);
          process.exitCode = 1;
          return;
        }
        const l = lib.lens || {};
        if (isJson(program)) { printJson(l); return; }
        console.log(`${safe(l.name)} (${safe(l.id)})  library lens`);
        console.log(`version:   v${l.version}`);
        console.log(`produces:  ${safe(l.produces)}`);
        console.log(`question:  ${safe(l.question)}`);
        if (l.notes) console.log(`notes:     ${safe(l.notes)}`);
        if (Array.isArray(l.versions) && l.versions.length) {
          console.log('versions:');
          for (const v of l.versions) console.log(`  v${v.version}  ${safe(v.at)}  by ${safe(v.edited_by_kind)}  ${oneLine(v.question)}`);
        }
        return;
      }
      if (isJson(program)) { printJson(data); return; }
      const list = (a) => (Array.isArray(a) && a.length ? a.join(', ') : '-');
      console.log(`${data.name || data.id} (${data.id})`);
      if (data.description) console.log(data.description);
      console.log(`version:         ${data.version || '-'}`);
      console.log(`kind:            ${data.kind || '-'}`);
      if (data.edition) console.log(`edition:         ${data.edition}`);
      if (data.author) console.log(`author:          ${data.author}`);
      console.log(`unproven:        ${data.unproven ? 'yes (no measured lift)' : 'no'}`);
      console.log(`tags:            ${list(data.tags)}`);
      console.log(`finding classes: ${list(data.finding_classes)}`);
      console.log(`blind spots:     ${list(data.blind_spots)}`);
      console.log(`prohibited:      ${list(data.prohibited)}`);
      console.log(`eval results:    ${Array.isArray(data.results) ? data.results.length : 0}`);
      if (data.body) console.log(`\n${data.body}`);
    });

  lens
    .command('apply <lensId>')
    .description('Apply one Lens to target text from a file, or stdin with --file -')
    .requiredOption('--file <path>', 'read the target text from this file, or - for stdin')
    .option('--target-label <label>', 'a human label for the target (sent as the artifact title)')
    .action(async (lensId, options) => {
      let text;
      try {
        text = await readTarget(options.file, ctx);
      } catch (err) {
        console.error(`Could not read target ${options.file === '-' ? 'from stdin' : `file ${options.file}`}: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      if (!text || !text.trim()) {
        console.error('Not applied: the target text is empty. Nothing was sent.');
        process.exitCode = 1;
        return;
      }
      const artifact = { kind: 'text', id: artifactIdFor(text), content: text };
      if (options.targetLabel) artifact.title = options.targetLabel;
      const ep = resolveEndpoint('lens.apply');
      const body = { lens_id: lensId, mode: 'single', artifact };
      // A lens apply is one model call (up to 5 min on the server); the client default (30s) gave up on real runs.
      const data = await guarded(() => client.post(ep.path, { service: ep.service, body, timeout: PANEL_CALL_WAIT_MS, retries: 0 }));
      if (data === null) return;
      if (isJson(program)) { printJson(data); return; }

      const v = data.verdict || {};
      const a = data.applied || {};
      console.log(`lens:        ${a.lens_id || lensId}${a.version ? ` v${a.version}` : ''}${a.unproven ? '  (unproven: no measured lift)' : ''}`);
      if (artifact.title) console.log(`target:      ${artifact.title}`);
      console.log(`disposition: ${v.disposition || '-'}`);
      console.log(`confidence:  ${v.confidence ?? '-'}`);
      if (a.model) console.log(`model:       ${a.model}`);
      if (v.summary) console.log(`\n${v.summary}`);
      const findings = Array.isArray(data.findings) ? data.findings : [];
      console.log(`\nfindings: ${findings.length}`);
      for (const f of findings) {
        console.log(`  [${f.severity || '-'}] ${f.class || '-'}: ${f.claim || ''}`);
        for (const e of Array.isArray(f.evidence) ? f.evidence : []) {
          if (e && e.quote) console.log(`      "${e.quote}"${e.at ? ` (${e.at})` : ''}`);
        }
      }
      if (Array.isArray(a.blind_spots) && a.blind_spots.length) console.log(`\nblind spots: ${a.blind_spots.join(', ')}`);
      if (data.evidence && data.evidence.corr) console.log(`evidence:    ${data.evidence.corr}`);
    });

  lens
    .command('panel')
    .description('The Critic panel: several Lenses over one target, repeated runs; keeps findings that recur across runs')
    .requiredOption('--file <path>', 'read the target text from this file, or - for stdin')
    .option('--lenses <ids>', 'comma-separated lens ids, 2 to 5 (server default: honesty-and-claims,enterprise-compliance-auditor)')
    .option('--runs <n>', 'how many times to run the panel, 1 to 5 (server default 1)')
    .option('--min-agreement <k>', 'runs a finding must appear in to be kept (server default: a majority of runs)')
    .option('--depth <depth>', `depth profile: ${PANEL_DEPTHS.join(', ')} (server default standard)`)
    .option('--target-label <label>', 'a human label for the target (sent as the artifact title)')
    .option('--allow-unproven', 'run lenses with no measured lift anyway (the result says so)')
    .action(async (options) => {
      const runs = parseWholeNumber(options.runs, '--runs', 1, 5);
      const minAgreement = parseWholeNumber(options.minAgreement, '--min-agreement', 1, 5);
      const bad = runs.error || minAgreement.error
        || (options.depth !== undefined && !PANEL_DEPTHS.includes(options.depth) ? `--depth must be one of ${PANEL_DEPTHS.join(', ')}, got "${options.depth}"` : null);
      if (bad) {
        console.error(`Not run: ${bad}. Nothing was sent.`);
        process.exitCode = 1;
        return;
      }
      let text;
      try {
        text = await readTarget(options.file, ctx);
      } catch (err) {
        console.error(`Could not read target ${options.file === '-' ? 'from stdin' : `file ${options.file}`}: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      if (!text || !text.trim()) {
        console.error('Not run: the target text is empty. Nothing was sent.');
        process.exitCode = 1;
        return;
      }
      const artifact = { kind: 'text', id: artifactIdFor(text), content: text };
      if (options.targetLabel) artifact.title = options.targetLabel;
      const body = { artifact };
      const lensIds = options.lenses ? options.lenses.split(',').map((s) => s.trim()).filter(Boolean) : null;
      if (lensIds) body.lens_ids = lensIds;
      if (runs.value !== undefined) body.runs = runs.value;
      if (minAgreement.value !== undefined) body.min_agreement = minAgreement.value;
      if (options.depth) body.depth = options.depth;
      if (options.allowUnproven) body.allow_unproven = true;

      const calls = (lensIds ? lensIds.length : 2) * (runs.value || 1);
      const timeout = Math.min(calls * PANEL_CALL_WAIT_MS, PANEL_WAIT_CAP_MS);
      const ep = resolveEndpoint('lens.panel');
      // retries: 0, a panel is a paid model run; a retried POST would run it twice.
      const data = await guarded(() => client.post(ep.path, { service: ep.service, body, timeout, retries: 0 }));
      if (data === null) return;
      if (isJson(program)) { printJson(data); return; }

      const v = data.verdict || {};
      const lensList = (Array.isArray(data.lenses) ? data.lenses : []).map((l) => `${l.id}${l.version ? ` v${l.version}` : ''}${l.unproven ? ' (unproven)' : ''}`);
      console.log(`lenses:      ${lensList.join(', ') || '-'}`);
      if (artifact.title) console.log(`target:      ${artifact.title}`);
      console.log(`disposition: ${v.disposition || '-'}`);
      console.log(`runs:        ${data.runs_completed ?? '-'} of ${data.runs_requested ?? '-'} completed, a finding needs ${data.min_agreement ?? '-'} to be kept${data.depth ? `, depth ${data.depth}` : ''}`);
      if (data.partial) console.log(`PARTIAL:     stopped early (${data.stop_reason || 'unknown'}${data.stop_detail ? `: ${data.stop_detail}` : ''})`);
      if (Array.isArray(data.unproven_lenses) && data.unproven_lenses.length) console.log(`unproven:    ${data.unproven_lenses.join(', ')} (no measured lift; run because --allow-unproven was given)`);
      if (v.summary) console.log(`\n${v.summary}`);
      const findings = Array.isArray(data.findings) ? data.findings : [];
      console.log(`\nfindings: ${findings.length}`);
      for (const f of findings) {
        const agreement = f.agreement ? `${f.agreement.label || `${f.agreement.runs}/${f.agreement.of}`} runs` : '-';
        const by = Array.isArray(f.lens_ids) && f.lens_ids.length ? `  [${f.lens_ids.join(', ')}]` : '';
        console.log(`  [${f.severity || '-'}] ${f.class || '-'}: ${f.claim || ''}  (${agreement})${by}`);
        for (const e of Array.isArray(f.evidence) ? f.evidence : []) {
          if (e && e.quote) console.log(`      "${e.quote}"${e.at ? ` (${e.at})` : ''}`);
        }
      }
      const below = Array.isArray(data.below_agreement) ? data.below_agreement : [];
      if (below.length) {
        console.log(`\nbelow agreement (not kept): ${below.length}`);
        for (const f of below) console.log(`  ${f.class || '-'}: ${f.claim || ''}  (${f.agreement ? f.agreement.label : '-'} runs)`);
      }
      console.log(`\nusage:       ${formatUsage(v)}`);
      if (data.evidence && data.evidence.corr) console.log(`evidence:    ${data.evidence.corr}`);
    });

  // ── org lens sweeps (QINTEL, ROADY 2026-11-27) ───────────────────────────
  const collect = (value, previous) => previous.concat([value]);
  // A file target drops its extension (plan.md -> plan); a URL keeps every dot as a separator (example.com/x -> example-com-x).
  const targetIdFor = (raw, used, { dropExtension = false } = {}) => {
    let id = (dropExtension ? String(raw).replace(/\.[^.]*$/, '') : String(raw)).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'target';
    if (!/^[A-Za-z0-9]/.test(id)) id = `t-${id}`;
    let out = id; let n = 2;
    while (used.has(out)) out = `${id}-${n++}`;
    used.add(out);
    return out;
  };

  const sweepCmd = lens
    .command('sweep')
    .description("Lens sweeps for your org: run Lenses over texts or allowlisted URLs and keep the findings");

  sweepCmd
    .command('run')
    .description('Run one or more Lenses over files and/or allowlisted URLs; findings are kept for your org')
    .requiredOption('--sweep <name>', 'the sweep name (letters, digits, - and _); re-running a name tracks findings over time')
    .option('--lens <id>', 'a lens id (repeat for more, up to 3)', collect, [])
    .option('--file <path>', 'a target file to read (repeatable)', collect, [])
    .option('--url <url>', "a target URL on your org's fetch allowlist (repeatable)", collect, [])
    .option('--depth <depth>', `depth profile: ${PANEL_DEPTHS.join(', ')} (server default standard)`)
    .option('--allow-unproven', 'sweep with lenses that have no measured lift anyway')
    .action(async (options) => {
      const fail = (msg) => { console.error(`Not run: ${msg}. Nothing was sent.`); process.exitCode = 1; };
      if (!options.lens.length) { fail('give at least one --lens <id>'); return; }
      if (!options.file.length && !options.url.length) { fail('give at least one --file <path> or --url <url>'); return; }
      if (options.depth !== undefined && !PANEL_DEPTHS.includes(options.depth)) { fail(`--depth must be one of ${PANEL_DEPTHS.join(', ')}, got "${options.depth}"`); return; }
      const used = new Set();
      const targets = [];
      for (const file of options.file) {
        let text;
        try {
          text = readFileSync(file, 'utf-8');
        } catch (err) {
          fail(`could not read file ${file}: ${err.message}`);
          return;
        }
        if (!text.trim()) { fail(`file ${file} is empty`); return; }
        targets.push({ id: targetIdFor(basename(file), used, { dropExtension: true }), text, title: basename(file) });
      }
      for (const url of options.url) {
        let u;
        try { u = new URL(url); } catch { fail(`--url "${url}" is not an absolute URL`); return; }
        targets.push({ id: targetIdFor(`${u.hostname}${u.pathname}`, used), url });
      }
      const body = { sweep: options.sweep, lenses: options.lens, targets };
      if (options.depth) body.depth = options.depth;
      if (options.allowUnproven) body.allow_unproven = true;

      const calls = targets.length * options.lens.length;
      const timeout = Math.min(calls * PANEL_CALL_WAIT_MS, PANEL_WAIT_CAP_MS);
      const ep = resolveEndpoint('lens.sweep.run');
      // retries: 0, a sweep is a paid model run; a retried POST would run (and charge the daily cap) twice.
      const data = await guarded(() => client.post(ep.path, { service: ep.service, body, timeout, retries: 0 }));
      if (data === null) return;
      if (isJson(program)) { printJson(data); return; }

      const d = data.digest || {};
      console.log(`sweep:        ${safe(data.sweep)}`);
      console.log(`lenses:       ${(data.lenses || []).map((l) => `${l.id}${l.version ? ` v${l.version}` : ''}${l.unproven ? ' (unproven)' : ''}`).join(', ')}`);
      console.log(`model calls:  ${data.model_calls}${data.usage_today ? `  (today ${data.usage_today.model_calls_today} of ${data.usage_today.daily_cap})` : ''}`);
      for (const r of Array.isArray(data.results) ? data.results : []) {
        const c = (r.summary && r.summary.counts) || {};
        console.log(`  ${safe(r.scope)}  ${r.findings_count} finding(s)  new ${c.new || 0}, confirmed ${c.confirmed || 0}, regressed ${c.regressed || 0}${r.verdict && r.verdict.disposition ? `  [${r.verdict.disposition}]` : ''}`);
      }
      const failed = Array.isArray(data.failed_targets) ? data.failed_targets : [];
      if (failed.length) {
        console.log(`\nfailed (not reconciled): ${failed.length}`);
        for (const f of failed) console.log(`  ${safe(f.id)}${f.lens_id ? ` / ${safe(f.lens_id)}` : ''}: ${oneLine(f.error, 200)}`);
      }
      const attention = Array.isArray(d.needsAttention) ? d.needsAttention : [];
      console.log(`\nneeds attention: ${attention.length}`);
      for (const a of attention) console.log(`  [${a.severity || '-'}] ${safe(a.class || '-')}: ${oneLine(a.claim, 140)}  (${safe(a.target)}, ${a.state})`);
      console.log(`\nread them: quox lens findings ${safe(data.sweep)}`);
      if (data.evidence && data.evidence.corr) console.log(`evidence:     ${data.evidence.corr}`);
    });

  sweepCmd
    .command('list')
    .description("Your org's lens sweeps: targets, lifecycle counts, and today's model calls against the cap")
    .action(async () => {
      const ep = resolveEndpoint('lens.sweep.list');
      const data = await guarded(() => client.get(ep.path, { service: ep.service }));
      if (data === null) return;
      if (isJson(program)) { printJson(data); return; }
      const sweeps = Array.isArray(data.sweeps) ? data.sweeps : [];
      const u = data.usage || {};
      if (!sweeps.length) console.log('No sweeps for your org yet. Run one: quox lens sweep run --sweep <name> --lens <id> --file <path>');
      for (const s of sweeps) {
        const c = s.counts || {};
        console.log(`${safe(s.sweep)}  ${s.targets} target(s)  ${s.total} finding(s)  needs attention ${s.needsAttention}  new ${c.new || 0}, confirmed ${c.confirmed || 0}, accepted-risk ${c['accepted-risk'] || 0}  last run ${s.lastRun || '-'}`);
      }
      console.log(`\nmodel calls today (UTC ${u.day || '-'}): ${u.model_calls_today ?? '-'} of ${u.daily_cap ?? '-'}; at most ${u.per_run_cap ?? '-'} per run`);
    });

  sweepCmd
    .command('archive <sweep>')
    .description("Org owner or admin: move one of your org's sweeps aside; it stops listing, its findings are kept, and the name can be used again")
    .action(async (sweep) => {
      const ep = resolveEndpoint('lens.sweep.archive', { sweep });
      const data = await guarded(() => client.post(ep.path, { service: ep.service, body: {}, retries: 0 }));
      if (data === null) return;
      if (isJson(program)) { printJson(data); return; }
      console.log(`archived sweep ${safe(data.sweep)} (${data.targets} target(s)) as ${safe(data.archived_as)}; its findings are kept, and it no longer lists`);
    });

  lens
    .command('findings <sweep>')
    .description('Every finding of one of your sweeps, per target and lens, with its lifecycle state and evidence quote')
    .action(async (sweep) => {
      const ep = resolveEndpoint('lens.sweep.get', { sweep });
      const data = await guarded(() => client.get(ep.path, { service: ep.service }));
      if (data === null) return;
      if (isJson(program)) { printJson(data); return; }
      const targets = Array.isArray(data.targets) ? data.targets : [];
      for (const t of targets) {
        const findings = Array.isArray(t.findings) ? t.findings : [];
        console.log(`${safe(t.scope)}  ${findings.length} finding(s)  last run ${t.lastRun || '-'}${t.url ? `  ${safe(t.url)}` : ''}`);
        for (const rec of findings) {
          const f = rec.finding || {};
          console.log(`  ${rec.state}  [${f.severity || '-'}] ${safe(f.class || '-')}: ${oneLine(f.claim, 140)}`);
          const q = Array.isArray(f.evidence) && f.evidence[0] && f.evidence[0].quote;
          if (q) console.log(`      "${oneLine(q, 160)}"`);
          console.log(`      fingerprint ${safe(rec.fingerprint)}`);
        }
      }
    });

  lens
    .command('accept-risk <sweep> <target> <fingerprint>')
    .description('Accept one sweep finding as a known risk until a dated expiry; it then stops needing attention until that date')
    .requiredOption('--reason <text>', 'why this risk is accepted (recorded with the decision)')
    .requiredOption('--until <date>', 'when the acceptance expires (ISO date, must be in the future)')
    .addHelpText('after', '\nTarget and fingerprint are as printed by `quox lens findings <sweep>` (the sweep/ prefix on the target is optional).\nExample: quox lens accept-risk launch plan__honesty-and-claims sha256-abc --reason "fixed in the March copy" --until 2027-03-01')
    .action(async (sweep, target, fingerprint, opts) => {
      const reason = String(opts.reason || '').trim();
      if (!reason) { console.error('--reason must say why the risk is accepted'); process.exitCode = 1; return; }
      if (Number.isNaN(new Date(opts.until).getTime())) { console.error(`--until is not a date: "${opts.until}" (use an ISO date, e.g. 2027-03-01)`); process.exitCode = 1; return; }
      const t = target.startsWith(`${sweep}/`) ? target.slice(sweep.length + 1) : target;
      const ep = resolveEndpoint('lens.findings.acceptRisk', { sweep, target: t });
      const data = await guarded(() => client.post(ep.path, { service: ep.service, body: { fingerprint, reason, until: opts.until }, retries: 0 }));
      if (data === null) return;
      if (isJson(program)) { printJson(data); return; }
      const rec = data.finding || {};
      const f = rec.finding || {};
      const a = rec.acceptance || {};
      console.log(`${safe(data.scope)}  ${safe(rec.fingerprint)}`);
      console.log(`  ${rec.state}  until ${a.until || '-'}  [${f.severity || '-'}] ${safe(f.class || '-')}: ${oneLine(f.claim, 140)}`);
      const s = data.summary || {};
      // The route's summary carries needsAttention as a count (lensFindings summarise), beside total.
      const attention = Array.isArray(s.needsAttention) ? s.needsAttention.length : s.needsAttention;
      if (Number.isFinite(attention)) console.log(`needs attention in this scope now: ${attention}${Number.isFinite(s.total) ? ` of ${s.total}` : ''}`);
    });

  // ── the org's own lens library (QINTEL phase 1) ──────────────────────────
  const refuse = (msg) => { console.error(msg); process.exitCode = 1; };
  const badProduces = (p) => p !== undefined && !LIBRARY_PRODUCES.includes(p);

  lens
    .command('add <name> <question>')
    .description("Add a lens to your org's library: a name plus one question (what to look for)")
    .option('--notes <notes>', 'optional notes for whoever applies the lens')
    .option('--produces <kind>', `what the lens produces: ${LIBRARY_PRODUCES.join(', ')} (default ideas)`)
    .action(async (name, question, options) => {
      if (badProduces(options.produces)) { refuse(`--produces must be one of ${LIBRARY_PRODUCES.join(', ')}, got "${options.produces}"`); return; }
      const body = { name, question };
      if (options.notes !== undefined) body.notes = options.notes;
      if (options.produces !== undefined) body.produces = options.produces;
      const ep = resolveEndpoint('lens.library.create');
      const data = await guarded(() => client.post(ep.path, { service: ep.service, body }));
      if (data === null) return;
      if (isJson(program)) { printJson(data.lens); return; }
      printLibraryLens(data.lens || {}, 'Added');
    });

  lens
    .command('library')
    .description("List your org's own lenses: name, what each produces, its version and its question")
    .action(async () => {
      const ep = resolveEndpoint('lens.library.list');
      const data = await guarded(() => client.get(ep.path, { service: ep.service }));
      if (data === null) return;
      const lenses = Array.isArray(data.lenses) ? data.lenses : [];
      if (isJson(program)) { printJson(lenses); return; }
      if (!lenses.length) { console.log('No lenses in your library yet. Add one: quox lens add "<name>" "<question>"'); return; }
      for (const l of lenses) console.log(`${safe(l.name)}  [${safe(l.produces)}]  v${l.version}  ${oneLine(l.question)}`);
      console.log(`\n${lenses.length} lens${lenses.length === 1 ? '' : 'es'}`);
    });

  lens
    .command('edit <name>')
    .description("Edit a lens in your org's library; every edit is a new version and the old ones are kept")
    .option('--name <name>', 'rename the lens')
    .option('--question <question>', 'the new question')
    .option('--notes <notes>', 'new notes ("" clears them)')
    .option('--produces <kind>', `what the lens produces: ${LIBRARY_PRODUCES.join(', ')}`)
    .action(async (idOrName, options) => {
      const body = {};
      for (const k of ['name', 'question', 'notes', 'produces']) if (options[k] !== undefined) body[k] = options[k];
      if (!Object.keys(body).length) { refuse('Nothing to change: give --name, --question, --notes or --produces.'); return; }
      if (badProduces(body.produces)) { refuse(`--produces must be one of ${LIBRARY_PRODUCES.join(', ')}, got "${body.produces}"`); return; }
      const ep = resolveEndpoint('lens.library.edit', { idOrName });
      const data = await guarded(() => client.patch(ep.path, { service: ep.service, body }));
      if (data === null) return;
      if (isJson(program)) { printJson(data.lens); return; }
      printLibraryLens(data.lens || {}, 'Edited');
    });

  lens
    .command('remove <name>')
    .description("Remove a lens from your org's library; it is hidden, never deleted, and every version is kept")
    .action(async (idOrName) => {
      const ep = resolveEndpoint('lens.library.remove', { idOrName });
      const data = await guarded(() => client.delete(ep.path, { service: ep.service }));
      if (data === null) return;
      if (isJson(program)) { printJson(data.lens); return; }
      const l = data.lens || {};
      console.log(`Removed lens "${safe(l.name)}" v${l.version} (${safe(l.id)}); it no longer shows in your library, and its history is kept.`);
    });
}
