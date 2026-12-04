# QuoxBrain held-out comparative eval

Generated 2026-11-10T19:35:03.462Z. Verdict: **FAIL**.

Held-out set: 41 paraphrases kept of 41 loaded (0 rejected for overlap or missing text), 10 near-miss negatives. Overlap limits: Jaccard <= 0.3, coverage <= 0.5.

Strict counts only the labelled primary noteId; lenient also accepts the fixture `acceptable` notes. Gates use strict.

| Metric | FTS-only | Dense-only | Hybrid | Hybrid minus FTS |
|---|---|---|---|---|
| recall@5 (strict, noteId only) | 0.220 | 0.390 | 0.390 | +0.171 |
| nDCG@10 (strict, noteId only) | 0.203 | 0.347 | 0.335 | +0.132 |
| MRR (strict, noteId only) | 0.175 | 0.304 | 0.287 | +0.112 |
| recall@5 (lenient, noteId or acceptable) | 0.220 | 0.415 | 0.415 | +0.195 |
| MRR (lenient, noteId or acceptable) | 0.175 | 0.329 | 0.312 | +0.137 |
| abstention precision | 1.000 | 0.333 | 0.500 | -0.500 |
| abstention recall | 0.200 | 0.100 | 0.100 | -0.100 |

Retrieval paths seen: hybrid arm {"hybrid":51}, fts arm {"fts":51}, dense arm {"dense":51}.

Rerank outcomes, hybrid arm: llm 0, failed 51, skipped 0, off 0, abstained by reranker 0.
WARNING: hybrid arm: every rerank failed, this run did NOT measure the reranker.

Gate failures:
- recall@5 0.390 < 0.5
- nDCG@10 0.335 < 0.35
- abstention recall 0.100 < 0.5

## Context (QORTEX-VNEXT P0 baseline, written by the session that ran it)
- Live dev brain (owner org, 45,114 notes), run 2026-11-10 ~19:30 UTC from session/qortex-p0 eval code against the RUNNING service (the p0 branch was not deployed).
- Every rerank call failed: the reranker uses OpenAI gpt-4o-mini via the collector and the OpenAI account has no credits. So this hybrid number is hybrid WITHOUT rerank. The previous published figure (blind6, recall@5 0.762, 2026-10-11) was measured with rerank working; the like-for-like blind6 dense-only figure was 0.476.
- 21 of 41 answerable questions never surfaced their target in the returned results at all.
- Hybrid recall@5 by source: agent memory 6/12, NotesQ 4/10, QuoxPlan 5/8, docs 0/3, transcripts 0/2, code 0/2, commits 1/2, governance 0/1, QuoxMemory 0/1.
- By question type: historical decisions 3/10, why 3/8, person/project 3/7, cross-note 3/4, alias 1/2, old 1/3, recent 1/3, systems 1/4.
- This set (blind7) must never be used for tuning. Re-run it after each retrieval change and after the OpenAI top-up (rerank on) to separate the two effects.
