## Quick answers (chat asks that were missed)

- **Which workspaces may run loops inside the server (core-local)?** `quox loop core-local list` (instance admin). Grant or revoke with `quox loop core-local add <orgId>` / `quox loop core-local remove <orgId>`. The verb exists on current main (`core-local` is a subcommand of `quox loop`).
- **Watch a URL for 5 minutes / keep an eye on a page / check it every minute for N minutes:** there IS a way, it is a cadence loop. Easiest: say it in plain words in chat or the TUI ("keep an eye on <url> for 5 minutes") and accept the loop offer. From the CLI: `quox objective create "Watch <url>" --execution-mode loop --capability-scope WebFetch --until "5 checks done" --every-seconds 60 --max-duration-ms 300000` (a loop always needs its before_start approval: `quox objective checkpoints`, then `quox objective approve-checkpoint`). Follow it with `quox loop status <id>` / `quox loop watch <id>`. Details in "Run until done, on a cadence" below.
- **Status of a loop:** `quox loop status <id>`, never bare `quox status` (that is platform health). List loops with `quox loop list`.

## The shape end to end

```
create loop objective (execution_mode=loop, capability_scope)  [tasks :3104]
  -> forced before_start HITL checkpoint  -> you approve
  -> tasks fleetLoopSpawner -> collector POST /dev-sessions/spawn (mints session + ingest token,
       AUTH-ORACLE signs a job envelope)  -> Bastion -> quoxagent /dev/invoke (Ed25519 verify)
  -> claude -p / codex exec runs its OWN loop on the fleet host
  -> stream-json turns pushed back OUTBOUND to the collector (/dev-sessions/:id/events)
       -> each turn WARD-witnessed (quox.dev.loop.turn on the chain)
  -> tasks polls /events?since_seq -> synthetic task rows + token accounting
  -> live gates (budget/interval/risk) can fire mid-loop; you approve or deny
```

## 0. FIRST: should this even be a loop? (the schedule-vs-loop gate)

1. **Endpoint: goal-state or clock-tick?** "Until the inbox is at zero" = loop.
   "Every 15 minutes" = schedule.
2. **Does turn N depend on what turn N-1 learned?** Compounding judgment = loop.
   Independent runs = schedule.
3. **Would you ever need to watch it reason and pull the plug mid-way?** Yes =
   loop (that is the whole reason witnessing + halt + the Observer/Knot exist).
   No = schedule.

- **Loops (never schedules):** backlog drain, inbox triage of a batch, codebase
  migration/refactor, security audit-and-fix, SEO "get pages to green", connector
  onboarding, proof-loop, fix-loop.
- **Schedules (never loops):** monitoring, digests (e.g. the backlog pulse),
  backups, syncs, health checks, scheduled reports, poll-for-new-X.

## 1. Create + run a loop objective

```
quox objective create "<goal>" --execution-mode loop --loop-backend claude \
  --capability-scope "Read,Grep,Glob,mcp__quox__skills_list,mcp__quox__skill_view,mcp__quox__skill_manage" \
  --description "..." --max-iterations 6 --max-duration-ms 300000
# loop mode ALWAYS requires a before_start approval:
quox objective start <id>            # returns a checkpoint
quox objective approve-checkpoint <id> <checkpointId>
```

## 2. Capability scope (deny-by-default)

- claude: scope compiles to `--allowedTools` (genuine pre-flight enforcement; unlisted
  tools auto-deny in `-p` mode) plus a per-turn Observer backstop that interrupts an
  out-of-scope call.
- codex: scope compiles to `--sandbox` + `enabled_tools` on the per-session MCP config.
  HONEST LIMIT: codex `--sandbox` is shell-on/off only and MCP grants are whole-tool, so
  codex scope covers the Quox MCP surface but NOT codex's native tools; PATTERNED scopes
  (`Bash(git *)`, `mcp__quox__x(read *)`) are REJECTED for codex (fail-loud), not silently
  widened. Author unpatterned scopes for codex.

## 3. The gates (pre-start + live)

- **Pre-start HITL**: always forced for loop mode. The loop objective stays `pending`
  until the `before_start` checkpoint is approved. This is the review (there is no DAG to
  review).
