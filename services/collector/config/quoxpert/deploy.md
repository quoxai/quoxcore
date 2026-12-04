## When (not) to use this sub-skill

- Enrolling a *fleet host* (a machine Quox will manage remotely via
  QuoxBastion/quoxagent), that's the bastion skill's `/install` recipe, a
  different install target than the Quox stack itself.
- Building or installing a `.quoxplugin` extension → the plugin-SDK skill.
- Day-to-day CLI operations once the instance is up and healthy (agents,
  workflows, teams) → the CLI-wide skill.
- Anything specific to `q01`/staging-only internal runbooks with pinned
  internal IPs, developer-box paths, or Terminal-9 build queues: those
  are Quox's own dev-team tooling, not something a customer's laptop has.
  If a step only makes sense with a source checkout, it doesn't belong here.

## Command map
| Command | Purpose |
|---|---|
| `quox setup status/admin/config` | First-time setup status, create initial admin, configure platform settings |
| `quox setup license activate/link/status/deactivate` | Activate, inspect and release this instance's licence (key paste, no-paste short-code link, entitlement/lease status, seat release) |
| `quox status` / `quox health [name]` / `quox doctor` | Platform health overview / per-service health / diagnostics |
| `quox backup list/get/create/delete/verify/restore/schedule` | Manage backups and backup schedules |
| `quox admin config/key/service/logs/stats/retention` | Platform configuration, API keys, service registry, audit logs, stats, data retention |
| `quox onboard <host>` | Guided, idempotent, resumable wizard to onboard a customer site as a governed Quox tenant |
| `docker compose up -d` / `--profile full up -d` | Start the trimmed default stack / the full stack with dev-heavier services |

### 1. First-time setup, start to finish
    git clone https://github.com/quoxai/quox.git
    cd quox && docker compose up -d
    # then in a browser: http://localhost:3000 → complete the Setup Wizard
    quox login
    quox setup status

### 2. Check overall platform health
    quox status
    quox health                      # alias for `service health`, all services
    quox health collector            # a single service

### 3. Run diagnostics when something looks off
    quox doctor

### 5. Restore from a backup
    quox backup list
    quox backup restore <backupId> --dry-run    # see what would be restored first
    quox backup restore <backupId>
    # confirm the prompt carefully: this is a destructive-by-nature operation

### 6. Put backups on a schedule
    quox backup schedule create --name nightly --cron "0 3 * * *" --type full --retention 14
    quox backup schedule list

### 7. See what services are registered and their status
    quox admin service list

### 8. Check platform-wide stats and recent admin audit activity
    quox admin stats
    quox admin logs

### 9. Configure a platform setting post-setup
    quox setup config --key <key> --value <value>

### 10. Enable the full profile when you need the extra services
    docker compose --profile full up -d
    docker compose ps                 # confirm repobrain/powers-host/n8n/screencap are now up

### 11. Upgrade an existing instance
    git pull
    docker compose build
    docker compose up -d
    quox status                       # confirm all services report healthy post-upgrade

### 12. Activate or check this instance's licence
    quox setup license activate --key-file <path>        # key JSON from a 0600 file on this instance (instance admin)
    quox setup license activate --stdin                  # or pipe the key JSON in; never touches disk
    quox setup license link                               # or: approve a short code on quox.ai, no key paste
    quox setup license status                              # entitlements, lease expiry, freshness
    quox setup license deactivate                          # release the seat so it can activate elsewhere

### 12b. Licence status and plugin seat bands
    quox licence status [--plugin <id>]                   # licence id, plan, lease, entitled list with seat usage
    quox licence refresh                                  # refresh the lease
    quox licence seats <pluginId>                         # list who holds a band seat, e.g. notesq
    quox licence seats <pluginId> --release-dead          # DRY RUN: holders that are not live orgs (deleted orgs, user: ids)
    quox licence seats <pluginId> --release-dead --yes    # actually free them
    quox licence seats <pluginId> --release <orgId>       # DRY RUN: release a LIVE org seat (its install of the plugin is disabled)
    quox licence seats <pluginId> --release <orgId> --to <orgId2> --yes   # hand the freed seat to another org in the same call

## Gotchas

- **The Setup Wizard, not a seed script, creates the first real admin.**
  Any recipe or doc that references a seed script for a production instance
  is describing a dev-only shortcut that intentionally refuses to run once
  the instance is in production mode.
- **Profiles matter.** Services without a `profiles:` key in Compose always
  start (the trimmed default set). `repobrain`, `powers-host`, `n8n`, and
  `screencap` are gated behind `--profile full` (or their own narrower flag).
  Don't assume they're running just because `docker compose up -d`
  succeeded.
- **A cold collector boot takes time** (background catch-up + schedulers).
  Give the stack ~30-90 seconds after `up -d` before concluding a service is
  unhealthy; check `docker compose ps` / `quox health` rather than judging
  from the first few seconds.
- **Backups are only real once restore-tested.** `backup create` + `verify`
  is the minimum bar; a periodic restore-to-scratch drill is the actual
  acceptance test for anything you'd call production-ready.
- **Never accept or relay an admin password/API key through chat.** Point
  the user at the Setup Wizard, their own terminal for `quox setup admin`,
  or `quox admin key` for API keys: Claude's role here is to tell them
  *which command to run themselves*, not to collect the secret.
- **`docker compose` commands are for the user's own box, not an internal
  build queue.** If you're inside Quox's own dev repo (not a customer
  install), that team uses a centralised build queue instead of raw compose,
  that's an internal-dev-only detail, out of scope for this sub-skill.
- **An env var can be LIVE while absent from every env file you grep.**
  Compose `environment:` lines like `- LICENSE_SIGNING_KEY=${LICENSE_SIGNING_KEY:-}`
  pull from `.env` files compose reads implicitly, from shell exports at
  `up` time, and from override files, and different services on one box read
  DIFFERENT env files. When auditing whether an instance has a key/flag set,
  probe the RUNNING container (`docker exec <c> sh -c 'echo ${#VAR}'` prints
  licence DD concluded a prod signing key was absent by checking the wrong
  the wrong conclusion nearly caused a needless key rotation against live
  licences.

