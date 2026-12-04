/**
 * QORTEX-VNEXT P3 (rung 1): parse an AI chat export in the CLI for `quox brain import-chat`.
 *
 * Output is the shape the collector's POST /api/feed/ai-history takes (services/collector/lib/feedAiHistorySource.js,
 * the same shape as src/services/chatgptImporter.js normalizeConversation()):
 *   { id, title, messages: [{ role: 'user'|'assistant', content, timestamp: ISO|null }], metadata: { createTime, updateTime, model } }
 * Who said what (role) and when (timestamp) are kept per message: the collector turns them into speaker segments, which is
 * what `quox brain first` answers from. This is a port, not an import from src/ (the CLI ships on its own).
 *
 * Formats:
 *   chatgpt_mapping  ChatGPT conversations.json (array, { conversations }, or one conversation): a `mapping` tree. The current
 *                    branch is followed from `current_node` up to the root, so a regenerated (abandoned) reply is not
 *                    imported; without `current_node` the messages are ordered by time.
 *   claude           Claude export: `chat_messages` with sender human|assistant.
 *   messages         A plain `{ messages: [{ role, content, timestamp }] }` list (any provider; needs --source).
 *   gemini_activity  Google Takeout "My Activity" for Gemini Apps (MyActivity.json; older ones say "Bard"): one item per
 *                    prompt, so it is grouped into one conversation per day (see normalizeGeminiActivity).
 *   perplexity_markdown  A Perplexity thread exported as Markdown (one thread per file, no times in it).
 * Only the person's and the assistant's turns are kept; system and tool turns, and non-text parts, are dropped. An
 * attached file is kept as a line "[attachment: <name>]" in its turn (the file itself is never fetched).
 */

// The collector's per-request cap (services/collector/lib/feedApiHandlers.js MAX_CONVERSATIONS_PER_REQUEST).
export const AI_HISTORY_BATCH_MAX = 200;
export const AI_HISTORY_SOURCES = ['chatgpt', 'claude', 'gemini', 'perplexity'];
export const AI_HISTORY_SCOPES = ['user', 'org'];

const HUMAN = new Set(['user', 'human', 'me']);
const ASSISTANT = new Set(['assistant', 'model', 'ai', 'bot']);
const speaker = (label) => {
  const l = String(label || '').trim().toLowerCase();
  if (HUMAN.has(l)) return 'user';
  if (ASSISTANT.has(l)) return 'assistant';
  return null;
};

// Epoch seconds (number or numeric string) or a date string to ISO; anything else is null, never "now".
export function toIso(t) {
  if (t === null || t === undefined || t === '') return null;
  let ms;
  if (typeof t === 'number') ms = t * 1000;
  else if (typeof t === 'string' && /^\d+(\.\d+)?$/.test(t.trim())) ms = Number(t) * 1000;
  else if (typeof t === 'string') ms = Date.parse(t);
  else return null;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!content || typeof content !== 'object') return '';
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : ''))).filter(Boolean).join('\n');
  if (Array.isArray(content.parts)) return content.parts.filter((p) => typeof p === 'string').join('\n');
  if (typeof content.text === 'string') return content.text;
  return '';
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', pound: '£', euro: '€', copy: '©', reg: '®',
  trade: '™', hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    const v = ENTITIES[e.toLowerCase()];
    return v === undefined ? whole : v;
  });
}

// Remove <script>/<style> blocks with their content by scanning with indexOf: linear on any input, where a lazy
// backreference regex is quadratic on many unclosed openers (VULCAN on 8b022d34c). An unclosed block runs to the end.
function dropScriptStyle(html) {
  const lower = html.toLowerCase();
  // The next opener of each kind, found again only once the scan passes it, so the whole input is walked once.
  // An opener must be followed by '>', whitespace or '/', so <styled> or <scripture> are not swallowed.
  const nextOpener = (tag, from) => {
    for (let k = lower.indexOf(tag, from); k !== -1; k = lower.indexOf(tag, k + 1)) {
      const c = lower[k + tag.length];
      if (c === undefined || c === '>' || c === '/' || /\s/.test(c)) return k;
    }
    return -1;
  };
  let out = '';
  let i = 0;
  let s = nextOpener('<script', 0);
  let t = nextOpener('<style', 0);
  for (;;) {
    if (s !== -1 && s < i) s = nextOpener('<script', i);
    if (t !== -1 && t < i) t = nextOpener('<style', i);
    const start = s === -1 ? t : t === -1 ? s : Math.min(s, t);
    if (start === -1) return out + html.slice(i);
    const close = start === s ? '</script>' : '</style>';
    out += html.slice(i, start);
    const end = lower.indexOf(close, start);
    if (end === -1) return out;
    i = end + close.length;
  }
}

