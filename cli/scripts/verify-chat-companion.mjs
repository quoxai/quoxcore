// Scoped dependency-free check of the real consumeStream body with API/display stubs.
// Run: node --experimental-vm-modules cli/scripts/verify-chat-companion.mjs
import vm from 'node:vm';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { loadChatCompanion } from '../lib/commands/chatCompanion.js';
let events = [], text = '', closes = 0, suspends = 0, enabled = true, options;
const display = { event: e => events.push(e.type), write: s => { text += s; }, close: () => closes++, suspend: () => suspends++ };
const context = vm.createContext({ console, process: { argv: [], stdout: { write: s => { text += s; } }, stderr: { write() {} } }, Intl, Date, Math, Error, Boolean });
const paint = s => s;
const stubs = {
  chalk: { default: { green: paint, yellow: paint, red: paint, cyan: paint, dim: paint } },
  '../core/output.js': { formatDetail() {} },
  '../api/endpoints.js': { resolveEndpoint: () => ({ path: '/chat/stream', service: 'collector' }) },
  'node:fs': { existsSync: () => true },
  '../dragon/select.js': { companionPlan: () => ({ enabled: false }), motionPolicy: () => ({}) },
  './chatCompanion.js': { loadChatCompanion: async () => enabled ? display : null },
};
const source = await fs.readFile(new URL('../lib/commands/chat.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source, { context });
await mod.link(name => {
  const values = stubs[name]; assert.ok(values, name);
  return new vm.SyntheticModule(Object.keys(values), function () { for (const [k,v] of Object.entries(values)) this.setExport(k,v); }, { context });
});
await mod.evaluate();
const consume = mod.namespace.consumeStream;
const client = evs => ({ stream(_p, opts) { options = opts; return (async function* () { for (const e of evs) yield e; })(); } });
const fixture = [{ type: 'turn.started' }, { type: 'thinking' }, { type: 'chunk', content: 'Hello' }, { type: 'chunk', content: ' world' }, { type: 'done', full_response: 'DUPLICATE', session_id: 's' }, { type: 'turn.finished', status: 'completed' }];
const result = await consume(client(fixture), { message: 'hi', agent: 'hyperion' }, { companionPath: '/trusted/module.mjs' });
assert.equal(text, 'Hello world\n'); assert.equal(result.text, 'Hello world'); assert.equal(result.sessionId, 's');
assert.equal(options.untilClose, true); assert.equal(closes, 1); assert.deepEqual(events, fixture.map(e => e.type));
text = ''; enabled = false;
await consume(client([{ type: 'done', full_response: 'legacy' }]), { message: 'hi' });
assert.equal(text, 'legacy\n'); assert.equal(options.untilClose, false);
enabled = true;
await assert.rejects(consume(client([{ type: 'error', error: 'refused' }]), { message: 'hi' }), /refused/);
assert.equal(closes, 2);
await assert.rejects(consume({ stream() { throw new Error('open failed'); } }, { message: 'hi' }), /open failed/);
assert.equal(closes, 3);
await consume(client(fixture), { message: 'hi' }, { trace: true }); assert.ok(suspends > 0);
assert.equal(closes, 4);
let warning = '';
assert.equal(await loadChatCompanion('/not-present', { output: { isTTY: false } }), null);
assert.equal(await loadChatCompanion('/not-present', { output: { isTTY: true }, warn: s => warning = s }), null);
assert.match(warning, /continuing normal chat/);
console.log('PASS: actual consumeStream wiring, exact text, native completion, default path, stream/open failures, trace suspension, optional-module fallback.');
