/**
 * buildLogScrub.js — bounded, secret-scrubbed build log tail.
 *
 * BOB-DEVSUITE P1. The daemon scrubs before it POSTs; the collector scrubs
 * again on ingest (never trust the sender with a secret boundary). Unlike
 * conversationToolEvents' scrubLine this preserves line structure, because a
 * build log is read as lines.
 */
'use strict';

const LOG_TAIL_MAX = 4000;

// Lines naming a credential are dropped outright (a value can sit on the
// next token, in a header, or in a flag; line-level removal is the safe form).
const SENSITIVE_LINE = /(key|token|secret|passw|passphrase|credential|bearer|authorization|\bsk-|\bsk_|ghp_|AKIA[A-Z0-9]|eyJ[A-Za-z0-9_-]{6,})/i;

function stripControl(text) {
  return String(text)
    .replace(/\u001b\][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\u001b[@-Z\\-_]?/g, '')
    .replace(/\r/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

function scrubBuildLogTail(text, max = LOG_TAIL_MAX) {
  if (text === undefined || text === null) return null;
  const lines = stripControl(text).split('\n');
  const kept = lines.map((l) => (SENSITIVE_LINE.test(l) ? '[line removed: possible secret]' : l)).join('\n').trim();
  if (!kept) return null;
  return kept.length > max ? kept.slice(kept.length - max) : kept;
}

module.exports = { scrubBuildLogTail, LOG_TAIL_MAX };
