// embeddingBackfill.js — Brain2 P4-WP2 embedding backfill
// (docs/STREAM_QUOXBRAIN2_OVERNIGHT_BUILD.md Phase F,
//  docs/STREAM_QUOXBRAIN_SECONDBRAIN_LENS.md §P4)
//
// Populates migrations/001-chunks.sql's `chunk_embeddings` table for chunks
// that don't have a row there yet, using lib/embeddingClient.js's embedTexts
// (collector /internal/embed seam, Gemini gemini-embedding-001, 768-dim).
// Idempotent: a chunk with an existing chunk_embeddings row is never
// re-selected, so a second run against the same corpus embeds nothing.
//
// Bounded + injectable, mirroring lib/quoxDream.js's resolveDeps() shape —
// every network call goes through `deps.embedFn` so this module is fully
// unit-testable with no network.

import { syncChunks } from './annIndex.js'
import { getDatabase } from './db.js'
import { embedTextsDetailed } from './embeddingClient.js'
import { resolveEmbedExclusionsDetailed, excludedVaultIds } from './brainConfig.js'
import { invalidateDenseCache, getEmbedIdle, setEmbedIdle, clearEmbedIdle } from './vaultStore.js'
import { openBackfillReader } from './backfillReader.js'

// Matches embeddingClient.js's EMBED_DIM / migrations/001-chunks.sql's
// chunk_embeddings.dim column. EMBED_MODEL is only the stamp of last resort
// (legacy embedFn injection with no model info) — the real path stamps the
// model the collector actually used per text (BRAIN2-SEMANTIC 2026-08-25:
// the constant stamp is what mis-labelled 44k rows across two spaces).
const EMBED_MODEL = 'gemini-embedding-001'
const EMBED_DIM = 768

// PER-TEXT BYTE GUARD (2026-08-31 poison-batch incident, org
// 01KKNKH398KKEWB36JXRYR70QH): chunker.js's MAX_CHARS (1200 chars) bounds a
// NORMAL chunk, but chunker.js documents an explicit escape hatch — "a
// fence atom that is itself larger than MAX_CHARS is flushed as its own
// oversize chunk" — and a raw session transcript fed straight into a note
// body can land in note_chunks.text as a single multi-MB atom. The
// collector already truncates any text over EMBED_MAX_INPUT_CHARS
// (routes/quoxchat.js, 24000 chars) before it ever reaches the provider, so
// anything past that point buys nothing but network/JSON overhead — and is
// the likely reason this org's batches blew embeddingClient's 45s timeout
// on every attempt while other orgs' batches (no outsized text) embedded
// fine in the same window. Cap client-side at that SAME collector boundary,
// converted to bytes with a worst-case 4-bytes/char UTF-8 margin, so a text
// the collector would have accepted whole is never rejected here, and a
// text that was only ever going to be truncated to noise is never sent.
const EMBED_TEXT_MAX_BYTES = 24000 * 4 // 96,000 bytes

// QORTEX-VNEXT 2026-12-06 (live: 'event loop blocked ~114538ms; jobs:
// embed-backfill'): rows per vector-write transaction. A 200-row write of ~3 KB
// vectors was one synchronous transaction on a ~1 MB/s disk; slices of this
// size commit with a yield between them. Each row is an independent upsert, so
// slicing changes no outcome.
const WRITE_SLICE = 10

// DURABLE RETIREMENT (2026-08-31 poison-batch incident): sentinel `model`
// stamps used to permanently take a chunk out of BOTH the "missing
// embeddings" pass (getChunksMissingEmbeddings' `ce.chunk_id IS NULL` check
// is satisfied by any row, sentinel or real) and the space-healing pass
// (explicitly excluded below) — without a schema migration. `vector` is
// left NULL for these rows, which already keeps them out of dense search
// (vaultStore.js loadDenseVectors filters `ce.vector IS NOT NULL`). This
// reuses the existing chunk_embeddings table rather than adding new
// per-chunk retry-state schema (embeddingBackfillScheduler.js's own comment
// notes none exists today, by design).
const RETIRED_OVERSIZE_MODEL = '__quoxbrain_retired_oversize__'
const RETIRED_POISON_MODEL = '__quoxbrain_retired_poison__'

