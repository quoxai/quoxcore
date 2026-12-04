## The `quox engagement` CLI

```
quox engagement create <name> --environment-tier <dev|staging|production> [--risk-ceiling <tier>] [--time-window-start <iso>] [--time-window-end <iso>] [--responsible-project <name>]
quox engagement list
quox engagement show <id>
quox engagement add-target <id> <domain|cidr|repo|cloud_account> <value> [--verification-method <dns_txt|well_known_file|quoxagent_install>]
quox engagement verify-target <id> <targetId>
quox engagement check-policy <id> <targetValue> <capabilityRisk>
quox engagement tools
quox engagement scan <id> <target> <discover_hosts|probe_http|vuln_scan>
quox engagement scan-async <id> <target> <tool>
quox engagement job <jobId>
quox engagement jobs <id>
quox engagement report-finding <id> <targetValue> <title> <description> [--severity <info|low|medium|high|critical>]
quox engagement findings <id>
quox engagement verify-finding <findingId> <confirmed|refuted> --reason <text>
quox engagement resolve-finding <findingId>                              # mark a (confirmed) finding remediated; refuses a refuted one
quox engagement discover-ports <id> <hostTarget> [--add]                 # httpx over a curated port set; --add registers each live endpoint as a verified url target
quox engagement report <id>                                             # download the engagement report (targets, tools, findings) as PDF
quox engagement issue <findingId>                                       # raise a finding as a GitHub issue (honest no-op if GitHub unconfigured; skips re-filing)
quox engagement sync-issues <id>                                        # reconcile filed findings vs GitHub issue state (closed issue auto-resolves its finding)
quox engagement propose <findingId>                                     # propose a finding as a QuoxPlan note (default stream QUOX-SECURITY, #438)
quox engagement schedule                                                # recurring scan schedules (re-run a tool on a fixed cadence)
```

```
quox engagement create "Q1 dev pentest" --environment-tier dev --risk-ceiling safe_active
# -> ENG_01J... created

quox engagement add-target ENG_01J... domain example.test --verification-method dns_txt

# (publish the TXT record on the real DNS provider for that domain, then:)
quox engagement verify-target ENG_01J... TGT_01J...
# -> verified, or "challenge did not match yet" if the record isn't live yet

quox engagement check-policy ENG_01J... example.test discovery
# -> Allowed (requiresApproval: false)

quox engagement scan ENG_01J... example.test discover_hosts
#    if it's set but the tool's binary isn't installed there: "Failed (allowed: true): subfinder: command not found"
```

```
quox engagement create "Internal recon" --environment-tier dev --risk-ceiling discovery
quox engagement add-target ENG_01J... cidr 192.0.2.31 --verification-method quoxagent_install
# -> no token to publish anywhere, this method has no manual step

quox engagement verify-target ENG_01J... TGT_01J...
#    verification_ref reads "fleet:<hostId>" on success

quox engagement scan ENG_01J... 192.0.2.31 inspect_tls
#    a "Connection refused" IS a valid, honest result (port closed), not a failure

quox engagement report-finding ENG_01J... example.test "Verbose server header" "Server header discloses exact version" --severity low
# -> Finding "FND_01J..." reported (status: candidate)

quox engagement verify-finding FND_01J... confirmed --reason "Reproduced independently with curl -sI"
# -> Finding "FND_01J..." confirmed
```

```
quox engagement scan-async ENG_01J... example.test vuln_scan
#    Returns immediately, does NOT wait for nuclei to finish.

quox engagement job JOB_01J...
#    probe_http finish in seconds through the same async path.
```

- `allowed: false` in `check-policy` or `scan` output means the POLICY gate
  refused, before any host was ever contacted. The `reason`/`error` field says
  exactly which check failed (not in scope, not verified, over risk ceiling,
  outside time window).
- `allowed: true` but `success: false` with an error mentioning "scan host not
  configured" means the policy PASSED and `SECURITY_SCAN_HOST` is unset in
  this deployment (still the default on a fresh install).
- `allowed: true` but `success: false` with `command not found` means the
  policy PASSED, a scan host IS configured, but that tool's binary isn't
  installed there (true today for subfinder/httpx/nuclei on the scan host).
  Both are infrastructure gaps, not authorization problems, do not tell the
  user to re-check their engagement scope for either.

- **quox.ai can only answer ONE well-known token at a time.** `/.well-known/quox-verification` is a
  static file in the website build, already holding another engagement's token. Adding the same domain
  again with `dns_txt` returns 400. The reversible workaround used (no website deploy): run a throwaway
  container on the website VM on the `quoxwebsite_proxy` network with `VIRTUAL_HOST=quox.ai` and
  `VIRTUAL_PATH=/.well-known/quox-verification` that answers only the new token. Then `verify-target`,
  `docker stop` it, and `curl` the path to confirm the original token is back. Gripe filed (#57).
- **`quox engagement report <id>` without `--output` writes a file literally named `table`.** Always pass
  `--output quox-security-<id>.pdf`. Gripe #723.
- **A production-tier engagement refuses `vuln_scan`/`port_scan`/`fuzz_content` (discovery cap).** For a
  live public service, run the discovery set, put adversarial HTTP tests (auth bypass, traversal, lockout,
  caching, CSRF, direct-origin bypass) in your own scripts, and file each result through
  `report-finding` + `verify-finding --reason <evidence>` + `resolve-finding`. Never relabel the tier to
  unlock active tools.

## The 4 agents

| Agent | Role | Real tools today |
|---|---|---|
| `security_lead` (DRAGO) | Manager, owns the engagement, endorses specialist work | full engagement CRUD + `security_check_policy` |
| `recon_specialist` (RECON-Q) | Host/service/domain discovery | `sectest_discover_hosts` (subfinder), `sectest_probe_http` (httpx), `sectest_resolve_dns` (dig) |
| `web_specialist` (PROBE-Q) | Web application testing | `sectest_probe_http` (httpx), `sectest_vuln_scan` (nuclei), `sectest_inspect_tls` (openssl s_client) |
| `findings_verifier` (ATTEST-Q) | Adversarial review, the only agent that can confirm/refute | `security_list_findings`, `security_verify_finding` |

## What is NOT live yet (do not promise these)

- No agent has actually reported or verified a finding in a live
  conversation yet: `security_findings` is real and tested, but only
  exercised by direct tool-call tests so far, not a real chat turn.
- No CVSS-style scoring: `severity` is one of a fixed plain-text set
  (info/low/medium/high/critical), not a scoring engine.
- Capability registry / multi-provider routing: each tool is a fixed 1:1
  mapping to one provider (discover_hosts is always subfinder), no
  selection/ranking between alternative providers.
- Cloud/Identity packs, dynamic team assembly, cross-org MSSP delegation,
  production authorization ladder, red-team/exploit pack: not started
  (Phases 2-4 of the roadmap).
- Scoped/conditional HITL approvals: an approval, if one is ever triggered,
  is binary for the whole action, "approved for these 3 hosts only" cannot be
  expressed.

## Tips users see

- **Security checks as engagements**: `quox engagement list` (beta; shows: always)
- **The agent kill switch**: `quox safety status` (stable; shows: always)

