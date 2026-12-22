# Dragon companions (38 dragons: the original fifteen plus 23 from the lab's visuals menu)

Design decisions: `docs/dragons/COMPANION-UX.md`. Art, animation and the activity reducer come from `quoxai/dragonlab` (branch `design/lucid-svg-recovery`, `integration/companions-v1/`). The art is bundled in `cli/vendor/dragonlab` (see its README for the source commit), so it works out of the box with no checkout and no dependency. `QUOX_DRAGONLAB` / `quoxon.dragonLab` are optional overrides that beat the bundled copy. Refresh the bundle with `cli/scripts/sync-dragonlab.sh /path/to/dragonlab`.

## Run it

```sh
# art is bundled; to use your own dragonlab checkout instead (optional override):
# export QUOX_DRAGONLAB=/path/to/dragonlab          # or save quoxon.dragonLab on the profile
quox chat 'What are you working on?' --agent lucid  # QuoxCLI: dragon chosen from the agent
quox                                                # Quoxon: then /attach lucid  (hyperion or atlas, seer, sentinel or warden, drago or security_lead, cipher, vulcan, quoxperticus)
```

Agent to dragon is one table, `AGENT_DRAGON` in `cli/lib/dragon/select.js`, over one runtime catalogue, `CHARACTERS` in `cli/vendor/dragonlab/integration/companions-v1/characters.mjs`. Every other agent, including CommanderQ, gets none.

## The catalogue (2026-12-13, DRAGONS-TUI)

| Dragon | Agent ids and names that reach it | Art (bundled) | Host moods draw |
| --- | --- | --- | --- |
| Lucid | `lucid` | recovery V5 | its own clips |
| Hyperion | `hyperion`, `atlas` | V2 | its own clips |
| Seer | `seer` | V4 | its own clips |
| Sentinel | `sentinel`, `warden` | A solid (provisional; Warden refresh is a lab review item) | its own clips, never all-clear |
| Drago | `drago`, `security_lead` | V4 | its own clips |
| Cipher | `cipher` | V2 (lab V3 adds a simulated reroute; not adopted) | listening, no route claims |
| Vulcan | `vulcan`, `forge` | V3 (lab V4 = curved eye sockets, owner visual review pending; not adopted) | idle |
| Quoxperticus | `quoxperticus` | V4 | idle / skill |
| Janus | `janus` | V5 (kept; the lab menu shows V3) | idle, gate shut on a pending approval |
| Argus | `argus` | V3 (its own dragon, never Warden's) | idle |
| Archivist | `archivist` | V4 | idle |
| Architect | `architect` | V2 | idle |
| Daedalus | `daedalus`, `nova` | V6 (kept; the lab menu shows V5) | idle |
| Roady | `roady` | V3 (kept; the lab menu shows V2) | idle |
| Weaver | `weaver` | V6 (kept; the lab menu shows V5) | idle |
| Dockula | `dockeragent` | V2 | quiet `idle` |
| Keeper | `keeper` | V4 | quiet `idle` |
| Horus | `horus` | V5 | quiet `idle` |
| LOOP-Q | `loop-q` | V1 | quiet `idle` |
| Gripe | `gripe` | V3 | quiet `idle` |
| Oculus | `oculus` | V2 | quiet `watch` |
| Praxis | `praxis` | V3 | quiet `consider` |
| Auditus | `auditus` | V2 | quiet `settle` |
| Scout | `scout` | V3 | quiet `listen` |
| Herald | `xtwitter`, `herald` | V2 | quiet `wait` |
| Scribe | `scribe` | V1 | quiet `consider` |
| Brando | `brando` | V6 | quiet `flair` |
| Quartermaster | `quartermaster` | V1 | quiet `briefing` |
| Vigil | `beacon`, `vigil` | V2 | quiet `watch` |
| Concierge | `concierge` | V1 | quiet `listen` |
| Sesha | `sesha` | V1 | quiet `listen` |
| Nucleus | `nucleus` | V2 | quiet `survey` |
| Regula | `regula` | V1 | quiet `consider` |
| Toolsmith | `toolsmith` | V2 | quiet `ready` |
| Meshnet | `meshnet` | V2 | quiet `watch` |
| Scholar | `scholar` | V2 | quiet `consider` |
| Arbiter | `arbiter` | V1 | quiet `observe` |
| Corey | `corey` | V2 | quiet `reflect` |

The 23 newer dragons come from dragonlab `design/visuals-lab-v1` at `f67c5b349`; owner visual review of each is still pending. Every generic host event (thinking, work, an approval, an issue, a finished turn) draws that dragon's one quiet clip, and the working flourish is the same quiet clip: their role scenes (a healthy monitor, a published brand, a passed review, implant telemetry) would claim facts the host never stated, so they stay in the lab. None has a caption job yet (`cli/lib/dragon/jobs.js` still covers six). Not in the TUI yet: Ladon (art ready; a delegation-banner test pins Ladon as the agent with no companion, so wiring it needs a reviewed test change) and Cortex (its lab entry replays a fixture recall turn, not a quiet clip). Dockula is reached by its registry id `dockeragent` only; the name `dockula` is pinned as a no-dragon sender by an existing test.

## Refreshing the art

The bundle has two lineages (see `cli/vendor/dragonlab/SOURCE`): the original fifteen from `design/janus-v5`, and the 23 newer characters from `design/visuals-lab-v1`, with the integration layer (`characters.mjs` entries, the generic `loadArt` adapter, `clipPeriods`, and the 23 `<id>.mjs` adapters) reconciled in Quox. The lab's own `integration/companions-v1/characters.mjs` on `design/visuals-lab-v1` lists only three dragons, so `scripts/sync-dragonlab.mjs` refuses any checkout whose registry does not list every shipped dragon. Upstream the reconciled `characters.mjs` into a dragonlab branch first, sync from that, then rerun `node scripts/bake-delegation-dragons.mjs` for the banners. Newer lab exports use `{id, clips, render(ms, {scene})}`; add them as `art: {kind: 'descriptor', ...}` entries with a quiet clip, never by importing a `review.mjs` launcher.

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
| `/attach` an agent with no dragon (CommanderQ, Ladon) | nothing | nothing | nothing | - | - |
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
quox offload -- bash -c "cd cli && npx vitest run test/dragonSelect.test.js test/dragonCompanion.test.js test/dragonNewArt.test.js && node --experimental-vm-modules scripts/verify-chat-companion.mjs"
```

dragonlab: `node --test integration/companions-v1/test/companions.test.mjs`. Live authenticated Mac terminal run is still required before merging.
