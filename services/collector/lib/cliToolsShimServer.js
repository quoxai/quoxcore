'use strict';
/**
 * quox#1380: forward-only MCP shim for the Claude CLI "CLI-tools" path.
 *
 * On that path the only native tool is Bash and every governed tool runs as
 * `quox tool exec <name> --args '<json>'`. The model sometimes calls `quox_cli` or
 * `delegate_to_agent` as NATIVE tools; the CLI refuses and the model retries via Bash. This stdio MCP
 * server exposes ONLY those observed names and forwards each call to the exact same command the Bash
 * route runs, with the inherited turn env (per-turn credential), so governance, approval and witnessing
 * are identical by construction. Nothing is executed in-process; no shell is used.
 *
 * Exposed names = QUOX_SHIM_TOOLS (comma list) intersected with the hard allowlist below.
 */
const { spawn } = require('child_process');

const SHIM_ALLOWLIST = Object.freeze(['quox_cli', 'delegate_to_agent']);
// HYPERION review: as bounded as the Bash route it stands in for. A hung exec must not hang the turn (the Bash route has
// the CLI's own bounded Bash timeout), and one huge result must not balloon the turn context or the collector's memory.
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_OUTPUT_BYTES = 100 * 1024;
const TRUNCATED = '\n[truncated by the quox-shim at 100 KB]';
const capped = (s) => (s.length > MAX_OUTPUT_BYTES ? s.slice(0, MAX_OUTPUT_BYTES) + TRUNCATED : s);
// chatgen9 (ev_mwdrzlek_35784c): "same as `quox tool exec <name>`" taught the model a mapping it extended to
// mcp__quox-shim__quox_command_lookup ("No such tool available"). Each native description now states the closed set
// itself, naming only the exposed tools and never writing a prefixed name.
const PURPOSE = {
  quox_cli: 'Run a Quox CLI command through the governed tool path.',
  delegate_to_agent: 'Delegate a task to another Quox agent through the governed tool path.',
};
function describeTool(name, names) {
  const set = names.length === 1 ? `This is the only native Quox tool (${names[0]})` : `These are the only native Quox tools (${names.join(', ')})`;
  return `${PURPOSE[name]} ${set}: every other Quox tool, quox_command_lookup included, has no native name and runs only as quox tool exec <name> --args '<json>' through Bash.`;
}

function exposedNames(envValue) {
  const asked = String(envValue || '').split(',').map((s) => s.trim()).filter(Boolean);
  return SHIM_ALLOWLIST.filter((n) => asked.includes(n));
}

function runExec(name, args, { spawnFn = spawn, env = process.env, defaultTimeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let timer = null;
    const finish = (r) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(r); };
    let child;
    try {
      child = spawnFn('quox', ['tool', 'exec', name, '--args', JSON.stringify(args || {})], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return finish({ text: `shim: could not start quox: ${e && e.message}`, isError: true });
    }
    const knob = Number(env.QUOX_TOOL_EXEC_TIMEOUT_MS);
    const ms = knob > 0 ? knob : defaultTimeoutMs; // the env knob only changes the bound; there is always one
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ text: capped(`${out}${err ? `\n${err}` : ''}\nshim: tool exec timed out after ${ms}ms`), isError: true });
    }, ms);
    // keep at most the cap (plus one chunk) in memory; capped() trims and marks it
    if (child.stdout) child.stdout.on('data', (d) => { if (out.length <= MAX_OUTPUT_BYTES) out += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { if (err.length <= MAX_OUTPUT_BYTES) err += d.toString(); });
    child.on('error', (e) => finish({ text: capped(`${out}\nshim: ${e && e.message}`), isError: true }));
    child.on('close', (code) => {
      if (code === 0) finish({ text: capped(out), isError: false });
      else finish({ text: capped(err ? `${out}${out && !out.endsWith('\n') ? '\n' : ''}${err}` : out), isError: true });
    });
  });
}

/** Handle one JSON-RPC message. Returns a response object, or null when none is due. */
async function handleMessage(msg, { env = process.env, spawnFn } = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  const names = exposedNames(env.QUOX_SHIM_TOOLS);
  if (method === 'initialize') {
    return ok({ protocolVersion: (params && params.protocolVersion) || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'quox-shim', version: '1.0.0' } });
  }
  if (typeof method === 'string' && method.startsWith('notifications/')) return null;
  if (method === 'tools/list') {
    return ok({ tools: names.map((name) => ({ name, description: describeTool(name, names), inputSchema: { type: 'object', additionalProperties: true } })) });
  }
  if (method === 'tools/call') {
    const name = params && params.name;
    if (!names.includes(name)) return ok({ content: [{ type: 'text', text: `shim: tool not available: ${String(name)}` }], isError: true });
    const r = await runExec(name, params.arguments, { spawnFn, env });
    return ok({ content: [{ type: 'text', text: r.text }], isError: r.isError });
  }
  if (isNotification) return null;
  return fail(-32601, `Method not found: ${String(method)}`);
}

function serve({ input = process.stdin, output = process.stdout, env = process.env, spawnFn } = {}) {
  let buf = '';
  input.setEncoding && input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!raw) continue;
      let msg;
      try { msg = JSON.parse(raw); } catch { continue; }
      handleMessage(msg, { env, spawnFn }).then((res) => { if (res) output.write(`${JSON.stringify(res)}\n`); }).catch(() => { /* never crash the server */ });
    }
  });
}

if (require.main === module) serve();

module.exports = { SHIM_ALLOWLIST, DEFAULT_TIMEOUT_MS, MAX_OUTPUT_BYTES, exposedNames, handleMessage, runExec, serve };
