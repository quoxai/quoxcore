'use strict';
/**
 * Wazuh read tools for ARGUS: wazuh_agents, wazuh_manager_status, wazuh_alerts, wazuh_triage, wazuh_coverage, wazuh_vulnerabilities, wazuh_cve_priority,
 * wazuh_agent_get, wazuh_fim, wazuh_sca, wazuh_rootcheck, wazuh_agents_summary. Read-only. Same logic as the collector's GET /api/v1/wazuh/* routes (lib/wazuhReads.js), called
 * in-process. A Wazuh that is not configured or unreachable is success:false with a code, never an
 * empty list.
 */

/**
 * Run one shared Wazuh read (lib/wazuhReads.js) for an agent tool. Maps the route-shaped result to the
 * tool contract: a failure of any kind is success:false with a code and a plain message, an upstream
 * HTTP error from the manager is a failure too, and a count is never reported for a failed read.
 */
async function runWazuhRead(ctx, call, kind) {
  try {
    const orgId = ctx?.orgId;
    if (!orgId) return { success: false, error: 'No organization context' };
    const r = await call(require('./wazuhReads.js'), orgId);
    const b = r.body || {};
    if (r.aee) { try { ctx.emitEnvelope?.({ type: r.aee.type, intent: r.aee.intent, payload: r.aee.payload }); } catch { /* evidence only */ } }
    if (r.status >= 400 || !b.success) {
      const code = b.code || (typeof b.error === 'string' && /^wazuh_/.test(b.error) ? b.error : (b.error ? 'wazuh_unreachable' : 'wazuh_upstream_error'));
      return { success: false, error: code, message: b.message || (typeof b.error === 'string' ? b.error : 'Wazuh read failed') };
    }
    if (kind === 'triage' || kind === 'coverage' || kind === 'priority') { const { success: _ok, ...rest } = b; return { success: true, ...rest }; }
    if (kind === 'alerts' || kind === 'vulnerabilities') return { success: true, [kind]: b.data, total: b.total };
    const up = b.data || {};
    if (b.status >= 400 || up.error) {
      // Wazuh answers a partial failure with HTTP 200 + error:1; the reason is in failed_items (1701 = no such agent).
      const failed = (up.data && Array.isArray(up.data.failed_items)) ? up.data.failed_items : [];
      const gone = failed.filter((f) => f && f.error && f.error.code === 1701);
      if (gone.length && gone.length === failed.length) {
        const ids = gone.flatMap((f) => (Array.isArray(f.id) ? f.id : [f.id])).filter(Boolean).join(', ');
        return { success: false, error: 'wazuh_agent_not_found', message: `Wazuh has no agent ${ids || 'with that id'} (it may have been removed). List them with wazuh_agents.` };
      }
      const why = (failed[0] && failed[0].error && failed[0].error.message) || up.title || up.detail || up.message || 'error';
      return { success: false, error: 'wazuh_upstream_error', message: `Wazuh answered ${b.status}: ${String(why).slice(0, 200)}` };
    }
    if (typeof kind === 'function') return kind(up);
    const items = up.data?.affected_items || [];
    if (kind === 'agents') return { success: true, agents: items.map((a) => ({ id: a.id, name: a.name, ip: a.ip, status: a.status, version: a.version, os: a.os?.name, last_keep_alive: a.lastKeepAlive })), total: up.data?.total_affected_items ?? items.length };
    return { success: true, daemons: items[0] || {}, total: items.length };
  } catch (err) {
    return { success: false, error: 'wazuh_unreachable', message: err.message };
  }
}


// ---- WAZ P4 shapers: whitelist the fields a model needs. Never pass an upstream object through whole. ----
const str = (v, n = 300) => (v == null ? undefined : String(v).slice(0, n));
const items = (up) => up.data?.affected_items || [];
const total = (up) => up.data?.total_affected_items ?? items(up).length;

