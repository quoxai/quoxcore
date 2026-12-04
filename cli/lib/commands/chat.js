/**
 * Chat commands: send, stream, status
 */

import chalk from 'chalk';
import { formatDetail } from '../core/output.js';
import { eventLine, announceMuted } from '../core/announce.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { existsSync } from 'node:fs';
import { lastConversation, saveLastConversation } from './chatState.js';
import { loadChatCompanion } from './chatCompanion.js';
import { companionPlan, motionPolicy, VENDORED_DRAGONLAB } from '../dragon/select.js';
import { CHOICES, parseModelArg } from '../quoxon/model.js';

/**
 * QLLAMA-P7: --provider / --model -> the `provider` / `model` body fields the collector reads on
 * both POST /chat/stream and POST /chat/claude. Kinds and aliases are the quoxon /model list
 * (local -> ollama); auto means no provider field. Throws on an unknown kind, before any request.
 * Returns {} when neither flag is given, so the default body is unchanged.
 */
export function resolveChatLlm({ provider, model } = {}) {
  const out = {};
  if (provider !== undefined && provider !== null) {
    const p = String(provider).trim();
    const parsed = p && !/\s/.test(p) ? parseModelArg(p) : { ok: false };
    if (!parsed.ok) throw new Error(`No provider called "${provider}". Use one of ${CHOICES.map(c => c.id).join(', ')}, or auto.`);
    if (parsed.choice) out.provider = parsed.choice.provider;
  }
  if (typeof model === 'string' && model.trim()) out.model = model.trim();
  return out;
}

/**
 * Build the POST body for /chat/stream (quox#782). The prompt and context
 * travel in the JSON body, never in the URL. The name is kept for callers;
 * the collector reads `assistant` (not `selected_agent`, the POST /chat key).
 */
export function buildStreamQuery({ queryId, message, agent, sessionId, context }) {
  const body = {
    query_id: queryId,
    prompt: message,
    assistant: agent || 'quox',
  };
  if (sessionId) body.session_id = sessionId;
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) body.timezone = tz;
  } catch { /* best-effort */ }
  if (context) body.context = context;
  return body;
}

/**
 * TUI-DIVIDER: `quox chat --trace` prints the turn's protocol events as they arrive, so the
 * per-layer AOCL record (`aocl.layer`: id, name, result, ms) is visible in the CLI before any
 * UI animates it. Returns { text, tone } or null for an event --trace does not show.
 * tone: ok | warn | fail | accent (no grey: every tone is a real colour).
 */
const RESULT_TONE = { pass: 'ok', gated: 'warn', blocked: 'fail', bypass: 'accent' };
const fmtTraceMs = (ms) => {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  return n < 10 ? `${Math.round(n * 10) / 10} ms` : `${Math.round(n)} ms`;
};
export function formatTraceEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  switch (ev.type) {
    case 'turn.started':
      return { text: `▸ turn.started  ${[ev.provider, ev.model].filter(Boolean).join(' ')}`, tone: 'accent' };
    case 'aocl.layer': {
      const result = String(ev.result || 'pass');
      const line = `▤ aocl.layer  ${String(ev.id || '?').padEnd(4)}${String(ev.name || '').padEnd(10)}${result.padEnd(8)}${fmtTraceMs(ev.ms).padStart(8)}  ${ev.phase || ''}${ev.reason ? `  ${ev.reason}` : ''}`;
      return { text: line, tone: RESULT_TONE[result] || 'accent' };
    }
    case 'aocl.summary':
      return { text: `▤ aocl.summary ${ev.accounted ?? '?'}/${ev.total ?? '?'} accounted · ${ev.passed ?? 0} passed · ${ev.bypassed ?? 0} bypassed · ${ev.rejected ?? 0} rejected${ev.ms != null ? ` · ${fmtTraceMs(ev.ms)}` : ''}`, tone: ev.rejected ? 'fail' : 'ok' };
    case 'aocl.verdict':
      return { text: `▤ aocl.verdict ${ev.layer || 'L8'} ${ev.verdict}${ev.reason ? `: ${ev.reason}` : ''}`, tone: ev.verdict === 'blocked' ? 'fail' : 'warn' };
    case 'trace':
      return { text: `· trace ${ev.protocol || ''} ${ev.label || ''}${ev.detail ? `  ${ev.detail}` : ''}`, tone: 'accent' };
    case 'turn.finished':
      return { text: `▸ turn.finished ${ev.status || ''}${ev.usage?.elapsed_ms != null ? ` · ${ev.usage.elapsed_ms} ms` : ''}`, tone: ev.status === 'completed' ? 'ok' : 'fail' };
    default:
      return null;
  }
}
const TONE_PAINT = { ok: chalk.green, warn: chalk.yellow, fail: chalk.red, accent: chalk.cyan };
function printTrace(ev) {
  const f = formatTraceEvent(ev);
  if (f) process.stderr.write((TONE_PAINT[f.tone] || chalk.cyan)(f.text) + '\n');
}

