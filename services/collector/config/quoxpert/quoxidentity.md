## The verbs (`quox agent ...`)

```
quox agent attach <agentId> [--ttl <sec>] [--force] [--no-slot] [--no-adopt]
quox agent exec <agentId> --tool <name> --input <json>
quox agent detach <agentId> [--handoff-text "..." | --handoff <file>] [--force-detach]
quox agent attach-heartbeat <agentId>
quox agent attach-status <agentId>
quox agent grant-attach|revoke-attach|list-grants <agentId> <userId>   # ORG ADMIN
quox agent bind-slot|unbind-slot <agentId> <slotName>                  # ORG ADMIN, one-time
```

### Attach an external Claude Code session to Quox (recipe)
```
quox agent attach <agentId>                        # lease the agent, install its kit, print the ADOPT NOW block
quox agent attach-status <agentId>                 # confirm the lease
export QUOX_AS=<agentId>                           # plain quox verbs now run AS the agent
quox agent exec <agentId> --tool <name> --input '<json>'   # one witnessed tool call as the agent
quox agent detach <agentId> --handoff-text "<state, open threads, next moves>"
```

- The `<agentId>` argument is required; attach fails without it.
- "Is anyone using / attached as agent X, and may I take it on?" is `quox agent attach-status <agentId>`: it reports the active lease (null = nobody attached) and your own attach grant (`my_grant`). Not `quox sessions`, the agent directory or reach.
- Run attach inside the Claude Code session that should take the identity; for a shell-less client use QuoxMCP instead (see `quoxpert-mcp`).
- If the user is not allowed to attach, an org admin runs `quox agent grant-attach <agentId> <userId>`.

### attach — become the agent
- `--ttl <sec>`: lease length. `--force`: steal a stale/held lease. `--no-slot`:
  attach without binding the agent's slot. `--no-adopt`: lease only, skip the ADOPT
  block (for scripting an `exec` without adopting a prompt in this session).

### memory is lease-aware

- `attach-status <agent>` lists the tree (`S1 (root)`, `S2`, ...). If the root
  detaches or lapses, the lowest remaining ordinal is promoted. Ordinals are
  not counts and are not reused while held.
- Each splinter has its own lease token; the witnessed `ops.tool.executed`
  receipt carries `splinter: S<n>` (check with `quox aee query --from agent.<id>`;
  payloads are encrypted at rest, so never grep the DB for fields).
- Cap: platform setting `QUOX_MAX_SPLINTERS` (org, then instance, default 4);
  409 `splinter_cap` when full.
- Dev pack: statusline shows `◉ agent <id>·S2 (3)`; a per-turn SPLINTER BRIEF
  lists live local siblings and their recent edits; editing a file a live
  sibling edited in the last 30 min WARNS (never blocks).
- GOTCHA (live finding): attach leases lapse 15 min after attach unless
  heartbeated (`quox agent attach-heartbeat <agent>`) until the attach keeper
  ships; an exited session that never ran `detach` leaves its lease lingering
  until TTL.
- GOTCHA: `session_label` came from a stale `$QUOX_STREAM`; pass `--label` or
  rely on the Claude session-name default once the fix lands.

## Honest limits (do not overclaim)

1. **attach governs PLATFORM calls only.** A session's LOCAL tools (shell, git, file
   edits) are NOT technically constrained by the lease. They are governed by
   adoption plus witnessing, not by a hard sandbox. Do not claim the attach "locks
   down" the session's shell; it does not.
2. **The MODEL is not adopted in a session-driven attach.** The driving session's
   own model does the reasoning. The kit's `llm` field is a DECLARATION of what a
   platform-invoked agent runs on, not a switch that changes the model of the
3. **Beta.** The full loop (attach, adopt, exec witnessed, detach with handoff,
   re-attach) is proven end to end, but it is NOT soak-tested or multi-tenant-tested.
4. **The Codex adopt-and-operate path is untested.** The CLI verbs are ordinary
   shell commands, so they RUN anywhere a shell runs, but only Claude Code adoption
   is proven. Do not claim a working Codex attach without driving it.
5. **The session-start offer hook is Claude Code only.** The "attach this session?"
   prompt at session start exists only in Claude Code.

## Reach for it first, and leave it better than you found it

- Script attached calls with `quox -o json agent exec <agent> --tool <t> --input '<json>'`. `brain_save` returns the full `noteId`; `quoxbrain_read` returns `revision` as a field, pass it as `expectedHash` to `brain_update`/`brain_delete`.
- Continuity is the detach ritual: `quox agent detach <id> --handoff-text "..."` then the next attach prints "continuity restored". A kit whose handoff is weeks old is a cold start.
- Benchmark for Cortex recall quality: `node services/collector/eval/cortex-bench/run.mjs both --label <name>` in quox-dashboard (needs an active cortex attach; held-out set is sealed, never read it to tune).

## Tips users see

- **Open the dashboard signed in**: `/dashboard` (stable; shows: always)

