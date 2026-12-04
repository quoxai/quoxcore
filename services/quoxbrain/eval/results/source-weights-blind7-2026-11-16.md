# QORTEX-VNEXT P4: source-weight A/B on heldout-blind7 (2026-11-16)

Runner: `node eval/sourceWeightsAB.mjs --dir eval/heldout-blind7` (compare.mjs `runArm`, so the metrics match compare reports), live dev brain, org-scoped, service-key `kindPriors` override, no deploy. 41 paraphrases kept (0 rejected for overlap), 10 near-misses. Candidates C1-C4 were declared in the runner before the first run; per-query results were not read.

Search leg: `retrieval: 'fts'`, rerank and expand off (embeddings paused, owner's choice). Every arm valid (51/51 on the fts path). Context: POST /brain/context with the same table, timed client side; the live context path ran `hybrid` on all 51 calls (the dense leg serves from stored vectors), so context p95 is the live path, not FTS-only.

| Arm | Table | recall@5 | MRR | abstention recall | abstention precision | context p95 ms |
|---|---|---|---|---|---|---|
| baseline | shipped defaults (transcript_session 0.7, git_commit 0.7) | 0.220 | 0.172 | 0.200 | 0.667 | 941 (first run 1340) |
| C1 | transcripts 0.5 | 0.220 | 0.170 | 0.200 | 0.500 | 922 |
| C2 | systems 0.7 (code, commits, QuoxPlan) | 0.171 | 0.141 | 0.200 | 0.400 | 942 |
| C3 | curated 1.2 | 0.220 | 0.163 | 0.200 | 0.400 | 1005 |
| C4 | C1 + C2 + C3 | 0.195 | 0.144 | 0.200 | 0.400 | 1151 |
| reference | every weight 1.0 (added after the first run, not a candidate) | 0.220 | 0.149 | 0.100 | 0.500 | 935 |

Verdict: no candidate beats the shipped defaults (recall@5 equal or lower, MRR lower, abstention precision lower). The default stays as shipped. Removing the priors (all 1.0) is worse than shipped (MRR -0.023, abstention recall -0.100), so the existing transcript and commit priors earn their place. Down-weighting the systems layer hurts: 12 of the 41 blind7 targets live in systems vaults (QuoxPlan, code, git). The FTS leg is far from target (recall@5 0.22 vs 0.85); source weighting is not the lever on this corpus.
