/**
 * quox research domains list|add <domain>|remove <domain>
 *
 * The curated trusted research list: hosts the research agent may web_read after a web_search has run.
 * Stored as the org setting RESEARCH_TRUSTED_DOMAINS through the SAME governed settings path as
 * `quox settings set` (PATCH /api/v1/platform/settings/flags/:key, human org admin, witnessed there).
 * Unset or empty means the built-in default list, which add/remove seed from so a first edit never drops it.
 *
 * quox research ask "<question>" [--save [--collection <name>]]
 *
 * Asks the research agent (registry id `perplexity`, the agent holding the governed web_search/web_read
 * tools) through the SAME governed chat-turn route as `quox chat --agent perplexity --no-stream`
 * (POST /chat/claude, Prefer: respond-async, polled at /chat/turns/:id). --save writes the answer and its
 * sources as a NotesQ note through the same create route as `quox notes new`.
 * Sources are the URLs the agent cited in its answer, split (QINTEL-3 Q2) against the governed read-back
 * GET /api/v1/research/reads?conversation=<id> (the web_read rows the collector recorded for this conversation, org-scoped):
 *   READ                pages a web_read is recorded for, each with its quox.research.read envelope id;
 *   CITED BUT NOT READ  cited URLs with no recorded read (they keep the old caveat).
 * When the reads cannot be fetched (older collector, no conversation id, an error body) every cited URL keeps the
 * old caveat. No URL is ever invented.
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxError } from '../core/errors.js';
import { sendOneShot } from './chat.js';

const KEY = 'RESEARCH_TRUSTED_DOMAINS';

// Mirror of services/collector/lib/researchTrustedDefaults.js DEFAULT_TRUSTED_SETTING (a test keeps them identical).
export const DEFAULT_DOMAINS = (`nist.gov,cisa.gov,cve.org,=cve.mitre.org,=cveawg.mitre.org,=www.kernel.org,=developers.cloudflare.com,=attack.mitre.org,=www.python.org,=docs.python.org,=peps.python.org,=go.dev,=tip.golang.org,` +
  `=nginx.org/en/,=nginx.org/license,=www.postgresql.org/docs/,=www.postgresql.org/support/security/,=www.postgresql.org/about/news/,` +
  `openssl-library.org,openssl.org,openssh.com,=kubernetes.io,msrc.microsoft.com,=www.rfc-editor.org,=datatracker.ietf.org/doc/,` +
  `security-tracker.debian.org,ubuntu.com/security,github.com/advisories/ghsa-`).split(',');

const tokens = (v) => String(v || '').split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter(Boolean);

function cleanDomain(raw) {
  const eq = String(raw || '').trim().startsWith('=') ? '=' : '';
  const t = String(raw || '').trim().replace(/^=/, '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const host = t.split('/')[0].replace(/\.+$/, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(host)) return null; // IP literals and junk refused
  return eq + (t.includes('/') ? host + t.slice(t.indexOf('/')) : host);
}

async function effective(client) {
  const ep = resolveEndpoint('v1.settings.list');
  const data = await client.get(ep.path, { service: ep.service });
  const f = (data.flags || []).find((x) => x.key === KEY);
  const list = tokens(f && f.value);
  const isOrg = !!(f && f.source === 'setting' && list.length);
  return { list: isOrg ? list : DEFAULT_DOMAINS.slice(), source: isOrg ? 'org setting' : 'built-in default' };
}

async function writeTrustedDomains(client, list) {
  const ep = resolveEndpoint('v1.settings.set', { key: KEY });
  return client.patch(ep.path, { service: ep.service, body: { value: list.join(',') } });
}

export const RESEARCH_AGENT = 'perplexity';

/** URLs cited in an answer (bare or markdown links), trailing punctuation trimmed, first-seen order, deduped. */
export function extractSources(text) {
  const seen = new Set();
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>()\[\]"'`]+(?:\([^\s()]*\)[^\s<>()\[\]"'`]*)*/g)) {
    const url = m[0].replace(/[.,;:!?*_]+$/, '');
    if (url.length > 'https://'.length) seen.add(url);
  }
  return [...seen];
}

// Same URL for matching purposes: scheme+host lowercased, no fragment, no trailing slash on the path.
function sameUrlKey(u) {
  try {
    const x = new URL(String(u).trim());
    x.hash = '';
    return `${x.protocol}//${x.host.toLowerCase().replace(/^www\./, '')}${x.pathname.replace(/\/+$/, '')}${x.search}`;
  } catch { return String(u || '').trim(); }
}

/**
 * Split cited URLs against the recorded reads. `reads` null means the reads are unknown (every cited URL stays unproven).
 * Returns { read: [{ url, final_url, envelope_id }], citedNotRead: [url] }.
 */