/** A turn's quox_event frame as its QuoxGlyph line on stderr (stdout stays the answer); silent under --json/--quiet. */
export function printQuoxEvent(ev) {
  if (announceMuted()) return null;
  const q = eventLine(ev);
  if (q) process.stderr.write(`${q}\n`);
  return q;
}

function generateQueryId() {
  return `CLI_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Consume a chat SSE stream, printing chunks as they arrive.
 * Returns { text, sessionId, agentUsed } once the stream completes.
 */
export async function consumeStream(client, { message, agent, sessionId, context, llm }, { onAgentLabel, trace = false, companionPath, companionDisplay } = {}) {
  const queryId = generateQueryId();
  const body = buildStreamQuery({ queryId, message, agent, sessionId, context });
  if (llm) Object.assign(body, llm);
  body.turn_id = queryId; // an explicit turn id selects the v1 event stream: tool and quox_event frames only flow with it

  let text = '';
  let resultSessionId = sessionId;
  let agentUsed = agent;
  let labelPrinted = false;
  let sawChunk = false;

  const printLabel = () => {
    if (labelPrinted) return;
    labelPrinted = true;
    onAgentLabel?.(agentUsed);
  };

  const companion = await loadChatCompanion(companionPath, { display: companionDisplay });
  const write = text => companion ? companion.write(text) : process.stdout.write(text);
  // Native terminal status follows legacy `done`; observe it when opted in.
  let iter;
  try {
  iter = client.stream(resolveEndpoint('chat.stream').path, { service: resolveEndpoint('chat.stream').service, body, untilClose: Boolean(trace || companion) })[Symbol.asyncIterator]();
  while (true) {
    let step;
    try {
      step = await iter.next();
    } catch (err) {
      // A refusal before the stream opened carries the layers it really evaluated.
      if (trace && Array.isArray(err?.body?.aocl_layers)) { companion?.suspend(); for (const l of err.body.aocl_layers) printTrace({ type: 'aocl.layer', ...l }); }
      throw err;
    }
    if (step.done) break;
    const event = step.value;
    companion?.event(event);
    if (trace) { companion?.suspend(); printTrace(event); }
    switch (event.type) {
      case 'connected':
        break;

      case 'thinking': {
        const stage = event.stage || '';
        if (stage === 'tool_call' || stage.includes('tool')) {
          write(chalk.dim(`  ⚙ using tool: ${event.message}`) + '\n');
        } else if (process.argv.includes('--verbose') || process.argv.includes('-v')) {
          write(chalk.dim(`  … ${event.message}`) + '\n');
        }
        break;
      }

      case 'chunk':
        printLabel();
        sawChunk = true;
        write(event.content || '');
        text += event.content || '';
        break;

      case 'done':
        if (!sawChunk && event.full_response) {
          printLabel();
          write(event.full_response);
          text = event.full_response;
        }
        if (event.session_id) resultSessionId = event.session_id;
        if (event.agent_used) agentUsed = event.agent_used;
        write('\n');
        break;

      case 'quox_event':
        printQuoxEvent(event);
        break;

      case 'error':
        throw new Error(event.error || 'Stream error');

      default:
        break;
    }
  }
  } catch (err) {
    companion?.event({ type: 'error' });
    throw err;
  } finally {
    await companion?.close();
    try { await iter?.return?.(); } catch { /* cleanup must not mask a stream error */ }
  }

  return { text, sessionId: resultSessionId, agentUsed };
}

/** The words for a failed turn: the server's plain message first, the bare error code only as a fallback. */
export function turnFailureText(result, httpStatus) {
  return result?.message || result?.error || `chat turn failed (HTTP ${httpStatus})`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll a server-side chat turn until it is done. The turn keeps running on the server whatever this
 * client does, so giving up early would hide a result (and any objects it created) from the user.
 */
async function awaitTurn(client, turnId) {
  const capMs = Number(process.env.QUOX_CHAT_TURN_TIMEOUT_MS) || 20 * 60 * 1000;
  const fixed = Number(process.env.QUOX_CHAT_POLL_MS) || 0;
  const started = Date.now();
  let wait = fixed || 1500;
  let failures = 0;
  const ep = resolveEndpoint('chat.turn.get', { id: turnId });
  while (true) {
    let t;
    try {
      t = await client.get(ep.path, { service: ep.service });
      failures = 0;
    } catch (err) {
      if (err?.status === 404 || /not.found/i.test(err?.message || '')) {
        throw new Error(`The server no longer has chat turn ${turnId} (expired, or the collector restarted). Check \`quox conversation list\` to see whether it finished.`);
      }
      if (++failures >= 5) throw err;
      t = { status: 'running' };
    }
    if (t.status === 'done') {
      if (t.http_status >= 400) throw new Error(turnFailureText(t.result, t.http_status));
      return t.result || {};
    }
    if (t.status === 'error') throw new Error(`chat turn ${turnId} failed on the server: ${t.error || 'unknown error'}`);
    if (Date.now() - started > capMs) {
      throw new Error(`Chat turn ${turnId} is still running after ${Math.round(capMs / 1000)}s. It has not been lost: fetch it with \`quox chat --resume ${turnId}\`.`);
    }
    await sleep(wait);
    if (!fixed) wait = Math.min(wait + 500, 5000);
  }
}

