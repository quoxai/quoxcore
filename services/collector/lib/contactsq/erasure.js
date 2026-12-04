'use strict';

/**
 * ContactsQ erasure (P4). ONE implementation, used by the human endpoint and by
 * the retention reaper; neither checks authority here (the service does).
 *
 *  full             crypto-shred (null the wrapped DEK: every encrypted field, on
 *                   every table, becomes unrecoverable), 'Erased contact' as the
 *                   name, name tokens / edges / identifiers deleted, status
 *                   'erased', an erasure_tombstone suppression per identifier
 *                   blind index so the same number or address is never recreated.
 *                   Touchpoint, lease and consent ROWS stay (counts and audit
 *                   history); their ciphertexts are now unreadable.
 *  identifiers_only identifiers deleted + tombstoned, the record otherwise kept.
 *
 * The certificate is a canonical JSON body plus its sha256. It holds ids, codes
 * and counts only: no name, no value.
 */

const nodeCrypto = require('node:crypto');
const store = require('./store.js');

const SCOPES = ['full', 'identifiers_only'];
const DAY_MS = 86400000;

/** Deterministic JSON: keys sorted at every level, no whitespace. */
function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}
const sha256 = (s) => nodeCrypto.createHash('sha256').update(s).digest('hex');

function hasFlag(row, flag) {
  const f = store.parseJson(row && row.flags_json, []);
  return Array.isArray(f) && f.includes(flag);
}

/** Honest per-surface map. voice_call_log is NOT propagated: the bridge keeps raw numbers in its own store. */
function propagationFor(scope, backupDays, nowMs) {
  const ageOut = new Date(nowMs + backupDays * DAY_MS).toISOString().slice(0, 10);
  return {
    contactsq: scope === 'full' ? 'shredded' : 'identifiers_removed',
    touchpoints: scope === 'full' ? 'shredded_with_contact' : 'retained',
    leases: 'revoked',
    consents: 'retained_codes_only',
    suppressions: 'tombstoned',
    photo: scope === 'full' ? 'shredded' : 'retained',
    voice_call_log: 'NOT_PROPAGATED',
    backups: `ages_out_by:${ageOut}`,
  };
}

const FOLLOWUP_TARGET = 'commitments';
const MAX_FOLLOWUP_ATTEMPTS = 10;
const FOLLOWUP_BACKOFF_BASE_MIN = 15;
const FOLLOWUP_BACKOFF_CAP_MIN = 360;
const FOLLOWUP_RUN_CAP = 100;
const TERM_CHANNEL = { name: 'commitments_redact_name', email: 'commitments_redact_email' };
const followupBackoffMs = (n) => Math.min(FOLLOWUP_BACKOFF_BASE_MIN * 2 ** Math.max(n - 1, 0), FOLLOWUP_BACKOFF_CAP_MIN) * 60000;

/**
 * Who the commitments redaction is about, captured BEFORE the crypto-shred (afterwards the
 * names cannot be read). contact_ids: the contact plus every contact merged into it, at any
 * depth (the photo shred's merged_into rule, followed transitively). term_hashes: per-org
 * HMACs (the blind-index key) of each name phrase, each name word and each email; no
 * plaintext leaves this function. max_words: the longest phrase, so the text side knows
 * how far to look.
 */