- **Live checkpoint gates** during the run (reuse the `checkpoints` table, free-TEXT
  `checkpoint_type`): `loop_budget_threshold` (80% of a token/tool-call/duration ceiling),
  `loop_interval` (every 10 turns, opt in with `checkpoint_after_each_task:true`),
  `loop_risk_action` (a destructive shell pattern or a HIGH_RISK tool). They are
  NON-BLOCKING: the loop keeps running while a gate is pending.
  - Approve: `quox objective approve-checkpoint <oid> <cid>` (side-effect free, records a
    human saw it).
  - Deny: `quox objective deny-checkpoint <oid> <cid>` -> the reject route wraps
    `interruptLoopSession(reason=checkpoint_denied)`, firing a signed structured-kill and a
    proven LIVE (session `dls_729528` on .131 killed mid-run, `killed:true`, turn seq frozen,
    objective `failed`). What is still unproven is a deny triggered THROUGH a pending gate
    during a live run: fast benign loops self-complete in a few cheap turns before any gate
    fires (interval needs 10 turns, budget 80% of max_tokens, risk a risky call). The real gap
    this exposed: a human can only deny a gate that HAPPENS to be pending, with no on-demand
    "halt this loop now" lever, even though the kill machinery exists. See the STATUS doc.
  - List pending across the org: `quox objective checkpoints`.
