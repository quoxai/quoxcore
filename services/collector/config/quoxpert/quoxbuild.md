## CLI recipes (the governed path — collector-signed, receipted)

```bash
quox build targets --host <hostId>          # what this host can build
quox build dashboard --host <hostId> --msg "what changed"   # dispatch (sugar)
quox build dispatch <target> --host <hostId> [--stream X --phase Y --msg "..."]
quox build status --host <hostId>           # ready/degraded, prereqs, building-now, last outcomes
quox build history [--host <hostname>] [--target t] [--result FAIL]  # durable receipts, newest first
quox build latest                           # latest receipt per target
```

- `--stream/--phase` default from `QUOX_STREAM`/`QUOX_PHASE`, same as the
  local spool client. The receipt's terminal label is derived server-side
  from YOUR authenticated identity; you cannot forge it.
- Dispatch returning 200 means QUEUED, not built. Follow with
  `quox build status` and read the receipt before claiming green.
- 404 = not a registered dev server. 409 = registered but its profile does
  not enable dev.build (re-enable: `quox dev enable <hostId> --capabilities
  dev.register,dev.build,...`). 422 = the agent refused (usually an
  unknown target or an unmet prerequisite like a missing workdir; the error
  says which). 502 = transport (Bastion/agent unreachable).

## Dashboard

- **Never restart the host's quoxagent while `quox build status` shows a
  build in flight.** The build is the agent's child: the restart kills it
  and the run reports FAIL (exit 130) or INTERRUPTED. The first live proof
  run killed its own tasks build exactly this way.
- **After any collector outage, restart dev-server agents.** The agent
  fetches its trusted signing key once at boot with no retry; a collector
  blip at that moment leaves `signature verifier not configured` and every
  dev.* capability fail-closed-dead until a manual restart (tracked defect
  on DEVSUITE-DEVMODE). Symptom: dispatch answers 409 "enabled: none" for
  a host whose profile is fine on disk.
- **Control-plane calls are Bastion-bound: ~4-13s each.** Do not poll in
  tight loops.
- **On <dev-box>, warm the big SQLite files before restarting auth or
  collector.** A restart on a cold page cache can leave the service in D
  state doing random reads at ~1-2 MB/s across a multi-GB DB. That's
  auth.db at 3.7 GB, and aee.db, ward.db and volt.db at 3-8 GB. On
  that fixed it. A sequential read first takes ~1 min and makes boot fast:
  `sudo -n dd if=/var/lib/docker/volumes/quox-auth-data/_data/auth.db of=/dev/null bs=4M`.
  If a service is already stuck (`/proc/1/wchan` = folio_wait_bit_common,
  state D), run the same dd while it waits; it unstuck auth in seconds.
  Never restart it: that only restarts the slow read.

- **No live log tail and no stop/cancel verb yet**: the journal records
  step events host-side, but the control plane has no SSE tail or kill
  route. If a build hangs, it is visible as a stuck `building:` in status.
- **No in-flight receipt in history**: receipts land at terminal states
  (ok/FAIL/UNVERIFIED/INTERRUPTED); "building now" lives only in
  `quox build status`.
- **No HITL gate on dispatch** in v1: any authenticated org caller with
  reach to the collector can dispatch a registered target.
- **The local Quox Build Daemon on the control box is NOT this system**: it
  is the original bash daemon (quox-build-daemon, formerly named Terminal 9;
  Do not point `quox build` at <dev-box> expecting to drive it.

