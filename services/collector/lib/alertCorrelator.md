# Alert correlator: P0 source findings (VIGIL, tier-b plan 2)

Checked on main at ccff02360 (2026-12-06). P1 ships the pure correlator (`alertCorrelator.js`) and the
dry-run verb `quox monitoring incidents simulate --fixture <file|->` (policy class never: it reads a caller-chosen path, so chat cannot drive it; errors name only the basename). Nothing in production calls it yet.

## Sources that mint alerts today

| Source | Where it notifies | Seam for P2 |
|---|---|---|
| Uptime Kuma | `uptimeKuma/kumaAlerts.js` `notify()` (:261), called from `applyEvent` on down (:313), up (:330), flapping start (:314, :331) and the VIGIL diagnosis follow-up (:446). One inbox item per monitor per transition, `aeeCorrelationId` = the kuma_incidents id. | `setNotifyFn` (:50). It has NO production caller today; the default is `inboxMint.mintInboxItem`. |
| Fleet heartbeat auth | `heartbeatAuthWatch.js` mint (:182) with `payload.source = fleet:heartbeat_auth:<org>`, adopts an open item, failure accounting + backoff already in place. One item per org, not per host. | `opts.mint` (:107). Member ref = the org's watch, infra = `fleet_host` per failing host in `payload.hosts`. |
| Fleet hardware | `fleetHw/alerts.js` `postAlerts` (:95), one item per collection, operator org only, `payload.findings[].host`. | `notify` param, passed from `fleetHw/collect.js:292` (`deps.notify`) and `fleetHw/routes.js` `getNotify`. |
| Wazuh | `wazuhAlerts.js` has its own `setNotifyFn` (:92) and already joins governance incidents per rule + agent (`wazuhGovernanceLink.js`, incident_type `wazuh_alert`). | Not joined, see below. |

## Sentry

There is no Sentry alert intake on main. `connectors/specs/sentry.connector.json` is a read connector only.
"sentry" in `lucid/situation.js` and `lucid/agentTools.js` is quox-sentry, the dev-box watchdog: it posts to
`POST /api/v1/commanderq/tripwire/signal` (server.js:5714), which goes to the tripwire brain, not the inbox
mint. It is out of scope for the correlator.

## Decision: Wazuh host events do not join outages

Wazuh alerts are security signals with their own governance join. Folding them into an availability outage
would hide a security finding behind "3 sites down". They stay separate; P2 may show a Wazuh incident on the
same `fleet_host` as context on the outage, never as a member.

## Known limits of P1

- `before` approximates today's count: one per down/up transition with kumaAlerts' flap rule. The Kuma
  diagnosis follow-up item and heartbeat adoption are not modelled.
- An outage that fully recovers inside the settle window S sends nothing (today it sends a down and an up).
- `apex` is a grouping key per the plan. Unrelated sites on one company domain can therefore join. Watch this in the P4 replays.
- The CLI runs `cli/lib/monitoring/alertCorrelator.cjs`, a byte-identical copy of `alertCorrelator.js`, because
  the CLI package never imports collector code. A CLI test fails when they differ. Fix it with
  `cp services/collector/lib/alertCorrelator.js cli/lib/monitoring/alertCorrelator.cjs`.
