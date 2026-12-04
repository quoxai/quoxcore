# QORTEX-VNEXT P0: perf baseline, 2026-11-10

Store-level timings for `getBrainGraph` (default limit 800) and `searchChunks`
(limit 20, 10 fixed queries) against the deterministic fictional corpus
(`eval/fixtures/qortex-corpus/generate.mjs`, seed 42). Lexical only, no
network, no embeddings, throwaway temp SQLite DB per size (removed after each
run, `tempCleaned: true` in every row). No product code was changed.

Runs: offload worker hyp-pool-9257 (4 vCPU, 8 GB RAM, node v22.23.4), via
`quox offload --worker w2 -- bash -c 'cd services/quoxbrain && node eval/qortexPerfBaseline.mjs ...'`.

## Findings

1. **Default ingest cap truncates 100000 to 20000 notes.** The filesystem walk
   stops at `QUOXBRAIN_INGEST_MAX_FILES` (default 20000, `lib/ingest.js`) in
   readdir order, with only a console warning. In run A the 20000 indexed
   files resolved 0 of 79433 written links (the linked-to folders were never
   reached). Run B repeats size 100000 with the cap raised to 100000.
2. **getBrainGraph returns edges for the whole vault, not the 800-node page.**
   Edges are fetched for every resolved link in the vaults on the page, then
   sliced to the 4000 cap. At 1000 notes 831 edges come back for 800 nodes (784
   drawable); at 10000 and 100000, 4000 edges come back and **0** have both
   endpoints inside the returned page (the page is the 800 most recently
   updated notes by index time; which folder they come from was not
   recorded, a late-indexed link-free folder such as `systems/` is the
   likely reason, unverified). The client
   receives 780 KB of mostly undrawable edges.
3. **getBrainGraph does not stay flat with the page limit.** p50 1.3 ms (10),
   32 ms (1000), 323 ms (10000), 6620 ms (100000, cap raised). Even in run A
   with 0 edges it took 483 ms at 20000 notes, so cost scales with the vault,
   not the page.
4. **FTS cost tracks corpus size, worst on common words.** `the` and
   `the and of to bakery` are about 5x a single theme term at 10000 (144 to
   147 ms vs 16 to 20 ms) and reach 2.8 s p50 at 100000. Every query returns a
   full 20 hits from 1000 up, so the cost is ranking the full OR match set.
5. Indexing: 3.9 s (1000), 47.9 s (10000), 608.9 s (100000), DB 8.1 / 74.6 /
   743 MB.

## Run A: sizes 10, 1000, 10000, 100000 (default QUOXBRAIN_INGEST_MAX_FILES, 20000)

### Index and graph

| size | files | notes | chunks | wikilinks written | resolved links | gen s | index s | DB MB | graph nodes | graph edges returned | edgesTotal | edges within page | graph payload KB | getBrainGraph p50 | p95 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 10 | 10 | 36 | 4 | 4 | 0.0 | 0.1 | 0.5 | 10 | 4 | 4 | 4 | 4.4 | 1.33 | 1.68 |
| 1000 | 1000 | 1000 | 3731 | 831 | 831 | 0.3 | 3.9 | 8.1 | 800 | 831 | 831 | 784 | 415.3 | 31.70 | 43.74 |
| 10000 | 10000 | 10000 | 37694 | 7946 | 7945 | 2.3 | 47.9 | 74.6 | 800 | 4000 | 7945 | 0 | 780.4 | 323.34 | 374.11 |
| 100000 | 100000 | 20000 | 139693 | 79433 | 0 | 24.2 | 136.7 | 208.2 | 800 | 0 | 0 | 0 | 293.5 | 483.09 | 575.55 |

### searchChunks (limit 20), p50 / p95 ms (hits)