function commitmentsSubject(orgId, row) {
  const db = store.getDb();
  const ids = [row.id];
  for (let i = 0; i < ids.length && ids.length < 500; i += 1) {
    for (const m of db.prepare('SELECT id FROM contacts WHERE org_id = ? AND merged_into = ?').all(orgId, ids[i])) {
      if (!ids.includes(m.id)) ids.push(m.id);
    }
  }
  const { termWords, MAX_WORDS_CAP } = require('../commitments/redactText.js');
  const strictNames = require('./strictNames.js');
  const cx = require('./crypto.js');
  const terms = new Set();
  let maxWords = 1;
  const addName = (text) => {
    const ws = termWords(text).slice(0, MAX_WORDS_CAP);
    if (!ws.length) return;
    terms.add(`name\u0000${ws.join(' ')}`);
    maxWords = Math.max(maxWords, ws.length);
    for (const w of ws) if (w.length >= 2) terms.add(`name\u0000${w}`);
  };
  for (const id of ids) {
    const c = store.getContactRow(orgId, id);
    if (!c || c.status === 'erased' || c.kind === 'organisation') continue;
    const dek = store.dekFor(c);
    if (c.display_name_ct) { if (dek) addName(strictNames.revealName(orgId, c, dek)); } else addName(c.display_name);
    const { parts, override } = strictNames.readName(orgId, c, dek);
    for (const k of ['given', 'middle', 'family', 'nickname', 'phonetic_given', 'phonetic_family']) addName(parts[k]);
    addName([parts.given, parts.family].filter(Boolean).join(' '));
    addName(override);
    if (dek && c.preferred_name_ct) {
      try { addName(cx.decryptField(dek, c.preferred_name_ct, store.bindOf(orgId, c.id, 'preferred_name'))); } catch { /* unreadable: nothing to match */ }
    }
    if (dek) {
      for (const i of db.prepare("SELECT id, ciphertext FROM contact_identifiers WHERE org_id = ? AND contact_id = ? AND channel = 'email'").all(orgId, id)) {
        try { terms.add(`email\u0000${String(cx.decryptField(dek, i.ciphertext, store.bindOf(orgId, id, `identifier:${i.id}`))).toLowerCase()}`); } catch { /* skip */ }
      }
    }
  }
  const term_hashes = [...terms].map((t) => {
    const [kind, value] = t.split('\u0000');
    return cx.blindIndex(orgId, TERM_CHANNEL[kind], value);
  });
  return { contact_ids: ids, term_hashes, max_words: maxWords };
}

/** matches(kind, normalised) over the stored HMACs; dual lookup so a key rotation window still matches. */
function matcherFor(orgId, subject) {
  const set = new Set(subject.term_hashes || []);
  if (!set.size) return null;
  const cx = require('./crypto.js');
  return (kind, value) => Boolean(TERM_CHANNEL[kind]) && cx.blindIndexes(orgId, TERM_CHANNEL[kind], value).some((h) => set.has(h));
}

/** One redaction pass in the commitments store (throws when that store is not open). */
function runCommitmentsRedaction(orgId, subject, nowMs) {
  return require('../commitments/store.js').redactForErasedContact(orgId, subject.contact_ids, {
    now: nowMs, matches: matcherFor(orgId, subject), maxWords: subject.max_words || 1,
  });
}

/**
 * AQ-9H LADON P1a (plan v6.2 A7): a full erase redacts the verbatim quote and the label
 * snapshot of every commitment in THIS org whose counterparty is the erased contact or a
 * contact merged into it, plus any `what`, close note, evidence ref or history string that
 * names the person (commitments.db is its own file, so this runs after the ContactsQ
 * transaction). The commitments store writes the history row and the witness. A failure
 * never undoes the erasure; the certificate says NOT_PROPAGATED and a durable follow-up
 * (contact_erasure_followups) is scheduled, which the ContactsQ scheduler tick finishes.
 */
function redactCommitments(orgId, contactId, scope, nowMs, counts, { erasureId, subject, subjectError } = {}) {
  if (scope !== 'full') return { state: 'retained' };
  try {
    // Without the name terms the named text would survive: never claim quotes_redacted, queue the retry instead.
    if (subjectError) throw Object.assign(new Error('subject_underived'), { code: 'subject_underived' });
    counts.commitments_quotes_redacted = runCommitmentsRedaction(orgId, subject, nowMs);
    return { state: 'quotes_redacted' };
  } catch (err) {
    const code = (err && (err.code || err.message)) || 'error';
    console.warn('[contactsq] erase: commitments quote redaction failed (certificate says NOT_PROPAGATED, retry scheduled):', code);
    try {
      store.getDb().prepare(`
        INSERT INTO contact_erasure_followups (erasure_id, org_id, contact_id, target, subject_json, status, attempts, last_error, next_attempt_at, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?)
      `).run(erasureId, orgId, contactId, FOLLOWUP_TARGET, JSON.stringify(subjectError ? { ...subject, names_unrecoverable: true } : subject), String(code).slice(0, 80),
        new Date(nowMs + followupBackoffMs(1)).toISOString(), new Date(nowMs).toISOString());
      return { state: 'NOT_PROPAGATED', followup: 'retry_scheduled' };
    } catch (e2) {
      console.error('[contactsq] erase: could not schedule the commitments follow-up:', e2 && (e2.code || e2.message));
      return { state: 'NOT_PROPAGATED', followup: 'not_scheduled' };
    }
  }
}