/** One-shot (non-streaming) chat via POST /chat/claude, kept server side as a pollable turn. */
export async function sendOneShot(client, { message, agent, sessionId, resumeTurn, llm }) {
  let data;
  if (resumeTurn) {
    data = await awaitTurn(client, resumeTurn);
  } else {
    const body = { prompt: message };
    if (agent) body.selected_agent = agent;
    if (sessionId) body.session_id = sessionId;
    if (llm) Object.assign(body, llm);

    // Prefer: respond-async returns 202 {turn_id} at once, so no client timeout can orphan a
    // multi-tool turn. An older collector ignores it and answers synchronously (handled below).
    data = await client.post(resolveEndpoint('chat.claude').path, {
      service: resolveEndpoint('chat.claude').service,
      body,
      headers: { Prefer: 'respond-async' },
      timeout: 30000,
    });
    if (data && data.turn_id && data.status === 'running') data = await awaitTurn(client, data.turn_id);
  }

  const response = data.result || data.response || data.text || JSON.stringify(data);
  return { data, response, sessionId: data.session_id || sessionId };
}

/** Explicit --dragon-module wins; otherwise pick the dragon for the attached agent (null path = ordinary chat). */
export function chooseCompanion({ options, config, env = process.env, isTTY = Boolean(process.stdout.isTTY), exists = existsSync }) {
  const policy = motionPolicy(env);
  if (options.dragonModule) return { companionPath: options.dragonModule, companionDisplay: { still: policy.still, mono: policy.mono } };
  let settings = {};
  try { settings = config?.getActiveProfile?.()?.quoxon || {}; } catch { /* no profile settings */ }
  const e = options.dragon ? { ...env, QUOX_DRAGON_COMPANION: options.dragon } : env;
  const plan = companionPlan({ agent: options.agent, settings, env: e, isTTY, exists, bundled: VENDORED_DRAGONLAB });
  if (!plan.enabled) return { companionPath: undefined, companionDisplay: undefined };
  return { companionPath: plan.file, companionDisplay: { still: plan.still, mono: plan.mono, persist: plan.persist } };
}

