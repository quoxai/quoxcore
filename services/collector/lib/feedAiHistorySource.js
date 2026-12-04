/**
 * feedAiHistorySource.js — The Feed's AI-history ingester (BRAIN2-NIGHT2).
 * Routes user-uploaded ChatGPT/Claude/Gemini/Perplexity chat exports into
 * Qortex as raw retrievable notes (source_type 'ai_history'). QuoxDream
 * distills this raw layer downstream, later — this module is intentionally
 * a near-zero-transform ingest, mirroring feedMemorySource.js/
 * feedTranscriptSource.js's dependency-injection style so it is fully unit
 * testable without a live collector or brain.
 *
 * INPUT SHAPE: unlike feedTranscriptSource.js (reads host files itself),
 * this ingester takes an already-parsed array of conversations, each
 * matching src/services/chatgptImporter.js's normalizeConversation() shape:
 * `{ id, title, messages: [{ role, content, timestamp }], metadata: { createTime, ... } }`.
 * The browser (or a future collector-side import route) is responsible for
 * parsing the raw export file into this shape before calling ingestAiHistory.
 *
 * SECRET SAFETY: this is external, user-supplied data, not Quox's own
 * generated content — a chat export can contain anything the user pasted
 * into ChatGPT/Claude/Gemini/Perplexity, including live credentials.
 * redactSecrets() runs over every message body before it is ever rendered
 * into a doc, matching feedExcludeRegistry.js's secret vocabulary (secret,
 * credential, api_key, password, token) plus content-shaped patterns
 * (sk-... API keys, Bearer tokens, PEM private key blocks) that a
 * name-based column registry cannot catch because this is free text, not a
 * known db column. A conversation is never dropped wholesale for
 * containing a secret — only the offending substring is masked, so the
 * surrounding legitimate context survives.
 *
 * ONE-SHOT IMPORT, NO WATERMARK: unlike feedMemorySource.js/
 * feedTranscriptSource.js (autopilot loop, ticked repeatedly, watermarked
 * so each tick only pushes what's new), this ingester is user-triggered
 * once per uploaded export file. There is no "next tick" to watermark
 * against. Re-running the same export (the user re-uploads the same file,
 * or uploads an export that overlaps a previous one) is guarded instead by
 * an in-batch dedup key (conversation id, or title+createTime if the
 * source didn't supply a stable id) — see dedupeConversations() — and, across
 * calls, by the brain itself: each conversation lands at a stable relPath
 * (ai_history/<source>/<id>.md), so a re-import in a LATER call updates the
 * same note in place (quoxbrain upsertNote ON CONFLICT) rather than adding a
 * copy. An identical re-import is skipped; one whose content changed stamps
 * notes.revised_at, while notes.ingested_at keeps the first arrival
 * (QORTEX-VNEXT P3). A conversation whose export carried no stable id can
 * still land twice: the browser parser then generates a fresh id per parse
 * (importShared.generateId), so each upload gets a new relPath.
 *
 * SOURCE URL (QORTEX-VNEXT P3): conversationSourceUrl() passes the export's own
 * http(s) url/link as the note's sourceUrl, or builds https://chatgpt.com/c/<id>
 * from a ChatGPT conversation id the export carried. A parser-generated id, any
 * other source without a link, or no id leaves it out; no URL is invented.
 */

'use strict';

const brainFeedClient = require('./brainFeedClient.js');

// BRAIN2-FABLE11 (deliberately no deletion propagation): each call is a one-shot
// user-supplied export (possibly partial or overlapping), so a conversation
// absent from a later upload is not evidence it was deleted at the provider;
// tombstoning on that basis would erase history the user chose to import.
const SOURCE_TYPE = 'ai_history';
const VAULT_NAME = 'AI History';
const DEFAULT_MAX_ITEMS = 500;
const VALID_SOURCES = ['chatgpt', 'claude', 'gemini', 'perplexity'];

const REDACTED_PLACEHOLDER = '[REDACTED]';