function followupView(r) {
  const res = r.result_json ? store.parseJson(r.result_json, {}) : {};
  return {
    erasure_id: r.erasure_id, contact_id: r.contact_id, target: r.target, status: r.status, attempts: r.attempts,
    last_error: r.last_error || null, next_attempt_at: r.next_attempt_at || null, created_at: r.created_at,
    completed_at: r.completed_at || null, ...(res.redacted !== undefined ? { redacted: res.redacted } : {}),
    ...(res.names_redacted !== undefined ? { names_redacted: res.names_redacted } : {}),
    ...(res.reason ? { reason: res.reason } : {}),
  };
}

/** Follow-ups of one erasure, org-scoped. Ids, states and counts only. */
function listFollowups(orgId, erasureId) {
  return store.getDb().prepare('SELECT * FROM contact_erasure_followups WHERE org_id = ? AND erasure_id = ? ORDER BY target')
    .all(String(orgId), String(erasureId)).map(followupView);
}

/**
 * The follow-up loop, driven by the ContactsQ scheduler's wall-clock check (never at boot).
 * Triad: a failed attempt is counted (attempts, last_error) and distinct from an idle tick;
 * capped backoff min(15m * 2^(n-1), 6h); a job is retired durably, either done (its term
 * hashes nulled), done_partial (names_unrecoverable: quotes and labels redacted, named text not) or
 * retired_failed after MAX_FOLLOWUP_ATTEMPTS, and never re-attempted.
 */
function createErasureFollowups({ emit = () => {} } = {}) {
  function tick({ nowMs = Date.now(), log = (m) => console.log(m) } = {}) {
    const db = store.getDb();
    const now = new Date(nowMs).toISOString();
    const sum = { attempted: 0, done: 0, failed: 0, retired: 0, backing_off: 0 };
    sum.backing_off = db.prepare("SELECT COUNT(*) AS n FROM contact_erasure_followups WHERE status = 'pending' AND next_attempt_at > ?").get(now).n;
    const due = db.prepare(`SELECT * FROM contact_erasure_followups WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      ORDER BY created_at ASC LIMIT ?`).all(now, FOLLOWUP_RUN_CAP);
    for (const f of due) {
      sum.attempted += 1;
      const ctx = { orgId: f.org_id, actor: 'service', agentId: 'erasure-followup' };
      const attempts = f.attempts + 1;
      try {
        const subject = store.parseJson(f.subject_json, { contact_ids: [f.contact_id] });
        const n = runCommitmentsRedaction(f.org_id, subject, nowMs);
        // The name terms were never derived (the shred has run, so they never can be): quotes and labels went by
        // contact id, named text did not. Never record that as done.
        const partial = Boolean(subject && subject.names_unrecoverable);
        const outcome = partial ? 'done_partial' : 'done';
        const result = partial ? { redacted: n, names_redacted: false, reason: 'names_unrecoverable' } : { redacted: n };
        db.prepare(`UPDATE contact_erasure_followups SET status = ?, attempts = ?, last_error = NULL, next_attempt_at = NULL,
          subject_json = NULL, result_json = ?, completed_at = ? WHERE erasure_id = ? AND target = ? AND org_id = ?`)
          .run(outcome, attempts, JSON.stringify(result), now, f.erasure_id, f.target, f.org_id);
        if (partial) sum.partial = (sum.partial || 0) + 1; else sum.done += 1;
        emit('quox.contacts.erasure_followup', ctx, { erasure_id: f.erasure_id, contact_id: f.contact_id, target: f.target, count: n, outcome,
          ...(partial ? { reason: 'names_unrecoverable' } : {}) });
      } catch (e) {
        const code = String((e && (e.code || e.message)) || 'error').slice(0, 80);
        const retire = attempts >= MAX_FOLLOWUP_ATTEMPTS;
        db.prepare(`UPDATE contact_erasure_followups SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?,
          subject_json = CASE WHEN ? THEN NULL ELSE subject_json END
          WHERE erasure_id = ? AND target = ? AND org_id = ?`)
          .run(retire ? 'retired_failed' : 'pending', attempts, code, retire ? null : new Date(nowMs + followupBackoffMs(attempts)).toISOString(), retire ? 1 : 0,
            f.erasure_id, f.target, f.org_id);
        sum.failed += 1;
        if (retire) sum.retired += 1;
        console.error(`[contactsq] erasure follow-up failed erasure=${f.erasure_id} target=${f.target} attempt=${attempts} code=${code}${retire ? ' RETIRED' : ''}`);
        emit('quox.contacts.erasure_followup', ctx, { erasure_id: f.erasure_id, contact_id: f.contact_id, target: f.target, outcome: retire ? 'retired_failed' : 'failed' });
      }
    }
    if (sum.attempted > 0) {
      log(`[contactsq] erasure follow-up tick attempted=${sum.attempted} done=${sum.done} partial=${sum.partial || 0} failed=${sum.failed} retired=${sum.retired} backing_off=${sum.backing_off}`);
    }
    return sum;
  }
  return { tick, erasureFollowupTick: tick };
}