// Bidi overrides and isolates, zero-width and other invisible format characters, and C0/C1 controls except tab and
// line break: decoded entities (&#x202E; and friends) must not carry them into brain text.
const HIDDEN_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

/** HTML to plain text: block tags become line breaks, list items "- ", other tags go, entities are decoded.
 * Every tag pattern uses [^<>]* so a run of unclosed tags is linear, not quadratic. */
export function stripHtml(html) {
  return decodeEntities(dropScriptStyle(String(html || ''))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^<>]*>/gi, '\n- ')
    .replace(/<\/?(p|div|h[1-6]|ul|ol|li|tr|table|pre|blockquote|section|article)\b[^<>]*>/gi, '\n')
    .replace(/<[^<>]*>/g, ''))
    .replace(HIDDEN_CHARS, '')
    .split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
}

// "[attachment: <name>]" lines, each name once, in the order seen.
function attachmentLines(names) {
  const seen = new Set();
  const out = [];
  for (const n of names) {
    const name = typeof n === 'string' ? n.trim() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(`[attachment: ${name}]`);
  }
  return out;
}
const fileNames = (list, ...keys) => (Array.isArray(list) ? list : [])
  .map((f) => (typeof f === 'string' ? f : (f && keys.map((k) => f[k]).find((v) => typeof v === 'string' && v.trim())) || ''));
const withAttachments = (text, names) => [text, ...attachmentLines(names)].filter(Boolean).join('\n');

function kindOf(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  if (c.mapping && typeof c.mapping === 'object') return 'chatgpt_mapping';
  if (Array.isArray(c.chat_messages)) return 'claude';
  if (Array.isArray(c.messages)) return 'messages';
  return null;
}

function mappingNodes(mapping, currentNode) {
  if (currentNode && mapping[currentNode]) {
    const chain = [];
    const seen = new Set();
    let id = currentNode;
    while (id && mapping[id] && !seen.has(id)) {
      seen.add(id);
      chain.push(mapping[id]);
      id = mapping[id].parent;
    }
    return chain.reverse();
  }
  return Object.values(mapping)
    .filter((n) => n && n.message)
    .sort((a, b) => (Number(a.message.create_time) || 0) - (Number(b.message.create_time) || 0));
}

function normalizeMapping(c) {
  const messages = [];
  let model = null;
  for (const node of mappingNodes(c.mapping, c.current_node)) {
    const m = node && node.message;
    if (!m) continue;
    const role = speaker(m.author && m.author.role);
    const content = withAttachments(textOf(m.content).trim(), fileNames(m.metadata && m.metadata.attachments, 'name'));
    if (!role || !content) continue;
    if (!model && m.metadata && m.metadata.model_slug) model = m.metadata.model_slug;
    messages.push({ role, content, timestamp: toIso(m.create_time) });
  }
  return {
    id: c.id || c.conversation_id || null,
    title: c.title || null,
    messages,
    metadata: { createTime: toIso(c.create_time), updateTime: toIso(c.update_time), model: c.default_model_slug || model || null },
  };
}

function normalizeClaude(c) {
  const messages = [];
  for (const m of c.chat_messages) {
    const role = speaker(m && m.sender);
    const text = textOf(m && (m.text !== undefined && m.text !== '' ? m.text : m.content)).trim();
    const content = withAttachments(text, [...fileNames(m && m.attachments, 'file_name', 'name'), ...fileNames(m && m.files, 'file_name', 'name')]);
    if (!role || !content) continue;
    messages.push({ role, content, timestamp: toIso(m.created_at) });
  }
  return {
    id: c.uuid || c.id || null,
    title: c.name || c.title || null,
    messages,
    metadata: { createTime: toIso(c.created_at), updateTime: toIso(c.updated_at), model: c.model || null },
  };
}

function normalizeMessages(c) {
  const messages = [];
  for (const m of c.messages) {
    const role = speaker(m && (m.role || m.sender || m.author));
    const content = textOf(m && m.content).trim();
    if (!role || !content) continue;
    messages.push({ role, content, timestamp: toIso(m.timestamp ?? m.created_at ?? m.create_time) });
  }
  return {
    id: c.id || c.conversation_id || null,
    title: c.title || c.name || null,
    messages,
    metadata: { createTime: toIso(c.create_time ?? c.created_at ?? c.createTime), updateTime: toIso(c.update_time ?? c.updated_at), model: c.model || null },
  };
}