function resolveDeps(deps = {}, orgId) {
  // Detailed (texts[]) -> { vectors, models } function — defaults to the real
  // collector seam, forwarding this run's orgId so the collector can resolve
  // org-scoped BYOK provider keys. Tests inject a fake directly, no fetch
  // mocking needed. A legacy vectors-only `embedFn` injection still works:
  // wrapped, with models falling back to EMBED_MODEL.
  if (deps.embedDetailedFn) return { embedDetailedFn: deps.embedDetailedFn }
  if (deps.embedFn) {
    return {
      embedDetailedFn: async (texts) => {
        const vectors = await deps.embedFn(texts)
        const list = Array.isArray(vectors) ? vectors : []
        return { vectors: list, models: list.map((v) => (v ? EMBED_MODEL : null)) }
      },
    }
  }
  return { embedDetailedFn: (texts) => embedTextsDetailed(texts, { orgId, caller: 'backfill' }) }
}

function now() {
  return new Date().toISOString()
}

/**
 * Chunks visible to `orgId` (its OWN creation org — this is a maintenance
 * job over org_id, not a scope-union retrieval read) that have no
 * chunk_embeddings row yet, joined to notes per the task's read shape.
 * Bounded by `limit`.
 */
// QORTEX 2026-12-01: on a fully embedded org these selections used to read every note_chunks row (text inline) and
// probe chunk_embeddings rows (vector inline) only to find nothing, blocking the main thread for seconds per tick on a
// slow disk. The candidate rowids are now chosen from index pages alone (migration 043, named with INDEXED BY because
// the planner otherwise prefers idx_chunks_org for its free rowid order and the chunk_embeddings primary key for its
// uniqueness, both of which read table rows), then only the selected rows are fetched for their text. Same rows, same
// ORDER BY nc.rowid. Exported so test/backfillQueryPlans.test.js can assert the plans.
export function missingEmbeddingsSql(excludedCount = 0) {
  return `
    SELECT nc.id AS chunkId, nc.org_id AS orgId, nc.note_id AS noteId, nc.text AS text, nc.vault_id AS vaultId
    FROM note_chunks nc
    WHERE nc.rowid IN (
      SELECT c.rowid
      FROM note_chunks c INDEXED BY idx_note_chunks_org_backfill
      JOIN notes n ON n.id = c.note_id
      WHERE c.org_id = ?
        AND NOT EXISTS (SELECT 1 FROM chunk_embeddings ce INDEXED BY idx_chunk_embeddings_chunk_model WHERE ce.chunk_id = c.id)
        ${excludedCount > 0 ? `AND c.vault_id NOT IN (${Array.from({ length: excludedCount }, () => '?').join(',')})` : ''}
      ORDER BY c.rowid
      LIMIT ?
    )
    ORDER BY nc.rowid
  `
}

export const HAS_HEALABLE_EMBEDDINGS_SQL = `
  SELECT 1
  FROM note_chunks nc INDEXED BY idx_note_chunks_org_backfill
  JOIN chunk_embeddings ce INDEXED BY idx_chunk_embeddings_chunk_model ON ce.chunk_id = nc.id
  WHERE nc.org_id = ? AND ce.model NOT IN (?, ?)
  LIMIT 1
`

export const MISMATCHED_EMBEDDINGS_SQL = `
  SELECT nc.id AS chunkId, nc.org_id AS orgId, nc.note_id AS noteId, nc.text AS text, nc.vault_id AS vaultId
  FROM note_chunks nc
  WHERE nc.rowid IN (
    SELECT c.rowid
    FROM note_chunks c INDEXED BY idx_note_chunks_org_backfill
    JOIN chunk_embeddings ce INDEXED BY idx_chunk_embeddings_chunk_model ON ce.chunk_id = c.id
    WHERE c.org_id = ? AND ce.model != ? AND ce.model NOT IN (?, ?)
      AND (c.vault_id IS NULL OR c.vault_id NOT IN (SELECT value FROM json_each(?)))
    ORDER BY c.rowid
    LIMIT ?
  )
  ORDER BY nc.rowid
`