export function splitSources(sources, reads) {
  if (!Array.isArray(reads)) return { read: [], citedNotRead: sources.slice() };
  const seen = new Set();
  const read = [];
  const readKeys = new Set();
  for (const r of reads) {
    if (!r || !r.url) continue;
    const k = sameUrlKey(r.url);
    readKeys.add(k);
    if (r.final_url) readKeys.add(sameUrlKey(r.final_url));
    if (seen.has(k)) continue;
    seen.add(k);
    read.push({ url: r.url, final_url: r.final_url || null, envelope_id: r.envelope_id || null });
  }
  return { read, citedNotRead: sources.filter((u) => !readKeys.has(sameUrlKey(u))) };
}

const envLabel = (r) => (r.envelope_id ? `envelope ${r.envelope_id}` : 'no envelope id recorded');
const BLANKET_CAVEAT = 'the route does not report which pages were actually read';

// Exported: quox investigate (QINTEL-4a) reuses it; `split` is optional, so its call shape is unchanged.
export function noteMarkdown({ question, answer, sources, toolsUsed, agent, split }) {
  const title = question.replace(/\s+/g, ' ').trim().slice(0, 120);
  let body;
  if (split) {
    const parts = [];
    if (split.read.length) parts.push(`### Read\n\n_A web_read is recorded for each of these pages, with its evidence envelope._\n\n${split.read.map((r) => `- ${r.url} (${envLabel(r)})`).join('\n')}`);
    if (split.citedNotRead.length) parts.push(`### Cited but not read\n\n_Cited in the answer with no recorded web_read in this conversation: not proven read; check the answer text._\n\n${split.citedNotRead.map((u) => `- ${u}`).join('\n')}`);
    body = parts.length ? parts.join('\n\n') : '_No sources were returned for this answer: the agent cited no URL and no read is recorded._';
  } else {
    const src = sources.length ? sources.map((u) => `- ${u}`).join('\n') : '_No sources were returned for this answer: the agent cited no URL._';
    body = `_URLs cited in the answer. The research route does not report which pages were actually read; check the answer text._\n\n${src}`;
  }
  return `# ${title}\n\n**Question:** ${question}\n\n${answer.trim()}\n\n## Sources\n\n${body}\n\n---\n` +
    `Asked with \`quox research ask\` (agent ${agent}) on ${new Date().toISOString()}. Tools called: ${toolsUsed.length ? toolsUsed.join(', ') : 'none'}.\n`;
}

// The recorded reads for the conversation the turn's tools ran under, or { reads: null, why } when they cannot be known.
async function fetchReads(client, conversationId) {
  if (!conversationId) return { reads: null, why: 'the answer carried no conversation id' };
  try {
    const ep = resolveEndpoint('research.reads', { conversation: conversationId });
    const body = await client.get(ep.path, { service: ep.service });
    if (!body || !Array.isArray(body.reads)) return { reads: null, why: 'the reads route returned no reads list' };
    return { reads: body.reads, why: null };
  } catch (err) {
    return { reads: null, why: (err && err.message) || 'the reads route failed' };
  }
}

