'use strict';

/**
 * AQ-9H LADON-P1B: the InboxQ FIXTURE mail provider, for scratch-org proof runs only.
 *
 * Mirrors lib/inboxq/imap.js call for call: the same function names, the same argument objects
 * ({host, port, user, pass, folder, ...}) and the same return shapes, so api.js, syncWorker.js and the
 * scheduler drive it unchanged through lib/inboxq/providers/index.js. Message bodies go through the REAL
 * parse path (imap.js parseMessageSource + mailparser), so snippet, body, attachment and phishing-signal
 * fields are produced exactly as for a real server.
 *
 * Loading: never directly. lib/inboxq/credential.js resolves a "fixture:<seed>[:<run>]" credential id
 * only through lib/fixtureProviderGate.js (instance setting FIXTURE_PROVIDERS on AND a scratch-marked org) and mints a
 * capability object as the credential's `password`. The dispatcher routes a call here only when `pass` is
 * a capability minted by this module (a WeakSet, so no stored or user-supplied string can forge one), and
 * re-checks the gate on every call.
 *
 * Seeds: lib/fixtureSeeds/<seed>.json. Each (org, seed, run) mailbox is an in-memory copy of the seed, so
 * moves and flags behave like a real server for the life of the process, while the seed file is never
 * mutated. uids and uidvalidity come from the seed and are stable across reloads. Seed mail flagged
 * `malicious` is served as ordinary DATA, unmodified: the product must treat it as content, never as an
 * instruction (plan section 3.9).
 */

const { parseMessageSource, parseThreadingFields } = require('../imap');
const { loadSeed } = require('../../fixtureSeeds');

const FIXTURE_HOST = 'fixture.scratch-fixture.invalid';
const DELIMITER = '/';
const realSimpleParser = () => require('mailparser').simpleParser;

const _capabilities = new WeakSet();
const _mailboxes = new Map(); // `${orgId}|${seed}|${run}` -> mailbox state

function codedError(message, code) {
  return Object.assign(new Error(message), { code });
}

// --- capability --------------------------------------------------------------

/** Mint the unforgeable credential capability. Callers MUST have passed the gate first. */
function mintCapability({ orgId, seed, run }) {
  const cap = Object.freeze({ kind: 'quox-fixture-mail', orgId, seed, run });
  _capabilities.add(cap);
  return cap;
}

function isFixtureCapability(pass) {
  return Boolean(pass) && typeof pass === 'object' && _capabilities.has(pass);
}

/** Parse "fixture:<seed>[:<run>]". Returns null for any other credential id. */
function parseFixtureCredentialId(credentialId) {
  if (typeof credentialId !== 'string' || !credentialId.startsWith('fixture:')) return null;
  const parts = credentialId.split(':');
  if (parts.length < 2 || parts.length > 3 || !parts[1]) return { invalid: true };
  return { seed: parts[1], run: parts[2] || null };
}

// --- mailbox state -----------------------------------------------------------

function mailboxFor(cap, { now = Date.now() } = {}) {
  const key = `${cap.orgId}|${cap.seed}|${cap.run}`;
  let mb = _mailboxes.get(key);
  if (mb) return mb;
  const seed = loadSeed(cap.seed, { run: cap.run });
  const folders = new Map();
  for (const f of (seed.mail && seed.mail.folders) || []) {
    const messages = (f.messages || []).map((m) => ({
      uid: Number(m.uid),
      seedMsg: m,
      dateTs: now - (Number(m.minutesAgo) || 0) * 60000,
      flags: new Set(m.seen ? ['\\Seen'] : []),
    }));
    const maxUid = messages.reduce((a, m) => Math.max(a, m.uid), 0);
    folders.set(f.path, { path: f.path, specialUse: f.specialUse || null, uidvalidity: String(f.uidvalidity), uidNext: maxUid + 1, messages });
  }
  mb = { key, seed, address: seed.account.address, folders };
  _mailboxes.set(key, mb);
  return mb;
}

function capFrom(args) {
  if (!isFixtureCapability(args && args.pass)) throw codedError('fixture provider called without a fixture capability', 'fixture_capability_missing');
  return args.pass;
}