// Google Takeout My Activity: an item belongs to Gemini when its header or products name Gemini Apps (or Bard, its old name).
const GEMINI_PRODUCTS = new Set(['gemini apps', 'gemini', 'bard']);
const isActivityItem = (x) => !!x && typeof x === 'object' && !Array.isArray(x) && typeof x.title === 'string'
  && (typeof x.header === 'string' || Array.isArray(x.products));
const isGeminiItem = (x) => GEMINI_PRODUCTS.has(String(x.header || '').trim().toLowerCase())
  || (Array.isArray(x.products) && x.products.some((p) => GEMINI_PRODUCTS.has(String(p).trim().toLowerCase())));
function isGeminiActivity(data) {
  return Array.isArray(data) && data.length > 0 && data.every(isActivityItem) && data.some(isGeminiItem);
}

/**
 * Gemini Apps My Activity has no conversation id: every item is one prompt ("Prompted <text>") with its time and the
 * response as HTML (safeHtmlItem; some exports put it in subtitles). So the items are grouped into one conversation per
 * UTC day ("gemini-YYYY-MM-DD"), oldest first, each item giving a user turn (the prompt) and an assistant turn (the
 * response, HTML stripped), both at the item's time. Items without a time go in one "gemini-undated" conversation with
 * null times. Items that are not prompts ("Used Gemini Apps", feedback) and other products are dropped.
 */
function normalizeGeminiActivity(items) {
  const days = new Map();
  let empty = 0;
  for (const item of items) {
    if (!isGeminiItem(item)) continue;
    const at = toIso(item.time);
    const key = at ? at.slice(0, 10) : 'undated';
    if (!days.has(key)) days.set(key, []);
    const m = /^Prompted\s+([\s\S]*)$/.exec(item.title.trim());
    if (!m) continue;
    days.get(key).push({ at, item, prompt: decodeEntities(m[1]).trim() });
  }
  const keys = [...days.keys()].sort((a, b) => (a === 'undated') - (b === 'undated') || a.localeCompare(b));
  const conversations = [];
  for (const key of keys) {
    const entries = days.get(key).sort((a, b) => (a.at || '').localeCompare(b.at || ''));
    const messages = [];
    for (const { at, item, prompt } of entries) {
      const user = withAttachments(prompt, fileNames(item.attachedFiles, 'name', 'file_name'));
      if (user) messages.push({ role: 'user', content: user, timestamp: at });
      const html = (Array.isArray(item.safeHtmlItem) ? item.safeHtmlItem : []).map((h) => (h && h.html) || '').filter(Boolean).join('\n');
      const reply = html ? stripHtml(html) : (Array.isArray(item.subtitles) ? item.subtitles : [])
        .map((st) => stripHtml((st && st.name) || '')).filter(Boolean).join('\n');
      if (reply) messages.push({ role: 'assistant', content: reply, timestamp: at });
    }
    if (messages.length === 0) { empty++; continue; }
    conversations.push({
      id: `gemini-${key}`,
      title: key === 'undated' ? 'Gemini Apps, undated prompts' : `Gemini Apps, ${key}`,
      messages,
      metadata: { createTime: entries.length && entries[0].at ? entries[0].at : null, updateTime: null, model: null },
    });
  }
  return { format: 'gemini_activity', source: 'gemini', conversations, empty };
}

// Perplexity has no bulk data export; a single thread exports as Markdown. That export starts with the Perplexity logo
// image, has each question as a "# " heading followed by its answer, "⁂" dividers and "[^n_m]" source footnotes, and no
// times. A thread written as "## User" / "## Answer" sections is read too.
const PPLX_USER = /^##\s+(user|you|question|query)\s*:?\s*$/i;
const PPLX_ASSISTANT = /^##\s+(assistant|answer|perplexity|ai|response)\s*:?\s*$/i;
function looksLikePerplexityMarkdown(text) {
  const t = text.trim();
  if (!t || t[0] === '{' || t[0] === '[') return false;
  if (/perplexity\.ai\/pplx-/i.test(t) || /⁂/.test(t)) return /^#\s+\S/m.test(t);
  const lines = t.split(/\r?\n/);
  return lines.some((l) => PPLX_USER.test(l.trim())) && lines.some((l) => PPLX_ASSISTANT.test(l.trim()));
}

