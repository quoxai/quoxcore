'use strict';
/**
 * VULCAN (engagement ENG_01M72R5765F2YC6W13D9CS6PW4): a temp file that carries a secret (the
 * per-turn MCP config holds the internal service key and the user's token) lives in its own
 * directory made by mkdtemp under os.tmpdir() (mode 0700), is written 0600 with an exclusive
 * create, and is removed together with that directory by cleanup(). cleanup() is idempotent
 * and never throws, so it can sit in a finally on every exit path.
 *
 * writeFile / unlink may be injected (tests); they receive (path, content, { mode, flag }) and
 * (path). The directory is always real, so it is always removed.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** A plain file name: anything else becomes '_' so no caller value can steer the path. */
function safeName(name) {
  const s = String(name || 'file').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 120);
  return s || 'file';
}

function writePrivateTempFile(name, content, { prefix = 'quox-', tmpdir = os.tmpdir(), writeFile = null, unlink = null } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpdir, safeName(prefix)));
  try { fs.chmodSync(dir, 0o700); } catch (e) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } throw e; }
  const file = path.join(dir, safeName(name));
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    try { (unlink || fs.unlinkSync)(file); } catch { /* absent already */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  try {
    const opts = { mode: 0o600, flag: 'wx' };
    if (writeFile) writeFile(file, content, opts);
    else fs.writeFileSync(file, content, opts);
  } catch (e) {
    cleanup();
    throw e;
  }
  return { path: file, dir, cleanup };
}

module.exports = { writePrivateTempFile, safeName };