/** Encodes a plain number[] vector as the Buffer BLOB shape
 * vaultStore.denseSearchChunks' decodeVectorBlob expects back:
 * a Float32Array's raw bytes. */
function encodeVectorBlob(vector) {
  return Buffer.from(new Float32Array(vector).buffer)
}

/**
 * Backfills chunk_embeddings for chunks belonging to `orgId` that don't have
 * one yet. Never throws — any embedFn failure for a batch is caught and
 * counted, not fatal to the run. Distinct outcomes matter to the caller
 * (INFRA-CPU, 2026-08-30 CPU incident; poison-batch incident, 2026-08-31):
 *   - `failed`: a TOTAL call failure (network down, embeddingClient's 45s
 *     timeout on a non-timeout-triggering error — best-effort contract
 *     returns [] rather than throwing) — every sendable candidate this run
 *     is unembeddable because the request itself never came back. Also
 *     covers a per-text sub-call that embeddingClient.js never (re)sent at
 *     all this tick because its per-tick bisection budget ran out or it
 *     judged the embed endpoint down (`budgetExhausted`/`endpointDown` —
 *     STABILITY-AUDITS, 2026-08-31 systemic-slowness incident): neither
 *     says anything about the text itself, so it is NOT durably retired,
 *     just counted failed like any other total failure.
 *   - `skipped`: the provider responded 200 and explicitly declined an
 *     individual text (`null` entry within an otherwise successful batch).
 *   - `retiredOversize`: a text over EMBED_TEXT_MAX_BYTES was never sent at
 *     all, and is durably retired (see RETIRED_OVERSIZE_MODEL) so it never
 *     blocks this org's queue again.
 *   - `retiredPoison`: a text was sent but timed out
 *     SINGLE_TEXT_TIMEOUT_MAX_ATTEMPTS times in a row (embeddingClient.js's
 *     `timedOutRetired` flag) and is durably retired the same way — this is
 *     what stops a single poison text from permanently blocking every other
 *     chunk in the org's queue, the live bug this fixes (org
 *     01KKNKH398KKEWB36JXRYR70QH, 372 docs that could never embed).
 * Conflating any of these previously made a dead embed seam, a declined
 * text, and a permanently-poison text indistinguishable from one another,
 * so callers never saw the right signal to act on.
 *
 * @param {string} orgId
 * @param {{limit?:number, dryRun?:boolean}} [opts] - `limit` bounds how many
 *   un-embedded chunks a single call processes (default 200); `dryRun` calls
 *   embedFn (so the report is honest about what WOULD happen) but performs
 *   no INSERT — including no retirement row.
 * @param {object} [deps] - injectable { embedFn }
 * @returns {Promise<{embedded:number, skipped:number, healed:number, failed:number, retiredOversize:number, retiredPoison:number, error:string|null}>}
 */
const DEFAULT_POISON_REQUEUE_MS = 24 * 60 * 60 * 1000
const POISON_REQUEUE_MAX_ROWS = 50
function poisonRequeueMs() {
  const n = Number(process.env.QUOXBRAIN_EMBED_POISON_REQUEUE_MS)
  return process.env.QUOXBRAIN_EMBED_POISON_REQUEUE_MS !== undefined && Number.isFinite(n) && n >= 0 ? n : DEFAULT_POISON_REQUEUE_MS
}

/** Deletes up to POISON_REQUEUE_MAX_ROWS poison sentinels older than the cooling period so the chunks become "missing" again.
 *  QORTEX-VNEXT 2026-12-06: the candidates are chosen on the backfill read worker (the old single DELETE walked and
 *  sorted every sentinel of the org through (org_id, model) on the main thread); the main thread deletes only those
 *  ids, by primary key, and only while they are still old poison sentinels. */
