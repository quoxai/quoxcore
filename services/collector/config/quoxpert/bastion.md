## What this is

- **QuoxBastion** is the source of truth for host inventory, SSH execution,
  and a 9-tool built-in registry (health-check, ssh-key-deploy, sudo-setup,
  motd-set, install-npm, install-claude, install-prometheus,
  install-quoxagent, cert-check), plus user-defined "Bastion Packs." It has
  its own REST API, CLI, and a full-screen BubbleTea TUI, but from Quox
  proper you drive it through the collector's `quox fleet` command group.
- **quoxagent** is a lightweight per-host sidecar (~32 MB RAM) that runs on
  each managed host: agent session monitoring, sandboxed job execution
  (Ed25519-signed), heartbeat/metrics push, a playbook engine, and a plugin
  system (core/noc/soc/mikrotik/codebase; NOC is free, SOC is Tier A+).

## When (not) to use this sub-skill

- General CLI operations unrelated to the fleet (workflows, plugins,
  billing) → the CLI-wide skill.
- Building/extending a Quox plugin (including a fleet-management-template
  plugin) → the plugin-SDK skill.
- Anything that requires SSH'ing directly into hosts yourself, bypassing
  QuoxBastion's audit trail: that defeats the point. Route through
  `quox fleet exec`, not raw `ssh`.

