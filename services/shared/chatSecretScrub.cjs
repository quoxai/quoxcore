'use strict';

/**
 * chatSecretScrub.cjs: VAULT-OAUTH P4, VULCAN V5 (binding). ONE scrub, pure (no env, no I/O), used by
 * services/collector (lib/chatSecretScrub.js: /chat, /chat/stream, steer, the public quoxchat widget /message) and
 * services/auth (routes/messages.js: the dashboard message store). The browser runs the same core from
 * src/lib/chatSecretScrub.js; the block between the scrub-core markers must stay byte-identical in both
 * (src/test/chatSecretScrubParity.test.js fails otherwise).
 *
 * A person who pastes a password, app password or API key into chat gets it replaced with `[hidden]` BEFORE the text
 * reaches the model request, an AEE envelope, memory or the transcript store, and the reply leads with
 * SECRET_HIDDEN_NOTICE (rotate it, then use the connect link). The two collector chat entry points
 * (server.js chatStreamHandler and handleCollectorChat) call scrubChatTurnInput on the request as their first act;
 * the steer route scrubs its text. Chat memory mining reads the transcript store, which is written only from the
 * scrubbed prompt.
 *
 * Shapes and thresholds (chosen so ordinary dev chat, full of SHAs, ULIDs, paths and identifiers, is left alone):
 *   - PEM private key blocks: always.
 *   - Slack: xox[abposr]- + 10 or more token chars; xapp-<digit>- + 10 or more. Always.
 *   - GitHub: ghp_/gho_/ghu_/ghs_/ghr_ + 30 or more alphanumerics (real ones are 36); github_pat_ + 40 or more. Always.
 *   - Anthropic sk-ant- + 16 or more; other sk- + 20 or more holding at least one digit and one letter
 *     (so "sk-learn" or a long hyphenated sk- word is not a key). Always.
 *   - AWS access key id AKIA + 16 upper/digits; JWT (eyJ...eyJ...sig). Always.
 *   - App passwords, four groups of four letters, one case:
 *       iCloud xxxx-xxxx-xxxx-xxxx: hidden when at least 1 group looks random;
 *       Google "xxxx xxxx xxxx xxxx": hidden when at least 1 group looks random and the message mentions a
 *       password/key word (gmail, google, app password, password, passcode, key, token, secret...), or at least
 *       2 groups look random with no such word;
 *       16 joined letters: only with such a word, and at least 1 random-looking 4-letter chunk.
 *     A group "looks random" if it has no vowel (aeiouy) or a run of 3 consonants not ending in a final s
 *     ("ends", "arts" stay English). A random 4x4 password trips this on about 97% of draws; English almost never.
 *   - Hex runs of 32 or more: only when a key word (key, token, secret, password, pass, pw, api, credential, bearer,
 *     pat, auth) sits in the 40 characters before. A bare 40-char git SHA or a sha256 receipt is never hidden.
 *   - Other base64/base64url runs: 40 or more chars, holding upper, lower and a digit, with Shannon entropy of at
 *     least 4.3 bits per char (a real key is about 5; paths and identifiers sit near 3.5 to 4). Always.
 */

// >>> scrub-core (keep byte-identical with src/lib/chatSecretScrub.js)
const HIDDEN = '[hidden]';
const SECRET_HIDDEN_NOTICE = 'That looked like a password or key, so I hid it. Please rotate it, then use the connect link instead.';

const KEY_WORD = /\b(?:pass(?:word|wd|code|phrase)?|pw|app[\s_-]?password|api[\s_-]?key|key|token|secret|credentials?|creds?|bearer|pat|auth|gmail|google|icloud)\b/i;
const HEX_KEY_WORD = /\b(?:pass(?:word|wd|code|phrase)?|pw|api[\s_-]?key|api|key|token|secret|credentials?|creds?|bearer|pat|auth)\b/i;

function looksRandomGroup(g) {
  const w = g.toLowerCase();
  if (!/[aeiouy]/.test(w)) return true;
  const m = /[^aeiouy]{3,}/.exec(w);
  if (!m) return false;
  const endsInFinalS = m.index + m[0].length === w.length && w.endsWith('s');
  return !endsInFinalS;
}
const randomCount = (groups) => groups.filter(looksRandomGroup).length;
const oneCase = (s) => s === s.toLowerCase() || s === s.toUpperCase();