| query | size 10 | size 1000 | size 10000 | size 100000 |
|---|---:|---:|---:|---:|
| `sourdough` | 0.57 / 0.72 (2) | 3.97 / 6.95 (20) | 19.75 / 26.16 (20) | 129.61 / 194.24 (20) |
| `oven` | 0.75 / 0.78 (7) | 4.01 / 4.15 (20) | 15.92 / 18.67 (20) | 139.31 / 185.68 (20) |
| `the` | 1.01 / 1.04 (16) | 7.11 / 10.20 (20) | 143.85 / 158.46 (20) | 494.47 / 673.41 (20) |
| `starter feeding schedule` | 0.71 / 0.94 (5) | 5.85 / 8.93 (20) | 33.21 / 42.63 (20) | 255.06 / 326.09 (20) |
| `wholesale cafe invoice terms` | 0.69 / 0.77 (3) | 5.72 / 8.55 (20) | 30.92 / 37.17 (20) | 204.47 / 248.18 (20) |
| `allergen label sesame` | 0.76 / 0.87 (5) | 4.82 / 5.06 (20) | 28.73 / 36.42 (20) | 168.92 / 213.82 (20) |
| `the and of to bakery` | 1.03 / 2.86 (15) | 6.80 / 7.08 (20) | 146.93 / 166.36 (20) | 606.86 / 823.52 (20) |
| `delivery van route monday` | 0.85 / 3.97 (8) | 5.29 / 5.74 (20) | 34.85 / 42.34 (20) | 241.27 / 301.78 (20) |
| `what did we decide about the flour supplier` | 0.70 / 3.75 (5) | 4.06 / 5.39 (20) | 24.88 / 34.00 (20) | 160.50 / 177.44 (20) |
| `pos refund bug` | 0.85 / 3.85 (10) | 3.90 / 3.93 (20) | 22.85 / 27.91 (20) | 134.13 / 172.87 (20) |

Note: the 100000 row is truncated at 20000 notes by the ingest cap (finding 1).

## Run B: size 100000 with QUOXBRAIN_INGEST_MAX_FILES=100000

Indexed notes by folder: chats 25000, decisions 10000, meetings 10000, notes 35000, systems 20000.

### Index and graph

| size | files | notes | chunks | wikilinks written | resolved links | gen s | index s | DB MB | graph nodes | graph edges returned | edgesTotal | edges within page | graph payload KB | getBrainGraph p50 | p95 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100000 | 100000 | 100000 | 375597 | 79433 | 79433 | 22.1 | 608.9 | 743.0 | 800 | 4000 | 79433 | 0 | 783.2 | 6619.88 | 7310.60 |

### searchChunks (limit 20), p50 / p95 ms (hits)

| query | size 100000 |
|---|---:|
| `sourdough` | 669.06 / 890.75 (20) |
| `oven` | 709.41 / 969.95 (20) |
| `the` | 2783.29 / 3232.92 (20) |
| `starter feeding schedule` | 1384.98 / 1502.57 (20) |
| `wholesale cafe invoice terms` | 1364.69 / 1593.59 (20) |
| `allergen label sesame` | 1223.57 / 1604.91 (20) |
| `the and of to bakery` | 2824.89 / 3392.65 (20) |
| `delivery van route monday` | 1425.97 / 1659.00 (20) |
| `what did we decide about the flour supplier` | 1017.05 / 1216.98 (20) |
| `pos refund bug` | 728.78 / 907.30 (20) |

## Raw JSON

Run A:

```
QORTEX_PERF_JSON {"meta":{"host":"hyp-pool-9257","cpus":4,"memGb":8,"node":"v22.23.4","seed":42,"runs":20},"queries":["sourdough","oven","the","starter feeding schedule","wholesale cafe invoice terms","allergen label sesame","the and of to bakery","delivery van route monday","what did we decide about the flour supplier","pos refund bug"],"rows":[{"size":10,"seed":42,"runs":20,"generateMs":9.794470999999987,"files":10,"wikilinksWritten":4,"indexMs":58.158792000000005,"notes":10,"resolvedLinks":4,"chunks":36,"dbBytes":565248,"graph":{"p50":1.3303550000000541,"p95":1.681381999999985,"min":1.2612010000000282,"max":4.310805000000073,"nodes":10,"edges":4,"edgesTotal":4,"total":10,"edgesWithinPage":4,"payloadBytes":4510},"search":[{"query":"sourdough","p50":0.5716079999999693,"p95":0.715157999999974,"max":0.9438199999999597,"hits":2},{"query":"oven","p50":0.7452970000000505,"p95":0.7827009999999746,"max":3.9444770000000062,"hits":7},{"query":"the","p50":1.0093980000000329,"p95":1.0428799999999683,"max":1.0432630000000245,"hits":16},{"query":"starter feeding schedule","p50":0.712097999999969,"p95":0.9419699999999693,"max":1.472827000000052,"hits":5},{"query":"wholesale cafe invoice terms","p50":0.6914179999999988,"p95":0.7657790000000659,"max":0.7785630000000765,"hits":3},{"query":"allergen label sesame","p50":0.756505000000061,"p95":0.869782999999984,"max":3.7622630000000754,"hits":5},{"query":"the and of to bakery","p50":1.0300829999999905,"p95":2.8583169999999427,"max":4.011348999999996,"hits":15},{"query":"delivery van route monday","p50":0.8505880000000161,"p95":3.97310200000004,"max":7.4749910000000455,"hits":8},{"query":"what did we decide about the flour supplier","p50":0.6951440000000275,"p95":3.746040999999991,"max":3.8092809999999417,"hits":5},{"query":"pos refund bug","p50":0.8526370000000725,"p95":3.8500360000000455,"max":3.8698819999999614,"hits":10}],"tempCleaned":true},{"size":1000,"seed":42,"runs":20,"generateMs":290.21656,"files":1000,"wikilinksWritten":831,"indexMs":3872.2655159999995,"notes":1000,"resolvedLinks":831,"chunks":3731,"dbBytes":8466432,"graph":{"p50":31.69663799999944,"p95":43.7397090000004,"min":24.953087000000778,"max":44.05797299999995,"nodes":800,"edges":831,"edgesTotal":831,"total":1000,"edgesWithinPage":784,"payloadBytes":425231},"search":[{"query":"sourdough","p50":3.965727999999217,"p95":6.945910000000367,"max":7.001186999999845,"hits":20},{"query":"oven","p50":4.007370999999694,"p95":4.152879999999641,"max":4.575163999999859,"hits":20},{"query":"the","p50":7.108041999999841,"p95":10.200949000000037,"max":10.281399999999849,"hits":20},{"query":"starter feeding schedule","p50":5.852890000000116,"p95":8.928358000000117,"max":8.934957999999824,"hits":20},{"query":"wholesale cafe invoice terms","p50":5.722013999999945,"p95":8.547579000000042,"max":8.71468300000015,"hits":20},{"query":"allergen label sesame","p50":4.81941900000038,"p95":5.064918000000034,"max":7.818389999999454,"hits":20},{"query":"the and of to bakery","p50":6.803777000000082,"p95":7.082237000000532,"max":7.203763000000436,"hits":20},{"query":"delivery van route monday","p50":5.294021000000612,"p95":5.73873999999978,"max":11.494877000000088,"hits":20},{"query":"what did we decide about the flour supplier","p50":4.060877000000801,"p95":5.393186000000242,"max":6.646912999999586,"hits":20},{"query":"pos refund bug","p50":3.9020300000001953,"p95":3.934786000000713,"max":3.957553000000189,"hits":20}],"tempCleaned":true},{"size":10000,"seed":42,"runs":20,"generateMs":2305.30419,"files":10000,"wikilinksWritten":7946,"indexMs":47873.48165,"notes":10000,"resolvedLinks":7945,"chunks":37694,"dbBytes":78196736,"graph":{"p50":323.34367600000405,"p95":374.1119499999986,"min":282.7764479999969,"max":463.87894999999844,"nodes":800,"edges":4000,"edgesTotal":7945,"total":10000,"edgesWithinPage":0,"payloadBytes":799119},"search":[{"query":"sourdough","p50":19.75361499999417,"p95":26.160540999997465,"max":27.018944999996165,"hits":20},{"query":"oven","p50":15.919736000003468,"p95":18.67252400000143,"max":18.77547400000185,"hits":20},{"query":"the","p50":143.85053399999742,"p95":158.4557249999998,"max":160.74624799999583,"hits":20},{"query":"starter feeding schedule","p50":33.21457999999984,"p95":42.63227399999596,"max":43.14113299999735,"hits":20},{"query":"wholesale cafe invoice terms","p50":30.921682000000146,"p95":37.169545999997354,"max":40.702994999999646,"hits":20},{"query":"allergen label sesame","p50":28.726135999997496,"p95":36.42330099999526,"max":40.39667799999734,"hits":20},{"query":"the and of to bakery","p50":146.92805599998974,"p95":166.3594160000066,"max":170.97684899999877,"hits":20},{"query":"delivery van route monday","p50":34.85239200000069,"p95":42.3360560000001,"max":44.478960000007646,"hits":20},{"query":"what did we decide about the flour supplier","p50":24.87761799999862,"p95":33.99508799999603,"max":34.22093500000483,"hits":20},{"query":"pos refund bug","p50":22.84577499999432,"p95":27.909018999998807,"max":31.146059999999125,"hits":20}],"tempCleaned":true},{"size":100000,"seed":42,"runs":20,"generateMs":24160.216485,"files":100000,"wikilinksWritten":79433,"indexMs":136725.015878,"notes":20000,"resolvedLinks":0,"chunks":139693,"dbBytes":218357760,"graph":{"p50":483.0934839999827,"p95":575.5469850000227,"min":419.2659649999987,"max":638.3985620000167,"nodes":800,"edges":0,"edgesTotal":0,"total":20000,"edgesWithinPage":0,"payloadBytes":300540},"search":[{"query":"sourdough","p50":129.60748599999351,"p95":194.2438039999979,"max":205.20576499999152,"hits":20},{"query":"oven","p50":139.3118919999979,"p95":185.68384899999364,"max":192.01162000000477,"hits":20},{"query":"the","p50":494.4663849999779,"p95":673.4110459999938,"max":730.1412100000016,"hits":20},{"query":"starter feeding schedule","p50":255.06270999999833,"p95":326.09113099999377,"max":326.95134100000723,"hits":20},{"query":"wholesale cafe invoice terms","p50":204.46745500000543,"p95":248.18356299999868,"max":270.34135999999125,"hits":20},{"query":"allergen label sesame","p50":168.91933100001188,"p95":213.8200539999816,"max":235.6749220000056,"hits":20},{"query":"the and of to bakery","p50":606.8592910000007,"p95":823.5195890000032,"max":948.9881850000238,"hits":20},{"query":"delivery van route monday","p50":241.26525100000435,"p95":301.7819619999791,"max":309.346841999999,"hits":20},{"query":"what did we decide about the flour supplier","p50":160.49671300000045,"p95":177.44229900001665,"max":180.8937240000232,"hits":20},{"query":"pos refund bug","p50":134.13241399999242,"p95":172.87260000000242,"max":182.2266820000077,"hits":20}],"tempCleaned":true}]}
```