function shapeAgent(a) {
  return {
    id: a.id, name: a.name, ip: a.ip, register_ip: a.registerIP, status: a.status, status_code: a.status_code,
    version: a.version,
    os: a.os ? { name: a.os.name, version: a.os.version, platform: a.os.platform, arch: a.os.arch, uname: str(a.os.uname, 200) } : undefined,
    groups: a.group, node_name: a.node_name, manager: a.manager,
    date_add: a.dateAdd, last_keep_alive: a.lastKeepAlive, group_config_status: a.group_config_status,
  };
}
const shapeFim = (e) => ({ file: str(e.file, 500), type: e.type, date: e.date, mtime: e.mtime, size: e.size, perm: e.perm, uname: e.uname, gname: e.gname, sha256: e.sha256, md5: e.md5 });
const shapePolicy = (p) => ({ policy_id: p.policy_id, name: p.name, description: str(p.description, 200), pass: p.pass, fail: p.fail, invalid: p.invalid, total_checks: p.total_checks, score: p.score, start_scan: p.start_scan, end_scan: p.end_scan });
const shapeCheck = (c) => ({ id: c.id, title: str(c.title, 200), description: str(c.description, 300), remediation: str(c.remediation, 400), rationale: str(c.rationale, 200), result: c.result, compliance: Array.isArray(c.compliance) ? c.compliance.slice(0, 5).map((x) => `${x.key}:${x.value}`) : undefined });
const shapeRootcheck = (r) => ({ status: r.status, event: str(r.event, 300), log: str(r.log, 300), date_first: r.date_first, date_last: r.date_last });

/** SCA: the agent's policies, and (when a policy_id is given) that policy's failed checks. */
async function scaRead(ctx, input) {
  const orgId = ctx?.orgId;
  if (!orgId) return { success: false, error: 'No organization context' };
  const policies = await runWazuhRead(ctx, (reads, o) => reads.listSca(o, { agent_id: input?.agent_id }), (up) => ({ success: true, policies: items(up).map(shapePolicy), total: total(up) }));
  if (!policies.success || !input?.policy_id) {
    if (policies.success) policies.hint = 'Pass policy_id to list that policy\'s failed checks.';
    return policies;
  }
  const checks = await runWazuhRead(ctx, (reads, o) => reads.listScaFailedChecks(o, { agent_id: input.agent_id, policy_id: input.policy_id, limit: input.limit }), (up) => ({ success: true, failed_checks: items(up).map(shapeCheck), failed_total: total(up) }));
  if (!checks.success) return checks;
  const p = policies.policies.find((x) => x.policy_id === input.policy_id);
  return { success: true, policies: policies.policies, policy: p || undefined, failed_checks: checks.failed_checks, failed_total: checks.failed_total };
}

/** Summary: connection counts plus the OS/version/group overview, two manager calls. */
async function summaryRead(ctx) {
  const status = await runWazuhRead(ctx, (reads, o) => reads.agentsSummaryStatus(o), (up) => ({ success: true, connection: up.data?.connection, configuration: up.data?.configuration }));
  if (!status.success) return status;
  const ov = await runWazuhRead(ctx, (reads, o) => reads.agentsOverview(o), (up) => {
    const d = up.data || {};
    return { success: true, nodes: d.nodes, groups: d.groups, agent_os: d.agent_os, agent_version: d.agent_version, last_registered_agent: d.last_registered_agent ? shapeAgent(d.last_registered_agent) : undefined };
  });
  const { success: _s, ...rest } = ov;
  // The overview is context, the connection counts are the answer: a failed overview does not fail the summary.
  return ov.success ? { ...status, ...rest } : { ...status, overview_error: ov.error };
}