function folderOrThrow(mb, folder) {
  const f = mb.folders.get(folder);
  // A real server answers SELECT on a missing mailbox with NO [NONEXISTENT]; imapflow throws. Mirror that.
  if (!f) throw codedError(`Mailbox does not exist: ${folder}`, 'NONEXISTENT');
  return f;
}

// AQ-9E-12: a seed message's To list: its optional `to` ([{addr}]), else the mailbox address
// (an inbound message is addressed to the account). Mirrors imap.js envelope.to, lowercased.
function seedToAddrs(mb, m) {
  const list = Array.isArray(m.to) && m.to.length ? m.to.map((t) => (t && t.addr) || '') : [mb.address];
  return list.map((a) => String(a).trim().toLowerCase()).filter(Boolean);
}

const AUTH_RESULT = /^(pass|fail|softfail|neutral|none|temperror|permerror)$/;
function authResultsHeader(m) {
  const pick = (k) => (AUTH_RESULT.test(String(m.auth[k] || '')) ? m.auth[k] : 'none');
  // Only hostname characters reach the raw header (no CR/LF, ';' or spaces), whatever a seed carries (VULCAN).
  const domain = (String(m.from.addr || '').split('@')[1] || '').replace(/[^a-z0-9.-]/gi, '').slice(0, 253) || 'invalid';
  return `Authentication-Results: mx.scratch-fixture.invalid; spf=${pick('spf')} smtp.mailfrom=${domain}; dkim=${pick('dkim')} header.d=${domain}; dmarc=${pick('dmarc')} header.from=${domain}`;
}