/**
 * Execute an erasure. Throws ContactsqError: 404 not_found, 409 legal_hold, 409 already_erased.
 * -> { erasure, certificate }
 */
function eraseContact(orgId, contactId, { scope, reasonCode, requestedBy, nowMs = Date.now() }) {
  if (!orgId) throw new Error('eraseContact requires orgId');
  if (!SCOPES.includes(scope)) throw new store.ContactsqError(400, 'invalid_scope');
  const db = store.getDb();
  const row = store.getContactRow(orgId, contactId);
  if (!row) throw new store.ContactsqError(404, 'not_found');
  if (row.status === 'erased') throw new store.ContactsqError(409, 'already_erased');
  if (row.status === 'merged') throw new store.ContactsqError(409, 'contact_merged'); // its data now lives on the survivor: erase that one
  if (hasFlag(row, 'legal_hold')) throw new store.ContactsqError(409, 'legal_hold');

  const settings = store.getSettings(orgId);
  const now = new Date(nowMs).toISOString();
  const id = store.gid('er');
  const counts = {};
  // Captured before the crypto-shred: after it the names can no longer be read.
  let subject = { contact_ids: [row.id], term_hashes: [], max_words: 1 };
  let subjectError = false;
  if (scope === 'full') {
    try { subject = commitmentsSubject(orgId, row); } catch (e) {
      subjectError = true;
      console.warn('[contactsq] erase: could not derive the commitments redaction terms (certificate says NOT_PROPAGATED, retry scheduled):', e && (e.code || e.message));
    }
  }

  db.transaction(() => {
    // 1. Tombstone every identifier by its stored blind indexes, then delete the rows (value + index).
    const idents = db.prepare('SELECT * FROM contact_identifiers WHERE org_id = ? AND contact_id = ?').all(orgId, row.id);
    let tombstones = 0;
    for (const i of idents) {
      const dup = db.prepare(
        "SELECT 1 FROM contact_suppressions WHERE org_id = ? AND channel = ? AND blind_index = ? AND reason = 'erasure_tombstone' LIMIT 1"
      ).get(orgId, i.channel, i.blind_index);
      if (dup) continue;
      db.prepare(`
        INSERT INTO contact_suppressions (id, org_id, channel, blind_index, blind_index_canonical, bi_version, reason, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'erasure_tombstone', ?, ?)
      `).run(store.gid('cs'), orgId, i.channel, i.blind_index, i.blind_index_canonical, i.bi_version, `erasure:${id}`, now);
      tombstones += 1;
    }
    counts.identifiers_removed = db.prepare('DELETE FROM contact_identifiers WHERE org_id = ? AND contact_id = ?').run(orgId, row.id).changes;
    counts.tombstones_written = tombstones;

    // 2. Revoke every active lease (queued dial jobs included).
    counts.leases_revoked = db.prepare(
      "UPDATE contact_leases SET status = 'revoked', revoked_at = ? WHERE org_id = ? AND contact_id = ? AND status = 'active'"
    ).run(now, orgId, row.id).changes;

    require('./p5.js').onErase(db, orgId, row, now, counts, scope); // P5: facts, merge pre-images, merged shells
    if (scope === 'full') {
      // The encrypted photo row goes with the key, and so do photos still held by contacts that were merged INTO this one.
      counts.photo_shredded = require('./photos.js').deletePhoto(orgId, row.id) ? 1 : 0;
      counts.photo_shredded += db.prepare('DELETE FROM contact_photos WHERE org_id = ? AND contact_id IN (SELECT id FROM contacts WHERE org_id = ? AND merged_into = ?)').run(orgId, orgId, row.id).changes;
      counts.touchpoints_shredded = db.prepare('SELECT COUNT(*) AS n FROM contact_touchpoints WHERE org_id = ? AND contact_id = ?').get(orgId, row.id).n;
      counts.name_tokens_removed = db.prepare('DELETE FROM contact_name_tokens WHERE org_id = ? AND contact_id = ?').run(orgId, row.id).changes;
      counts.name_tokens_removed += db.prepare('DELETE FROM contact_name_bi WHERE org_id = ? AND contact_id = ?').run(orgId, row.id).changes;
      counts.edges_removed = db.prepare('DELETE FROM contact_edges WHERE org_id = ? AND (from_id = ? OR to_id = ?)').run(orgId, row.id, row.id).changes;
      db.prepare('UPDATE contacts SET primary_org_contact_id = NULL WHERE org_id = ? AND primary_org_contact_id = ?').run(orgId, row.id);
      // The crypto-shred: with dek_wrapped gone no ciphertext of this contact can ever be opened again.
      db.prepare(`
        UPDATE contacts SET dek_wrapped = NULL, display_name = 'Erased contact', sort_name = 'erased contact', display_name_ct = NULL,
          ${require('./strictNames.js').NAME_COLS.map((c) => `${c} = NULL`).join(', ')},
          preferred_name_ct = NULL, pronunciation_ct = NULL, body_ciphertext = NULL, tags_json = '[]', quiet_hours_json = NULL,
          status = 'erased', retain_until = NULL, notice_due_at = NULL, erased_at = ?, updated_at = ?
        WHERE id = ? AND org_id = ?
      `).run(now, now, row.id, orgId);
    } else {
      db.prepare('UPDATE contacts SET updated_at = ? WHERE id = ? AND org_id = ?').run(now, row.id, orgId);
    }
  })();

  const propagation = propagationFor(scope, settings.backup_retention_days, nowMs);
  const cmt = redactCommitments(orgId, row.id, scope, nowMs, counts, { erasureId: id, subject, subjectError });
  propagation.commitments = cmt.state;
  if (cmt.followup) propagation.commitments_followup = cmt.followup;
  const body = {
    certificate_version: 1,
    erasure_id: id,
    org_id: orgId,
    contact_id: row.id,
    executed_at: now,
    scope,
    reason_code: reasonCode,
    propagation,
    counts,
  };
  const certificate = { ...body, sha256: sha256(canonicalJson(body)) };
  db.prepare(`
    INSERT INTO contact_erasures (id, org_id, contact_id, scope, reason_code, requested_by, requested_at, executed_at,
      propagation_json, counts_json, certificate_json, certificate_sha256)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, orgId, row.id, scope, reasonCode, requestedBy || null, now, now, JSON.stringify(propagation), JSON.stringify(counts),
    canonicalJson(body), certificate.sha256);
  return { erasure: { id, scope, executed_at: now, counts, propagation }, certificate };
}

/** Re-derive the certificate from the stored canonical body; the hash is recomputed, not trusted. */
function getCertificate(orgId, erasureId) {
  const r = store.getDb().prepare('SELECT * FROM contact_erasures WHERE org_id = ? AND id = ?').get(orgId, String(erasureId));
  if (!r) return null;
  const body = JSON.parse(r.certificate_json);
  const hash = sha256(canonicalJson(body));
  return { certificate: { ...body, sha256: hash }, verified: hash === r.certificate_sha256 };
}

module.exports = {
  SCOPES, eraseContact, getCertificate, canonicalJson, hasFlag, propagationFor,
  MAX_FOLLOWUP_ATTEMPTS, listFollowups, createErasureFollowups, commitmentsSubject,
};