const AGENT_IDS_PROP = { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Alternative to agent_id: a list of up to 50 Wazuh agent ids, read in one call. Returns per_agent rows, one per id (a failed agent has success:false in its own row).' };
const BATCH_MAX = 50;
const BATCH_CONCURRENCY = 5;

/**
 * Batch wrapper for the per-agent reads. Exactly one of agent_id / agent_ids. With agent_ids the single-agent read
 * runs per id (bounded concurrency) and each result is a row; a failed agent is its own success:false row, never dropped.
 * With agent_id the single read is returned untouched.
 */
async function withAgentBatch(input, ctx, single) {
  const hasOne = input?.agent_id != null && input.agent_id !== '';
  const hasMany = input?.agent_ids != null;
  if (hasOne && hasMany) return { success: false, error: 'bad_input', message: 'Give agent_id or agent_ids, not both' };
  if (!hasOne && !hasMany) return { success: false, error: 'bad_input', message: 'agent_id or agent_ids is required' };
  if (!hasMany) return single(input, ctx);
  const ids = input.agent_ids;
  if (!Array.isArray(ids) || ids.length === 0) return { success: false, error: 'bad_input', message: 'agent_ids must be a non-empty array of agent ids' };
  if (ids.length > BATCH_MAX) return { success: false, error: 'bad_input', message: `agent_ids accepts at most ${BATCH_MAX} ids, got ${ids.length}` };
  const { AGENT_ID_RE } = require('./wazuhReads.js');
  const bad = ids.find((i) => typeof i !== 'string' || !AGENT_ID_RE.test(i));
  if (bad !== undefined) return { success: false, error: 'bad_input', message: 'every agent_ids entry must be 1-8 letters or digits' };
  const { agent_ids: _drop, ...rest } = input;
  const rows = new Array(ids.length);
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const i = next++;
      let r;
      try { r = await single({ ...rest, agent_id: ids[i] }, ctx); } catch (err) { r = { success: false, error: 'wazuh_unreachable', message: err.message }; }
      rows[i] = { agent_id: ids[i], ...r };
    }
  };
  await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, ids.length) }, worker));
  return { success: true, per_agent: rows };
}

const AGENT_ID_PROP = { type: 'string', description: 'Wazuh agent id (1-8 letters or digits, e.g. "001"). Find it with wazuh_agents.' };

