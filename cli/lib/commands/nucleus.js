/**
 * `quox nucleus` — QUOXIFY PASS 2 (DEVSUITE phase 15).
 *
 * RepoBrain has been the cheap way to answer structural questions about the
 * Quox repos for a while (targeted snippets instead of whole files), but it
 * was reachable only through its own standalone binary and, for agents, a raw
 * tool. The quoxification audit called that out twice: no unified `quox`
 * verb (S-Q3), and an ungoverned side-path where the agent tool hit the
 * engine directly while the CLI did not (S-Q5).
 *
 * This verb closes the CLI half, and closes it the RIGHT way: it goes through
 * the collector's governed /api/v1/tools/execute, so the query is org-scoped
 * and audited exactly like every other tool call, rather than reaching the
 * engine behind the collector's back.
 *
 * Announce convention: RepoBrain surfaces announce themselves with 🧠 (see
 * the icon registry in CLAUDE.md), so a query is visible in a wall of
 * terminal output.
 */

import { formatDetail, printWarning, getOutputFormat } from '../core/output.js';
import { line as glyphLine, printEvent } from '../core/quoxglyph.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { resolveOrgId } from './helpers.js';

// codebase_query's schema (collector agentTools.js): question (required),
// target, max_snippets. quox#836: the CLI used to send query/repo/limit,
// every call failed "Missing required parameter: question", and the failure
// printed as "0 hits".
export function buildNucleusInput(question, options = {}) {
  const input = { question };
  if (options.target) input.target = options.target;
  const n = parseInt(options.limit, 10);
  if (n > 0) input.max_snippets = n;
  return input;
}

// The tool result shape varies by engine version, so normalise rather than
// assuming: an unexpected shape must still print SOMETHING true. An error
// body is an error, never an empty result.
export function readNucleusResult(data) {
  if (data && data.success === false) return { error: data.error || data.message || 'tool call failed' };
  // The collector's codebase_query returns agent-friendly text with
  // file:line citations ({ success, output, resultCount }), not an array.
  if (typeof data?.output === 'string') return { text: data.output, count: data.resultCount ?? null, result: data };
  const result = data && (data.result || data.output || data);
  if (result && result.success === false) return { error: result.error || result.message || 'tool call failed' };
  if (typeof result?.output === 'string') return { text: result.output, count: result.resultCount ?? null, result };
  const results = Array.isArray(result?.results) ? result.results
    : Array.isArray(result?.snippets) ? result.snippets
    : Array.isArray(result) ? result
    : null;
  return { results, result };
}

// NUCLEUS-2090: `quox nucleus targets add` takes a GitHub https URL only (the engine's remote_git_https source,
// and the only host the collector can broker an org credential for). Anything else is refused before any call.
const GITHUB_HTTPS = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
export function parseGithubRepoUrl(url) {
  if (typeof url !== 'string') return null;
  const m = GITHUB_HTTPS.exec(url.trim());
  if (!m || m[2] === '.' || m[2] === '..') return null;
  return { owner: m[1], repo: m[2] };
}

// Default target id: the repo name lowercased, with anything outside the engine's id alphabet ([a-z0-9-]) as '-'.
export function defaultTargetId(repo) {
  return String(repo).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

export function buildTargetSetupBody(repoUrl, options = {}) {
  const pin = options.pin || 'main';
  const body = { pin, description: options.description || '', languages: [] };
  if (options.id) body.target_id = options.id;
  body.source_type = 'remote_git_https';
  body.source_config = { repo_url: repoUrl, pin, ...(options.private ? { auth: 'org_github' } : {}) };
  return body;
}

// A thrown API error or an error body is an error, never an empty answer.
function nucleusErrorOf(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.success === false) return data.error || data.message || 'request failed';
  if (data.error && typeof data.error === 'string' && !data.job_id && !data.target_id) return data.error;
  return null;
}

async function nucleusCall(fn) {
  try {
    const data = await fn();
    const error = nucleusErrorOf(data);
    return error ? { data, error } : { data };
  } catch (err) {
    if (err && err.name === 'QuoxApiError') {
      const detail = typeof err.detail === 'string' ? err.detail : (err.body && typeof err.body.detail === 'string' ? err.body.detail : null);
      const message = detail && !String(err.message).includes(detail) ? `${err.message}: ${detail}` : err.message;
      return { error: message, data: { error: message, status: err.status ?? null, ...(err.body && typeof err.body === 'object' ? { body: err.body } : {}) } };
    }
    throw err;
  }
}