- **On-demand HALT (the unconditional stop lever)**: `POST /api/objectives/:id/halt`
  (org+ownership scoped) stops a running loop AT ANY MOMENT, no pending gate required. It
  fires the same signed-kill teeth as deny with a distinct `human_halt` reason and message.
  Use this to stop an in-flight loop when no gate happens to be pending (which is most of the
  (session `dls_1042debe`: killed, objective failed, seq frozen, witnessed, distinct message
  persists). Parity follow-on: the `quox objective halt <id>` verb IS shipped (verified live
  to ship.

1. **No Bastion configured**: `quox dev enable` 502s. A fresh instance needs its own
   QuoxBastion (separate Go binary, not in core compose) wired via collector .env
   `BASTION_URL`/`BASTION_API_TOKEN`/`BASTION_HOST` (these ship COMMENTED in .env).
2. **Bastion "key not found: default"**: bastion.yaml needs `key_dir` plus an SSH key
   FILE named `default` in it (exec.go loadKey falls back to key name "default").
3. **Profile delivered but agent shows profile_verified:false**: quoxagent only
   verifies+reports capabilities at STARTUP, so a `dev enable` after agent start needs
   `systemctl restart quoxagent`.
4. **max_concurrent_sessions defaults 0** on the agent: no session will spawn until raised.
5. **Agent running as root breaks backend auth**: `claude -p`/`codex exec` need the auth
   in the run-user's home. Agent must run as the user that holds the OAuth login
   (systemd drop-in `User=control` + chown of /etc/quoxagent and /var/lib/quoxagent).
6. **Forwarder 404, "Loop session ended without a result event", 0 tokens, BOTH
   backends**: the collector STAMPS the turn-forwarder target into the spawn envelope
   from `COLLECTOR_LAN_URL || COLLECTOR_PUBLIC_URL || 'http://<dev-box-ip>:9848'`
   (services/collector/server.js:5152, a <dev-box> hardcoded default). On any other
   instance with neither var set, the agent runs the backend fine and then posts every
   turn batch to the dev default collector, which 404s unknown_session. FIX: set
   `COLLECTOR_LAN_URL=http://<this-collector-lan-ip>:9848` in the instance .env AND
   make sure the compose collector env block passes it through
   (`- COLLECTOR_LAN_URL=${COLLECTOR_LAN_URL:-}`; older compose copies lack the line),
   then force-recreate the collector. Symptom signature in the quoxagent journal:
   `plugin.dev.forwarder` forwarder.go:196 "batch rejected" status:404 then
   forwarder.go:137 "dropped after retries". Version skew is a red herring for this
   signature. Root-caused by .131 (thread 258f9428); gripe filed for a fail-loud default.
7. **Budget kill masquerades as generic failure (old agent binary)**: a loop killed by
   `max_duration_ms` (or token/tool-call ceiling) on a pre-fad00d9 quoxagent emits NO
   kill/result event, so the objective reports the same generic "ended without a result
   event" as wall 6. Distinguish them by timing: if the agent journal shows the stream
   ended with events_delivered > 0 and no forwarder errors at almost exactly
   max_duration_ms after spawn, it is the budget kill. Fix: raise the budget (a real
   `claude -p` proof-of-life with a handful of tool calls needs well over 10 minutes)
   and give the mission EXACT paths so the loop doesn't burn its budget path-guessing.
8. **Verifying witnessing on a live instance**: AEE envelope payloads are ENCRYPTED at
   rest (`enc:v1:...`), so you cannot LIKE-search envelopes for a `dls_` session ref.
   Match on `intent LIKE 'quox.dev.%'` + the run's ts window, then join ward_entries on
   source_id. Turn events in dev_loop_session_events should equal quox.dev.loop.turn
   envelopes 1:1, and every dev envelope in the window should have a ward entry.

## 5. Precedent + witnessing (the evidence spine)

- **Precedent**: a human approval resolved WITH a comment becomes a binding
  `hitl-approved` precedent; the quoxflow agentic executor's terminal-done is gated on
  citing an applicable one (`follows_precedent:<id>` / `distinguishes_precedent:{...}`).
  Write path + gate logic proven vs real data; the full LLM-driven agentic-loop citation
  is BLOCKED on the collector having no LLM provider configured.
- **Witnessing**: every loop turn is WARD-witnessed. Verify it:
  ```
  # turns stored == turn envelopes == chained ward_entries
  # (collector aee.db: dev_loop_session_events + envelopes intent='quox.dev.loop.turn';
  #  ward.db: ward_entries source_kind='AEE'), then verifyChain(chainId) returns INTACT.
  ```
  Do NOT claim "witnessed" without checking the chain: this exact claim was once an
  overclaim (only spawn/interrupt were witnessed) before per-turn witnessing (#455) was
  built and proven.

- The model ends each turn `DONE: <evidence>` or `NEXT: <what next>`; no DONE = the runner starts the next turn.
- `--max-iterations` counts TURNS here. Hitting it without DONE ends `completed_with_errors`
  ("stopped at turn limit before the goal was met"), never a clean completed. A cadence loop (`--every-seconds`) that
  runs out its `--max-duration-ms` is the time box doing its job: completed.
- `--every-seconds` 30-3600: the runner waits (durable; a tasks restart resumes a waiting loop). Never ask the model to sleep.
- Every loop has ONE durable workspace (cwd of every turn, survives restarts); `quox loop status <id>` prints it.
  `--workspace NAME` (a name, never a path) lets a follow-up loop reuse the files. `--done-command "test -f f6"` must be a
  command the loop's own scope lets it run.
- A turn that dies is retried once after 10 s; the failure names the cause (exit code, stderr, spawn error).
- Claude backend, core-local proven; fleet hosts run the same driver but have no workspace/verification yet.
- From chat: "as a loop ... every minute for 5 minutes" is a loop with cadence (not a schedule): chat maps it to

## 5b. Observe, approve and retry a loop (CLI recipe)

```
quox objective create "<goal>" --execution-mode loop --loop-backend claude \
  --capability-scope "Read,Grep,Glob" \
  --observe-every 5 --observe-milestones \
  --max-iterations 6 --max-duration-ms 300000
quox objective start <id>                      # returns the before_start checkpoint
quox objective checkpoints                     # pending HITL checkpoints across the org
quox objective approve-checkpoint <objectiveId> <checkpointId> --notes "<why>"
quox objective deny-checkpoint <objectiveId> <checkpointId> --notes "<why>"
```

| Flag on `objective create` | Meaning |
|---|---|
| `--execution-mode dag\|loop` | `loop` runs a QLoop backend instead of a reviewable DAG plan |
| `--loop-backend claude\|codex` | loop mode only, default claude |
| `--capability-scope <tools>` | comma-separated tool names the loop may call (repeatable); an empty scope escalates every tool |
| `--observe-every <n>` | emit a status line every N turns while the loop runs |
| `--observe-milestones` | lift `MILESTONE:` lines from the loop output into headline updates |
| `--max-iterations <n>`, `--max-duration-ms <n>` | loop bounds |
| `--goal-condition <text>` | re-observe loop exit condition (advisory, not machine-checked) |
| `--system-prompt <text>` | per-objective system prompt |

```
quox loop list [--limit <n>]                   # running and recent loops in this org
quox loop status <id>                          # state, turn n/max, host, backend, scope, last turns, receipts
quox loop watch <id>                           # one line per event, reconnects on drop
quox loop watch <id> --quiet                   # headlines only: started, observe points, final line
quox loop watch <id> --spool                   # also stream the loop output text under each turn
quox loop watch <id> --since <event_seq>       # resume after a printed event_seq
quox loop watch <id> --no-wait-receipts        # print the final line without waiting up to 90s for receipts
```

| `loop watch` exit code | Meaning |
|---|---|
| 0 | completed |
| 1 | failed |
| 2 | halted |
| 3 | interrupted |
| 4 | connection lost |

```
quox objective retry <id>                      # failed or partial: failed and skipped steps reset, plan returns for approval
quox objective halt <objectiveId> --notes "<reason>"   # unconditional stop of a RUNNING loop, kills the live session
quox objective cancel <objectiveId>              # pending or finished objectives; for a running loop prefer halt
quox loop core-local list                      # workspaces allowed to run loops inside the server (instance admin)
quox loop core-local add <orgId>
quox loop core-local remove <orgId>
```

- Approving a checkpoint is a human decision: never approve one on someone else's behalf.
- `approve-checkpoint` and `deny-checkpoint` act on one HITL checkpoint; the DAG plan itself is approved with `quox objective approve <id>`.