async function requeueRetiredPoison(db, orgId, reader) {
  const cutoff = new Date(Date.now() - poisonRequeueMs()).toISOString()
  const ids = await reader.read('poisonRequeueIds', { orgId, model: RETIRED_POISON_MODEL, cutoff, limit: POISON_REQUEUE_MAX_ROWS })
  if (!ids || ids.length === 0) return 0
  const del = db.prepare('DELETE FROM chunk_embeddings WHERE chunk_id = ? AND model = ? AND vector IS NULL AND updated_at < ?')
  let changes = 0
  db.transaction((xs) => { for (const id of xs) changes += del.run(id, RETIRED_POISON_MODEL, cutoff).changes })(ids)
  if (changes > 0) console.log(`[EmbedBackfill] org=${orgId} requeued ${changes} timeout-retired chunk(s) after the cooling period`)
  return changes
}

export async function backfillEmbeddings(orgId, { limit = 200, dryRun = false, currentModel: knownModel = null } = {}, deps = {}) {
  const { embedDetailedFn } = resolveDeps(deps, orgId)

  // BRAIN2-V3 B4: per-org "Exclude sources from embedding" (setting >
  // env). Resolved once per run. Excluded vault text is never selected
  // below, and embedAndWrite re-checks as defence in depth.
  // BRAIN2-W2 2: privacy fail-closed. If the exclusion setting cannot be read
  // and no last-known-good exists for this org, we cannot know which vaults
  // are excluded, so NOTHING is embedded this tick (counted as a failure so
  // the scheduler backs off and the log says why). A resolver throw is the
  // same: never "no exclusions".
  // QORTEX-VNEXT 2026-12-06: every heavy read of this run (vault list,
  // missing and mismatched selections, the healing probe, the ANN live sync)
  // goes to a backfill read worker with its own read-only connection; writes
  // stay here in WRITE_SLICE transactions. A failed read throws into the
  // existing catch below and is counted as this org's error.
  const reader = openBackfillReader({ label: 'embed-backfill' })
  try {
    return await backfillEmbeddingsWith(orgId, { limit, dryRun, knownModel }, deps, embedDetailedFn, reader)
  } finally {
    reader.close()
  }
}

