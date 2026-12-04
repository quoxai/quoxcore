'use strict';
/**
 * Linux caps ONE argv entry at 128 KiB (MAX_ARG_STRLEN); a wide agent's system prompt
 * (265 tools) was 135k chars and `spawn claude` died with E2BIG. An oversized
 * --system-prompt value moves to a 0600 temp file passed as --system-prompt-file.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_ARG_BYTES = 100000;

function spillOversizedSystemPrompt(args, { tmpDir = os.tmpdir() } = {}) {
  const i = Array.isArray(args) ? args.indexOf('--system-prompt') : -1;
  const val = i >= 0 ? args[i + 1] : null;
  if (typeof val !== 'string' || Buffer.byteLength(val) <= MAX_ARG_BYTES) {
    return { args, cleanup() {} };
  }
  const file = path.join(tmpDir, `quox-sysprompt-${crypto.randomBytes(8).toString('hex')}.txt`);
  fs.writeFileSync(file, val, { mode: 0o600 });
  const out = args.slice();
  out.splice(i, 2, '--system-prompt-file', file);
  return { args: out, cleanup() { try { fs.unlinkSync(file); } catch { /* already gone */ } } };
}

module.exports = { spillOversizedSystemPrompt, MAX_ARG_BYTES };
