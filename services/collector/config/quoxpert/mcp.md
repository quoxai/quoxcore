## What this is

```
Claude ── STDIO ──▶ QuoxMCP ── HTTP (x-service-key) ──▶ QuoxCORE collector :9848
                                                            │
                                                            ▼
                                          SSH bastion / Docker / Proxmox / memory /
                                          plugins, RBAC-gated per QUOX_AGENT_ID,
                                          logged to AEE audit trail
```

## When (not) to use this sub-skill

- Scripted, bulk, or CI-driven operation of a Quox instance from a shell →
  `quoxpert-cli`.
- Understanding the envelope/chain shapes QuoxMCP's audit tools surface
  (`query_envelopes`, `list_evidence`) → `quoxpert-protocols` (this skill shows
  *how to call* those tools; the protocols skill explains *what the data means*).
- Building a new tool/plugin backend that QuoxMCP would later serve →
  `quoxpert-plugin-sdk`.
- General product concepts (agents, workflows, crystals) → `quoxpert-core`.

### Claude Desktop: `.mcpb` bundle (recommended)

| Field | Required | What to enter |
|---|---|---|
| Collector URL | yes | Base URL of the QuoxCORE collector, e.g. `http://your-quox-host:9848` |
| Service Key | yes (sensitive) | `INTERNAL_SERVICE_KEY` from the QuoxCORE `.env` or dashboard settings |
| Organisation ID | yes | The user's org ID, find it in the dashboard profile |
| User ID | yes | The user's user ID, find it in the dashboard profile |
| Agent ID | no (default `quox`) | RBAC identity; `quox` = full tool set, specialist IDs (`sentinel`, `cipher`, `nova`…) get subsets |

### Claude Code / Agent SDK: manual `--mcp-config`

```json
{
  "mcpServers": {
    "quox-tools": {
      "command": "node",
      "args": ["/path/to/quoxmcp/server.js"],
      "env": {
        "QUOX_AGENT_ID": "quox",
        "QUOX_SESSION_ID": "",
        "QUOX_SERVICE_KEY": "your-service-key",
        "QUOX_COLLECTOR_URL": "http://127.0.0.1:9848",
        "QUOX_ORG_ID": "your-org-id",
        "QUOX_USER_ID": "your-user-id"
      }
    }
  }
}
```

```bash
QUOX_AGENT_ID=quox QUOX_COLLECTOR_URL=http://127.0.0.1:9848 timeout 5 node server.js
```
```
[QuoxMCP] Starting, agent=quox, collector=http://127.0.0.1:9848
[QuoxMCP] Fetched 130 tools for agent quox
[QuoxMCP] Registered 130 tools, 5 resources, 4 prompts for agent quox
[QuoxMCP] Connected, serving 130 tools, 5 resources, 4 prompts via STDIO
```

## Tool surface

| Surface | Baseline count | Notes |
|---|---|---|
| Tools | **130+** | Full orchestrator (`agent_id=quox`) set. Grows as plugins register tools; treat as a floor, not a ceiling. |
| Resources | **5** | System Identity, Fleet Topology, Agent Capabilities, Service Status, Configuration. |
| Prompts | **4** | `fleet-health`, `security-sweep`, `deploy-check`, `defcon-assess` |

### 2. List available tools
```bash
curl -s -H "x-service-key: $INTERNAL_SERVICE_KEY" \
  "http://<collector-host>:9848/api/v1/tools/list?agent_id=quox" | jq '.tools | length'
```

### 3. Execute a representative tool
```
POST /api/v1/tools/execute
{"tool_name":"fleet_status","input":{},"agent_id":"quox","session_id":"..."}
```

### 7. Troubleshoot "tools: none" / empty tool list
1. **Collector unreachable**: `QUOX_COLLECTOR_URL` wrong or collector down.
   `%APPDATA%\Claude\Logs\` (Windows) for a connection error at startup.
2. **Service key rejected**: wrong or missing `QUOX_SERVICE_KEY`/`INTERNAL_SERVICE_KEY`.
   The collector returns 401 before QuoxMCP ever sees a tool list.
3. **`agent_id` has zero tool assignments**: a custom/specialist `agent_id`
   with no RBAC grants returns an empty array validly, not an error. Compare
   against `agent_id=quox` to confirm the collector itself is healthy.

### 11. Remote/fleet host install
```bash
cd /path/to/quoxmcp/deploy && ./bundle.sh          # build the tarball
cd /path/to/quoxagent/deploy
./deploy-to-host.sh <host>                          # or: all
./deploy-to-host.sh all --check-mcp                 # verify
```

### 12. Deploy a live MCP endpoint as a governed POWERS agent (`quox powers`)

```bash
quox login
quox powers detect --url https://example.com/mcp
quox powers deploy --url https://example.com/mcp --agent-id my_mcp_agent \
  --name "My MCP Agent" --auth-kind bearer --auth-value "$MCP_TOKEN"
```

```bash
quox powers deploy-repo --repo-url https://github.com/org/repo --agent-id my_repo_agent
quox powers status <toolDefId>          # poll while the build runs
quox powers finalize <toolDefId>        # register the tools once the build succeeds
```

## Gotchas

- **Never collect secrets in chat.** Service key, org ID, user ID go in the
  `.mcpb` install dialog or a config file, never a conversation turn.
- **`tools/execute` needs org/user scoping even with a valid service key.**
  Live-verified: a raw `POST /api/v1/tools/execute` with a correct service key
  but no `org_id`/`user_id` returns
  `{"success":false,"error":"org_id and user_id are required for service-key authenticated MCP calls"}`.
  This is why the `.mcpb` manifest requires those two fields even though
  quoxmcp's README's quickstart table only mentions two.
- **Trust `manifest.json` over README prose for the baseline count.**
  quoxmcp's `manifest.json` (the `.mcpb` bundle definition) is the canonical
  "130+ tools, 5 resources, 4 prompts" figure; an older architecture-diagram
  caption in quoxmcp's own README says "83+", that's the stale one. Either
  way, always trust a live `tools/list`/`resources/list` over any doc; the
  collector's catalog grows as plugins/tools are added.
- **A 403 is RBAC working, not a bug.** Explain the agent-identity boundary
  instead of suggesting the user switch to a more privileged `agent_id` as a
  workaround.
- **Resources cache for 30s.** A resource read right after an infra change may
  show stale data for up to 30 seconds; mention this if a user reports a
  resource "not updating."
- **HITL approval returns `pending_approval`, not an error.** Poll for
  resolution rather than retrying the same tool call.
- **The `.mcpb` bundle is unsigned.** macOS shows "unverified developer" on
  first install; right-click → Open to bypass. This is expected, not a red flag.

