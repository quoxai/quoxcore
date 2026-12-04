'use strict';

/**
 * secretRedaction.js: the collector's secret-shape patterns, moved verbatim out of server.js (the terminal observer
 * scrub) so other readers reuse the same list instead of growing a second one. server.js scrubForObservers,
 * lib/devboxFeeds.js (session-mail headers, VULCAN 2026-11-16) and lib/shellRecording.cjs (shell session recordings,
 * DEVSUITE-TERMINAL P11) all use it. Denylist of known secret formats: extend it, never remove from it.
 *
 * Shell recordings never record keystrokes, but echoed input DOES reach the output stream (curl -u user:pass,
 * mysql -pX, a password typed into a program that echoes), so these output patterns are what keeps it off disk.
 * redactSecrets strips ANSI SGR colour codes before matching when that reveals a secret, so a colour code cannot
 * split one.
 */

const REDACTION_PATTERNS = [
  { pattern: /sk-ant-[a-zA-Z0-9_-]{20,}/g, label: 'anthropic_key' },
  { pattern: /sk-[a-zA-Z0-9_-]{40,}/g, label: 'openai_key' },
  { pattern: /Bearer\s+[a-zA-Z0-9._-]{20,}/g, label: 'bearer_token' },
  { pattern: /Authorization:\s*Bearer\s+[^\s'"]+/gi, label: 'auth_header' },
  { pattern: /(?:password|passwd|pwd)\s*[=:]\s*[^\s;'"]+/gi, label: 'password' },
  { pattern: /(?:secret|token|api[_-]?key)\s*[=:]\s*[^\s;'"]+/gi, label: 'secret_assignment' },
  { pattern: /(?:postgres|mysql|mongodb|redis):\/\/[^\s'"]+/gi, label: 'connection_string' },
  { pattern: /-----BEGIN\s+(?:RSA\s+)?PRIVATE\s+KEY-----[\s\S]*?-----END\s+(?:RSA\s+)?PRIVATE\s+KEY-----/g, label: 'private_key' },
  { pattern: /ghp_[a-zA-Z0-9]{36,}/g, label: 'github_token' },
  { pattern: /glpat-[a-zA-Z0-9_-]{20,}/g, label: 'gitlab_token' },
  { pattern: /xox[bpas]-[a-zA-Z0-9-]+/g, label: 'slack_token' },
  { pattern: /AKIA[A-Z0-9]{16}/g, label: 'aws_access_key' },
  // VULCAN P11 (shell recordings): added shapes.
  { pattern: /eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, label: 'jwt' },
  { pattern: /aws_secret_access_key\s*[=:]\s*[^\s;'"]+/gi, label: 'aws_secret_access_key' },
  { pattern: /[A-Za-z0-9_]*SECRET_KEY\s*[=:]\s*[^\s;'"]+/gi, label: 'secret_key_assignment' },
  { pattern: /sk_(?:live|test)_[A-Za-z0-9]{8,}/g, label: 'stripe_key' },
  { pattern: /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s:@\/'"]+:[^\s@\/'"]+@/gi, label: 'url_credentials', replacement: '$1[REDACTED]@' },
  { pattern: /"(?:password|passwd|pwd|secret|token|api[_-]?key)"\s*:\s*"[^"]*"/gi, label: 'json_password' },
];

// ANSI SGR (colour/style) sequences: ESC [ params m
const SGR_RE = /\x1b\[[0-9;]*m/g;

/** Every pattern's match replaced with [REDACTED]. Same loop as server.js scrubForObservers. */
function applyPatterns(text) {
  let out = text;
  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, replacement || '[REDACTED]');
  }
  return out;
}

/**
 * Every pattern's match replaced with [REDACTED]. When the text carries SGR colour codes, the match runs on the
 * text without them too; if that finds a secret the colour codes hid, the colourless redacted text is returned
 * (colour is lost only where a secret was). Text with no secret comes back unchanged, colours included.
 */
function redactSecrets(text) {
  const raw = String(text);
  const direct = applyPatterns(raw);
  SGR_RE.lastIndex = 0;
  if (!SGR_RE.test(raw)) return direct;
  SGR_RE.lastIndex = 0;
  const plain = raw.replace(SGR_RE, '');
  const plainRedacted = applyPatterns(plain);
  if (plainRedacted === plain && direct === raw) return raw;
  if (plainRedacted === plain) return direct;
  return plainRedacted;
}

module.exports = { REDACTION_PATTERNS, redactSecrets };