## Command map
| Command | Purpose |
|---|---|
| `quox fleet status` | Show fleet status |
| `quox fleet summary` | Show fleet summary |
| `quox fleet agents` | List fleet agents (quoxagent instances) |
| `quox fleet hosts` | List hosts known to the Bastion registry |
| `quox fleet gpu` | List the durable GPU fleet |
| `quox fleet tools` | List available fleet tools (bastion's built-in + pack tools) |
| `quox fleet exec --tool <name> [--host <hostId>] [--input <json>]` | Execute a governed fleet tool |
| `quox fleet exec ... --reason "<why>" [--session-label <name>]` | Same, and if the call is held for approval the card shows Source/Reason/Method (HITL-CONTEXT). Always pass `--reason`; export `QUOX_SESSION=<session name>` so the card names your session. Agents pass `_reason` in tool input. Ships with dashboard commit 91d339805 (not deployed until the collector + CLI are rebuilt) |
| `quox fleet host-update <hostId> [options]` | Update a host in the Bastion registry (link/clear bootstrap credential) |
| `quox fleet codex-provision <hostId>` | Provision Codex on a fleet host (npm install, AppArmor userns profile, model config) up to the manual device-auth login |
| `quox fleet rehome-agent <hostId> --collector <url> --org <orgId>` | Re-enrol a host's QuoxAgent against a different collector by clean reinstall |
| `quox fleet watch` | Watch fleet status in real time |
     `quox fleet --help`; the quoxpert regen pipeline does not cover this
     skill yet (quox#433), so regen will not clobber this, and when it
     finally does cover it, the generator output should match or supersede
     these rows. -->

### 1. See what's in the fleet
    quox fleet status
    quox fleet summary
    quox fleet agents

### 2. List available tools before running one
    quox fleet tools
    # → health-check, ssh-key-deploy, sudo-setup, motd-set, install-npm,
    #   install-claude, install-prometheus, install-quoxagent, cert-check,
    #   plus any org-defined Bastion Packs   # (representative)

### 3. Run a health check against one host
    quox fleet exec --tool health-check --host docker01

### 4. Run a tool across a group (bastion-side grouping)
    quox fleet exec --tool cert-check --host docker01 --input '{"domains":["quox.ai"]}'

### 5. Watch the fleet in real time while you make a change
    quox fleet watch

### 6. Enroll a new host (see Install & connect above)
    quox fleet enrol newhost01           # prints the exact enrol command for THIS instance (probes /install first)
    quox fleet enrol newhost01 --run     # or runs it over the governed path: a one-time key pair, then the install (up to 2 approvals)
    quox fleet agents                    # confirm it registered
    quox fleet unenrol newhost01         # later: revoke that host's enrolment credential (human org admin; --yes off a TTY)

### 7. Deploy the quoxagent SSH key to a host you already manage
    quox fleet exec --tool ssh-key-deploy --host newhost01

### 8. Check certificate expiry across the fleet before it bites you
    quox fleet exec --tool cert-check --host newhost01

### 10. A governed SECURITY-engagement scan grants itself a bastion approval — NO inbox item (by design)
- **No `remove-target`/`set-verification-method` verb** (also griped): a target
  added with the wrong verification method is stranded; you must create a fresh
  engagement to re-verify it by another method.

## Gotchas

- **Bastion BUILT-IN tools are NOT actually reachable via `quox fleet exec`
  `--tool install-quoxagent` etc., but the collector tool registry returns
  `Unknown tool: install-quoxagent` for every bastion built-in; only the
  collector's own tools (ssh_exec, fleet_status, ...) resolve. Filed as
  quoxai/quox#459. Until fixed, the working governed path for "install/
  reinstall quoxagent on host X" is the collector's install script run ON
  the host via ssh_exec, detached to dodge the 60s exec cap:
  `sudo systemd-run --collect --unit=quoxagent-reinstall bash -c "curl -sSL http://<collector>:9848/install | bash -s -- --host-id <hostId> > /tmp/quoxagent-install.log 2>&1; echo EXIT:$? >> /tmp/quoxagent-install.log"`
  then poll the log with short ssh_execs. Verified live on

- **`quox fleet rehome-agent` --org shadowing is FIXED** (quoxai/quox#457,
  position and validation happens in the action. The ssh_exec + /install
  fallback above remains useful when the collector cannot reach the host's
  agent at all.

- **`quox fleet hosts` now lists the bastion HOST registry, but the fleet
  counts still disagree across surfaces.** `quox fleet agents` = heartbeating quoxagents only (a host can
  be up and enrolled in bastion yet absent here if its agent or the VM is
  down). `quox fleet summary`'s Total counts something else again. The
  actual registry lives in bastion; read it with ssh_exec on the
  bastion host via the AUTHENTICATED API (unauthenticated curl returns
  `{"error":"unauthorized"}` since the security hardening; verified
  Two more traps while you are in there: bastion's status sweep can be
  frozen for hours with `Stale 0` still reported and never-seen hosts
  rendered as year `0001` (quoxai/quoxbastion#8), and the native
  /usr/local/bin) and prints a misleading `No hosts registered` when it
  simply has no API config in a no-profile shell (quoxai/quoxbastion#9).
  A bastion row saying `unreachable` is a claim about the last sweep, not
  about now: ping/ssh before believing it.
  only writes state/health/last_seen inside `pingHost` (internal/api/server.go),
  i.e. when something calls `GET|POST /api/v1/ping` (the dashboard Bastion /
  Fleet Connectivity panels, agent startupQueries). An unreachable result sets
  last_seen to ZERO, so it renders `never`. Every row stuck at one timestamp
  The collector's `fleet hosts` is a live passthrough to BASTION_URL, no cache.

- **ssh_exec `duration_ms` in results is garbage** (141 hours for a
  sub-second command); ignore it (quoxai/quoxbastion#10).

- **`quox fleet exec --tool ssh_exec` 400s `invalid agent_id: unknown agent
  in JWT claim` when your CLI session is an ATTACHED/RESIDENT agent identity**
  `quartermaster`). `quox fleet agents`/`hosts` (reads) still work; it's the
  exec path that rejects the agent-claim JWT. Fixes: run from a human profile
  (`quox login` / `-p <human>`), or when you're inside the collector, use the
  collector's own governed callBastion path with a minted approval grant rather
  than the CLI. Gripe filed (CLI-usability). Don't misread it as "the host is
  unreachable" — it's an identity/authz mismatch, not connectivity.

- **On <dev-box> the DEFAULT `quox` profile is the RESIDENT agent**
  (`quox whoami` shows `Actor Type agent`), so `quox fleet exec --tool
  ssh_exec` returns `hatDenied: not_granted` (QuoxHat default hat). Seen
  `quox -p moo fleet exec ...` (it then goes to the approvals inbox as
  normal). **Put the host INSIDE `--input` (`{"host":"<hypervisor>","command":...}`)**:
  `--host` goes to a separate body field that ssh_exec ignores, so the
  approval is created, approved, then FAILS with `targets: [null]` (quox#789).
  Batch a multi-step host job into ONE detached script

- **Do not stand up a listener on <dev-box> to feed a VM** (an http.server for an installer or a log callback): the auto-mode classifier blocks it ("Expose Local Services"). Embed small payloads base64 inside the one approved ssh_exec instead, and serve them on the VM's own loopback if a tool needs a URL.

- **Running `claude -p` on a fleet host:** a `--allowedTools "Write(/path)"` rule does NOT match file writes (path rules use `Edit(/path)`), so the run ends asking for permission and writes nothing; pass `--model` explicitly (the host default may be unavailable, e.g. `fable`), add `--disallowedTools Task Agent` so the final message is the answer, and redirect stdout to a file you fetch later.

- **`quox dev enable` has TWO hidden prerequisites beyond a heartbeating
  BASTION registry (`502 Bastion returned 404: host not found`) AND the SSH
  user needs passwordless sudo (`502 sudo: a terminal is required`;
  fix: `echo 'control ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/control-nopasswd`,
  chmod 440). Birth order that works: enroll quoxagent -> POST bastion host
  row -> NOPASSWD sudoers -> `quox dev enable`.
- **ssh_exec on <bastion-host> lands as user `ubuntu`, not root.** `/root/...`
  paths are permission denied; the serving binary is
  Also `bash -lc` there hangs silently; never wrap commands in a login shell.
- **There is no top-level bastion command in quox**: everything routes
  through `quox fleet`. Bastion's own native CLI/TUI (`bastion host list`,
  `bastion exec`, `bastion tui`) is a separate binary meant for direct
  operators on the bastion box itself, not the day-to-day Quox-user path.
- **`/install` never carries a service key, and never should.** If a fleet
  enrollment flow ever asks you to paste a secret into chat to finish
  enrolling a host, that's wrong: stop and point the user at their
  instance's authenticated deploy tooling instead.
- **Heartbeat auth is Beta ("belt open") on many instances as of this
  writing.** A scoped `AGENT_SERVICE_KEY` is accepted on the heartbeat
  route, but some instances haven't flipped enforcement on yet. Don't be
  surprised if `quox fleet agents` shows hosts heartbeating without a key on
  an instance that hasn't completed its fleet-auth rollout: that's an
  in-progress hardening step, not a bug you need to fix from chat.
- **`quox fleet exec` is the audited path: raw SSH is not.** Any recipe
  that has Claude run `ssh host "command"` directly, bypassing the fleet
  tool registry, loses the audit trail this whole system exists to provide.
- **quoxagent plugins are tiered**: NOC is free, SOC needs Tier A+
  licensing. `quox fleet tools` will show what's actually available on a
  given instance; don't assume every plugin's tools exist everywhere.
- **ALWAYS pass `--reason` and set `QUOX_SESSION` on approval-gated execs
  (`ssh_exec`, `remote_ssh`, `db_query`, `email_send`, and the rest of the
  always-propose set); the human sees both on the approval card.** Works on
  `quox fleet exec --tool ... --reason "why"` and `quox tool exec <name>
  --reason "why"`. Without them the card shows a bare user id and "Reason:
  guesses the source (attached agent, held slot, parent process) and warns on
  stderr when `--reason` is missing, but a guess is not your session name:
  `export QUOX_SESSION=<session name>` at session start.

## Tips users see

- **Give AIs access to any host**: `quox fleet hosts` (beta; shows when: fleet)
- **Add a LAN machine**: `/hosts add` (stable; shows: always)