function outputFormat(program) {
  return program.opts().output || getOutputFormat();
}

// JSON stays parseable: the announce line is for humans only.
function say(fmt, rendered) {
  if (fmt === 'json' || fmt === 'quiet') return;
  printEvent(rendered);
}

export function registerNucleusCommands(program, { client, auth }) {
  const nucleus = program
    .command('nucleus')
    .description('Ask the codebase a question (RepoBrain, governed and audited)');

  nucleus
    .command('query', { isDefault: true })
    .description('Query the codebase and get cited file:line snippets')
    .argument('<question...>', 'the question, e.g. "where is the slot bridge verified?"')
    .option('-t, --target <repo>', 'repo to search (default: quox-dashboard)')
    .option('-n, --limit <n>', 'max snippets to return', '8')
    .action(async (questionParts, options) => {
      auth.requireAuth();
      const question = questionParts.join(' ').trim();
      if (!question) throw new Error('ask something: quox nucleus "where is X?"');

      printEvent(glyphLine('repobrain', `query "${question}"`));
      const started = Date.now();

      const ep = resolveEndpoint('v1.tools.execute');
      const body = { tool_name: 'codebase_query', input: buildNucleusInput(question, options) };
      const orgId = resolveOrgId(auth, program);
      if (orgId) body.org_id = orgId;

      const data = await client.post(ep.path, { service: ep.service, body, timeout: 60000 });
      const ms = Date.now() - started;
      const { error, results, result, text, count } = readNucleusResult(data);

      if (program.opts().output === 'json') {
        formatDetail(data, { format: 'json' });
        // A refused target is a failure in every output format, so scripts
        // can tell it from an answer (FND_01M9R1VVWZ56X8CCEGWQZVQQVC).
        if (error) process.exitCode = 1;
        return;
      }

      if (error) {
        printEvent(glyphLine('repobrain', `query "${question}"`, { result: 'failed', ms }));
        printWarning(`The query failed: ${error}`);
        process.exitCode = 1;
        return;
      }

      if (typeof text === 'string') {
        const hits = count === null ? 'answered' : `${count} hits`;
        printEvent(glyphLine('repobrain', `query "${question}"`, { result: count === 0 ? '0 hits' : hits, ms }));
        console.log('');
        console.log(text.split('\n').map((l) => `  ${l}`).join('\n'));
        return;
      }

      if (!results || results.length === 0) {
        printEvent(glyphLine('repobrain', `query "${question}"`, { result: '0 hits', ms }));
        printWarning('Nothing matched. Try naming a concrete symbol, filename or behaviour rather than a general description.');
        // Still show the raw payload when the shape was unexpected, so a
        // parsing gap here never looks like an empty index.
        if (result && !results) formatDetail(result, { format: program.opts().output });
        return;
      }

      printEvent(glyphLine('repobrain', `query "${question}"`, { result: `${results.length} hits`, ms }));
      for (const r of results) {
        const loc = r.file || r.path || r.source || '(unknown file)';
        const line = r.line || r.start_line || null;
        console.log('');
        console.log(`  ${loc}${line ? `:${line}` : ''}`);
        const snippet = r.snippet || r.code || r.content || r.text || '';
        for (const l of String(snippet).split('\n').slice(0, 20)) console.log(`    ${l}`);
      }
    });

  const targets = nucleus
    .command('targets')
    .description('List, add and watch the repos RepoBrain indexes for your org (governed, org-scoped)');

  const listAction = async () => {
    auth.requireAuth();
    const fmt = outputFormat(program);
    say(fmt, glyphLine('repobrain', 'targets list'));
    const started = Date.now();
    const ep = resolveEndpoint('nucleus.targets.list');
    const { data, error } = await nucleusCall(() => client.get(ep.path, { service: ep.service, timeout: 15000 }));
    const ms = Date.now() - started;
    if (fmt === 'json') {
      formatDetail(data, { format: 'json' });
      if (error) process.exitCode = 1;
      return;
    }
    if (error) {
      say(fmt, glyphLine('repobrain', 'targets list', { result: 'failed', ms, status: 'fail' }));
      printWarning(`Could not list RepoBrain targets: ${error}`);
      process.exitCode = 1;
      return;
    }
    const list = Array.isArray(data) ? data : Array.isArray(data?.targets) ? data.targets : null;
    if (!list) {
      // An unexpected shape prints what came back, so a parsing gap never looks like an empty list.
      say(fmt, glyphLine('repobrain', 'targets list', { result: 'unexpected answer', ms, status: 'warn' }));
      formatDetail(data ?? {}, { format: fmt });
      process.exitCode = 1;
      return;
    }
    say(fmt, glyphLine('repobrain', 'targets list', { result: `${list.length} targets`, ms }));
    for (const t of list) {
      const id = t.target_id || t.id || '(no id)';
      const source = t.source || t.source_type || '';
      console.log(`  ${id}  ${source}${t.description ? `  ${t.description}` : ''}`);
    }
  };

  targets
    .command('list', { isDefault: true })
    .description('List the RepoBrain targets your org can see: id, source, description')
    .action(listAction);

  targets
    .command('add')
    .description('Register a GitHub repo with RepoBrain and start cloning + indexing it')
    .argument('<url>', 'https://github.com/<owner>/<repo>(.git)')
    .option('--id <target-id>', 'target id (default: the repo name, lowercased)')
    .option('--pin <branch>', 'branch, tag or commit to index', 'main')
    .option('--private', "private repo: the collector brokers your org's own GitHub credential")
    .option('--description <text>', 'what the repo is, shown in the targets list')
    .action(async (url, options) => {
      const parsed = parseGithubRepoUrl(url);
      if (!parsed) {
        printWarning(`Not a GitHub https repo URL: ${url}. Use https://github.com/<owner>/<repo> (optionally ending .git).`);
        process.exitCode = 2;
        return;
      }
      auth.requireAuth();
      const fmt = outputFormat(program);
      const id = options.id || defaultTargetId(parsed.repo);
      say(fmt, glyphLine('repobrain', `targets add ${id}`));
      const started = Date.now();
      const ep = resolveEndpoint('nucleus.targets.setup');
      const body = buildTargetSetupBody(url.trim(), { ...options, id });
      const { data, error } = await nucleusCall(() => client.post(ep.path, { service: ep.service, body, timeout: 30000 }));
      const ms = Date.now() - started;
      if (fmt === 'json') {
        formatDetail(data, { format: 'json' });
        if (error) process.exitCode = 1;
        return;
      }
      if (error) {
        say(fmt, glyphLine('repobrain', `targets add ${id}`, { result: 'failed', ms, status: 'fail' }));
        printWarning(`RepoBrain did not accept ${url}: ${error}`);
        process.exitCode = 1;
        return;
      }
      const targetId = data?.target_id || id;
      say(fmt, glyphLine('repobrain', `targets add ${targetId}`, { result: `job ${data?.job_id || '(none)'}`, ms, status: 'ok' }));
      console.log(`  Target ${targetId}: ${data?.status || 'submitted'}, job ${data?.job_id || '(no job id returned)'}`);
      console.log(`  Watch it: quox nucleus targets status ${targetId}`);
    });

  targets
    .command('status')
    .description('Show the clone + index progress of one target')
    .argument('<target-id>', 'the target id (see quox nucleus targets list)')
    .action(async (targetId) => {
      auth.requireAuth();
      const fmt = outputFormat(program);
      say(fmt, glyphLine('repobrain', `targets status ${targetId}`));
      const started = Date.now();
      const ep = resolveEndpoint('nucleus.targets.setupStatus', { targetId });
      const { data, error: callError } = await nucleusCall(() => client.get(ep.path, { service: ep.service, timeout: 15000 }));
      const ms = Date.now() - started;
      // A failed setup job is a failure too: the engine answers 2xx with status 'error'.
      const error = callError || (data && data.status === 'error' ? (data.error || data.message || 'setup failed') : null);
      if (fmt === 'json') {
        formatDetail(data, { format: 'json' });
        if (error) process.exitCode = 1;
        return;
      }
      if (error) {
        say(fmt, glyphLine('repobrain', `targets status ${targetId}`, { result: 'failed', ms, status: 'fail' }));
        printWarning(`Target ${targetId}: ${error}`);
        process.exitCode = 1;
        return;
      }
      const pct = typeof data?.progress === 'number' ? ` ${data.progress}%` : '';
      say(fmt, glyphLine('repobrain', `targets status ${targetId}`, { result: `${data?.status || 'unknown'}${pct}`, ms }));
      if (data?.job_id) console.log(`  job ${data.job_id}`);
      console.log(`  status ${data?.status || 'unknown'}${pct}${data?.message ? `  ${data.message}` : ''}`);
    });
}