// Content-shaped secret patterns (the values themselves, not column names —
// feedExcludeRegistry.js's SECRET_WORDS are table/column identifiers and
// don't apply to free-text chat bodies). Each captures the label + value so
// the label can stay visible ("password=" is useful context) while the
// value is masked.
const SECRET_PATTERNS = [
  // OpenAI/Anthropic/generic API keys: sk-..., sk-ant-..., sk-proj-...
  /\bsk-[a-zA-Z0-9_-]{10,}\b/g,
  // Bearer tokens
  /\bBearer\s+[a-zA-Z0-9._-]{10,}\b/gi,
  // password=/secret=/api_key=/apikey= style assignments (keep the label, mask the value)
  /\b(password|secret|api_key|apikey)\s*[:=]\s*["']?[^\s"']{3,}["']?/gi,
  // AWS access key IDs (AKIA long-term, ASIA temporary)
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // GitHub tokens (ghp_ personal, gho_/ghu_/ghs_/ghr_ oauth/app/refresh)
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // Slack tokens (xoxb/xoxa/xoxp/xoxr/xoxs)
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gi,
  // PEM private key blocks
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // Hardening (BRAIN2-FABLE12): JWTs (header always starts eyJ)
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  // Stripe secret/restricted keys and webhook signing secrets
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\bwhsec_[A-Za-z0-9]{10,}\b/g,
  // Twilio account SIDs (AC), API keys (SK) and auth_token assignments (32 hex)
  /\b(?:AC|SK)[0-9a-f]{32}\b/g,
  /auth_?token\s*[:=]\s*["']?[0-9a-f]{32}\b["']?/gi,
  // Credentials embedded in connection URLs: mask only the password, keep scheme/user/host
  /(?<=\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:@\/]+:)[^\s@\/]+(?=@)/gi,
  // PGP private key blocks (OpenSSH blocks are already covered by the PEM pattern)
  /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?-----END PGP PRIVATE KEY BLOCK-----/g,
];

/**
 * Masks secret-shaped substrings in `text` with a `[REDACTED]` placeholder,
 * leaving the rest of the text (including any assignment label like
 * "password=") intact. Never throws; a non-string input renders as ''.
 *
 * @param {string} text
 * @returns {string}
 */
function redactSecrets(text) {
  let str = String(text == null ? '' : text);
  for (const pattern of SECRET_PATTERNS) {
    str = str.replace(pattern, (match) => {
      const labelMatch = match.match(/^(password|secret|api_key|apikey)\s*[:=]\s*/i);
      return labelMatch ? `${labelMatch[0]}${REDACTED_PLACEHOLDER}` : REDACTED_PLACEHOLDER;
    });
  }
  return str;
}

/**
 * True if redacting `text` changed it, i.e. at least one secret pattern
 * fired — used to tally `result.redacted` per conversation.
 */
function containsSecret(text) {
  return redactSecrets(text) !== String(text == null ? '' : text);
}

/**
 * Renders a normalized conversation's messages as readable "role: content"
 * turns, one per line-pair, secrets already redacted per-message so a
 * redaction never bleeds across message boundaries.
 */
function renderMessage(m) {
  return `${m.role || 'unknown'}: ${redactSecrets(m.content)}`;
}

function renderMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map(renderMessage).join('\n\n');
}

// QORTEX-VNEXT P3: the export's speaker labels mapped to the brain's author roles. The person who made the export
// is the human; the chat model is the assistant; anything else (system prompts, tools, odd labels) stays unknown.
const HUMAN_LABELS = new Set(['user', 'human', 'me']);
const ASSISTANT_LABELS = new Set(['assistant', 'model', 'ai', 'bot', 'chatgpt', 'claude', 'gemini', 'perplexity']);
function authorRole(label) {
  const l = String(label || '').trim().toLowerCase();
  if (HUMAN_LABELS.has(l)) return 'human';
  if (ASSISTANT_LABELS.has(l)) return 'assistant';
  return 'unknown';
}
const validTime = (t) => (typeof t === 'string' && t && Number.isFinite(Date.parse(t)) ? t : null);

// One segment per message: the exact rendered text (so the brain can match it against the body), its speaker and time.
function renderSegments(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => ({ role: authorRole(m.role), saidAt: validTime(m.timestamp), text: renderMessage(m) }));
}

/**
 * Stable identity key for a normalized conversation: prefers `id` (chat
 * exports carry a stable conversation/message id); falls back to
 * title+createTime when `id` is missing so a source without stable ids
 * still identifies reasonably. Used for the push-vault relPath only — see
 * dedupeConversations() for the actual dedup decision, which checks BOTH
 * id and title+createTime independently (a re-export can carry a fresh id
 * for the same conversation, or the same id with a re-titled export).
 */
function conversationKey(conversation) {
  if (conversation?.id) return `id:${conversation.id}`;
  const title = conversation?.title || '';
  const createTime = conversation?.metadata?.createTime || '';
  return `title:${title}|createTime:${createTime}`;
}

function titleTimeKey(conversation) {
  const title = conversation?.title || '';
  const createTime = conversation?.metadata?.createTime || '';
  return `title:${title}|createTime:${createTime}`;
}