function entropy(s) {
  const f = new Map();
  for (const c of s) f.set(c, (f.get(c) || 0) + 1);
  let h = 0;
  for (const n of f.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}

// Each rule: { kind, re (global), keep?(match, text, offset) -> boolean, edit?(match, text, offset) -> replacement }.
// Applied in order; earlier rules win. edit returning the match unchanged hides nothing.
const RULES = [
  { kind: 'private_key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { kind: 'slack', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: 'slack', re: /\bxapp-\d-[A-Za-z0-9-]{10,}/g },
  { kind: 'github', re: /\bgithub_pat_[A-Za-z0-9_]{40,}/g },
  { kind: 'github', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { kind: 'api_key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { kind: 'api_key', re: /\bsk-[A-Za-z0-9_-]{20,}/g, keep: (m) => /\d/.test(m.slice(3)) && /[A-Za-z]/.test(m.slice(3)) },
  { kind: 'api_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  {
    kind: 'app_password',
    re: /(?<![A-Za-z-])[A-Za-z]{4}-[A-Za-z]{4}-[A-Za-z]{4}-[A-Za-z]{4}(?![A-Za-z-])/g,
    keep: (m) => oneCase(m) && randomCount(m.split('-')) >= 1,
  },
  {
    kind: 'app_password',
    re: /(?<![A-Za-z])[A-Za-z]{4} [A-Za-z]{4} [A-Za-z]{4} [A-Za-z]{4}(?![A-Za-z])/g,
    keep: (m, text) => oneCase(m) && randomCount(m.split(' ')) >= (KEY_WORD.test(text) ? 1 : 2),
  },
  {
    kind: 'app_password',
    re: /(?<![A-Za-z0-9])[A-Za-z]{16}(?![A-Za-z0-9])/g,
    keep: (m, text) => oneCase(m) && KEY_WORD.test(text) && randomCount(m.match(/.{4}/g)) >= 1,
  },
  {
    kind: 'hex_key',
    re: /(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/g,
    keep: (m, text, offset) => HEX_KEY_WORD.test(text.slice(Math.max(0, offset - 40), offset)),
  },
  // Secrets that live in URL paths or queries (VULCAN 2026-11-21): the token part is hidden, the rest of the URL stays.
  { kind: 'webhook', re: /\bhooks\.slack\.com\/services\/[A-Za-z0-9_/-]{20,}/g, edit: () => `hooks.slack.com/services/${HIDDEN}` },
  { kind: 'webhook', re: /\bdiscord(?:app)?\.com\/api\/webhooks\/\d{5,}\/[A-Za-z0-9_-]{20,}/g, edit: (m) => m.slice(0, m.lastIndexOf('/') + 1) + HIDDEN },
  { kind: 'bot_token', re: /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g },
  { kind: 'signed_url', re: /(?<=[?&](?:X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential|X-Goog-Signature|X-Goog-Credential|sig|signature|token|access_token|key|api_key|apikey)=)[^&\s#]{8,}/gi },
  {
    kind: 'base64',
    re: /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/=_-])/g,
    // In a URL a run with '/' is a path: only a segment that alone looks like a key is hidden (a wikimedia image path
    // hid whole and raised a false rotate notice). Outside a URL the run is judged whole, so a key holding '/' stays hidden.
    edit: (m, text, offset) => {
      if (m.includes('/') && inUrl(text, offset, m)) return m.split('/').map((seg) => (keyLike(seg, 32) ? HIDDEN : seg)).join('/');
      return keyLike(m, 40) ? HIDDEN : m;
    },
  },
];

// A run of words joined by _ or - (PNG_transparency_demonstration_1) is a name, never a key: every part is a word of
// 3 or more letters or a short number, and at least two parts are words.
function wordsJoined(s) {
  const parts = s.split(/[_-]+/).filter(Boolean);
  if (parts.length < 2) return false;
  return parts.every((p) => /^[A-Za-z]{3,}$/.test(p) || /^\d{1,4}$/.test(p)) && parts.filter((p) => /^[A-Za-z]{3,}$/.test(p)).length >= 2;
}
// A Quox id (BDL_VR_QXC_<uuid>_<ms>_<tag>, AEE_RCPT_<ulid>_...) is a name, never a key: an upper-case prefix of 2 to 6
// letter parts, then only UUID, ULID, plain-number or short one-case parts, at least one of them a UUID, ULID or
// 13-digit ms stamp. A random mixed-case run never fits, so a key behind a prefix stays hidden (SEER-BLITZB 2026-12-16).
const ID_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
function quoxIdLike(s) {
  const m = /^(?:[A-Z]{2,6}_)+/.exec(s);
  if (!m) return false;
  const parts = s.slice(m[0].length).split('_');
  if (!parts.every((p) => ID_UUID.test(p) || ID_ULID.test(p) || /^\d{1,16}$/.test(p) || /^[a-z0-9]{1,12}$/.test(p) || /^[A-Z0-9]{1,12}$/.test(p))) return false;
  return parts.some((p) => ID_UUID.test(p) || ID_ULID.test(p) || /^\d{13}$/.test(p));
}
function keyLike(s, min) {
  return s.length >= min && /[A-Z]/.test(s) && /[a-z]/.test(s) && /\d/.test(s) && entropy(s) >= 4.3 && !wordsJoined(s) && !quoxIdLike(s);
}
function inUrl(text, offset, m) {
  return m.startsWith('/') || /(?:https?:\/\/|www\.)\S*$/i.test(text.slice(Math.max(0, offset - 200), offset));
}

/** -> { text, hidden, kinds } ; a non-string passes through untouched. */
function scrubSecrets(text) {
  if (typeof text !== 'string' || !text) return { text, hidden: 0, kinds: [] };
  let out = text;
  let hidden = 0;
  const kinds = new Set();
  for (const rule of RULES) {
    out = out.replace(rule.re, (m, ...rest) => {
      // No rule has capture groups, so rest is [offset, wholeString].
      const offset = rest[rest.length - 2];
      const whole = rest[rest.length - 1];
      if (rule.keep && !rule.keep(m, whole, offset)) return m;
      const rep = rule.edit ? rule.edit(m, whole, offset) : HIDDEN;
      if (rep === m) return m;
      hidden += Math.max(1, rep.split(HIDDEN).length - 1);
      kinds.add(rule.kind);
      return rep;
    });
  }
  return { text: out, hidden, kinds: [...kinds] };
}

function scrubContent(content, acc) {
  if (typeof content === 'string') {
    const r = scrubSecrets(content);
    acc.hidden += r.hidden; r.kinds.forEach((k) => acc.kinds.add(k));
    return r.text;
  }
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && typeof part === 'object' && typeof part.text === 'string') return { ...part, text: scrubContent(part.text, acc) };
      return part;
    });
  }
  return content;
}

/**
 * Scrub a chat request IN PLACE (req.body for /chat and the widget /message, the stream params for /chat/stream): the
 * prompt (or the widget's message) and every user turn of a client-sent conversation_history. Assistant turns are
 * the model's own words and are left alone.
 * -> { hidden, kinds }
 */
function scrubChatTurnInput(target) {
  const acc = { hidden: 0, kinds: new Set() };
  if (!target || typeof target !== 'object') return { hidden: 0, kinds: [] };
  if (typeof target.prompt === 'string') target.prompt = scrubContent(target.prompt, acc);
  if (typeof target.message === 'string') target.message = scrubContent(target.message, acc); // public quoxchat widget
  if (Array.isArray(target.conversation_history)) {
    target.conversation_history = target.conversation_history.map((m) => {
      if (!m || typeof m !== 'object' || m.role !== 'user') return m;
      const next = { ...m };
      if ('content' in next) next.content = scrubContent(next.content, acc);
      if (typeof next.text === 'string') next.text = scrubContent(next.text, acc);
      return next;
    });
  }
  return { hidden: acc.hidden, kinds: [...acc.kinds] };
}

function withSecretNotice(reply) {
  const r = typeof reply === 'string' ? reply : '';
  return r ? `${SECRET_HIDDEN_NOTICE}\n\n${r}` : SECRET_HIDDEN_NOTICE;
}

/** /chat JSON body: lead a successful result with the notice; every body is flagged secret_hidden. */
function noticeJsonBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...body, secret_hidden: true };
  if (body.success !== false && typeof body.result === 'string') out.result = withSecretNotice(body.result);
  return out;
}

/**
 * /chat/stream: a frame decorator for send() and turnStream.emit. The first `chunk` (legacy clients), the first
 * directly emitted `text.delta` (streaming clients) and the done event's full_response lead with the notice.
 * Chunk and delta are tracked apart because they reach different clients.
 */
function createStreamNotice() {
  let chunked = false;
  let delta = false;
  return (data) => {
    if (!data || typeof data !== 'object') return data;
    if (data.type === 'chunk' && typeof data.content === 'string' && !chunked) {
      chunked = true;
      return { ...data, content: `${SECRET_HIDDEN_NOTICE}\n\n${data.content}` };
    }
    if (data.type === 'text.delta' && typeof data.content === 'string' && !delta) {
      delta = true;
      return { ...data, content: `${SECRET_HIDDEN_NOTICE}\n\n${data.content}` };
    }
    if (data.type === 'done') {
      return { ...data, full_response: withSecretNotice(data.full_response), secret_hidden: true };
    }
    return data;
  };
}

// <<< scrub-core

module.exports = { HIDDEN, SECRET_HIDDEN_NOTICE, scrubSecrets, scrubChatTurnInput, withSecretNotice, noticeJsonBody, createStreamNotice, _looksRandomGroup: looksRandomGroup };
