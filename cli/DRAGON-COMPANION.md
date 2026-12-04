# Dragon companions (Lucid, Hyperion, Seer, Sentinel, Drago, Cipher, Vulcan, Quoxperticus)

Design decisions: `docs/dragons/COMPANION-UX.md`. Art, animation and the activity reducer come from `quoxai/dragonlab` (branch `design/lucid-svg-recovery`, `integration/companions-v1/`). The art is bundled in `cli/vendor/dragonlab` (see its README for the source commit), so it works out of the box with no checkout and no dependency. `QUOX_DRAGONLAB` / `quoxon.dragonLab` are optional overrides that beat the bundled copy. Refresh the bundle with `cli/scripts/sync-dragonlab.sh /path/to/dragonlab`.

## Run it

```sh
# art is bundled; to use your own dragonlab checkout instead (optional override):
# export QUOX_DRAGONLAB=/path/to/dragonlab          # or save quoxon.dragonLab on the profile
quox chat 'What are you working on?' --agent lucid  # QuoxCLI: dragon chosen from the agent
quox                                                # Quoxon: then /attach lucid  (hyperion or atlas, seer, sentinel or warden, drago or security_lead, cipher, vulcan, quoxperticus)
```

Agent to dragon: `lucid`, `hyperion` (registry id `atlas`), `seer`, `sentinel` (agent Warden), `drago` (registry id `security_lead`), `cipher`, `vulcan`, `quoxperticus`. Every other agent, including CommanderQ, gets none.

Sentinel is the Warden's dragon. Its full character needs a 48x16 art slot (a terminal of about 98x34); on anything smaller it shows the approved shield icon, which changes mood but does not animate. It never shows "all clear" from a finished turn. Drago (agent `security_lead`, DRAGO) is the V4 scoped-inferno art; the fire is a decorative flourish during long work, never a security claim. Cipher (agent `cipher`, the network operations dragon) is V2 network acting; its art slot is capped at 39x11 and its trace, delay and broken-link route visuals are simulated demonstrations, never measured network health. Vulcan (agent `vulcan`) is the V3 forge dragon with an arrival salute and a quiet idle; its forge strike is a visual flourish during long work, not a build status. Quoxperticus (agent `quoxperticus`) is the V4 fleet conductor: its outbound worker choreography is a simulated flourish during long work and claims no fleet state. Both art slots are capped at 39x11 and use the curved eye sockets.

## Options

| What | How |
| --- | --- |
| Mode | `/dragon companion on\|greeting\|off\|status` (Quoxon, saved as `quoxon.dragonCompanion`); `quox chat --dragon on\|greeting\|off`; `QUOX_DRAGON_COMPANION` |
| Default | `DEFAULT_COMPANION_MODE` in `cli/lib/dragon/select.js` (one line) |
| Reduced motion | `QUOX_REDUCED_MOTION=1` or `QUOX_MOTION=quiet`: no entrance, every channel frozen, captions still update |
| Off entirely | `QUOX_TUI_LITE` or `TERM=dumb`; piped output is never decorated |
| Mono | `NO_COLOR` |
| Explicit module | `quox chat ... --dragon-module /abs/path/to/companions-v1/lucid.mjs` (unchanged from the draft) |
| Large deck intro | unchanged and separate: `node dragon.mjs seer --intro` in dragonlab |

Behaviour: the dragon is transient. It appears on a typed `/attach` (entrance), at key moments (a NEW approval, a failed turn, a long task finishing) and when you invoke `/dragon`, then leaves after the dwell (`DRAGON_DWELL_MS`, 10 s). A keypress sends it away, but not in the first `KEY_GRACE_MS` (2 s), so invoking with Enter and then typing does not kill it. Nothing makes it stick: pending approvals do not keep it on screen (the approvals bar shows them). Narrow or short terminals (under 64 columns or 30 rows) fall back to one text line.

Smoothness: frames are drawn off the main thread (`cli/lib/dragon/frames.js`, `renderWorker.js`): a small worker pool renders the next few clock steps (12 fps) into a cache, the TUI only reads the cache, and the shared clock paces redraws while the dragon is up. A slow character holds its last frame rather than stalling the screen. Size follows the classic dragon: 15 rows on a short terminal, 22 when it is 40+ rows tall.

### What shows, when

Every row below was driven in a private tmux (`-L dragonsmooth`, 79x34 unless noted) through the real Quoxon app with a stub API.

| Trigger | Mode on | Mode greeting | Mode off | Caption | Stays |
| --- | --- | --- | --- | --- | --- |
| Typed `/attach <dragon agent>` (also a repeat of the same agent) | dragon | dragon | nothing | `Attached.` | 10 s |
| Automatic re-attach (after `/restart`, or resuming a conversation) | nothing | nothing | nothing | - | - |
| `/attach` an agent with no dragon (CommanderQ, Nova) | nothing | nothing | nothing | - | - |
| New approval | dragon | nothing | nothing | `Waiting for your approval.` | 10 s |
| Failed turn | dragon | nothing | nothing | `Something needs attention.` | 10 s |
| Long task (30 s or more) finishing | dragon | nothing | nothing | the agent's own line | 10 s |
| `/dragon` with a dragon agent attached | dragon | dragon | dragon | `<Name> is here.` (or what it is doing) | 10 s |
| `/dragon companion` or `status` | status line and dragon | status line and dragon | status line and dragon | `<Name> is here.` | 10 s |
| `/dragon` with a no-dragon agent attached | classic Quox dragon, with the line `<agent> has no dragon of its own; here's Quox.` | same | same | classic | classic clip |
| `/dragon` with nothing attached | classic Quox dragon | same | same | classic | classic clip |
| Keypress inside the first 2 s | stays | stays | stays | - | - |
| Keypress after 2 s | leaves | leaves | leaves | - | - |

## Checks

```sh
quox offload -- bash -c "cd cli && npx vitest run test/dragonSelect.test.js test/dragonCompanion.test.js && node --experimental-vm-modules scripts/verify-chat-companion.mjs"
```

dragonlab: `node --test integration/companions-v1/test/companions.test.mjs`. Live authenticated Mac terminal run is still required before merging.
