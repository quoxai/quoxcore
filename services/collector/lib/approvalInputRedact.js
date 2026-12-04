'use strict';

/**
 * VULCAN FND_01M7MXX8DE070R4ADTY8KY7W6C: tool_approvals.input_json kept a held call's full input forever, so a
 * typed password (browser_type), a form's values or a token in any tool argument stayed in plaintext after
 * the decision. Once an approval is decided (and on every standing-grant use row) the stored input is
 * replaced by this redacted shape: keys kept, secret-bearing strings -> { len, sha256 }, everything else
 * readable (ssh commands, monitor names, targets stay visible to the history views that audit them).
 *
 * A string is redacted when ANY of these holds:
 *   1. its field is declared secret-bearing: browser_type.text, browser_fill_form.fields.* ;
 *   2. its key (at any depth) names a secret (SECRET_KEY_RE);
 *   3. its VALUE looks like a secret whatever the key (SECRET_VALUE_RES, high-entropy single token);
 *   4. the tool is declared fully sensitive (FULLY_SENSITIVE_TOOLS): every string.
 */
const crypto = require('crypto');

const SECRET_KEY_RE = /password|passwd|pwd|secret|token|otp|(^|[^a-z])pin([^a-z]|$)|api[-_]?key|credential|private[-_]?key|auth/i;
const SECRET_VALUE_RES = [
  /^\s*(sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/, // sk-..., sk_live_..., pk_test_...
  /\bghp_[A-Za-z0-9]{20,}/, /\bgh[ousr]_[A-Za-z0-9]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bBearer\s+\S{8,}/i,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bwhsec_[A-Za-z0-9]{8,}/,
];
// A single token (no spaces) of >= 32 chars of base64/base64url/hex that is not all one character class
// a human would type (a path, a sentence or a URL has separators that fail this).
function looksHighEntropy(s) {
  if (s.length < 32 || /\s/.test(s)) return false;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(s)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(s)).length;
  return /^[0-9a-f]+$/i.test(s) || classes >= 3;
}
function valueLooksSecret(s) {
  return SECRET_VALUE_RES.some((re) => re.test(s)) || looksHighEntropy(s);
}

// Tools whose free-text input can carry a secret anywhere: every string is redacted once decided.
const FULLY_SENSITIVE_TOOLS = new Set([]);

// Declared secret-bearing fields: [tool, path predicate on the key path].
const FIELD_RULES = {
  browser_type: (p) => p.length === 1 && p[0] === 'text',
  browser_fill_form: (p) => p.length === 2 && p[0] === 'fields',
};

function digest(s) {
  return { len: s.length, sha256: crypto.createHash('sha256').update(s, 'utf8').digest('hex') };
}

/** A { len, sha256 } placeholder this module wrote. */
function isDigest(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 2
    && Number.isInteger(v.len) && typeof v.sha256 === 'string' && /^[0-9a-f]{64}$/.test(v.sha256);
}

function redactValue(value, toolName, keyPath, all) {
  if (typeof value === 'string') {
    const fieldRule = FIELD_RULES[toolName];
    if (all || (fieldRule && fieldRule(keyPath)) || keyPath.some((k) => SECRET_KEY_RE.test(String(k))) || valueLooksSecret(value)) {
      return digest(value);
    }
    return value;
  }
  if (isDigest(value)) return value; // already redacted: idempotent (the sha256 hex would otherwise read as a secret)
  if (Array.isArray(value)) return value.map((v, i) => redactValue(v, toolName, [...keyPath, i], all));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, toolName, [...keyPath, k], all);
    return out;
  }
  return value;
}

function redactApprovalInput(toolName, input) {
  return redactValue(input, toolName, [], FULLY_SENSITIVE_TOOLS.has(toolName));
}

/** input_json text -> redacted input_json text. Unparseable stored input is dropped (it cannot be checked). */
function redactApprovalInputJson(toolName, inputJson) {
  if (inputJson === null || inputJson === undefined || inputJson === '') return inputJson ?? null;
  let parsed;
  try { parsed = JSON.parse(inputJson); } catch { return JSON.stringify({ _redacted: 'unparseable input dropped' }); }
  return JSON.stringify(redactApprovalInput(toolName, parsed));
}

module.exports = { redactApprovalInput, redactApprovalInputJson, FULLY_SENSITIVE_TOOLS, SECRET_KEY_RE, valueLooksSecret };
