/**
 * LAZY-AI-CLI (owner 2026-10-19): "Quox can depend heavily on your choice or blend of Claude and OpenAI models.
 * We advise installing both Claude Code and Codex." Draw people in step by step: when something needs a vendor CLI
 * that is missing, offer to install it THEN, as a y/N.
 *
 * ONE flow behind `quox provider install` and the TUI offer cards (first-run suggestion + just-in-time), so they
 * cannot drift. The server downloads the vendor's own npm package (never a binary Quox ships), as the Quox service
 * user, into a volume that survives updates, audited start and finish (services/collector/routes/providerCli.js).
 */
import { detectCallerSource } from '../core/callerSource.js';

export const INSTALL_TOOLS = {
  'claude-code': { id: 'claude-code', name: 'Claude Code', vendor: 'Anthropic', bin: 'claude', after: 'Claude sign-in is available now: sign in with /claude login (or quox provider login claude), then pick Claude in /model.' },
  codex: { id: 'codex', name: 'Codex', vendor: 'OpenAI', bin: 'codex', after: 'Codex is ready: sign in to ChatGPT from the dashboard Terminal (Codex), then pick it in /model.' },
};

export const SUGGEST_LINE = 'Quox works best with both Claude and OpenAI models. We suggest installing Claude Code and Codex.';

const ALIASES = { claude: 'claude-code', 'claude-code': 'claude-code', claudecode: 'claude-code', codex: 'codex', 'openai-codex': 'codex' };
export const toolFor = (s) => ALIASES[String(s || '').trim().toLowerCase()] || null;

const sizeText = (p) => (p?.downloadMb ? `about ${p.downloadMb} MB` : null);

export function planLine(p) {
  const t = INSTALL_TOOLS[p?.id] || { name: p?.name || p?.id };
  const size = sizeText(p);
  return `${t.name} ${p?.version || ''} (${t.vendor ? `${t.vendor}'s ` : ''}${p?.package || ''}) from ${p?.source || 'registry.npmjs.org'}${size ? `, ${size} download` : ''}${p?.installedMb ? `, ${p.installedMb} MB on disk` : ''}. It installs on this server as the Quox service user and stays across updates.`.replace(/\s+/g, ' ');
}

export function offerQuestion(tool, plan) {
  const t = INSTALL_TOOLS[tool];
  const size = sizeText(plan);
  return `${t.name} isn't installed on this server. Install it now? (${size ? `${size} from npm` : 'from npm'})`;
}

/** The CLIs the server says are missing, in a stable order. */
export function missingTools(status) {
  if (!status?.ok || !Array.isArray(status.tools)) return [];
  return Object.keys(INSTALL_TOOLS).filter((id) => status.tools.some((t) => t.id === id && t.installed === false));
}

/** An agent (a session, an attached agent, a Claude process) never self-approves an install: it files a card. */
export function isAgentCaller(env = process.env, detect = detectCallerSource) {
  if (env.QUOX_AGENT_ID || env.QUOX_SESSION_ID || env.QUOX_SESSION) return true;
  let src = null;
  try { src = detect(env); } catch { src = null; }
  if (!src) return false;
  if (['attached_agent', 'held_slot', 'QUOX_STREAM'].includes(src.via)) return true;
  return src.via === 'process' && /^claude\b/i.test(String(src.label || ''));
}

const POLL_MS = 3000;

/**
 * Start the server install and wait for it. Never throws.
 * @returns {Promise<{ok:boolean, version?:string|null, lines:string[]}>}
 */
export async function runInstall(api, tool, { approvalId = null, onProgress = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, timeoutMs = 15 * 60 * 1000 } = {}) {
  const t = INSTALL_TOOLS[tool];
  if (!t) return { ok: false, lines: [`No installable CLI called "${tool}". Use one of: ${Object.keys(INSTALL_TOOLS).join(', ')}`] };
  const start = await api.providerCliInstall(tool, { approvalId });
  if (!start?.ok || !start.job_id) {
    if (start?.status === 404 || start?.status === 405) return { ok: false, lines: [`This Quox server is too old to install ${t.name} for you. Update it first: quox server update`] };
    if (start?.status === 403) return { ok: false, lines: [`✖ ${start.error || 'Only an instance admin can install software on this server.'} Nothing was installed.`] };
    return { ok: false, lines: [`✖ ${t.name} was not installed: ${start?.error || 'the server did not start the install'}`] };
  }
  const began = now();
  let last = began;
  for (;;) {
    await sleep(POLL_MS);
    const j = await api.providerCliJob(start.job_id);
    if (j?.state === 'done' && j.ok) {
      return { ok: true, version: j.version || null, lines: [`✔ ${t.name} ${j.version || ''} is installed on this server.`.replace(/\s+/g, ' ').replace(' .', '.'), t.after] };
    }
    if (j?.state === 'failed') return { ok: false, lines: [`✖ ${t.name} was not installed: ${j.error || 'the install failed'}`] };
    if (now() - began >= timeoutMs) return { ok: false, lines: [`◐ ${t.name} is still running its install on the server. Check again shortly: quox provider list`] };
    if (now() - last >= 15000) { last = now(); onProgress(`◐ installing ${t.name} (${Math.round((now() - began) / 1000)}s)`); }
  }
}