/**
 * Drops later duplicates from `conversations`, preserving first-seen
 * order. A conversation is a duplicate of an earlier one if EITHER its
 * `id` matches an earlier conversation's id, OR its title+createTime pair
 * matches an earlier conversation's title+createTime — matching on
 * either is enough, since a re-run of the same export can resurface the
 * same conversation under a regenerated id while keeping the same title
 * and original creation time. See module header's ONE-SHOT IMPORT note for
 * what this in-batch guard does and does not catch.
 */
function dedupeConversations(conversations) {
  const seenIds = new Set();
  const seenTitleTime = new Set();
  const unique = [];
  let skipped = 0;
  for (const conversation of conversations) {
    const id = conversation?.id;
    const ttKey = titleTimeKey(conversation);
    // BRAIN2-W5 046: a conversation with a stable id is identified by that id
    // alone; title+createTime only identifies id-less conversations (distinct
    // chats routinely share a title and an absent createTime).
    const isDuplicate = id ? seenIds.has(id) : seenTitleTime.has(ttKey);
    if (isDuplicate) {
      skipped++;
      continue;
    }
    if (id) seenIds.add(id);
    else seenTitleTime.add(ttKey);
    unique.push(conversation);
  }
  return { unique, skipped };
}

/**
 * Renders one normalized conversation into a push-ingest document. Body is
 * the messages joined as "role: content" turns (redacted); provenance
 * (source, original createTime) is carried in `tags` the way
 * feedMemorySource.js/feedTranscriptSource.js tag their docs via `kind` +
 * `sourceType`, plus a `tags` array here for the extra source/createTime
 * provenance this source needs.
 *
 * @returns {{doc: object, hadSecret: boolean}}
 */
// QORTEX-VNEXT P3 import gate (VULCAN FND_01M7N5K0FVDYSJZV8H3965DCXG): the person who imported the export, as the
// collector knows them (passed in by the route from the signed-in caller, never read from the export). One line, no
// control characters, so it can never break out of the metadata block it is written into.
const SOURCE_LABELS = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', perplexity: 'Perplexity' };
function cleanImporter(value) {
  // eslint-disable-next-line no-control-regex
  const s = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, 200);
}

// Frontmatter (stored by the brain as note metadata) plus a readable header line. The speaker segments only cover
// the transcript at the end of the body, so this prefix never changes how speakers are chunked.
function provenancePrefix(source, importedBy) {
  const by = cleanImporter(importedBy);
  if (!by) return '';
  const label = SOURCE_LABELS[source] || source;
  return `---\nimported_from: ${JSON.stringify(source)}\nimported_by: ${JSON.stringify(by)}\n---\n`
    + `_Imported from ${label} by ${by}._\n\n`;
}

// ChatGPT conversation ids in an export are UUIDs; the browser parser's fallback (importShared.generateId) is
// "import_<time><rand>", which names no real conversation, so it never becomes a link.
const CHATGPT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function httpUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch { return null; }
}

function conversationSourceUrl(conversation, source) {
  const given = httpUrl(conversation?.url) || httpUrl(conversation?.link) || httpUrl(conversation?.metadata?.url);
  if (given) return given;
  const id = typeof conversation?.id === 'string' ? conversation.id : '';
  if (source === 'chatgpt' && CHATGPT_ID_RE.test(id)) return `https://chatgpt.com/c/${id}`;
  return null;
}

function renderConversationDoc(conversation, source, { importedBy } = {}) {
  const body = renderMessages(conversation.messages);
  const rawTitle = conversation.title || conversation.id || 'Untitled conversation';
  // BRAIN2-W5 047: the title lands in note metadata and body, so it is
  // redacted like every message.
  const title = redactSecrets(rawTitle);
  const hadSecret = (conversation.messages || []).some((m) => containsSecret(m.content)) || containsSecret(rawTitle);
  // QORTEX-VNEXT P3: no export time falls back to the earliest message time, then to nothing (never "now").
  const msgTimes = (conversation.messages || []).map((m) => validTime(m && m.timestamp)).filter(Boolean).sort();
  const createTime = conversation?.metadata?.createTime || msgTimes[0] || null;
  const sourceUrl = conversationSourceUrl(conversation, source);

  const doc = {
    relPath: `ai_history/${source}/${conversation.id || conversationKey(conversation)}.md`,
    content: `${provenancePrefix(source, importedBy)}# ${title}\n\n${body}`,
    title,
    kind: 'ai_history_conversation',
    sourceType: SOURCE_TYPE,
    ...(createTime ? { occurredAt: createTime } : {}),
    ...(sourceUrl ? { sourceUrl } : {}),
    tags: [source, 'ai_history'],
    segments: renderSegments(conversation.messages),
  };

  return { doc, hadSecret };
}

