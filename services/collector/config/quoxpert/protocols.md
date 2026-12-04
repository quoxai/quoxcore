## What this is

```
User Request
    |
    v
AEE   (message envelopes: who asked, what they want, how replies connect)
    |
    v
AOCL  (orchestration control layers: routing, policy gates, HITL, delegation)
    |
    v
Tools / Runtimes / Files / Network   (the actual work happens here)
    |
    v
VOLT  (evidence ledger: tamper-evident event chain + portable bundles)
    |
    v
WARD  (content-free witnessing: hash-chain receipts over AEE/AOCL/VOLT events)
```

## When (not) to use this sub-skill

- Actually calling the MCP tools that surface this data from chat
  (`query_envelopes`, `get_envelope_chain`, `list_evidence`) → `quoxpert-mcp`
  (that skill teaches the *how to call*; this one teaches *what comes back*).
- Scripted/CI use of the `quox aee`/`quox governance`/`quox volt`/`quox trace`
  CLI commands as part of a larger automation → `quoxpert-cli`.
- QSKL/Crystals vs this skill: see the root `quoxpert` skill's "What
  Quoxpert is NOT" section for the full disambiguation.

## Install & connect

1. **Via QuoxMCP tools** (chat-native, no shell): `query_envelopes`,
   `get_envelope_chain`, `list_evidence`. See `quoxpert-mcp` recipe 9.
2. **Via the `quox` CLI** (scripted/terminal): four command groups exist:
   `quox aee` (envelope store/query), `quox governance` (policies, WARD chain,
   VOLT evidence/certification), `quox volt` (offline bundle verify/inspect),
   `quox trace` (assembled AOCL layer traces + replay/simulation). All require
   `quox login` first. Live-verified: an unauthenticated `quox status`
   against the collector returns `401`.

## The four protocols
| Protocol | Full name | Role | Status | Repo |
|---|---|---|---|---|
| **AEE** | Agent Envelope Exchange | Message format + causality (`corr`/`reply_to`) | Experimental v1 (`draft-example-aee-00`) | `quoxai/aee` |
| **AOCL** | Agent Orchestration Control Layers | OSI-style control/audit pipeline (L0–L10) | Experimental v0.1 (`draft-example-aocl-00`) | `quoxai/aocl` |
| **VOLT** | Verifiable Operations Ledger & Trace | Tamper-evident evidence ledger + portable bundles | Draft v0.1 (`draft-example-volt-00`) | `quoxai/volt` |
| **WARD** | Write-once Append-only Receipt Digests | Content-free hash-chain witnessing | Draft v0.1 | `quoxai/ward` |

| Command group | Subcommands |
|---|---|
| `quox aee` | `store`, `get <id>`, `query`, `conversations`, `stats` |
| `quox governance` | `policy`, `template`, `approval`, `ward`, `evidence`, `traces`, `certify <runId>`, `cert` |
| `quox governance ward` | `status`, `chains`, `entries`, `verify` |
| `quox governance cert` | `get <certId>`, `for-run <runId>`, `list`, `stats` |
| `quox volt` | `verify <file>`, `inspect <file>`, `export <file>`, `fetch <runId>`, `summary <file>`, `accept <runId>`, `acceptance <runId>` |
| `quox trace` | `list`, `get <identifier>`, `simulate <identifier>`, `compare`, `replay`, `comparison`, `correlation` |

### AEE: Agent Envelope Exchange

```json
// task
 "to":"agent.router","intent":"demo.hello.world",
 "corr":"01EXAMPLE_CORR...","reply_to":null,"payload":{"message":"..."}}
// result: same corr, reply_to points back at the task's id
{"v":"1","id":"01EXAMPLE_RESULT...","type":"result","from":"agent.router",
 "corr":"01EXAMPLE_CORR...","reply_to":"01EXAMPLE_TASK...","payload":{"ok":true}}
```

### AOCL: Agent Orchestration Control Layers

```javascript
// L2 layer-complete event (from docs/AOCL.md, real event shape)
{ intent: 'aocl.layer.complete',
  payload: { layer: 'L2', status: 'complete', handled: true,
             pattern: 'fleet_status', confidence: 1.0, duration_ms: 12 } }
```

### WARD: Write-once Append-only Receipt Digests

```sql
-- ward/CHAIN_STRUCTURE.md, real schema
CREATE TABLE ward_entries (
    ward_entry_id TEXT PRIMARY KEY, chain_id TEXT NOT NULL, seq INTEGER NOT NULL,
    source_kind TEXT CHECK (source_kind IN ('AEE','AOCL','VOLT','WARD','EXTERNAL')),
    source_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
    prev_chain_hash TEXT NOT NULL, chain_hash TEXT NOT NULL, sig TEXT,
    UNIQUE(chain_id, seq), UNIQUE(chain_id, source_kind, source_id)
);
```

