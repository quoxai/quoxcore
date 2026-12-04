## When to reach for this skill

- A user or agent needs to connect a new external service (Slack, OpenAI,
  Postgres, a webhook, anything in the 400+ type catalogue).
- A tool call is failing because it can't find a credential, or is using the
  wrong one (check `is_default`, folders, agent assignments, and BYOK before
  assuming the vault itself is broken).
- An agent needs *time-boxed* access to something sensitive rather than a
  standing credential (`vault lease`).
- Something needs testing, rotating, or auditing: "is this API key still
  good", "who used this credential last week", "what's expiring soon".
- Don't reach for this to build a NEW executable connector (an
  `email_read`/`remote_ssh`-style tool that actually *uses* a stored
  credential type) — that's collector tool work in `agentTools.js`, this
  skill is the storage/governance layer underneath it. See Honest limits.

### 1. Connect a credential end to end (CLI, human path)

```bash
quox vault types                                   # browse the catalogue
quox vault create --type slack --label "Team Slack" \
  --credentials-file ./slack-creds.json --set-default
```

### 2. Pre-save test (verify before you commit)

```bash
quox vault test-new --type slack \
  --credentials-file ./slack-creds.json
```

### 3. Org default vs BYOK

```bash
quox vault set-default <credentialId>     # make it the type's org default
quox vault list --type openai             # see what's default today
```

### 4. Folders

```bash
quox vault folder create --name "Production APIs"
quox vault folder list
quox vault folder rename <folderId> --name "Prod APIs"
quox vault folder delete <folderId> --force   # its credentials move to no folder
```

### 5. Agent assignment (which credential an agent uses for a tool type)

```bash
quox vault assign --agent sentinel --credential <credentialId> \
  --tool-type slack_post --priority 10
quox vault assignments --agent sentinel
quox vault unassign <assignmentId>
```

### 6. Leases: request, approve, deny, revoke

```bash
quox vault lease request --credential <id> --agent sentinel \
  --justification "posting the daily digest"
quox vault lease list --status pending
quox vault lease approve <leaseId> --duration 30      # minutes
quox vault lease deny <leaseId>
quox vault lease revoke <leaseId>                       # kill an active one now
```

The org-wide switch (off | advisory | enforced). `show` says whether the mode is
set explicitly or implied by when the org was created. Weakening it needs a
person with a step-up PIN (an agent login is refused `human_required`):

```bash
quox vault lease-enforcement show            # mode + source (--json for the raw body)
quox vault lease-enforcement set enforced    # strengthen: no PIN
quox vault lease-enforcement set advisory    # weaken: asks for the step-up PIN
```

### 7. Rotation and the expiring sweep

```bash
quox vault expiring --days 14
```

### 8. Health check

```bash
quox vault stats                 # org health dashboard: healthy/failed/untested/stale
quox vault scan                  # lists actual issues, not just counts
quox vault test-all              # re-tests every stored credential sequentially
quox vault activity --limit 50   # the WARD-witnessed audit trail
QUOX_SERVICE_KEY=<INTERNAL_SERVICE_KEY> quox vault health   # service-key gated cross-org summary
```

## Agent tools (for Claude driving Quox via MCP, not the human CLI)

- `vault_list` — list an org's stored credentials (type, label, `is_default`), never values.
- `vault_test` — test-connect a stored credential by id, never echoes the value.
- `vault_types` — browse/search the type catalogue: id, name, category, whether it has a live test, the field names/labels (never a default value that could be mistaken for real).
- `vault_connect_guide` — given a type id, returns the field list, the dashboard path, and the matching `quox vault create` shape with placeholders. Composes public type metadata only, never sees or creates a credential.

## Honest limits

- **A stored credential is not an executable integration.** 413 typed
  entries exist in the catalogue; the number of tools that actually *use* a
  stored credential to talk to something is closer to half a dozen
  (`email_read`/`email_send`, `remote_ssh`, `tls_cert_info`, `db_query`,
  `browser_login`). Saving a `cloud` (AWS/GCP/Azure)-kind credential works;
  nothing opens a session with it yet.
- **111 of 413 types are format-validate only**, no `testEndpoint` — saving
  one checks the shape of what you typed, not whether it's real.
- **QuoxFlow's `${cred.KEY}` wiring lives on branch `vault-integ`**, not
  merged/deployed. Don't tell a user workflow nodes can pull vault secrets
  today without checking which quoxflow build they're actually running.
- **Lease enforcement is not `enforced` for every org.** An org with no
  explicit setting reads `enforced` if it was created after the instance
  cutoff and `advisory` if it existed before. Advisory mode logs a missing
  lease but still releases the secret: check `quox vault lease-enforcement
  show` before implying a lease gate is preventive.
- **The KEK is global, not per-org.** Tenant isolation on stored credentials
  is enforced at the application/route layer (org_id checks), not
  cryptographically. Accepted, documented, revisit only if a second real
  tenant or the standalone-vault product lands.
- **`powers-host` container credential injection bypasses the vault
  resolver/lease/audit chain entirely** (writes plaintext into container env
  vars). Known gap, tracked as VAULT-F5-ENVLEAK, not this skill's to fix.
- **The backend registry, the frontend field-widget UI, and any website copy
  describing integration types are generated from the same source and kept
  in sync by a build step.** Do not hand-edit a frontend or website copy of
  the type list independently, it will drift the next time the registry
  regenerates.

## Tips users see

- **Lend access without sharing secrets**: `quox vault list` (stable; shows when: vault)
- **Add a provider key safely**: `/connect openai` (stable; shows when: vault)
- **Connect an integration**: `quox vault create` (stable; shows when: vault)
- **Test every credential**: `quox vault test-all` (stable; shows when: vault)

