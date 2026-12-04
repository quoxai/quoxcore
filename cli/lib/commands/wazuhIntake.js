/**
 * quox wazuh hooks ... / quox wazuh incidents ... : Wazuh alerts become witnessed Quox incidents (WAZ P6).
 * The sibling of `quox kuma hooks` / `quox kuma incidents` (kuma.js).
 *
 * quox wazuh hooks list                          this org's alert hooks (never shows a secret)
 * quox wazuh hooks create [--label <text>]       new hook; prints the URL path, the secret ONCE and the ossec.conf block
 * quox wazuh hooks rotate <hookId>               new secret for a hook, shown ONCE; the old one stops working
 * quox wazuh hooks delete <hookId>               Wazuh posts to it are refused from then on
 * quox wazuh hooks install --collector-url <url> [--level 7] [--label <l>]
 *                                                one governed step (held for approval): hook + custom-quox + ossec.conf + restart;
 *                                                the secret goes to the manager on Bastion stdin and is never shown
 * quox wazuh incidents [--open] [--since <24h|ISO>] [--limit <n>]
 * quox wazuh incidents show <id>                context (Kuma maintenance, open Kuma incidents, deploys), diagnosis, escalation
 * quox wazuh incidents close <id> --reason <text>
 * quox wazuh incidents diagnose <id>            read-only host reads; off-list reads are held for approval (WAZ P7)
 * quox wazuh incidents escalate <id> [--engagement <id|name>]   file it as a QuoxSecurity finding (WAZ P7)
 *
 * Hook management needs an org admin or owner (a signed-in person). Incidents: any org member.
 * Backend: /api/v1/wazuh/hooks, /api/v1/wazuh/incidents (services/collector/lib/wazuhAlerts.js).
 * Install on the Wazuh manager: docs/wazuh/custom-quox-integration.md.
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { relDuration } from './kuma.js';

const RUNBOOK = 'docs/wazuh/custom-quox-integration.md';

// WAZ P12: the optional model triage opinion, labelled every time ("model opinion, from log text").
function modelOpinionCell(m) {
  const label = m.label || 'model opinion, from log text';
  if (m.status === 'ok') {
    const conf = typeof m.confidence === 'number' ? `, confidence ${m.confidence}` : '';
    const via = [m.provider, m.model].filter(Boolean).join('/');
    return `${m.verdict}${conf} (${label}${via ? `, ${via}` : ''}; ARGUS's rule verdict stands)`;
  }
  if (m.status === 'cap_skipped') return `not asked: daily model cost ceiling reached (${label})`;
  if (m.status === 'no_org_provider') return `model opinion: not run, this organisation has no model provider of its own (${label})`;
  if (m.status === 'model_triage_failed') return `failed: ${m.reason || 'unknown'}, not retried (${label})`;
  return `${m.status || 'unknown'} (${label})`;
}

// WAZ-11: ARGUS's routing proposal from the verdict: what it proposes and the command a person runs to accept it.
function proposalCell(p) {
  if (!p || typeof p !== 'object' || !p.proposed_action) return 'none';
  return `${p.proposed_action}${p.verdict ? ` (ARGUS verdict ${p.verdict})` : ''}${p.command ? `: ${p.command}` : ''}`;
}

// WAZ P7: compact context flags. A source that could not answer shows as SRC?, never as "nothing".
// WAZ-11: a source the org never set up (context.not_configured, e.g. no Uptime Kuma) is left out, not SRC? on every row.
const UNKNOWN_FLAG = { maintenance: 'MAINT?', kuma: 'KUMA?', deploys: 'DEPLOY?' };
export function contextFlags(ctx) {
  if (!ctx || typeof ctx !== 'object') return '-';
  const skip = new Set(Array.isArray(ctx.not_configured) ? ctx.not_configured : []);
  const parts = [...(ctx.flags || []), ...(ctx.unavailable || []).filter((s) => !skip.has(s)).map((s) => UNKNOWN_FLAG[s] || `${String(s).toUpperCase()}?`)];
  return parts.length ? parts.join(' ') : '-';
}

// WAZ P12: ARGUS's PROPOSED Wazuh suppression rule for a noise verdict (null otherwise). Read-only: Quox never applies
// it; a person reviews the XML and adds it to the manager's local_rules.xml themselves.
function printSuppression(p) {
  if (!p || typeof p !== 'object' || typeof p.rule_xml !== 'string') return;
  const lines = ['', 'Proposed suppression (not applied)', ...p.rule_xml.split('\n').map((l) => `  ${l}`)];
  for (const c of Array.isArray(p.caveats) ? p.caveats : []) lines.push(`  ! ${c}`);
  if (p.apply_hint) lines.push(`  ${p.apply_hint}`);
  console.log(lines.join('\n'));
}

// WAZ P12 R1: where an escalated finding was routed, and ATTEST-Q's verification of it.
const ROUTE_REASONS = { no_open_engagement: 'no open DRAGO engagement in this org, none was created', engagement_lookup_failed: 'the open DRAGO engagement lookup failed', named_engagement: 'the engagement you named', open_engagement: 'the open DRAGO engagement' };
function routedCell(es) {
  const why = ROUTE_REASONS[es.engagement_reason] || es.engagement_reason || '';
  return es.engagement ? `${es.engagement.id}${es.engagement.name ? ` (${es.engagement.name})` : ''}${why ? `: ${why}` : ''}` : `none: ${why || 'not routed'}`;
}
function verifiedCell(v) {
  return `${v.state || 'unknown'} by ATTEST-Q${v.reason ? `: ${v.reason}` : ''}`;
}
const yesNo = (v) => (v === true ? 'yes' : v === false ? 'no' : 'unknown');
function contextRows(c) {
  if (!c || typeof c !== 'object') return [];
  const m = c.maintenance || {};
  const k = c.kuma || {};
  const d = c.deploys || {};
  const unav = (x) => `unavailable: ${x.reason || 'no answer'}`;
  const maint = m.status !== 'ok' ? unav(m)
    : (m.now ? `in a Kuma maintenance window now (${(m.monitors || []).join(', ') || 'monitor'}); at the last alert: ${yesNo(m.at_last_seen)}`
      : `not in a Kuma maintenance window now; at the last alert: ${yesNo(m.at_last_seen)}`);
  const open = k.open || [];
  const kuma = k.status !== 'ok' ? unav(k)
    : (open.length ? `${open.length} open Kuma incident${open.length === 1 ? '' : 's'}: ${open.slice(0, 3).map((x) => `${x.monitor_name} (${x.id})`).join(', ')}` : 'no open Kuma incident for this host');
  const recent = d.recent || [];
  const dep = d.status !== 'ok' ? unav(d)
    : (recent.length ? `${recent.length} Wazuh deploy${recent.length === 1 ? '' : 's'} to this host in the 24h before the last alert (latest ${recent[0].at}${recent[0].success === false ? ', failed' : ''})` : 'no Wazuh deploy to this host in the 24h before the last alert');
  return [['Maintenance', maint], ['Kuma', kuma], ['Deploys', dep]];
}

function printChecks(d, pad) {
  const rows = [['CHECK', 'STATUS', 'OK', 'DETAIL']];
  for (const c of d.checks || []) rows.push([c.name, c.status, c.ok === true ? 'yes' : c.ok === false ? 'NO' : '-', `${c.detail || '-'}${c.approval_id ? ` (approval ${c.approval_id})` : ''}`]);
  if (rows.length > 1) { console.log(''); console.log(pad(rows).join('\n')); }
  for (const c of d.checks || []) for (const l of c.lines || []) console.log(`  ${c.name}: ${l}`);
}

function ossecBlock(path, secret, level = 7) {
  return [
    '<integration>',
    '  <name>custom-quox</name>',
    `  <hook_url>COLLECTOR_BASE_URL${path}</hook_url>`,
    `  <api_key>${secret}</api_key>`,
    `  <level>${level}</level>`,
    '  <alert_format>json</alert_format>',
    '</integration>',
  ].join('\n');
}

export function registerWazuhIntake(wazuh, { client, auth, jsonOut, guard, WazFail, pad, head, failFrom, example, callTool, failIfToolFailed }) {
  const call = async (verb, key, params, fn, id, extra = {}) => {
    const ep = resolveEndpoint(key, params);
    try { return { ep, data: await fn(ep) }; } catch (err) {
      const status = err && (err.status ?? err.statusCode);
      const code = err && err.body && err.body.error_code;
      const base = `quox wazuh ${verb}: ${ep.method} ${ep.path} failed${status ? ` with HTTP ${status}` : ''}`;
      if (status === 403 && (code === 'admin_required' || /admin role required/i.test((err && err.message) || ''))) throw new WazFail(`${base}: managing Wazuh alert hooks needs an org admin or owner.`);
      if (status === 403 && code === 'human_required') throw new WazFail(`${base}: this needs a signed-in person, not a service key.`);
      if (status === 404 && code === 'engagement_not_found') throw new WazFail(`${base}: no engagement ${extra.engagement || ''} in this org. List them with \`quox engagement list\`, or leave out --engagement to create one.`);
      if (status === 409 && code === 'already_escalated') {
        const e = (err.body && err.body.escalation) || {};
        throw new WazFail(`${base}: incident${id ? ` ${id}` : ''} is already escalated${e.finding_id ? ` as finding ${e.finding_id}` : ''}${e.engagement_id ? ` in engagement ${e.engagement_id}` : ''}.`);
      }
      if (status === 503 && code === 'store_unavailable') throw new WazFail(`${base}: the QuoxSecurity engagement store is not available on this collector.`);
      if (status === 404 && /^hooks/.test(verb)) throw new WazFail(`${base}: no such hook${id ? ` (${id})` : ''} in this org. List them with \`quox wazuh hooks list\`.`);
      if (status === 404) throw new WazFail(`${base}: no such incident${id ? ` (${id})` : ''} in this org. List them with \`quox wazuh incidents\`.`);
      if (status === 409 && code === 'already_closed') throw new WazFail(`${base}: incident${id ? ` ${id}` : ''} is already closed.`);
      throw failFrom(verb, ep.method, ep.path, err);
    }
  };
  const errBody = (verb, ep, data, what) => new WazFail(`quox wazuh ${verb}: ${ep.method} ${ep.path} returned an error body: ${(data && (data.error || data.message)) || what}`);
  const bad = (data) => !data || data.success === false || data.error;

  // ---- hooks ----
  const hooks = wazuh.command('hooks')
    .description('The per-org signed hook Wazuh integratord posts alerts to (list, create, rotate, delete; org admin)');

  example(hooks.command('list')
    .description('This org\'s Wazuh alert hooks (never shows secrets)')
    .action(guard(async () => {
      auth.requireAuth();
      const { ep, data } = await call('hooks list', 'mon.wazuh.hooks.list', {}, (e) => client.get(e.path, { service: e.service }));
      if (bad(data) || !Array.isArray(data.hooks)) throw errBody('hooks list', ep, data, 'response had no hooks array');
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      head('hooks list', `${data.hooks.length} ${data.hooks.length === 1 ? 'hook' : 'hooks'}`);
      if (!data.hooks.length) { console.log('No hooks yet. Create one: quox wazuh hooks create'); return; }
      // WAZ-11: CREATED BY is the creator's display name (created_by_name), never their login email.
      const rows = [['HOOK', 'LABEL', 'CREATED BY', 'CREATED', 'ROTATED', 'LAST USED', 'PATH']];
      for (const h of data.hooks) rows.push([h.hookId, h.label || '-', h.created_by_name || '-', h.created_at || '-', h.rotated_at || '-', h.last_used_at || 'never', h.path || '-']);
      console.log(pad(rows).join('\n'));
    })), 'quox wazuh hooks list');

  const printSecret = (data, verb) => {
    console.log([
      `URL path : ${data.path}   (append to your Quox collector base URL)`,
      `Secret   : ${data.secret}`,
      '',
      'The secret is shown ONCE and is stored only as a hash. Copy it now.',
      '',
      `Set it up on the Wazuh manager (full steps and the integration script: ${RUNBOOK}):`,
      '  1. Install /var/ossec/integrations/custom-quox (root:wazuh, 750) from the runbook.',
      '  2. Add this block inside <ossec_config> in /var/ossec/etc/ossec.conf:',
      '',
      ossecBlock(data.path, data.secret).split('\n').map((l) => `     ${l}`).join('\n'),
      '',
      '  3. Restart the manager (systemctl restart wazuh-manager). Alerts at the chosen level and above',
      `     open incidents: quox wazuh incidents --open. Level 12+ also alert in the inbox; ${verb === 'rotate' ? 'the old secret stops working now, update <api_key>.' : 'the rest go in the daily digest.'}`,
    ].join('\n'));
  };

  example(hooks.command('create')
    .description('Create a Wazuh alert hook; the secret is shown ONCE (org admin)')
    .option('--label <text>', 'a name for this hook (for example the manager name)')
    .action(guard(async (options) => {
      auth.requireAuth();
      const { ep, data } = await call('hooks create', 'mon.wazuh.hooks.create', {}, (e) => client.post(e.path, { service: e.service, body: options.label ? { label: options.label } : {} }));
      if (bad(data) || !data.hookId || !data.secret) throw errBody('hooks create', ep, data, 'response had no hook');
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      head('hooks create', data.hookId);
      printSecret(data, 'create');
    })), 'quox wazuh hooks create --label wz-mgr-01');

  example(hooks.command('rotate')
    .description('Issue a new secret for a hook, shown ONCE; the old secret stops working at once (org admin)')
    .argument('<hookId>', 'hook id from `quox wazuh hooks list`')
    .action(guard(async (hookId) => {
      auth.requireAuth();
      const { ep, data } = await call('hooks rotate', 'mon.wazuh.hooks.rotate', { id: hookId }, (e) => client.post(e.path, { service: e.service, body: {} }), hookId);
      if (bad(data) || !data.secret) throw errBody('hooks rotate', ep, data, 'response had no secret');
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      head('hooks rotate', `${data.hookId || hookId} · old secret stops working now`, 'warn');
      printSecret({ ...data, path: data.path || ep.path.replace(/\/rotate$/, '') }, 'rotate');
    })), 'quox wazuh hooks rotate wh_0123456789abcdef');

  example(hooks.command('delete')
    .description('Delete a Wazuh alert hook; posts to it are refused from then on (org admin)')
    .argument('<hookId>', 'hook id from `quox wazuh hooks list`')
    .action(guard(async (hookId) => {
      auth.requireAuth();
      const { ep, data } = await call('hooks delete', 'mon.wazuh.hooks.delete', { id: hookId }, (e) => client.delete(e.path, { service: e.service }), hookId);
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      if (bad(data)) throw errBody('hooks delete', ep, data, 'no body');
      head('hooks delete', `deleted ${hookId}`);
    })), 'quox wazuh hooks delete wh_0123456789abcdef');

  if (callTool) {
    // WAZ-6: the governed one-step install. Validated here so a typo never files an approval; the collector re-validates.
    example(hooks.command('install')
      .description('Wire the Wazuh manager to Quox alert intake: hook, custom-quox integration, ossec.conf (backed up), restart (held for human approval; the secret is never shown)')
      .requiredOption('--collector-url <url>', 'base URL the Wazuh manager reaches Quox on, http(s)://host[:port], no path')
      .option('--level <n>', 'lowest Wazuh rule level sent (3-15)', '7')
      .option('--allow-http', 'allow plain http to a private LAN IP (the hook secret then crosses the LAN unencrypted; shown on the approval card)')
      .option('--label <label>', 'hook label; an existing hook with this label is rotated, not duplicated (default wazuh-<host>)')
      .action(guard(async (options) => {
        const verb = 'hooks install';
        const raw = String(options.collectorUrl || '').trim();
        let u = null;
        try { u = new URL(raw); } catch { u = null; }
        if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || raw.includes('@') || /[?#\s]/.test(raw) || (u.pathname !== '/' && u.pathname !== '')) {
          throw new WazFail(`quox wazuh ${verb}: --collector-url must be an http(s) base URL with no credentials, path or query, for example https://quox.example:9848`);
        }
        const lv = String(options.level).trim();
        if (!/^\d{1,2}$/.test(lv) || Number(lv) < 3 || Number(lv) > 15) throw new WazFail(`quox wazuh ${verb}: --level must be a whole number from 3 to 15`);
        const input = { collector_url: raw.replace(/\/$/, ''), level: Number(lv) };
        if (options.allowHttp) input.allow_http = true;
        if (options.label) input.label = String(options.label);
        auth.requireAuth();
        const { data, pendingId } = await callTool(verb, 'wazuh_hooks_install', input);
        if (jsonOut()) {
          console.log(JSON.stringify(data, null, 2));
          if (!pendingId) { try { failIfToolFailed(verb, 'wazuh_hooks_install', data); } catch { process.exitCode = 1; } }
          return;
        }
        if (pendingId) { head(verb, 'awaiting approval', 'busy'); console.log(`◐ awaiting approval ${pendingId}: a person approves it in the inbox; check with quox approvals result ${pendingId}`); return; }
        const r = failIfToolFailed(verb, 'wazuh_hooks_install', data);
        head(verb, `${r.hook_id} on ${r.host}`, 'ok');
        console.log(pad([
          ['Hook', `${r.hook_id}${r.rotated ? ' (rotated: new secret)' : ' (new)'}`],
          ['Host', r.host],
          ['Level', `${r.level} and above`],
          ['Sends to', r.hook_url || '-'],
          ['Backup', r.backup || '-'],
          ['Manager', 'wazuh-manager restart requested'],
        ]).join('\n'));
        console.log('Check it: quox wazuh hooks list (LAST USED fills in at the first alert), quox wazuh incidents --open');
      })), 'quox wazuh hooks install --collector-url https://quox.example:9848 --level 7 --label wz-mgr-01');
  }

  // ---- incidents ----
  // WAZ P11: the governance incident a level >= notify-level Wazuh incident opened (shared lifecycle: status, assignee, tickets).
  const governanceCell = (i) => (i.governance_incident_id
    ? `${i.governance_incident_id} (${i.governance_incident && i.governance_incident.status ? i.governance_incident.status : 'status unavailable'})`
    : '-');
  // WAZ-11 (NEW-G): the governance owner is a user id; the collector adds assigned_to_name (display name, null when
  // unclaimed or unresolvable). Prefer the name; fall back to the id; '-' = unclaimed.
  const ownerId = (i) => (i.governance_incident && i.governance_incident.assigned_to) || null;
  const ownerCell = (i) => (typeof i.assigned_to_name === 'string' && i.assigned_to_name ? i.assigned_to_name : (ownerId(i) || '-'));
  const ownerRow = (i) => {
    const id = ownerId(i);
    if (!id) return `unclaimed (quox monitoring incidents claim ${i.governance_incident_id})`;
    return typeof i.assigned_to_name === 'string' && i.assigned_to_name ? `${i.assigned_to_name} (${id})` : id;
  };
  const ago = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? relDuration(Date.now() - t).replace(/ /g, '') : (iso || '-'); };

  const incidents = example(wazuh.command('incidents')
    .description('Wazuh alerts that became Quox incidents (one per rule and agent; repeats counted, not re-alerted)')
    .option('--open', 'only incidents not yet closed')
    .option('--since <when>', 'last seen since a duration (30m, 24h, 7d) or an ISO time')
    .option('--limit <n>', 'max rows (default 50, max 200)')
    .action(guard(async (options) => {
      auth.requireAuth();
      const { ep, data } = await call('incidents', 'mon.wazuh.incidents.list', { open: !!options.open, since: options.since, limit: options.limit }, (e) => client.get(e.path, { service: e.service }));
      if (bad(data) || !Array.isArray(data.incidents)) throw errBody('incidents', ep, data, 'response had no incidents array');
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      const openN = data.incidents.filter((i) => i.open).length;
      // WAZ-11: governance incidents still open/investigating after their Wazuh side went quiet (additive; the same
      // section ARGUS's wazuh_incidents returns, so the CLI and chat count the same).
      const q = data.quiet_still_open && typeof data.quiet_still_open === 'object' ? data.quiet_still_open : null;
      const qRows = q && Array.isArray(q.incidents) ? q.incidents : [];
      const qUnknown = !!(q && q.count === null);
      const qN = qRows.length;
      const qHead = qUnknown ? ' · gov-open: unknown' : (qN ? ` · ${qN} gov-open (quiet)` : '');
      head('incidents', `${data.incidents.length} shown · ${openN} open${qHead}`, openN || qN || qUnknown ? 'warn' : 'ok');
      const printQuiet = () => {
        if (qUnknown) { console.log(`\nstill open in governance: unknown (${q.error || 'the collector could not read it'})`); return; }
        if (!qN) return;
        // WAZ-11 (audit batch 5, NEW-D a): VERDICT, ARGUS's triage verdict of the Wazuh incident ('-' = not triaged).
        const qr = [['GOVERNANCE', 'STATUS', 'SEVERITY', 'ASSIGNED', 'WAZUH', 'CLOSED AS', 'CLOSED', 'AGENT', 'RULE', 'VERDICT']];
        for (const g of qRows) {
          qr.push([g.id, g.status, g.severity, (typeof g.assigned_to_name === 'string' && g.assigned_to_name) || g.assigned_to || '-', g.wazuh_incident_id || '-', g.wazuh_close_reason || '-', ago(g.wazuh_closed_at),
            g.agent_name || g.agent_id || '-', g.rule_id || '-', g.verdict || '-']);
        }
        console.log(`\n${q.label || 'Wazuh went quiet; still open in governance'} (${qN}):`);
        console.log(pad(qr).join('\n'));
        console.log('Resolve or claim: quox monitoring incidents claim <id> | quox monitoring incidents status <id> resolved --resolution "<what was done>"');
      };
      if (!data.incidents.length) { printQuiet(); return; }
      // WAZ P7: CONTEXT (MAINT / KUMA-DOWN / DEPLOYED, SRC? when a source could not answer) when the collector sent it.
      const withCtx = data.incidents.some((i) => i.context);
      // WAZ P11: GOVERNANCE (the linked governance incident id + its status) when any incident is linked.
      const withGov = data.incidents.some((i) => i.governance_incident_id);
      // WAZ P11 1c: VERDICT (ARGUS's rule-based first pass: noise / fix_needed / security_event) when any incident has one.
      const withVerdict = data.incidents.some((i) => i.triage && i.triage.verdict);
      const rows = [['ID', 'STATE', 'LEVEL', 'AGENT', 'RULE', 'DESCRIPTION', 'COUNT', 'LAST SEEN', 'MITRE', ...(withCtx ? ['CONTEXT'] : []), ...(withGov ? ['GOVERNANCE', 'OWNER'] : []), ...(withVerdict ? ['VERDICT'] : [])]];
      for (const i of data.incidents) {
        rows.push([i.id, i.open ? 'open' : `closed${i.close_reason === 'quiet' ? ' (quiet)' : ''}`, i.level, i.agent_name || i.agent_id, i.rule_id,
          String(i.rule_description || '-').slice(0, 60), i.count ?? '-', ago(i.last_seen), (i.mitre_ids || []).join(',') || '-', ...(withCtx ? [contextFlags(i.context)] : []),
          ...(withGov ? [governanceCell(i), i.governance_incident_id ? ownerCell(i) : '-'] : []), ...(withVerdict ? [(i.triage && i.triage.verdict) || '-'] : [])]);
      }
      console.log(pad(rows).join('\n'));
      printQuiet();
    })), 'quox wazuh incidents --open --since 24h');

  example(incidents.command('show')
    .description('One Wazuh incident, including its stored (truncated) log line')
    .argument('<id>', 'incident id from `quox wazuh incidents`')
    .action(guard(async (id) => {
      auth.requireAuth();
      const { ep, data } = await call('incidents show', 'mon.wazuh.incidents.get', { id }, (e) => client.get(e.path, { service: e.service }), id);
      if (bad(data) || !data.incident) throw errBody('incidents show', ep, data, 'response had no incident');
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      const i = data.incident;
      head('incidents show', `${i.id} · ${i.open ? 'open' : 'closed'}`, i.open ? 'warn' : 'ok');
      const rows = [
        ['Rule', `${i.rule_id} (level ${i.level}) ${i.rule_description || ''}`],
        ['Agent', `${i.agent_name || '-'} (agent ${i.agent_id}${i.agent_ip ? `, ${i.agent_ip}` : ''})`],
        ['Groups', (i.rule_groups || []).join(', ') || '-'],
        ['MITRE', [...(i.mitre_ids || []), ...(i.mitre_techniques || []), ...(i.mitre_tactics || [])].join(', ') || '-'],
        ['Location', i.location || '-'],
        ['Seen', `${i.count} time(s), first ${i.first_seen}, last ${i.last_seen}`],
        ['Alerted', i.notified ? 'yes (inbox)' : (i.suppressed && i.suppressed.reason === 'maintenance'
          ? `no: suppressed, host was in a Kuma maintenance window (${(i.suppressed.monitors || []).join(', ') || 'monitor'})`
          : 'no (digest only)')],
        ['Log', i.log_snippet || '-'],
        ['Governance', governanceCell(i)],
        ...(i.governance_incident_id && i.governance_incident ? [['Owner', ownerRow(i)]] : []),
        ['Verdict', i.triage && i.triage.verdict ? `${i.triage.verdict} (ARGUS rule-based first pass, no model)` : 'not triaged (set when a governance incident is opened)'],
        ...(i.triage && Array.isArray(i.triage.reasons) && i.triage.reasons.length ? [['Why', i.triage.reasons.join('; ')]] : []),
        ['Proposal', proposalCell(i.proposal)],
        // WAZ P12: the optional model opinion (off by default), always labelled; it never replaces the Verdict above.
        ...(i.model_opinion ? [['Model', modelOpinionCell(i.model_opinion)]] : []),
        ...(i.model_opinion && Array.isArray(i.model_opinion.reasons) && i.model_opinion.reasons.length ? [['Model why', i.model_opinion.reasons.join('; ')]] : []),
        ...contextRows(i.context),
      ];
      const dg = i.diagnosis;
      rows.push(['Diagnosis', dg ? `${dg.status} (${dg.trigger || dg.mode || 'manual'}) ${dg.summary || ''}`.trim() : `not run (quox wazuh incidents diagnose ${i.id})`]);
      const es = i.escalation;
      // WAZ-11 (audit batch 5, N3): two different escalations, labelled apart. Escalated = sent to QuoxSecurity as a
      // finding; Unowned = the governance incident's own flag (escalated because nobody claimed it).
      rows.push(['Escalated', es && es.finding_id ? `finding ${es.finding_id} in engagement ${es.engagement_id}${es.engagement_name ? ` (${es.engagement_name})` : ''}: sent to QuoxSecurity (${es.finding_id})` : `not sent to QuoxSecurity (quox wazuh incidents escalate ${i.id})`]);
      // WAZ P12 R1: the open DRAGO engagement it was routed to (or why none) and ATTEST-Q's verification of the finding.
      if (es && es.finding_id && 'engagement' in es) rows.push(['Routed', routedCell(es)]);
      if (es && es.finding_id && es.verification) rows.push(['Verified', verifiedCell(es.verification)]);
      if (typeof i.governance_unowned_escalated === 'boolean') {
        rows.push(['Unowned', i.governance_unowned_escalated
          ? `unowned-escalated (nobody claimed ${i.governance_incident_id} in time: inbox item + LUCID ask; claim it: quox monitoring incidents claim ${i.governance_incident_id})`
          : 'not unowned-escalated']);
      }
      // WAZ P12: the org-configured escalation slot (WAZUH_UNOWNED_ESCALATE_SLOT) and what happened to its one post.
      const so = i.unowned_escalation_slot;
      if (so && so.slot && so.outcome) rows.push(['Unowned slot', `${so.slot}: ${so.outcome}${so.reason ? ` (${so.reason})` : ''}`]);
      if (!i.open) rows.push(['Closed', `${i.closed_at}${i.closed_by ? ` by ${i.closed_by}` : ''}${i.close_reason ? `: ${i.close_reason}` : ''}`]);
      console.log(pad(rows).join('\n'));
      if (dg) printChecks(dg, pad);
      printSuppression(i.suppression_proposal);
    })), 'quox wazuh incidents show WINC_abc');

  example(incidents.command('close')
    .description('Close a Wazuh incident with what you found (witnessed)')
    .argument('<id>', 'incident id from `quox wazuh incidents`')
    .requiredOption('--reason <text>', 'what you found, for the record')
    .action(guard(async (id, options) => {
      auth.requireAuth();
      const { ep, data } = await call('incidents close', 'mon.wazuh.incidents.close', { id }, (e) => client.post(e.path, { service: e.service, body: { reason: String(options.reason) } }), id);
      if (bad(data) || !data.incident) throw errBody('incidents close', ep, data, 'response had no incident');
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      head('incidents close', `closed ${data.incident.id || id}`);
    })), 'quox wazuh incidents close WINC_abc --reason "known scanner, blocked at edge-02"');

  // ---- WAZ P7: diagnose + escalate ----
  example(incidents.command('diagnose')
    .description('Read-only host diagnosis for an incident (auth failures, sessions, ports, processes, logins, the unit): allowlisted reads run, the rest are held for a human approval')
    .argument('<id>', 'incident id from `quox wazuh incidents`')
    .action(guard(async (id) => {
      auth.requireAuth();
      const { ep, data } = await call('incidents diagnose', 'mon.wazuh.incidents.diagnose', { id }, (e) => client.post(e.path, { service: e.service, body: {} }), id);
      if (bad(data) || !data.incident || !data.incident.diagnosis) throw errBody('incidents diagnose', ep, data, 'response had no diagnosis');
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      const d = data.incident.diagnosis;
      head('incidents diagnose', `${id} · ${d.status}${d.host ? ` on ${d.host}` : ''}`, d.status === 'ran' ? 'ok' : (d.status === 'refused' || d.status === 'unavailable' ? 'fail' : 'warn'));
      console.log(d.summary || '-');
      printChecks(d, pad);
      const held = (d.checks || []).filter((c) => c.approval_id);
      if (held.length) {
        console.log('');
        for (const c of held) console.log(`◐ ${c.name} is held for approval ${c.approval_id}: a person approves it in the inbox; read the output with quox approvals result ${c.approval_id}`);
      }
    })), 'quox wazuh incidents diagnose WINC_abc');

  example(incidents.command('escalate')
    .description('File the incident as a finding in a QuoxSecurity engagement (a new wazuh-incident-<id> engagement unless --engagement is given); the finding id is linked on the incident')
    .argument('<id>', 'incident id from `quox wazuh incidents`')
    .option('--engagement <idOrName>', 'an existing engagement of this org (id or exact name)')
    .action(guard(async (id, options) => {
      auth.requireAuth();
      const body = options.engagement ? { engagement: String(options.engagement) } : {};
      const { ep, data } = await call('incidents escalate', 'mon.wazuh.incidents.escalate', { id }, (e) => client.post(e.path, { service: e.service, body }), id, { engagement: options.engagement });
      if (bad(data) || !data.finding || !data.engagement) throw errBody('incidents escalate', ep, data, 'response had no finding');
      if (jsonOut()) { console.log(JSON.stringify(data, null, 2)); return; }
      const f = data.finding;
      head('incidents escalate', `finding ${f.id} filed`);
      console.log(`Filed finding ${f.id} (${f.severity}, ${f.status}) in ${data.created_engagement ? 'new ' : ''}engagement ${data.engagement.id}.`);
      console.log(`Engagement: ${data.engagement.name || data.engagement.id}. Next: quox engagement findings ${data.engagement.id}; verify it: quox engagement verify-finding ${f.id} confirmed|refuted --reason "..."`);
      const ex = data.escalation;
      if (ex && 'engagement' in ex) console.log(`Routed: ${routedCell({ engagement: ex.engagement, engagement_reason: ex.reason })}`);
      if (ex && ex.verification) console.log(`Verified: ${verifiedCell(ex.verification)}`);
    })), 'quox wazuh incidents escalate WINC_abc --engagement soc-week-45');
}
