## When (not) to use

- Operating a SINGLE QuoxCORE box (its agents/workflows/memory) → `quoxpert-core` / `quoxpert-cli`.
- SSH/governed-command ops against managed *hosts* → `quoxpert-bastion` (QuoxBastion is a
  different fleet layer: Linux hosts, not QuoxCORE installations). Qluster manages whole
  *Quox installations* as nodes; the bastion manages *hosts*.
- Anything hypervisor/VM: Qluster controls QuoxCORE *installations*, not virtual machines.

## Concepts

- **Box** = a QuoxCORE installation (a node in your fleet), registered with a `base_url`.
- **Controller** = the Qluster service (single trusted operator): the pane of glass.
- **Scopes** (per enrolled box): `node.read` (telemetry) · `backup.trigger`/`backup.download`
  (backups) · `agent.delegate` (governed tasking). Org-bound via `allowed_orgs`.
- **Sovereignty**: the controller never gets a back door. A delegated task runs under the
  BOX's own policy/HITL; the box can deny it, and Qluster records, never overrides, that.

## Surfaces

- **Web console** (`:4200`): the **Datacenter view** (boxes as full-width rows with live
  CPU/mem/disk gauges + a status), the **Status Wall** (NOC), per-box detail, the
  **Delegations** panel, **Colonel Qluster** chat, and **QLOGS** (the evidence surface).
- **REST API**: single-operator session auth (`POST /api/login`). Key routes:
  `GET/POST/PATCH/DELETE /api/boxes[/:id]` · `POST /api/boxes/:id/delegate` +
  `POST /api/delegations/:id/approve` · `POST /api/checks/run` ·
  `POST /api/boxes/:id/backups/pull` · `GET /api/qlogs*` · `POST /api/agent/chat` ·
  `GET /api/events` (SSE).
- **No CLI yet**: a `qluster` CLI is roadmapped (`QLUSTER-CLI`); today it's the console + REST.

## Gotchas

- **Delegation is always-HITL and boxes keep sovereignty.** The controller never bypasses a
  box's policy. `denied_by_box` is the box exercising its own governance: respect it, don't
  retry around it. `box_exec_failed` is a box-side runtime/credential fault (NOT a denial): fix
  it on the box (usually a stale/missing LLM key for that org).
- **LAN-only posture today.** Single trusted operator; the controller is NOT hardened for public
  or multi-tenant exposure. A dedicated hardening stream is required first (see
  `quox-qluster/docs/STATUS_AND_LIMITS.md` + `SECURITY_AUDIT_HALFTIME.md`). QLOGS has no per-org
  scoping yet: any authenticated session sees every box's evidence.
- **QLOGS is content-free evidence.** WARD stores only hashes; VOLT only metadata; AEE payloads
  carry no secrets (a delegation reply is stored as `sha256`, never verbatim). A WARD **WARN** is
  "could not verify" (box unreachable / no read token); it is NOT "tampered" (that's a red FAIL).
- **No CLI yet.** `QLUSTER-CLI` is roadmapped; drive via the console or REST until then.
- **Colonel Qluster is read-only.** It observes and answers; it doesn't mutate the fleet.