function cleanPerplexity(text) {
  return text
    .split('\n')
    .filter((l) => !/^\s*\[\^\d+(_\d+)?\]:/.test(l) && !/^\s*<div[^>]*>\s*⁂\s*<\/div>\s*$/.test(l) && !/^\s*⁂\s*$/.test(l)
      && !/^\s*-{3,}\s*$/.test(l) && !/^\s*<img\b[^>]*>\s*$/i.test(l))
    .join('\n')
    .replace(/\s*\[\^\d+(_\d+)?\]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizePerplexityMarkdown(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const sections = lines.some((l) => PPLX_USER.test(l.trim()));
  const turns = [];
  let title = null;
  let cur = null;
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const t = line.trim();
    if (!fenced && sections && PPLX_USER.test(t)) { cur = { role: 'user', lines: [] }; turns.push(cur); continue; }
    if (!fenced && sections && PPLX_ASSISTANT.test(t)) { cur = { role: 'assistant', lines: [] }; turns.push(cur); continue; }
    const h1 = !fenced && /^#\s+(.+)$/.exec(line);
    if (h1 && sections && !cur) { title = title || h1[1].trim(); continue; }
    if (h1 && !sections) {
      turns.push({ role: 'user', lines: [h1[1]] });
      cur = { role: 'assistant', lines: [] };
      turns.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  const messages = turns
    .map((x) => ({ role: x.role, content: cleanPerplexity(x.lines.join('\n')), timestamp: null }))
    .filter((m) => m.content);
  const firstUser = messages.find((m) => m.role === 'user');
  const conversation = {
    id: null,
    title: title || (firstUser ? firstUser.content.split('\n')[0].slice(0, 200) : null),
    messages,
    metadata: { createTime: null, updateTime: null, model: null },
  };
  return messages.length
    ? { format: 'perplexity_markdown', source: 'perplexity', conversations: [conversation], empty: 0 }
    : { format: 'perplexity_markdown', source: 'perplexity', conversations: [], empty: 1 };
}

const NORMALIZERS = { chatgpt_mapping: normalizeMapping, claude: normalizeClaude, messages: normalizeMessages };
const SOURCE_FOR = { chatgpt_mapping: 'chatgpt', claude: 'claude', messages: null };

/**
 * Parse an export (JSON text or an already-parsed value).
 * @returns {{ format: string, source: string|null, conversations: object[], empty: number }}
 *   source is the provider the format implies (null for the plain messages form); empty counts conversations with no
 *   user or assistant text (dropped). Throws a clear Error for bad JSON or an unrecognised shape.
 */
export function parseChatExport(input) {
  let data = input;
  if (typeof input === 'string') {
    if (looksLikePerplexityMarkdown(input)) return normalizePerplexityMarkdown(input);
    try {
      data = JSON.parse(input);
    } catch (e) {
      throw new Error(`The file is not valid JSON (${e.message}). Give the conversations.json from the provider's data export, a Gemini MyActivity.json, or a Perplexity thread exported as Markdown.`);
    }
  }
  if (isGeminiActivity(data)) return normalizeGeminiActivity(data);
  let list;
  if (Array.isArray(data)) list = data;
  else if (data && Array.isArray(data.conversations)) list = data.conversations;
  else if (kindOf(data)) list = [data];
  else list = null;
  if (!list || list.length === 0) {
    throw new Error('This is not a recognised chat export: expected a ChatGPT conversations.json (conversations with a "mapping"), a Claude export ("chat_messages"), a Google Takeout Gemini Apps MyActivity.json or conversations with "messages".');
  }
  const kinds = list.map(kindOf);
  const bad = kinds.findIndex((k) => !k);
  if (bad !== -1) {
    throw new Error(`This is not a recognised chat export: conversation ${bad + 1} has no "mapping", "chat_messages" or "messages".`);
  }
  const distinct = [...new Set(kinds)];
  const format = distinct.length === 1 ? distinct[0] : 'mixed';
  const sources = [...new Set(kinds.map((k) => SOURCE_FOR[k]))];
  const source = sources.length === 1 ? sources[0] : null;
  const conversations = [];
  let empty = 0;
  list.forEach((c, i) => {
    const n = NORMALIZERS[kinds[i]](c);
    if (n.messages.length === 0) { empty++; return; }
    conversations.push(n);
  });
  return { format, source, conversations, empty };
}

export function batchConversations(list, size = AI_HISTORY_BATCH_MAX) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Counts for --dry-run and the summary line: conversations, messages, roles seen, dated messages, time span. */
export function summarizeConversations(conversations) {
  const roles = {};
  let messages = 0;
  let dated = 0;
  let first = null;
  let last = null;
  for (const c of conversations) {
    for (const m of c.messages) {
      messages++;
      roles[m.role] = (roles[m.role] || 0) + 1;
      if (m.timestamp) {
        dated++;
        if (!first || m.timestamp < first) first = m.timestamp;
        if (!last || m.timestamp > last) last = m.timestamp;
      }
    }
  }
  return { conversations: conversations.length, messages, roles, dated, first, last };
}