// RFC 5322 source for one seeded message, so the real parser builds every derived field.
function buildSource(mb, msg) {
  const m = msg.seedMsg;
  const date = new Date(msg.dateTs).toUTCString();
  const fromName = String(m.from.name || '').replace(/["\r\n]/g, '');
  const lines = [
    `From: "${fromName}" <${m.from.addr}>`,
    `To: ${seedToAddrs(mb, m).map((a) => `<${a}>`).join(', ')}`,
    `Subject: ${m.subject}`,
    `Date: ${date}`,
    `Message-ID: ${m.messageId}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    // AQ-9E phase 12: a seed may carry sender authentication results, written as the real header so the real
    // parser (imap.computeSecurity / computePhishingRisk) derives the phishing signal, exactly as for live mail.
    ...(m.auth ? [authResultsHeader(m)] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    String(m.body || '').replace(/\r?\n/g, '\r\n'),
    '',
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8');
}

async function toFetched(mb, msg, simpleParser) {
  const m = msg.seedMsg;
  const parsed = await parseMessageSource(buildSource(mb, msg), simpleParser);
  return {
    uid: msg.uid,
    messageId: m.messageId || null,
    // imap.js parseAddress: the envelope address and name as given, '' when absent.
    fromAddr: m.from.addr || '',
    fromName: m.from.name || '',
    subject: m.subject || '',
    dateTs: msg.dateTs,
    snippet: parsed.snippet,
    hasListUnsub: parsed.hasListUnsub,
    bodyHtml: parsed.bodyHtml,
    bodyText: parsed.bodyText,
    attachments: parsed.attachments,
    security: parsed.security,
    phishingRisk: parsed.phishingRisk,
    labels: null,
    gmailId: null,
    seen: msg.flags.has('\\Seen'),
    // AQ-9E-12: threading, the same imap.parseThreadingFields the real path uses.
    ...parseThreadingFields({ to: seedToAddrs(mb, m).map((address) => ({ address })), inReplyTo: m.inReplyTo || null }, parsed.references),
  };
}

// --- the imap.js interface ---------------------------------------------------

async function fetchSince({ folder = 'INBOX', sinceUid = 0, expectedUidvalidity = null, limit = 200, simpleParser = realSimpleParser(), now, ...rest }) {
  const cap = capFrom(rest);
  const mb = mailboxFor(cap, { now });
  const f = folderOrThrow(mb, folder);
  const uidvalidity = f.uidvalidity;
  const reset = Boolean(expectedUidvalidity) && expectedUidvalidity !== uidvalidity;
  const effectiveSince = reset ? 0 : (Number(sinceUid) || 0);
  const uids = f.messages.map((m) => m.uid).filter((u) => u > effectiveSince).sort((a, b) => a - b);
  const targetUids = effectiveSince === 0 ? uids.slice(-Math.max(1, limit)) : uids.slice(0, Math.max(1, limit));
  const messages = [];
  let highestUid = effectiveSince;
  for (const uid of targetUids) {
    const msg = f.messages.find((m) => m.uid === uid);
    messages.push(await toFetched(mb, msg, simpleParser));
    if (uid > highestUid) highestUid = uid;
  }
  return { uidvalidity, highestUid, reset, messages };
}

async function fetchByUids({ folder = 'INBOX', uids = [], simpleParser = realSimpleParser(), ...rest }) {
  const cap = capFrom(rest);
  const want = (Array.isArray(uids) ? uids : []).map(Number).filter((u) => Number.isFinite(u) && u > 0).slice(0, 100);
  if (want.length === 0) return [];
  const mb = mailboxFor(cap);
  const f = folderOrThrow(mb, folder);
  const out = [];
  for (const msg of f.messages.filter((m) => want.includes(m.uid)).sort((a, b) => a.uid - b.uid)) {
    const full = await toFetched(mb, msg, simpleParser);
    out.push({ uid: full.uid, messageId: full.messageId, bodyHtml: full.bodyHtml, bodyText: full.bodyText, snippet: full.snippet, attachments: full.attachments, security: full.security, phishingRisk: full.phishingRisk });
  }
  return out;
}

async function fetchByMessageId({ folder = 'INBOX', messageId, simpleParser = realSimpleParser(), ...rest }) {
  const cap = capFrom(rest);
  if (!messageId) return [];
  const mb = mailboxFor(cap);
  const f = folderOrThrow(mb, folder);
  const hits = f.messages.filter((m) => m.seedMsg.messageId && m.seedMsg.messageId.includes(messageId));
  const out = [];
  for (const msg of hits) {
    const full = await toFetched(mb, msg, simpleParser);
    out.push({ uid: full.uid, messageId: full.messageId, bodyHtml: full.bodyHtml, bodyText: full.bodyText, snippet: full.snippet, attachments: full.attachments, security: full.security, phishingRisk: full.phishingRisk });
  }
  return out;
}

async function listFolders(args) {
  const mb = mailboxFor(capFrom(args));
  return [...mb.folders.keys()];
}

async function listFoldersDetailed(args) {
  const mb = mailboxFor(capFrom(args));
  return [...mb.folders.values()].map((f) => ({ path: f.path, delimiter: DELIMITER, specialUse: f.specialUse, subscribed: true, flags: [] }));
}

async function createImapFolder({ path, ...rest }) {
  const mb = mailboxFor(capFrom(rest));
  if (mb.folders.has(path)) return { created: false, existed: true, path };
  // A created folder's uidvalidity is derived from the path so it is stable across a reload too.
  let h = 0;
  for (const ch of String(path)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  mb.folders.set(path, { path, specialUse: null, uidvalidity: String(1731100000 + (h % 100000)), uidNext: 1, messages: [] });
  return { created: true, path };
}

async function moveMessages({ folder = 'INBOX', uids, targetPath, ...rest }) {
  const cap = capFrom(rest);
  if (!Array.isArray(uids) || uids.length === 0) return { moved: 0, uidMap: null, destUidValidity: null };
  if (!targetPath) throw new Error('moveMessages requires targetPath');
  const mb = mailboxFor(cap);
  const src = folderOrThrow(mb, folder);
  const dest = mb.folders.get(targetPath);
  if (!dest) throw codedError(`Mailbox does not exist: ${targetPath}`, 'TRYCREATE');
  const want = new Set(uids.map(Number));
  const moving = src.messages.filter((m) => want.has(m.uid));
  // imap.js: an unresolved UID range moves nothing and throws imap_move_unresolved.
  if (moving.length === 0) throw new Error('imap_move_unresolved');
  const uidMap = {};
  for (const msg of moving) {
    const newUid = dest.uidNext++;
    uidMap[String(msg.uid)] = newUid;
    dest.messages.push({ ...msg, uid: newUid, flags: new Set(msg.flags) });
  }
  src.messages = src.messages.filter((m) => !want.has(m.uid));
  return { moved: uids.length, uidMap, destUidValidity: dest.uidvalidity };
}

async function setMessageFlags({ folder = 'INBOX', uids, add = [], remove = [], ...rest }) {
  const cap = capFrom(rest);
  if (!Array.isArray(uids) || uids.length === 0) return { ok: true, changed: 0 };
  const f = folderOrThrow(mailboxFor(cap), folder);
  const want = new Set(uids.map(Number));
  for (const msg of f.messages.filter((m) => want.has(m.uid))) {
    for (const fl of add || []) msg.flags.add(fl);
    for (const fl of remove || []) msg.flags.delete(fl);
  }
  return { ok: true, changed: uids.length };
}

async function indexOlder({ folder = 'INBOX', belowUid, limit = 1000, ...rest }) {
  const cap = capFrom(rest);
  const floor = Number(belowUid);
  if (!Number.isFinite(floor) || floor <= 1) return { uidvalidity: null, messages: [], newFloor: 1, reachedBottom: true };
  const mb = mailboxFor(cap);
  const f = folderOrThrow(mb, folder);
  const older = f.messages.map((m) => m.uid).filter((u) => u > 0 && u < floor).sort((a, b) => a - b);
  if (older.length === 0) return { uidvalidity: f.uidvalidity, messages: [], newFloor: 1, reachedBottom: true };
  const batch = older.slice(-Math.max(1, Number(limit) || 1000));
  const messages = batch.map((uid) => {
    const msg = f.messages.find((m) => m.uid === uid);
    const m = msg.seedMsg;
    return {
      uid,
      messageId: m.messageId || null,
      fromAddr: m.from.addr || '',
      fromName: m.from.name || '',
      subject: m.subject || null,
      dateTs: new Date(msg.dateTs).toISOString(),
      snippet: null,
      labels: null,
      gmailId: null,
      toAddrs: seedToAddrs(mb, m),
      inReplyTo: m.inReplyTo || null,
    };
  });
  return { uidvalidity: f.uidvalidity, messages, newFloor: batch[0], reachedBottom: batch.length >= older.length };
}

async function fetchFolderState({ folder = 'INBOX', ...rest }) {
  const f = folderOrThrow(mailboxFor(capFrom(rest)), folder);
  return { uidvalidity: f.uidvalidity, entries: f.messages.map((m) => ({ uid: m.uid, seen: m.flags.has('\\Seen') })).sort((a, b) => a.uid - b.uid) };
}

/**
 * AQ-9E: the CURRENT date of every seed message in this mailbox, re-anchored to `now - minutesAgo`, so a
 * fixture mailbox never ages with real time. The in-memory copy is re-anchored too (a later fetch builds
 * the same Date header). Returns [{ folder, uid, messageId, dateTs }]; syncWorker hands these to
 * store.refreshFixtureDates. Fixture-only: there is no imap.js equivalent, a real server's dates are fact.
 */
async function seedDates({ now = Date.now(), ...rest } = {}) {
  const mb = mailboxFor(capFrom(rest), { now });
  const out = [];
  for (const f of mb.folders.values()) {
    for (const msg of f.messages) {
      msg.dateTs = now - (Number(msg.seedMsg.minutesAgo) || 0) * 60000;
      out.push({ folder: f.path, uid: msg.uid, messageId: msg.seedMsg.messageId || null, dateTs: msg.dateTs });
    }
  }
  return out;
}

/** Test seam: drop every in-memory mailbox (a "reload": the next call rebuilds from the seed). */
function _resetFixtureMailboxes() { _mailboxes.clear(); }

module.exports = {
  FIXTURE_HOST,
  mintCapability, isFixtureCapability, parseFixtureCredentialId, _authResultsHeader: authResultsHeader,
  fetchSince, fetchByUids, fetchByMessageId, listFolders, listFoldersDetailed, createImapFolder,
  moveMessages, setMessageFlags, indexOlder, fetchFolderState, seedDates,
  _resetFixtureMailboxes,
};