async function backfillEmbeddingsWith(orgId, { limit, dryRun, knownModel }, deps, embedDetailedFn, reader) {
  const idleKey = `org:${orgId}`
  let idleSignal = null
  let excluded = new Set()
  try {
    const { tokens, known } = await resolveEmbedExclusionsDetailed(orgId, deps)
    if (!known) {
      const msg = `embed exclusion setting unavailable and no last-known-good for org=${orgId}; skipping embedding this tick (fail closed)`
      console.error(`[EmbedBackfill] ${msg}`)
      return { embedded: 0, skipped: 0, healed: 0, failed: 1, retiredOversize: 0, retiredPoison: 0, error: msg }
    }
    if (tokens.length > 0) {
      const vaults = await reader.read('vaultsForOrg', { orgId })
      excluded = excludedVaultIds(tokens, vaults)
    }
  } catch (err) {
    const msg = `exclusion lookup failed for org=${orgId}: ${err.message}; skipping embedding this tick (fail closed)`
    console.error(`[EmbedBackfill] ${msg}`)
    return { embedded: 0, skipped: 0, healed: 0, failed: 1, retiredOversize: 0, retiredPoison: 0, error: msg }
  }

  let embedded = 0
  let skipped = 0
  let healed = 0
  let failed = 0
  let retiredOversize = 0
  let retiredPoison = 0
  let error = null

  const upsertRows = async (db, toWrite) => {
    const upsert = db.prepare(`
      INSERT INTO chunk_embeddings (chunk_id, org_id, model, dim, vector, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(chunk_id) DO UPDATE SET
        model = excluded.model, dim = excluded.dim,
        vector = excluded.vector, updated_at = excluded.updated_at
    `)
    const tx = db.transaction((rows) => {
      for (const r of rows) {
        upsert.run(r.chunkId, r.orgId, r.model, EMBED_DIM, encodeVectorBlob(r.vector), now())
      }
    })
    for (let i = 0; i < toWrite.length; i += WRITE_SLICE) {
      if (i > 0) await new Promise((r) => setImmediate(r))
      tx(toWrite.slice(i, i + WRITE_SLICE))
    }
    // 075: new/changed vectors must be visible to dense search now, not after the cache TTL.
    for (const o of new Set(toWrite.map((r) => r.orgId))) invalidateDenseCache(o)
  }

  // DURABLE RETIREMENT: writes a chunk_embeddings row with a sentinel model
  // and a NULL vector, which (a) satisfies getChunksMissingEmbeddings' "not
  // missing" check so this chunk is never re-selected, and (b) is excluded
  // from dense search (vaultStore.js's `ce.vector IS NOT NULL` filter) and
  // from the space-healing mismatch query below, so a retired chunk is
  // never resurrected into a retry loop by either path.
  const retireChunk = (db, candidate, model) => {
    if (dryRun) return
    db.prepare(`
      INSERT INTO chunk_embeddings (chunk_id, org_id, model, dim, vector, updated_at)
      VALUES (?, ?, ?, 0, NULL, ?)
      ON CONFLICT(chunk_id) DO UPDATE SET
        model = excluded.model, dim = excluded.dim,
        vector = excluded.vector, updated_at = excluded.updated_at
    `).run(candidate.chunkId, candidate.orgId, model, now())
  }

  /** Embeds `candidates`, returns { written, skippedHere, failedHere,
   * retiredOversizeHere, retiredPoisonHere, currentModel }. */
  const embedAndWrite = async (db, candidates) => {
    // PER-TEXT BYTE GUARD: filter oversize texts out BEFORE they're ever
    // sent — the collector would only truncate them anyway (see
    // EMBED_TEXT_MAX_BYTES' comment), and a multi-MB text in a batch
    // payload is the plausible reason a batch never came back inside
    // embeddingClient's timeout in the first place.
    const sendable = []
    let retiredOversizeHere = 0
    for (const c of candidates) {
      if (c.vaultId && excluded.has(c.vaultId)) continue
      const byteLen = Buffer.byteLength(c.text || '', 'utf8')
      if (byteLen > EMBED_TEXT_MAX_BYTES) {
        retireChunk(db, c, RETIRED_OVERSIZE_MODEL)
        retiredOversizeHere += 1
        console.warn(`[EmbedBackfill] chunk=${c.chunkId} note=${c.noteId} org=${c.orgId} is ${byteLen} bytes, over the ${EMBED_TEXT_MAX_BYTES}-byte per-text embed cap — retired without being sent (will not be retried)`)
        continue
      }
      sendable.push(c)
    }

    if (sendable.length === 0) {
      return { written: 0, skippedHere: 0, failedHere: 0, retiredOversizeHere, retiredPoisonHere: 0, currentModel: null }
    }

    const { vectors, models, timedOutRetired, budgetExhausted, endpointDown } = await embedDetailedFn(sendable.map((c) => c.text))
    // A TOTAL call failure (embeddingClient's best-effort contract — network
    // down, HTTP error, malformed response) — every sendable candidate is
    // unembeddable this run because the request itself never came back,
    // none written. This is `failed`, not `skipped`: nothing about the text
    // was declined, the seam just didn't answer. (A batch-level TIMEOUT no
    // longer reaches this branch at all in the normal case — embeddingClient
    // bisects timeouts down to individual texts, see embeddingClient.js's
    // ADAPTIVE SPLIT ON TIMEOUT comment — so this now only fires for a
    // seam that's genuinely down.)
    if (!Array.isArray(vectors) || vectors.length === 0) {
      return { written: 0, skippedHere: 0, failedHere: sendable.length, retiredOversizeHere, retiredPoisonHere: 0, currentModel: null }
    }

    const rows = []
    let skippedHere = 0
    let retiredPoisonHere = 0
    let failedHere = 0
    for (let i = 0; i < sendable.length; i++) {
      const vector = vectors[i]
      if (!Array.isArray(vector) || vector.length === 0) {
        // STABILITY-AUDITS (2026-08-31 systemic-slowness incident): a text
        // whose sub-call was never (re)sent because embeddingClient's
        // per-tick bisection budget ran out, or because it judged the embed
        // endpoint down for the rest of this tick (budgetExhausted[i] /
        // endpointDown[i]), is an ordinary FAILED text — same bucket as a
        // total call failure, since the provider never got a chance to
        // answer. Unlike timedOutRetired, neither says anything about the
        // text itself, so there is no basis to durably retire it — it stays
        // retry-eligible next tick. This is also what keeps
        // embeddingBackfillScheduler.js's per-org failure streak
        // (8e1a0958's per-org backoff) from fully resetting on a tick that
        // made SOME progress before the budget/endpoint cut it off short:
        // the scheduler only clears the streak when a tick's `failed` count
        // is zero, so counting these here (rather than as `skipped`)
        // preserves the sawtooth instead of re-arming the storm on every
        // partial-progress tick.
        if ((budgetExhausted && budgetExhausted[i]) || (endpointDown && endpointDown[i])) {
          failedHere += 1
        } else if (timedOutRetired && timedOutRetired[i]) {
          // A text that timed out SINGLE_TEXT_TIMEOUT_MAX_ATTEMPTS times in
          // a row (embeddingClient's timedOutRetired flag) is genuinely
          // poison — durably retire it so it stops blocking the rest of the
          // org's queue, the exact failure mode of the poison-batch
          // incident. A text the provider merely explicitly declined
          // (ordinary null, no timeout) stays an ordinary `skipped` — it may
          // well embed next run.
          retireChunk(db, sendable[i], RETIRED_POISON_MODEL)
          retiredPoisonHere += 1
          const byteLen = Buffer.byteLength(sendable[i].text || '', 'utf8')
          console.warn(`[EmbedBackfill] chunk=${sendable[i].chunkId} note=${sendable[i].noteId} org=${sendable[i].orgId} (${byteLen} bytes) timed out repeatedly and is being durably retired (will not be retried again)`)
        } else {
          skippedHere += 1
        }
        continue
      }
      // A vector with no model report is stamped EMBED_MODEL (legacy
      // collector fallback) rather than dropped: better an old-style stamp
      // than a hole, and healing corrects it once models flow.
      rows.push({ chunkId: sendable[i].chunkId, orgId: sendable[i].orgId, vector, model: models?.[i] || EMBED_MODEL })
    }

    // QUOXCHAT-BRUTALOOP 2026-10-20: EVERY text of a multi-text batch null (no timeout, no budget/endpoint flag) is the
    // provider not answering (out of credits: the collector nulls each text on a quota 429), not a run of declines.
    // Counting them as skipped hid a 510-call 429 storm every tick ("0 failed") and kept the per-org failure backoff
    // from ever engaging. They are failed, and the caller skips the rest of this org's tick.
    let providerDown = false
    if (rows.length === 0 && sendable.length >= 2 && skippedHere === sendable.length) {
      failedHere += skippedHere
      skippedHere = 0
      providerDown = true
      console.warn(`[EmbedBackfill] org=${sendable[0].orgId}: every one of ${sendable.length} texts came back empty: provider not answering, counted as failed`)
    }

    if (!dryRun && rows.length > 0) {
      await upsertRows(db, rows)
      // ANN live sync (no-op unless QUOXBRAIN_ANN=qdrant); never throws, a
      // failure rewinds the ANN backfill cursor so the job re-syncs the rows.
      await syncChunks(db, rows.map((r) => r.chunkId), { reader })
    }
    return { written: rows.length, skippedHere, failedHere, retiredOversizeHere, retiredPoisonHere, providerDown, currentModel: rows.find((r) => r.model)?.model || null }
  }

  try {
    const db = getDatabase()
    let currentModel = null
    let budget = limit

    // 085: poison retirement is for chunks that timed out repeatedly, but a
    // provider outage looks identical. Re-open old sentinels so the chunk is
    // attempted again; a truly poisonous text just re-retires and waits again.
    if (!dryRun && (await requeueRetiredPoison(db, orgId, reader)) > 0) clearEmbedIdle(idleKey)

    // QORTEX-VNEXT 2026-12-06 (live: every tick '1 org(s), 0 embedded ... nothing
    // was embedded or healed'): discovery counts can say "work" for an org whose
    // remaining chunks this run can never select (an excluded vault, a chunk
    // whose note is gone), and each tick then walked the org's whole index and
    // probed the provider for nothing. When the caller knows the live model, a
    // run that found nothing records the work signal (plus exclusions and model)
    // durably; while it is unchanged the org is answered idle without a walk.
    if (!dryRun && knownModel) {
      idleSignal = `${await reader.read('workSignal', { orgId })}|${[...excluded].sort().join(',')}|${knownModel}`
      if (getEmbedIdle(idleKey)?.signal === idleSignal) {
        return { embedded: 0, skipped: 0, healed: 0, failed: 0, retiredOversize: 0, retiredPoison: 0, error: null, idle: true }
      }
    }

    // BRAIN2-V3 B4: chunks in vaults the org excluded from embedding are never
    // selected, so their text never reaches the embed client.
    const missing = await reader.read('missingChunks', { orgId, excluded: [...excluded], limit: budget })
    if (missing.length > 0) {
      const r = await embedAndWrite(db, missing)
      embedded = r.written
      skipped += r.skippedHere
      failed += r.failedHere
      retiredOversize += r.retiredOversizeHere
      retiredPoison += r.retiredPoisonHere
      currentModel = r.currentModel
      budget -= missing.length
      // provider not answering: no healing probe or healing batch for this org this tick
      if (r.providerDown || (r.written === 0 && r.failedHere > 0 && r.failedHere === missing.length)) budget = 0
    }

    // SPACE HEALING (BRAIN2-SEMANTIC): rows embedded under a different model
    // live in a different vector space and are invisible to (or noise in)
    // dense search — re-embed them under the provider resolving NOW. When the
    // missing pass didn't reveal the current model, probe with one tiny embed.
    if (budget > 0) {
      // Sentinel-retired rows don't count as "has embeddings" — an org whose
      // ONLY chunk_embeddings rows are retirement sentinels (every real
      // chunk oversize/poison-retired) has nothing to heal, and without this
      // exclusion every tick would waste a probe embed call forever trying
      // to learn a "current model" for space healing that will never find
      // anything to re-embed.
      const hasEmbeddings = await reader.read('hasHealable', { orgId })
      if (!currentModel && hasEmbeddings) {
        // Nothing was missing, so this run never learned which provider
        // resolves right now — probe with one tiny embed. Skipped entirely
        // for orgs with no embeddings (nothing to heal).
        const probe = await embedDetailedFn(['quoxbrain embedding model probe'])
        currentModel = probe?.models?.find(Boolean) || null
      }
      if (!hasEmbeddings) currentModel = null
      if (currentModel) {
        // Sentinel-retired rows (RETIRED_OVERSIZE_MODEL / RETIRED_POISON_MODEL)
        // always mismatch currentModel too — explicitly excluded so a
        // retired chunk is never re-selected for healing and re-attempted.
        // 083: excluded vaults are filtered IN SQL, before LIMIT, so excluded
        // mismatched rows cannot occupy the whole batch and starve eligible ones.
        const mismatched = await reader.read('mismatchedChunks', { orgId, currentModel, excluded: [...excluded], limit: budget })
        if (mismatched.length > 0) {
          const r = await embedAndWrite(db, mismatched)
          healed = r.written
          skipped += r.skippedHere
          failed += r.failedHere
          retiredOversize += r.retiredOversizeHere
          retiredPoison += r.retiredPoisonHere
        }
      }
    }
  } catch (err) {
    error = err.message
  }

  const idle = !error && embedded === 0 && healed === 0 && skipped === 0 && failed === 0 && retiredOversize === 0 && retiredPoison === 0
  if (idle && idleSignal) {
    try { setEmbedIdle(idleKey, idleSignal) } catch (err) { console.error(`[EmbedBackfill] org=${orgId} idle record not written: ${err.message}`) }
  }
  // `idle` is reported only to callers that passed the live model (the scheduler); others keep the old result shape.
  return { embedded, skipped, healed, failed, retiredOversize, retiredPoison, error, ...(idle && idleSignal ? { idle: true } : {}) }
}

export { EMBED_TEXT_MAX_BYTES, RETIRED_OVERSIZE_MODEL, RETIRED_POISON_MODEL }
export default { backfillEmbeddings }
