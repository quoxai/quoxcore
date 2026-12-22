## When to use QuoxPlan

- The user wants to know what's in flight, blocked, or overdue on a roadmap.
- The user wants full context on one stream before working on it (phases, plan
  excerpt, notes, dependencies).
- The user wants to log progress, tick a phase, or flag a blocker on a stream.
- The user wants to script roadmap changes (bulk update, reprioritise, export).

## The CLIs

| | `quoxplan` (standalone) | `quox plan` (QuoxCORE parity) |
|---|---|---|
| Talks to | QuoxPlan server directly (`QUOXPLAN_URL`, default `http://localhost:3107`) | collector's governed proxy `/api/v1/quoxplan/*` |
| Auth | none | requires `quox login` |
| Writes witnessed (AEE/WARD)? | No | Yes, every 2xx mutating request |

## Verb quick reference (`quox plan`)

```
quox plan roadmaps                                      # roadmaps with status counts
quox plan list [roadmap] [--lens focus|tier|all]        # tier-grouped streams
quox plan focus [roadmap]                               # what matters now
quox plan show <streamCode>                             # code like GITQ, never the #NNN number
quox plan search <text...> [--roadmap <id>] [--status NOT_STARTED|IN_PROGRESS|COMPLETE|BLOCKED|DECISION_NEEDED]
quox plan timeline [roadmap] [--weeks <n>]              # ASCII Gantt, critical path bold
quox plan note <streamCode> <text...>                   # append-only timeline note
quox plan status <streamCode> IN_PROGRESS               # also NOT_STARTED, BLOCKED, DECISION_NEEDED
quox plan phase <streamCode> tick <seq>
quox plan phase <streamCode> untick <seq>
quox plan phase <streamCode> add <title>
quox plan phase <streamCode> rename <seq> <title>
quox plan phase <streamCode> remove <seq>               # renumbers the remaining phases
quox plan move <roadmap> <streamCode> <position>        # 1-based
quox plan roadmap create --org <orgId> --id <roadmapId> --title <title> [--description <text>]
```

- `note` appends and never replaces; `phase` takes its verb as the second word, not a flag.
- Moving a stream to COMPLETE needs an explicit human confirmation flag; never add it on your own.
- Add `-o json` for machine-readable output.

## Agents (the quoxplan_* tools)

- `quoxplan_roadmaps`, roadmaps with status-count breakdowns.
- `quoxplan_timeline`, the server schedule and critical path (same data as `quox plan timeline`; org default roadmap when none is named). Use it for schedule, order, critical path and finishes-last questions; never infer the schedule from depends_on.
- `quoxplan_streams`, streams in one roadmap (`lens=focus|tier|all`).
- `quoxplan_stream_brief`, the orientation tool: header, phase progress,
  latest notes, plan excerpt, dependencies/dependents, recent events. Reach
  for this before answering any stream-specific question.

- `quoxplan_add_note`, appends a note to a stream.
- `quoxplan_set_status`, sets status; refuses `COMPLETE` locally without even
  calling the server, agents cannot mark a stream done directly.
- `quoxplan_tick_phase`, ticks/unticks a phase by sequence number.
- `quoxplan_request_complete`, the HITL escape hatch for `COMPLETE`: files an

## When NOT to use this sub-skill

- Operating Quox generally (agents, workflows, fleet) → `quoxpert-cli` /
  `quoxpert-mcp`.
- Searching or citing a codebase → `quoxpert-repobrain`.
- Building a `.quoxplugin` → `quoxpert-plugin-sdk`.

## Gotchas

- **Notes are append-only.** `update <id> notes <value>` on the standalone CLI
  appends a note (with a stderr warning) rather than overwriting, matching the
  server's append-only notes model. There is no "edit history" for notes.
- **Standalone `quoxplan` CLI writes are not AEE/WARD-witnessed.** It talks to
  the bare `:3107` server directly. If a write needs evidence for the real
  `quox-strategic` roadmap, use `quox plan`, the dashboard's Edit mode, or
  ROADY's tools, not the standalone CLI.
- **Restart after a code or migration change.** The server runs as the
  `quoxplan` service in `quox-dashboard/docker-compose.yml` (container
  `quox-quoxplan`); restart with `docker compose restart quoxplan` (rebuild
  first if `server/src` changed). The SQLite database is bind-mounted from the
  host, not a named volume, so the host-side importer keeps working against
  the same file.
- **The five parity verbs ARE in `quox plan`, but `--help` may truncate.**
  and `quox plan stats` both work). A stale gotcha here claimed they were
  (`quox plan <verb> --help`) before falling back to the unwitnessed
  standalone CLI.

## Suggested rules

    - Roadmap reads and visuals go through QuoxPlan (dashboard `/quoxplan`,
      `quoxplan` or `quox plan` CLI, or the `quoxplan_*` agent tools). Never
      a generated mirror and gets overwritten.
    - Notes are append-only. Don't try to "correct" a note, add a new one.
    - Agents orient on a stream via `quoxplan_stream_brief` (or `quoxplan show
      <id>`) before working on it, not from memory of an earlier state.
    - After bulk edits, refresh derived views (`quoxplan stats`, the Focus
      lens) before quoting numbers, the export/bulk report tells you what
      actually changed.

## Tips users see

- **Roadmap in QuoxPlan**: `quox plan focus` (beta; shows when: plan)

