// ENQRYPT-NOTES: review PoC p09 (F10), adapted from quoxai/enqrypt review/poc/p09-cli-edit-version-desync.mjs
// (commit 6c3a109) to run against THIS CLI. A fake malicious NotesQ server lowers the unauthenticated
// enqrypt_version property; the verdict prints CONFIRMED if the owner's next edit is sealed below the floor
// (newest text refused as ROLLBACK, stale version still opens), REFUTED if the CLI resists.
// Needs QUOX_ENQRYPT_PATH = a checkout of quoxai/enqrypt (real crypto). Throwaway key, weak KDF, dummy text.
// Run: QUOX_ENQRYPT_PATH=<enqrypt checkout> node cli/scripts/enqrypt-review-poc/p09-cli-edit-version-desync.mjs
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Command } from 'commander';
import { registerNotesSeal, readFloor, extractEnvelope } from '../../lib/commands/notesSeal.js';

const ENQ = process.env.QUOX_ENQRYPT_PATH;
if (!ENQ) { console.error('set QUOX_ENQRYPT_PATH'); process.exit(2); }
const at = (m) => import(pathToFileURL(path.join(ENQ, 'src', `${m}.mjs`)).href);
const [seal, keystore, armor] = await Promise.all([at('seal'), at('keystore'), at('armor')]);
const verdict = (ok, label) => console.log(`${ok ? 'CONFIRMED' : 'REFUTED'}: ${label}`);

const root = await mkdtemp(path.join(tmpdir(), 'p09-'));
try {
  const dir = path.join(root, 'ks'), pw = path.join(root, 'pw');
  await writeFile(pw, 'poc-throwaway-passphrase\n'); await chmod(pw, 0o600);
  await keystore.createKeystore({ dir, passphrase: 'poc-throwaway-passphrase', scryptWorkFactor: 10, allowWeakForTests: true });
  const revs = []; let note = null; let nextText = '';
  const server = {
    post: async (_p, { body }) => { note = { id: 'n1', title: 't', markdown: body.markdown, properties: body.properties, content_hash: 'h0' }; revs.push(structuredClone(note)); return { note }; },
  };
  const ctx = {
    program: { opts: () => ({}) }, client: server, auth: { requireAuth() {} }, call: (f) => f(),
    getNote: async () => structuredClone(note),
    putNote: async (_id, body) => { note = { ...note, markdown: body.markdown, properties: body.properties, content_hash: 'h' + revs.length }; revs.push(structuredClone(note)); return { revision: { rev: revs.length } }; },
    readContent: async () => nextText, isJson: () => false, printJson: () => {}, announce() {},
    loadEnqrypt: async () => ({ ...seal, ...keystore, ...armor }),
  };
  const program = new Command(); program.exitOverride();
  registerNotesSeal(program.command('notes'), ctx);
  const run = (...a) => program.parseAsync(['node', 'quox', 'notes', 'seal', ...a, '--keystore', dir, '--passphrase-file', pw]);
  const w = process.stdout.write.bind(process.stdout), l = console.log;
  const quiet = async (f) => { const buf = []; process.stdout.write = (s) => (buf.push(String(s)), true); console.log = (...a) => buf.push(a.join(' ')); try { await f(); return buf.join(''); } catch (e) { return 'ERR ' + e.message; } finally { process.stdout.write = w; console.log = l; } };

  nextText = 'v1 dummy'; await quiet(() => run('new', '--stdin'));
  nextText = 'v2 dummy'; await quiet(() => run('edit', 'n1', '--stdin'));
  nextText = 'v3 dummy'; await quiet(() => run('edit', 'n1', '--stdin'));
  const objectId = note.properties.enqrypt_object;
  const v3 = structuredClone(note);
  console.log('after honest edits: floor =', readFloor(dir, objectId), '| sealed seq on server =', seal.parseEnvelope(extractEnvelope(note.markdown)).seq);
  note.properties.enqrypt_version = 1; // malicious server: lowers the unauthenticated property
  nextText = 'v4 NEWEST dummy'; const editOut = (await quiet(() => run('edit', 'n1', '--stdin'))).trim();
  const newestSeq = seal.parseEnvelope(extractEnvelope(note.markdown)).seq;
  console.log('edit after the server lowered the property ->', editOut.slice(0, 120));
  console.log('owner edit sealed at seq', newestSeq, '| floor now', readFloor(dir, objectId));
  const openNewest = (await quiet(() => run('open', 'n1'))).trim();
  note = v3; // server now serves the stale v3 instead
  const openStale = (await quiet(() => run('open', 'n1'))).trim();
  console.log('open newest edit ->', openNewest.slice(0, 120));
  console.log('open stale v3   ->', openStale.slice(0, 120));
  verdict(newestSeq < 3 && /ROLLBACK/.test(openNewest) && openStale === 'v3 dummy', 'server-controlled enqrypt_version lets a malicious server bury the owner\'s newest edit under a stale version');
} finally { await rm(root, { recursive: true, force: true }); }