/**
 * Ingests an array of already-normalized AI-chat-export conversations
 * (see module header for the expected shape) into the "AI History" push
 * vault. One-shot, user-triggered (no watermark — see module header),
 * bounded to `maxItems` conversations, deduped within the batch, every
 * message secret-redacted before render.
 *
 * @param {string} orgId
 * @param {{
 *   conversations: Array<{id?:string, title?:string, messages: Array<{role:string, content:string, timestamp?:string|null}>, metadata?: {createTime?:string}}>,
 *   source: 'chatgpt'|'claude'|'gemini'|'perplexity',
 *   userId?: string,
 *   maxItems?: number,
 *   vaultScope?: string,
 *   importedBy?: string,           // the signed-in person importing (route-supplied), stamped on every doc
 * }} opts
 * @param {{
 *   ensurePushVaultFn?: Function,   // defaults to brainFeedClient.ensurePushVault
 *   pushDocumentsFn?: Function,     // defaults to brainFeedClient.pushDocuments
 *   fetchImpl?: Function,           // forwarded to the brain client (test injection)
 * }} [deps]
 * @returns {Promise<{ok: boolean, pushed: number, skipped: number, redacted: number, error: string|null}>}
 */
async function ingestAiHistory(orgId, opts = {}, deps = {}) {
  const result = { ok: false, pushed: 0, skipped: 0, redacted: 0, error: null };

  const {
    ensurePushVaultFn = brainFeedClient.ensurePushVault,
    pushDocumentsFn = brainFeedClient.pushDocuments,
    fetchImpl,
  } = deps;

  const {
    conversations,
    source,
    userId,
    maxItems = DEFAULT_MAX_ITEMS,
    vaultScope = 'user',
    importedBy,
  } = opts;

  if (!VALID_SOURCES.includes(source)) {
    result.error = `unsupported source "${source}" (expected one of ${VALID_SOURCES.join(', ')})`;
    console.error(`[FeedAiHistorySource] org=${orgId}: ${result.error}`);
    return result;
  }

  if (!Array.isArray(conversations) || conversations.length === 0) {
    result.ok = true;
    return result;
  }

  if (vaultScope === 'user' && !userId) {
    result.error = 'user scope import requires a userId';
    console.error(`[FeedAiHistorySource] org=${orgId}: ${result.error}`);
    return result;
  }

  try {
    const { unique, skipped: dedupSkipped } = dedupeConversations(conversations);
    const bounded = unique.slice(0, maxItems);
    if (unique.length > bounded.length) result.truncated = `${unique.length - bounded.length} of ${unique.length} conversation(s) not imported (maxItems=${maxItems}), re-send them`;

    const docs = [];
    let redacted = 0;
    for (const conversation of bounded) {
      const { doc, hadSecret } = renderConversationDoc(conversation, source, { importedBy });
      docs.push(doc);
      if (hadSecret) redacted++;
    }

    result.skipped = dedupSkipped;
    result.redacted = redacted;

    if (docs.length === 0) {
      result.ok = true;
      return result;
    }

    const vaultId = await ensurePushVaultFn(orgId, VAULT_NAME, { scope: vaultScope, userId, fetchImpl });
    if (!vaultId) {
      result.error = 'ensurePushVault returned no vaultId';
      console.error(`[FeedAiHistorySource] org=${orgId}: ${result.error}`);
      return result;
    }

    const pushResult = await pushDocumentsFn(orgId, vaultId, docs, { userId, fetchImpl });
    if (pushResult?.error) {
      result.error = pushResult.error;
      console.error(`[FeedAiHistorySource] org=${orgId}: push failed — ${pushResult.error}`);
      return result;
    }

    result.pushed = docs.length;
    result.ok = true;
    return result;
  } catch (err) {
    result.error = `ingest failed — ${err.message}`;
    console.error(`[FeedAiHistorySource] org=${orgId}: ${result.error}`);
    return result;
  }
}

module.exports = {
  ingestAiHistory,
  redactSecrets,
  containsSecret,
  renderMessages,
  renderConversationDoc,
  conversationKey,
  dedupeConversations,
  SOURCE_TYPE,
  VAULT_NAME,
  VALID_SOURCES,
  DEFAULT_MAX_ITEMS,
};