Run B:

```
QORTEX_PERF_JSON {"meta":{"host":"hyp-pool-9257","cpus":4,"memGb":8,"node":"v22.23.4","seed":42,"runs":20,"ingestMaxFiles":"100000"},"queries":["sourdough","oven","the","starter feeding schedule","wholesale cafe invoice terms","allergen label sesame","the and of to bakery","delivery van route monday","what did we decide about the flour supplier","pos refund bug"],"rows":[{"size":100000,"seed":42,"runs":20,"generateMs":22113.023205,"files":100000,"wikilinksWritten":79433,"indexMs":608863.652705,"notes":100000,"resolvedLinks":79433,"chunks":375597,"notesByFolder":{"chats":25000,"decisions":10000,"meetings":10000,"notes":35000,"systems":20000},"dbBytes":779124736,"graph":{"p50":6619.8755830000155,"p95":7310.597537999973,"min":5027.036507000099,"max":7428.894715999952,"nodes":800,"edges":4000,"edgesTotal":79433,"total":100000,"edgesWithinPage":0,"payloadBytes":802027},"search":[{"query":"sourdough","p50":669.0563339999644,"p95":890.7493559999857,"max":1261.18669100001,"hits":20},{"query":"oven","p50":709.413469000021,"p95":969.9517019999912,"max":991.04998599994,"hits":20},{"query":"the","p50":2783.2885549999774,"p95":3232.915166999912,"max":7064.826369999908,"hits":20},{"query":"starter feeding schedule","p50":1384.9828310000012,"p95":1502.5654970000032,"max":1522.0665730000474,"hits":20},{"query":"wholesale cafe invoice terms","p50":1364.6936379999388,"p95":1593.5946809999878,"max":1867.436454999959,"hits":20},{"query":"allergen label sesame","p50":1223.5698209999828,"p95":1604.913670000038,"max":1645.5086940000765,"hits":20},{"query":"the and of to bakery","p50":2824.885389000061,"p95":3392.6537039999384,"max":3501.9878269999754,"hits":20},{"query":"delivery van route monday","p50":1425.9684630000265,"p95":1659.001825000043,"max":1849.0248039999278,"hits":20},{"query":"what did we decide about the flour supplier","p50":1017.0514940000139,"p95":1216.9795909998938,"max":1269.900651999982,"hits":20},{"query":"pos refund bug","p50":728.7815830002073,"p95":907.3023299998604,"max":1127.723902999889,"hits":20}],"tempCleaned":true}]}
```