export function registerChatCommands(program, ctx) {
  const { client, auth, config } = ctx;

  const chat = program
    .command('chat')
    .description('Chat with CommanderQ or any agent, streaming by default')
    .argument('[message]', 'message to send (omit for interactive mode)')
    .option('--agent <name>', 'route to a specific agent (e.g. sentinel, cipher, nova)')
    .option('--no-stream', 'disable streaming output (one-shot request/response)')
    .option('--conversation <id>', 'continue a conversation (session id)')
    .option('--continue', 'continue the last conversation for this profile and directory')
    .option('--resume <turn>', 'fetch a chat turn that was still running (its id is printed if a turn outlives the wait)')
    .option('--provider <kind>', 'ask for a provider on this turn, e.g. ollama, openai or anthropic (local means ollama, auto lets the server policy pick)')
    .option('--model <name>', 'ask for a model on this turn, e.g. llama3.2:3b (the server decides whether it exists)')
    .option('--trace', 'print the turn\'s protocol events (per-layer AOCL, traces, summary) to stderr as they arrive')
    .option('--dragon <mode>', 'dragon companion for dragon-backed agents: on, greeting or off (default from /dragon companion; art is bundled; QUOX_DRAGONLAB overrides it)')
    .option('--dragon-module <path>', 'opt in to a trusted local dragon companion module (streaming, single-message mode)')
    .action(async (message, options) => {
      auth.requireAuth();
      const llm = resolveChatLlm({ provider: options.provider, model: options.model }); // unknown kind throws here, before any request
      const streaming = options.stream !== false;
      const profileName = (() => { try { return config?.getActiveProfileName?.(); } catch { return undefined; } })();
      const noteConversation = (id) => {
        if (!id) return;
        saveLastConversation(profileName, process.cwd(), id);
        if (program.opts().output !== 'json') process.stderr.write(`conversation: ${id}\n`);
      };
      if (!options.conversation && options.continue) options.conversation = lastConversation(profileName, process.cwd());
      if (options.dragonModule && (!message || !streaming)) throw new Error('--dragon-module requires a single message with streaming enabled.');

      // Interactive mode if no message (a --resume fetch is not interactive)
      if (!message && !options.resume) {
        const { default: inquirer } = await import('inquirer');
        let currentAgent = options.agent || 'quox';
        let sessionId = options.conversation;

        console.log(chalk.bold(currentAgent.toUpperCase()) + chalk.dim(' | Type /exit to quit, /agent <name> to switch agent\n'));

        while (true) {
          const ans = await inquirer.prompt([{
            type: 'input',
            name: 'message',
            message: chalk.cyan('You:'),
          }]);

          const input = (ans.message || '').trim();
          if (!input || input === '/exit') break;

          if (input.startsWith('/agent')) {
            const next = input.slice('/agent'.length).trim();
            if (next) {
              currentAgent = next.toLowerCase();
              console.log(chalk.dim(`Switched to agent: ${currentAgent}\n`));
            } else {
              console.log(chalk.dim(`Current agent: ${currentAgent}\n`));
            }
            continue;
          }

          try {
            if (streaming) {
              const result = await consumeStream(client, {
                message: input,
                agent: currentAgent,
                sessionId,
                llm,
              }, {
                onAgentLabel: (agentUsed) => process.stdout.write(chalk.green(`${(agentUsed || currentAgent).toUpperCase()}: `)),
                trace: Boolean(options.trace),
              });
              if (result.sessionId) { sessionId = result.sessionId; saveLastConversation(profileName, process.cwd(), sessionId); }
              console.log();
            } else {
              const { response, sessionId: newSessionId } = await sendOneShot(client, {
                message: input,
                agent: currentAgent,
                sessionId,
                llm,
              });
              if (newSessionId) { sessionId = newSessionId; saveLastConversation(profileName, process.cwd(), sessionId); }
              console.log(chalk.green(`${currentAgent.toUpperCase()}:`), response);
              console.log();
            }
          } catch (err) {
            console.error(chalk.red(`Error: ${err.message}`));
          }
        }
        return;
      }

      // Single message mode
      if (streaming && !options.resume) {
        const companion = chooseCompanion({ options, config });
        try {
          const result = await consumeStream(client, {
            message,
            agent: options.agent,
            sessionId: options.conversation,
            llm,
          }, {
            onAgentLabel: () => {}, // no label prefix in single-shot streaming; just print tokens
            trace: Boolean(options.trace),
            ...companion,
          });
          noteConversation(result?.sessionId);
        } catch (err) {
          console.error(chalk.red(`Error: ${err.message}`));
          process.exitCode = 1;
        }
        return;
      }

      const ora = (await import('ora')).default;
      const spinner = ora('Thinking...').start();

      try {
        const { data, response, sessionId: convId } = await sendOneShot(client, {
          message,
          agent: options.agent,
          sessionId: options.conversation,
          resumeTurn: options.resume,
          llm,
        });
        spinner.stop();
        noteConversation(convId);
        for (const qe of Array.isArray(data.quox_events) ? data.quox_events : []) printQuoxEvent(qe); // the server's per-turn Quox effects, when it returns them

        if (program.opts().output === 'json') {
          console.log(JSON.stringify({ ...data, conversation_id: convId || null }, null, 2));
        } else {
          console.log(response);

          if (data.tools_used?.length) {
            console.log(chalk.dim(`\nTools used: ${data.tools_used.join(', ')}`));
          }
        }
      } catch (err) {
        spinner.fail('Failed');
        throw err;
      }
    });

  // quox chat status
  program
    .command('chat-status')
    .description('Check chat service status')
    .action(async () => {
      // Token attached when logged in: the collector auth gate 401s this
      // route without a JWT (noAuth previously made it fail even when logged in).
      const data = await client.get(resolveEndpoint('chat.status.list').path, { service: resolveEndpoint('chat.status.list').service });
      formatDetail(data, {
        format: program.opts().output,
        title: 'Chat Status',
      });
    });
}