const WAZUH_TOOLS = {
  wazuh_agents: {
    name: 'wazuh_agents',
    description: "List the machines enrolled in Wazuh security monitoring and whether each is connected, disconnected or never connected. This is not for deploying or removing a Wazuh agent (that is a separate approved action).",
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'disconnected', 'never_connected', 'pending'], description: 'Optional: only agents in this connection state' },
        limit: { type: 'number', description: 'Max agents (default 500)' }
      },
      required: []
    },
    execute: async (input, ctx) => runWazuhRead(ctx, (reads, orgId) => {
      const query = {};
      if (input?.status) query.status = String(input.status);
      if (input?.limit) query.limit = String(Math.min(Math.max(parseInt(input.limit, 10) || 500, 1), 1000));
      return reads.listAgents(orgId, query);
    }, 'agents')
  },

  wazuh_manager_status: {
    name: 'wazuh_manager_status',
    description: "Report whether the Wazuh manager is healthy: the running state of each manager daemon (analysisd, remoted, apid and the rest).",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => runWazuhRead(ctx, (reads, orgId) => reads.managerStatus(orgId), 'manager_status')
  },

  wazuh_alerts: {
    name: 'wazuh_alerts',
    description: "Recent Wazuh security alerts, newest first, optionally only those at or above a rule level (level 12 and up is high severity).",
    input_schema: {
      type: 'object',
      properties: {
        min_level: { type: 'number', description: 'Only alerts with rule level at or above this (1-15; 12 is high severity)' },
        q: { type: 'string', description: 'Optional text to match in rule description, agent name or rule groups' },
        limit: { type: 'number', description: 'Max alerts (default 50, capped at 500)' }
      },
      required: []
    },
    execute: async (input, ctx) => runWazuhRead(ctx, (reads, orgId) => reads.listAlerts(orgId, {
      limit: input?.limit, q: input?.q, min_level: input?.min_level
    }), 'alerts')
  },

  wazuh_vulnerabilities: {
    name: 'wazuh_vulnerabilities',
    description: "Vulnerabilities Wazuh knows about on the monitored hosts, highest score first, optionally filtered by severity (Critical, High, Medium, Low) or by host.",
    input_schema: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: ['Critical', 'High', 'Medium', 'Low'], description: 'Optional severity filter' },
        agent_name: { type: 'string', description: 'Optional: only this Wazuh agent (host) name' },
        limit: { type: 'number', description: 'Max results (default 100, capped at 1000)' }
      },
      required: []
    },
    execute: async (input, ctx) => runWazuhRead(ctx, (reads, orgId) => reads.listVulnerabilities(orgId, {
      severity: input?.severity, agent_name: input?.agent_name, limit: input?.limit
    }), 'vulnerabilities')
  }
  ,
  wazuh_triage: {
    name: 'wazuh_triage',
    description: "Triage Wazuh security alerts: the alerts of a time window grouped by rule, highest rule level first, each group with its count, the top affected hosts, first and last seen, and MITRE ATT&CK ids. Use it for 'what is going on in Wazuh' or 'what should I look at first' before pulling raw alerts with wazuh_alerts. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Window as a number plus m, h or d (e.g. 30m, 24h, 7d). Default 24h' },
        level: { type: 'number', description: 'Only rules at or above this level (0-15). Default 7; 12 and up is high severity' },
        limit: { type: 'number', description: 'Max rule groups (default 20, capped at 100)' }
      },
      required: []
    },
    execute: async (input, ctx) => runWazuhRead(ctx, (reads, orgId) => reads.triageAlerts(orgId, {
      since: input?.since, level: input?.level, limit: input?.limit
    }), 'triage')
  },

  wazuh_coverage: {
    name: 'wazuh_coverage',
    description: "Wazuh coverage gaps: which fleet hosts have no Wazuh agent, which Wazuh agents are disconnected, which agents have no vulnerability inventory, and which agents are not in the fleet. The answer to 'are all our hosts monitored by Wazuh'. Read-only.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => runWazuhRead(ctx, (reads, orgId) => reads.wazuhCoverage(orgId), 'coverage')
  },

  wazuh_cve_priority: {
    name: 'wazuh_cve_priority',
    description: "Rank the Wazuh vulnerabilities (CVEs) by real exploit risk, not CVSS alone: CISA Known Exploited Vulnerabilities first (known ransomware use first), then EPSS exploitation probability, then CVSS, then hosts affected. Each item says why it ranks where it does and carries its rank: keep that order and quote the rank, never re-sort. Use it for 'which vulnerabilities should I patch first'. If a feed is down the status says so and the rest is still ranked. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Only this agent id (e.g. 001)' },
        agent_name: { type: 'string', description: 'Only this agent, by exact current name' },
        limit: { type: 'number', description: 'Max CVEs (default 20, max 200)' },
        kev_only: { type: 'boolean', description: 'Only CVEs in the CISA KEV catalogue' }
      },
      required: []
    },
    execute: async (input, ctx) => runWazuhRead(ctx, (reads, orgId) => reads.vulnerabilityPriority(orgId, {
      agent_id: input?.agent_id, agent_name: input?.agent_name, limit: input?.limit, kev_only: input?.kev_only
    }), 'priority')
  },

  wazuh_posture_report: {
    name: 'wazuh_posture_report',
    description: "Produce a signed, offline-verifiable Wazuh security posture report: manager health, coverage against the fleet, the CVEs to patch first (CISA KEV, EPSS) and alert triage for the last 24 hours, signed with the WARD key and stored. Use it when someone asks for a security posture or compliance report, or evidence of the current Wazuh state. Each section says whether its source answered; nothing unavailable is shown as zero. Returns the report id and the command to verify it. Changes no host.",
    input_schema: { type: 'object', properties: { agent: { type: 'string', description: 'Optional: one agent id or exact name; omit for the whole fleet' } }, required: [] },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      if (!orgId) return { success: false, error: 'No organization context' };
      const generate = ctx?._postureDeps?.generate || require('./wazuhPostureReports.js').generateReport;
      const who = ctx?.userId ? `human.${ctx.userId}` : (ctx?.agentId ? `agent.${ctx.agentId}` : undefined);
      let out;
      try {
        out = await generate(orgId, input?.agent ? { agent: String(input.agent) } : {}, { userId: ctx?.userId, requestedBy: who, actorAddress: who, agentId: ctx?.agentId });
      } catch (err) {
        return { success: false, error: 'wazuh_report_failed', message: String(err && err.message || err).slice(0, 200) };
      }
      if (!out || !out.success) return { success: false, error: (out && out.error_code) || 'wazuh_report_failed', message: (out && out.error) || 'report generation failed' };
      const rep = out.report || {};
      const sections = {};
      for (const [k, s] of Object.entries(rep.sections || {})) {
        const v = { status: s && s.status };
        if (s && s.status !== 'ok') v.error = s.error;
        else if (k === 'vulnerabilities') { v.summary = s.summary; v.top = (s.items || []).slice(0, 5).map((i) => ({ cve: i.cve, kev: !!i.kev, epss: i.epss, cvss: i.cvss, hosts: i.agents_affected })); }
        else if (k === 'manager') v.agent_counts = s.agent_counts;
        else if (k === 'alert_triage') { v.total_alerts = s.total_alerts; v.top = (s.groups || []).slice(0, 5).map((g) => ({ rule_id: g.rule_id, level: g.level, count: g.count, description: g.description })); }
        else if (s && s.summary) v.summary = s.summary;
        sections[k] = v;
      }
      return { success: true, report_id: out.report_id, report_sha256: out.report_sha256, trust_anchored: !!out.trust_anchored, scope: rep.scope, generated_at: rep.generated_at, sections, not_included: rep.not_included || [], cannot_establish: rep.cannot_establish || [], verify: `quox wazuh report verify ${out.report_id}`,
        // WAZ-9: the auditor's check that does not trust Quox: export the signed bundle, then verify it offline against
        // the WARD public key they pinned out of band (from the org admin, not from the file). Never the signature itself.
        verify_offline: [`quox wazuh report show ${out.report_id} --out posture.json`, 'quox wazuh report verify posture.json --public-key ward-pub.pem'],
        ward_public_key: (out.signature && out.signature.public_key) || null, ward_key_id: (out.signature && out.signature.key_id) || null,
        // quox#1644: say how it is signed, so nobody has to guess for an auditor.
        signature_algorithm: (out.signature && out.signature.sig_type) || null,
        canonicalization: 'report_sha256 is the SHA-256 (hex) of the report serialised as canonical JSON: object keys sorted (JavaScript default sort, UTF-16 code units) at every level, keys whose value is undefined dropped, arrays kept in order, no whitespace, every scalar written exactly as JSON.stringify writes it (VOLT SPEC 3.2). UTF-8 bytes are hashed.',
        signature_location: 'In the exported bundle: signature.signature (base64) is the signature over signature.message, a canonical JSON statement that binds the report id, org, scope, time and report_sha256 (the SHA-256 of the canonical report).',
        trust_anchored_meaning: out.trust_anchored
          ? 'Signed with this install\'s persistent WARD key; `quox wazuh report verify --public-key` checks it against the key you pinned, so a changed report or a different key fails.'
          : 'Not trust anchored: signed with an ephemeral key (no persistent WARD key on this install), so it proves the file was not changed but not who signed it.',
        offline_note: 'Fully offline: hand the auditor posture.json; they save the WARD public key (obtained from you separately, not from the file) as ward-pub.pem and pin it. A changed report or a different key fails.' };
    }
  },

  wazuh_agent_get: {
    name: 'wazuh_agent_get',
    description: "Full detail of ONE Wazuh agent (a monitored host): operating system, agent version, groups, connection status, when it enrolled and when it last checked in (last keepalive). Give agent_id, or the exact name if you do not have the id. Read-only.",
    input_schema: { type: 'object', properties: { agent_id: AGENT_ID_PROP, name: { type: 'string', description: 'Exact Wazuh agent (host) name, used when agent_id is not known' } }, required: [] },
    execute: async (input, ctx) => runWazuhRead(ctx, (reads, o) => reads.getAgent(o, { agent_id: input?.agent_id, name: input?.name }), (up) => {
      const a = items(up)[0];
      return a ? { success: true, agent: shapeAgent(a) } : { success: false, error: 'wazuh_agent_not_found', message: 'Wazuh has no agent matching that id or name' };
    })
  },

  wazuh_fim: {
    name: 'wazuh_fim',
    description: "File integrity monitoring (syscheck) entries for ONE Wazuh agent (agent_id) or a list of agents in one call (agent_ids): which watched files Wazuh has recorded, with type, size, permissions, owner and checksums. Use it to see what changed on a host. Read-only.",
    input_schema: { type: 'object', properties: { agent_id: AGENT_ID_PROP, agent_ids: AGENT_IDS_PROP, search: { type: 'string', description: 'Optional text to match in the entries' }, file: { type: 'string', description: 'Optional exact file path' }, limit: { type: 'number', description: 'Max entries (default 50, capped at 500)' } }, required: [] },
    execute: async (input, ctx) => withAgentBatch(input, ctx, (inp, c) => runWazuhRead(c, (reads, o) => reads.listSyscheck(o, { agent_id: inp?.agent_id, search: inp?.search, file: inp?.file, limit: inp?.limit }), (up) => ({ success: true, events: items(up).map(shapeFim), total: total(up) })))
  },

  wazuh_sca: {
    name: 'wazuh_sca',
    description: "Security configuration assessment (compliance) for ONE Wazuh agent (agent_id) or a list of agents in one call (agent_ids): each policy with pass, fail and score. Pass policy_id as well to list that policy's FAILED checks with the remediation advice. Read-only.",
    input_schema: { type: 'object', properties: { agent_id: AGENT_ID_PROP, agent_ids: AGENT_IDS_PROP, policy_id: { type: 'string', description: 'Optional policy id from the first call (e.g. cis_ubuntu22-04): returns its failed checks' }, limit: { type: 'number', description: 'Max failed checks (default 100, capped at 500)' } }, required: [] },
    execute: async (input, ctx) => withAgentBatch(input || {}, ctx, (inp, c) => scaRead(c, inp))
  },

  wazuh_rootcheck: {
    name: 'wazuh_rootcheck',
    description: "Rootcheck findings for ONE Wazuh agent (agent_id) or a list of agents in one call (agent_ids): possible rootkits, trojaned binaries and policy-audit hits the agent reported, with first and last seen. Read-only.",
    input_schema: { type: 'object', properties: { agent_id: AGENT_ID_PROP, agent_ids: AGENT_IDS_PROP, limit: { type: 'number', description: 'Max findings (default 50, capped at 500)' } }, required: [] },
    execute: async (input, ctx) => withAgentBatch(input, ctx, (inp, c) => runWazuhRead(c, (reads, o) => reads.listRootcheck(o, { agent_id: inp?.agent_id, limit: inp?.limit }), (up) => ({ success: true, findings: items(up).map(shapeRootcheck), total: total(up) })))
  },

  wazuh_agents_summary: {
    name: 'wazuh_agents_summary',
    description: "Fleet-level Wazuh agent counts: how many are active, disconnected, never connected or pending, plus the spread by operating system, agent version and group. The quick answer to 'how is our Wazuh coverage'. Read-only.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => summaryRead(ctx)
  }
};

module.exports = { WAZUH_TOOLS, runWazuhRead };
