## The honest boundary (read this before you claim anything)

- **PLATFORM CALLS (mediated + witnessed).** Tools called through the lease token or
  the governed CLI cross the collector boundary: actor_type is server-derived,
  capability scope is deny-by-default, Invariant #1 blocks self-approval, and every
  call is AEE/WARD witnessed with the responsible human on the receipt. Real, deployed.
- **WITNESSED-ONLY (evidence, not a gate).** A receipt is emitted AFTER the fact. It
  proves what happened; it does not deny or shape it. "Witnessed" is not "controlled".
- **UNMEDIATED (raw).** The resident is a full interactive session with a shell: local
  shell, git, file edits, SSH, docker are governed by adoption + discipline + a human's
  go, NOT by a sandbox on the individual action. This is QuoxIdentity's own limit #1.

## The mode dial (human-only, server-side)

```
quox admin config get instance.mode.quoxperticus
quox admin config set instance.mode.quoxperticus OBSERVE     # human-admin only
```

## The verbs (what exists today)

```
quox dev resident deploy|status|reboot|retire|seed        # cli/lib/commands/devResident.js
```
```
quox dev supervisor enable|disable|status|install|uninstall
quox dev supervisor turns                                 # witnessed turn receipts (outcome/cost/session)
```

## Honest limits (do not overclaim)

- The local shell is not sandboxed; see the boundary section. Every public surface must
  say so.
- The evidence panel and its verifiable public page are NOT built yet (gated on
  quox#622 + soak).
- MCP parity is near-zero: the collector agentTools registry has no resident/mode/turns
  tools, so an external Claude cannot yet drive the resident over MCP (N6). quoxmcp is a
  pass-through of that registry.
- Only Claude Code adoption of the resident is proven; a Codex-driven resident is
  untested.