### How they compose

- AEE envelopes carry `corr`/`reply_to`: AOCL uses these for layer-level
  audit, VOLT uses `corr` as its evidence `correlation_id`.
- AOCL emits `aocl.*` intents *as* AEE envelopes (no AEE spec change).
- Every AOCL policy decision (`allow`/`deny`/`hitl_required`) becomes a VOLT
  evidence event tagged with `context.aocl_policy_id`/`aocl_decision_id`.
- VOLT's hash-chained ledger proves an approval sequence ("HITL required →
  approved → tool executed") wasn't edited after the fact.
- WARD witnesses AEE envelopes, AOCL decisions, and VOLT bundles by ID +
  payload hash. A WARD failure never affects AEE transport or VOLT recording;
  it's a read-only, best-effort external witness layer.

### 1. Get a single AEE envelope
```bash
quox aee get <envelope-id>
```

### 2. Query envelopes by correlation/time/type
```bash
quox aee query --type task --limit 20
```

### 4. Inspect an AOCL layer trace
```bash
quox trace get <identifier>
```

### 5. Check WARD chain status
```bash
quox governance ward status
```

### 6. Verify WARD chain integrity
```bash
quox governance ward verify
```

### 7. Query VOLT evidence for a run
```bash
quox governance evidence --corr <correlation-id>
quox governance evidence --workflow <workflow-id> --limit 20
```

### 8. Verify a downloaded VOLT evidence bundle offline
```bash
quox volt verify <bundle.json|events.ndjson> [--strict]
```

### 9. Inspect events inside a bundle
```bash
quox volt inspect <bundle.json> --events        # list every event
quox volt inspect <bundle.json> --event 12       # show one event by sequence
quox volt inspect <bundle.json> --manifest       # manifest only, no events
```

### 10. Fetch a run's evidence bundle before verifying it
```bash
quox volt fetch <runId> [--out <file>] [--bundle-id <id>] [--manifest-only]
```

### 11. Attest whether a terminal run achieved its intent (write operation)
```bash
quox volt accept <runId> --verdict pass|fail --reason "<what you checked and what you saw>"
quox volt acceptance <runId>       # show the verdict history; latest is the standing verdict
```

### 12. Certify a run (write operation, flag this to the user)
```bash
quox governance certify <runId>
```

### 13. Walk the full governance story for an audit request
1. `quox aee query`/`get_envelope_chain`: what messages were exchanged, in
   what order.
2. `quox trace get <identifier>`: which AOCL layers ran, what each decided.
3. `quox governance evidence --corr <id>`: the VOLT evidence trail for that
   correlation ID.
4. `quox governance ward verify`: confirm the WARD chain covering that time
   window is intact (i.e. nothing in steps 1–3 was silently rewritten after
   the fact).

## Gotchas

- **None of the four is a runtime.** AEE doesn't schedule or retry; AOCL
  doesn't execute tools; VOLT doesn't decide policy; WARD doesn't store
  content. Each standardizes structure/audit, not execution. Don't describe
  any of them as "the thing that runs the agent."
- **`quox governance certify` and `quox volt accept` mutate state.** They're
  the write commands in this recipe set: always name them as writes before
  running them.
- **All `quox aee`/`quox governance`/`quox volt`/`quox trace` commands need
  `quox login` first.** Live-verified: unauthenticated calls against the
  collector return `401`.
- **WARD stores zero bytes of content by design.** If a user expects to
  recover a payload from a WARD entry, redirect them to VOLT (which stores the
  actual event data). WARD only proves the VOLT/AEE/AOCL event *existed*,
  it can't reproduce what it said.
- **AOCL layer maturity is uneven, and some layers have two implementations.**
  Per `quox-dashboard/docs/AOCL.md`, several layers (e.g. L8 Verify) have a
  production module under `services/collector/lib/` and a separate
  frontend-only reference implementation used purely for visualization. Don't
  assume the frontend source is what actually gates a request.
- **Don't conflate this skill with QSKL/Crystals**: see the root `quoxpert`
  skill's "What Quoxpert is NOT" section for the full disambiguation.
- **RFC-3161-style external timestamping is not yet a shipped WARD mechanism.**
  WARD's v0.1 spec documents Ed25519 tip signing and publication to external
  sinks (Gitea signed tags, S3 Object Lock); broader "efficient anchoring to
  external notaries/chains" is listed as roadmap, not a specific standard
  committed in the current spec. Don't promise RFC-3161 timestamps as a
  current feature.

