## When (not) to use this sub-skill

- General terminal control of a Quox instance unrelated to workflows/skills
  (auth, teams, plugins, backups) → the CLI-wide skill.
- Chat-driven fleet ops through Claude's own MCP tool calls rather than the
  `quox` binary → the MCP-composition skill.
- Building a *new* `.quoxplugin` extension → the plugin-SDK skill.
- QSKL vs Quoxpert itself: see the root `quoxpert` skill's "What Quoxpert is
  NOT" section for the full disambiguation.

## Command map
| Command | Purpose |
|---|---|
| `quox workflow` | list, get, create, update, delete, run, publish, apply (declarative YAML/JSON), validate, import-n8n, import-objective |
| `quox run` | list, get, create, cancel, resume: workflow **runs** (executions of a published workflow) |
| `quox trigger` | webhooks, schedules, events (list active subscriptions), workflow-activate/deactivate, pause/resume (a schedule), webhook-fire (test-fire an inbound webhook) |
| `quox objective` | create, list, get, start (decompose into tasks), approve (execute the decomposed plan) |
| `quox skills` | list, show, run, review (QSKL-SAFETY queue), library, from-execution (crystallise), promote-draft, rollback-to-version |
| `quox aee` | store, get, query, conversations, stats: raw AEE envelope inspection |

### 1. List workflows and see what's published
    quox workflow list
    quox workflow list --status active

### 4b. Run a workflow and follow it (there is no watch or follow flag)
    quox workflow run <workflowId> --input '<json>'   # prints the runId (workflow must be published)
    quox run get <runId>                              # status, failedStep, failure/error code, retry hint

### 4c. Check whether a step was refused (objective get, run get)
    quox objective get <objectiveId>   # each task's status; a step the governance layer refused is FAILED with the refusal reason (from the collector's per-call tool_outcomes: ok / failed / denied)
    quox run get <runId>               # for a workflow run: status, failedStep (node name + id), failure/error code
- Start there, not with `aee query`: it reads a step's outcome in one call. `quox aee query` / `quox aee get <envelopeId>` is only the deeper envelope trail (see 5) when you need the per-layer policy decision behind it.

### 5. Fetch the details of a workflow run by id (`quox run get`) and inspect its envelopes
    quox run list --limit 20               # recent runs, newest first
    quox run list --workflow <workflowId> --status failed --limit 20
    quox run get <runId>                   # status, failedStep, full error code, retry hint
    quox aee get <envelopeId>          # single envelope, full payload

### 6. Cancel or resume a run
    quox run cancel <runId>
    quox run resume <runId>            # after a paused/HITL-gated step clears

### 7. Work with triggers
    quox trigger webhooks              # inbound webhook paths from active nodes
    quox trigger schedules             # cron schedules owned by quoxflow
    quox trigger events                # active EventBus subscriptions
    quox trigger workflow-activate <id>
    quox trigger workflow-deactivate <id>
    quox trigger pause <id> [node]     # pause a schedule; persists config.paused, survives restarts
    quox trigger resume <id> [node]    # resume it (node needed only when the workflow has >1 schedule)
    quox trigger webhook-fire <path> [--body '{"k":1}' | --body @file.json]

### 8. Create and run an autonomous objective
    quox objective create "Audit all hosts for expired TLS certs"
    quox objective list
    quox objective get <id>            # tasks, checkpoints, DAG
    quox objective start <id>          # decomposes into tasks
    quox objective approve <id>        # approve the decomposed plan → execute

### 9. Run a QSKL skill (crystal) directly
    quox skills list --category infrastructure --edition stable
    quox skills show <id>
    quox skills run <id> --data '{"hostId": "docker01"}'
    quox skills run <id> --data '{}' --async   # fire-and-forget, returns an executionId

### 10. Crystallise a good workflow run into a reusable skill
    quox skills from-execution <workflowId>
    # idempotent: returns the existing skill if this workflow was already crystallised