export function registerResearchCommands(program, ctx) {
  const { client } = ctx;
  const r = program.command('research').description('Governed web research settings');
  const d = r.command('domains').description('Trusted research domains: hosts agents may read after a web search (org setting)');

  d.command('list', { isDefault: true })
    .description('Show the effective trusted research list and where it comes from')
    .action(async () => {
      const { list, source } = await effective(client);
      process.stdout.write(`source: ${source}\n`);
      for (const e of list) process.stdout.write(`  ${e}\n`);
    });

  d.command('add <domain>')
    .description('Add a domain (or host/path-prefix; a leading = means exact host only) to the org list (human org admin)')
    .action(async (domain) => {
      const dom = cleanDomain(domain);
      if (!dom) { process.stderr.write(`Not added: "${domain}" is not a domain name (IP literals are never trusted)\n`); process.exitCode = 1; return; }
      const { list } = await effective(client);
      if (list.includes(dom)) { process.stdout.write(`${dom} is already on the list\n`); return; }
      await writeTrustedDomains(client, [...list, dom]);
      process.stdout.write(`added ${dom} (${list.length + 1} entries, org setting)\n`);
    });

  d.command('remove <domain>')
    .description('Remove a domain from the org list (human org admin)')
    .action(async (domain) => {
      const dom = cleanDomain(domain);
      const { list } = await effective(client);
      if (!dom || !list.includes(dom)) { process.stderr.write(`Not removed: ${domain} is not on the list\n`); process.exitCode = 1; return; }
      const next = list.filter((e) => e !== dom);
      if (!next.length) { process.stderr.write('Not removed: that would empty the list, which means the built-in default. Add another entry first.\n'); process.exitCode = 1; return; }
      await writeTrustedDomains(client, next);
      process.stdout.write(`removed ${dom} (${next.length} entries, org setting)\n`);
    });

  r.command('ask <question...>')
    .description('Ask the research agent a question; prints the answer and the sources it cited (--save keeps it as a NotesQ note)')
    .option('--save', 'save the answer and sources as a NotesQ note')
    .option('--collection <name>', 'NotesQ collection for --save', 'research')
    .action(async (words, options) => {
      if (ctx.auth && ctx.auth.requireAuth) ctx.auth.requireAuth();
      const question = words.join(' ').trim();
      if (!question) throw new QuoxError('Ask a question: quox research ask "<question>"', 2);
      const g = program.opts();
      const json = g.output === 'json' || g.json === true;

      const { data, sessionId } = await sendOneShot(client, { message: question, agent: RESEARCH_AGENT });
      const raw = data && (data.result ?? data.response ?? data.text);
      const answer = typeof raw === 'string' ? raw : '';
      if (!answer.trim()) throw new QuoxError(`The research agent returned no answer${data && data.error ? ` (${data.error})` : ''}.`, 1);
      const toolsUsed = Array.isArray(data.tools_used) ? [...new Set(data.tools_used.map((t) => (typeof t === 'string' ? t : t && (t.name || t.tool))).filter(Boolean))] : [];
      const agent = data.agent_used || RESEARCH_AGENT;
      const sources = extractSources(answer);
      // QINTEL-3: the conversation key the tools ran under (the Claude CLI path's session_id is its own resume UUID).
      const conversationId = (data && data.conversation_id) || sessionId || null;
      const readsResult = await fetchReads(client, conversationId);
      const split = readsResult.reads ? splitSources(sources, readsResult.reads) : null;

      let note = null;
      if (options.save) {
        const ep = resolveEndpoint('notesq.notes.create');
        const saved = await client.post(ep.path, {
          service: ep.service,
          body: { scope: 'org', markdown: noteMarkdown({ question, answer, sources, toolsUsed, agent, split }), properties: { collection: options.collection, tags: ['research'] } },
        });
        note = saved && saved.note;
        if (!note || !note.id) throw new QuoxError('NotesQ returned no note id: the answer was not saved.', 1);
      }

      if (json) {
        console.log(JSON.stringify({
          question, agent, answer, sources, tools_used: toolsUsed, conversation_id: conversationId, note,
          reads_status: split ? 'proven' : 'unavailable',
          ...(split ? { read: split.read, cited_not_read: split.citedNotRead } : { reads_unavailable_reason: readsResult.why }),
        }, null, 2));
        return;
      }
      console.log(answer.trim());
      console.log('');
      if (split) {
        if (!split.read.length && !split.citedNotRead.length) console.log('Sources: none. The agent cited no URL and no read is recorded for this conversation.');
        if (split.read.length) {
          console.log(`READ (${split.read.length} pages proven read: a web_read is recorded for each, with its evidence envelope):`);
          split.read.forEach((r, i) => console.log(`  ${i + 1}. ${r.url}${r.final_url && sameUrlKey(r.final_url) !== sameUrlKey(r.url) ? ` -> ${r.final_url}` : ''}  [${envLabel(r)}]`));
        }
        if (split.citedNotRead.length) {
          console.log(`CITED BUT NOT READ (${split.citedNotRead.length} URLs cited in the answer with no recorded web_read: not proven read, check the answer text):`);
          split.citedNotRead.forEach((u, i) => console.log(`  ${i + 1}. ${u}`));
        }
      } else if (sources.length) {
        console.log(`Sources (${sources.length} URLs cited in the answer; ${BLANKET_CAVEAT}):`);
        sources.forEach((u, i) => console.log(`  ${i + 1}. ${u}`));
        if (conversationId) console.log(`Recorded reads could not be checked: ${readsResult.why}.`);
      } else {
        console.log('Sources: none. The agent cited no URL in its answer.');
      }
      const ranSearch = toolsUsed.includes('web_search');
      console.log(`Tools called: ${toolsUsed.length ? toolsUsed.join(', ') : 'none'}${ranSearch ? ' (called, not necessarily successful: read the answer)' : ' (web_search did not run on this turn)'}`);
      if (agent !== RESEARCH_AGENT) console.log(`Answered by: ${agent}`);
      if (note) console.log(`Saved note ${note.id} in collection ${options.collection}.`);
    });
}
