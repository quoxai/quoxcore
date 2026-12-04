## Session lifecycle (the recipe that matters)

```
quox slot checkout <name> --session <SESSION-NAME> --kind interactive --host $(hostname)
```

```
quox slot wait <name> --session <SESSION-NAME>     # backgrounded
```

- `quox slot checkout` under a Claude session records `{session, sessionKey
  heartbeat every 5m, backoff on outage, retires after ~2h of failures, exits
  on HOLD LOST / 404, and **releases the slot when the Claude session exits**.
  `release` stops it at once. Opt out with `--no-keep`.
- heartbeat/release/say/read/wait resolve the session from that entry when run
  from the same Claude session, so `--session` is optional after checkout and
  name case can no longer mismatch (quox#662). Dead or pid-reused entries are
  pruned on any slot verb.
- A holder's heartbeat now **revives its own stale slot** (collector), and the
  sweep has a boot grace: a collector restart/outage no longer marks every hold
  stale. Checkout still only takes `free` slots for anyone else.
- `wait` exits **3** with `HOLD LOST: ... re-run quox slot checkout ...` when the
  hold is gone, instead of polling deaf forever.
- You still arm `wait` to HEAR replies; the keeper only keeps the hold.
- Statusline (dev pack): `Ⓠ ⬢ slot <name> · ◉ agent <id>`, or `⬡ not attached`
  / `○ no agent`; it flashes on claim/release/attach/detach.
- Long says split into numbered `(n/N)` Discord posts instead of being cut at
  1900 chars (quox#485 part 2). Attachments are not built yet (#485 part 1).
- Slot API responses carry `discord_webhook_set`, never the webhook URL
  (quox#665): the URL is a posting credential and stays server-side.
- Headless responder: `quox-resident-supervisor.service` (user unit) answers the
  outage tripped StartLimitBurst; `systemctl --user status` it when a slot with
  no session goes silent. Fix: login retries inside one start
  (zz-outage-tolerance.conf drop-in).

## The verbs

```
quox slot list                        # deck: NAME STATE HOLDER HOST AGE HEARTBEAT
quox slot create <name> | retire <name>   # admin, rare; name = [a-z0-9-]{1,32}
quox slot checkout <name> [--session s] [--kind interactive|loop] [--host h] [--force] [--create]
                                      # --create: make the slot if missing, then hold it, in ONE atomic op
                                      #   (race-safe: concurrent --create of the same name -> one winner).
                                      #   Skips the "create then checkout" two-step; no admin create needed.
quox slot release|heartbeat <name> [--session s] [--force]
quox slot say <name> <text...> [--session s]
quox slot read <name> [--since ts] [--limit n] | peek <name>
quox slot wait <name> [--session s] [--since ts] [--timeout mins] [--once]
                                      # block until someone speaks (see above)
```

- `quox ask` and `create_inbox_item` still file the item and return `owner_away: true` + `owner_away_since`.

```
quox slot say <name> - --session <S> <<'EOF'
**Fixed: the trace card clipping (#649)**

- Cause: the chat column squeezed the live card
- Fix: deployed, checked in Chrome and Safari
- Needs you: nothing
EOF
```

- **`say` straight after `checkout --create` used to 409 "slot has no Matrix
  room yet"**: room provisioning lands ~5s after checkout returns. The CLI now
  the error text in the body's `error` field, which the CLI client stores as
  `err.code`, NOT `err.message`: match all of them, and build test fixtures
  the way `lib/core/client.js` does (the first cut matched `.message`, passed
  its unit test, and failed live).
- **The session-start offer went silent for every session (fixed
  made every session suggest the same slot name, and a stale
  printing EITHER offer (slot or agent). The hook now ignores held-slots on a
  fresh startup/clear (only resume/compact can already hold a slot) and never
  suppresses the agent offer. `held-slots.json` accumulates entries from
  sessions that exit without `release`; it is a hint, never a reason to stay
  silent.

- **An active org is required.** With no org in the CLI profile and no `--org`,
  slot verbs refuse. Without this the collector silently scoped rows to org
  'default' on the first live drive.
- **--session must match the holder.** heartbeat/release/say default to
  $QUOX_STREAM; if you checked out under a different name you get a correct 409,
  not a bug.
- **read returns the collector cache**, not the raw room timeline. say/inbound
  write both; a message posted straight into the Matrix room by other means is
  not visible to read yet (v1 limit, see STATUS doc).
- **Slot names should be globally unique across orgs** if bridge steer matters:
  ambiguous names are refused rather than guessed.
- **You cannot `say` into a RESIDENT slot you do not hold, by design (verified
  returns `403 not slot holder` for any non-holder, and the org-switch hint the
  CLI prints is a red herring. To reach a resident from another session, use
  --body "..."'`; note the verb is `post`, and `--from`/`--subject` are
  required). Do not retry `say` under a different profile to get around it;
  the gate is the product working.

## Enabling Discord for slots (operator setup)

1. Create a dedicated Discord bot application (Discord dev portal), enable
   Message Content + Server Members intents, invite it with View Channels /
   Send Messages / Read Message History / Manage Webhooks. Token handling: put
   it in a file, never paste it into a transcript; pipe it into the login.
2. The mautrix-discord bridge + its registration/DB are deployed in
   quox-matrix (compose service `mautrix-discord`, synapse
   `discord-registration.yaml`). Do NOT run the full `setup.sh` (it re-patches
   the Telegram relay config); run only the discord stanza. Restart synapse with
   `docker compose restart synapse` (plain `docker restart` is gated), verify
   the Telegram bridge stays up.
3. Log the bot in: DM `@discordbot:quox` `login-token bot <token>` from an admin
   Matrix account, read the "Successfully logged in" reply.
4. Bridge the slots channel (recommend a dedicated `#quox-slots`, or `#dev-suite`
   as the Dev Suite home). Bridging a channel is a live-Discord change and is
   deliberately gated from ad-hoc automation; do it via the bot's `guilds`
   commands as the operator, or the governed `quox slot bridge` verb once phase 9
   ships.
5. Set the bridged channel's Matrix portal room as the org's Discord bridge
   room -- GOVERNED, no env var, no rebuild: `quox slot bridge set discord
   <portal-room-id>` (admin; witnessed as `quox.slot.bridge_set`; `quox slot
   bridge list` shows it). Invite the slot puppet (scripts/slot-bridge-invite.sh).
   A slot `say` now renders into the Discord channel; a `[slot] ...` reply there
   steers the slot (add the sender to `SLOT_STEER_SENDERS`). The env vars
   `QUOX_SLOT_BRIDGE_ROOM`/`QUOX_SLOT_DISCORD_ROOM` remain only as a fallback.

- Claude Code can swallow an Enter that arrives in the same read as typed text (a loaded session reads both as one paste): the wake line then sits UNSENT in the box. Since 0a834fd7d the keeper lets the line land, presses Enter, verifies it left the box, and retries Enter only while the box holds exactly its own line. Results now say `woke ... a turn started` or `queued in %N ... mid-turn`.
- Wake is human-only: run it as the human profile (`quox -p moo slot control <slot> wake --wait`); a resident/agent profile gets 403.