### 11. Import an n8n export, or an objective template as a workflow
    quox workflow import-n8n -f export.json
    quox workflow import-objective -f objective-template.json
    # -f/--file is required: it reads a template FILE (a bare template
    # object, or { template, schedule, options }), not a --template <id> flag.
    # Optional: --cron <expr>, --timezone <tz>, --activate, --include-approval-gate

## Gotchas

- **Expressions reference workflow variables as `vars`, NOT `variables`**
  `nodes`, `vars`, `workflow`, `execution`, `env`, plus a `$` helper
  (`$.now()`, `$.uuid()`, `$.base64Encode/Decode`, `$.jsonPath`). The
  top-level workflow JSON key is `variables`, but inside any expression
  (data:transform, flow:condition, `${...}` config interpolation) it is
  `vars`. Writing `variables.x` throws `variables is not defined` and fails
  the node with TRANSFORM_FAILED. Several SHIPPED examples
  (codebase-integrity-guard.json) get this wrong and cannot run as written.
  Standard ECMAScript built-ins (Date, Math, JSON, String) ARE available —
  only Node APIs (require/process/Buffer) are absent.

- **A `trigger:webhook` delivers the POST body at `input.data`, not
  `input.body`** (quox#467). The next node sees
  `{data:{<your JSON>}, path, method, headers, trigger, receivedAt}`. Read
  the payload as `input.data.<field>`. Getting this wrong fails silently:
  the transform produces empty/default fields and the run mis-routes with no
  error. The webhook ingress is `POST http://<quoxflow>:3200/webhooks/<path>`
  (unauthenticated trigger); the response returns an `executionId`. Fire it
  with `quox trigger webhook-fire <path> --body '<json>'`, not a raw curl:
  a curl carrying your bearer stores that token in the run's trigger data.

- **Two stores, two go-live verbs.** A workflow made with `quox workflow create`
  lives in the auth-service store: `quox workflow publish <id>` publishes it.
  A workflow made with `quox workflow apply -f` lives in the quoxflow engine
  store: make it live with `quox trigger workflow-activate <id>` (and
  `quox trigger workflow-deactivate <id>` to stop it). There is NO
  `workflow activate` verb. `publish` on an engine-only workflow answers with a
  pointer to `workflow-activate`, not a bare 404. `workflow run <id>` needs the
  workflow published or activated. `quox workflow apply -f` on an UPDATE prompts
  for diff confirmation and no-ops in a non-TTY unless you pass `--force`.

- **Reading a run.** `quox run get <runId>` shows status, `failedStep`
  (node name and id), the full error code and, for a failed run, a `retry`
  line (`auto-retried as <id>` or `retryable: quox run create --workflow <id>`).
  `quox run list --workflow <id> --status failed --limit 20` filters server
  side. `quox run resume <runId>` answers at once with a follow-up hint; add
  `--wait` to block. `quox inbox list` shows the matching approval item for a
  paused run. For a node-level trace beyond `run get`, use
  `quox trace` (see the CLI skill).

- **`workflow validate` validates the stored copy, not your local file.**
  `apply` first, or you're validating stale content.
- **A workflow must be published before `workflow run` will execute it.**
  Running an unpublished ID fails with a clear error, not a silent no-op.
- **Expression engine has no `process.env` access, ever.** `env` is
  hard-coded `{}` for security. Don't write expressions that assume secrets
  or host env vars are reachable from inside a workflow node.
- **`skills run` takes the skill's `sourceWorkflowId`, not an arbitrary
  workflow ID.** Use `skills show <id>` first if unsure which workflow
  backs a given skill.
- **Approval-gated runs pause, they don't fail.** A paused run shows up in
  `quox run get <runId>` with a paused status and a matching HITL inbox item;
  check `quox inbox list --status pending` before assuming a run is stuck.
- **QSKL vs Quoxpert**: see the root `quoxpert` skill's "What Quoxpert is NOT"
  section for the full disambiguation.

## Tips users see

- **Read a workflow run**: `/workflow` (stable; shows when: workflows)

