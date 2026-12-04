# heldout-blind7: blind held-out retrieval set (QORTEX-VNEXT P0)

- **Date:** 2026-11-10
- **Author:** QORTEX-VNEXT P0 worker
- **Written:** BEFORE any QORTEX-VNEXT retrieval change. No eval was run, no search was run, no ranking code or tuning history was read while writing it.
- **Corpus:** the owner's dev org Qortex brain (org `01KKNKH398KKEWB36JXRYR70QH`), org-scoped notes only.

## Rule

This set is **never used for tuning**. Do not read its per-query results while changing retrieval, do not add, drop or reword questions after seeing a score, and do not widen `acceptable` lists to lift a number. Goalposts only move up: if a question turns out to be wrong (the note changed or was deleted), fix it in its own commit naming the change, with a second reviewer.

## Counts

| Kind | Count |
|---|---|
| Answerable paraphrases | 41 |
| Near-miss (must abstain) | 10 |

Answerable by category: historical 10, why 9, person/project 8, systems 4, old 3, recent 3, alias (Brain2 vs Qortex) 2, cross-note 2.

Answerable by source: agent memory 12, NotesQ 10, QuoxPlan 8, docs 3, dev-session transcripts 2, QuoxMemory 1, governance incidents 1, RepoBrain code 2, git commits 2.

Layer: 37 `knowledge`, 4 `systems` (the code and commit targets, tagged `layer: "systems"` so that layer is measured separately and can be split out later).

## Format

`dev-org-set7.json` follows `eval/heldout.mjs` exactly (`description`, `org_id`, `paraphrases[{noteId, question, acceptable}]`, `nearMisses[{query, topic}]`), so `node eval/compare.mjs --dir eval/heldout-blind7` can run it. Extra paraphrase fields `category`, `layer` and `source` are annotations only; `loadHeldout` ignores them. This README is not JSON, so the loader skips it.

`acceptable` is used only where another note genuinely answers the same question: duplicate notes (the two QuoxDream docs copies, the five governance incidents sharing one resolution) and the two cross-note questions, which need the primary plus the listed note. Strict metrics count the primary `noteId` only.

## Method

1. **Browsing, not searching.** Candidates came from read-only `ORDER BY random()` samples of each vault (NotesQ, Agent Memory, QuoxMemory, QuoxPlan streams/plans/notes, Quox Docs, Governance, Dev Sessions, RepoBrain, git history), filtered to org scope and bodies of 400+ characters, plus `quox notes ls --scope all`. For the renamed-entity questions, the title list of notes naming Brain2/Qortex was browsed. Retrieval (`quox brain search`, `context`, `related`) was never used, so selection is not biased toward what retrieval already finds.
2. **Fresh targets.** Every noteId used in earlier non-sealed sets (`heldout`, `heldout-untuned`, `heldout-blind3..6`, `tune-dev7`) was excluded. Sealed files were never opened.
3. **Read in full.** Each target was read before a question was written; the answer is in the target (for cross-note, in the target plus its `acceptable` note).
4. **Paraphrased.** Questions are phrased the way a person would ask, avoiding the target's title and distinctive words. Each was pre-checked with the `overlap()` function from `heldout.mjs` against the target's title plus body: all 41 sit within Jaccard <= 0.3 and coverage <= 0.5, so none should be rejected by `compare.mjs` (its check uses the served note text, which may differ slightly).
5. **No secrets.** No credentials, IPs or hostnames appear in question text.

## Near-miss verification

Each near-miss is on a topic the corpus covers, but its specific answer is absent. Checked by reading the adjacent notes in full and by SQL `LIKE` over `notes.body` and `notes.title` for the org:

- 0 matches: `per team per month`, `trademark registration`, `uspto`, `lambda@edge`, `on call rotation`, `fargate`, `penetration testing firm`, `grafana dashboard id`, `first week views`, `youtube views`.
- The pricing decision and the seven other demo-team NotesQ notes contain no price amount.
- The customer interview names only a "head of ops"; no other note names that person.
- The only mention of the September design partner survey gives a response count, not results.
- The Qortex rename note records the trademark check as pending, with no number.
