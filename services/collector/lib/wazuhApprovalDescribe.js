/**
 * WAZ P4: the approval cards for ARGUS's three Wazuh writes (wazuh_deploy_agent, wazuh_agent_remove,
 * wazuh_active_response). The card names the host or agent (name AND id) and the command in plain words,
 * so nobody approves a bare id. Facts come from trusted ctx (`ctx._wazuh`, resolved by lib/wazuhGated.js from
 * the manager, never from model-supplied input); a failed lookup says so on the card instead of guessing.
 */
'use strict';

const oneLine = (v, n = 120) => {
  const s = String(v == null ? '' : v).replace(/[\r\n`]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};

const AR_WORDS = {
  'firewall-block': 'block an IP address at the firewall',
  'host-isolate': 'cut the host off from the network (isolate it)',
  'restart-wazuh-agent': 'restart the Wazuh agent',
};

// WAZ-10: QuoxMind's advisory (lib/wazuhWisdom.js advisoryFor, put on trusted ctx by lib/wazuhGated.js) as one plain
// line before the approve/deny sentence. No advisory, no line: the card is exactly as it was.
const advisoryLine = (ctx) => {
  const a = ctx && ctx._wazuh && ctx._wazuh.advisory;
  return typeof a === 'string' && a.trim() ? `${oneLine(a, 400)}\n\n` : '';
};

const agentLabel = (id, names) => {
  const n = names && names[id];
  return n ? `'${oneLine(n, 60)}' (id ${id})` : `agent id ${id} (name unknown, could not look it up)`;
};

function describeDeploy(input, ctx) {
  const agent = ((ctx && ctx.agentId) || 'argus').toUpperCase();
  const host = oneLine(input.hostname, 80);
  const ip = oneLine(input.hostIp, 40);
  const user = oneLine(input.sshUser || 'control', 40);
  const by = ctx && ctx.requestedBy ? ` Requested by ${oneLine(ctx.requestedBy, 80)}.` : '';
  return {
    targetId: `${host} (${ip})`,
    reason: 'install and enrol the Wazuh agent',
    title: `${agent} proposes: install the Wazuh agent on ${host} (${ip})`,
    bodyMd: `**${agent}** proposes to **install the Wazuh security agent on host \`${host}\` (\`${ip}\`)** and enrol it with the Wazuh manager \`${oneLine(input.wazuhServer, 60)}\`.\n\n` +
      `It connects by SSH as \`${user}\` on port ${oneLine(input.sshPort || 22, 6)}${input.bastionHost ? ` through the bastion \`${oneLine(input.bastionHost, 60)}\`` : ''}, then installs the package and starts the service with sudo.${by}\n\n` +
      advisoryLine(ctx) + 'Approve to run the install on that host, or deny to leave it as it is.',
    what: { action: 'install Wazuh agent', target: `host '${host}' (${ip})`, summary: `install and enrol the Wazuh agent on ${host} (${ip})` },
  };
}

function describeRemove(input, ctx) {
  const agent = ((ctx && ctx.agentId) || 'argus').toUpperCase();
  const w = (ctx && ctx._wazuh) || {};
  const id = oneLine(input.agentId ?? input.agent_id, 8);
  const target = agentLabel(id, w.agentNames);
  const known = !!(w.agentNames && w.agentNames[id]);
  const by = ctx && ctx.requestedBy ? ` Requested by ${oneLine(ctx.requestedBy, 80)}.` : '';
  return {
    targetId: known ? `${oneLine(w.agentNames[id], 60)} (${id})` : id,
    reason: 'remove the agent from Wazuh',
    title: `${agent} proposes: remove Wazuh agent ${known ? `'${oneLine(w.agentNames[id], 60)}' ` : ''}(id ${id})`,
    bodyMd: `**${agent}** proposes to **remove ${target} from Wazuh**.${by}\n\n` +
      'Its registration is deleted from the manager, so the host stops being monitored and its alert history stays only in the indexer. This cannot be undone: the agent has to be enrolled again to come back.\n\n' +
      (known ? '' : '**Name unknown: the agent could not be looked up. Check the id before approving.**\n\n') +
      advisoryLine(ctx) + 'Approve to remove it, or deny to keep it monitored.',
    what: { action: 'remove Wazuh agent', target, summary: `remove ${target} from Wazuh` },
  };
}

function describeActiveResponse(input, ctx) {
  const agent = ((ctx && ctx.agentId) || 'argus').toUpperCase();
  const w = (ctx && ctx._wazuh) || {};
  const ids = Array.isArray(input.agentList) ? input.agentList : [];
  const targets = ids.map((id) => agentLabel(id, w.agentNames));
  const unknown = ids.some((id) => !(w.agentNames && w.agentNames[id]));
  const words = AR_WORDS[input.command] || oneLine(input.command, 60);
  const args = Array.isArray(input.args) && input.args.length ? ` with argument${input.args.length === 1 ? '' : 's'} \`${oneLine(input.args.join(' '), 120)}\`` : '';
  const reason = oneLine(input.reason, 300);
  const by = ctx && ctx.requestedBy ? ` Requested by ${oneLine(ctx.requestedBy, 80)}.` : '';
  const shortTargets = targets.length > 3 ? `${targets.slice(0, 3).join(', ')} and ${targets.length - 3} more` : targets.join(', ');
  return {
    targetId: ids.join(','),
    reason,
    title: `${agent} proposes: ${words} on ${ids.length} Wazuh agent${ids.length === 1 ? '' : 's'}`,
    bodyMd: `**${agent}** proposes to **${words}**${args} on ${targets.join(', ')} (Wazuh active response \`${oneLine(input.command, 40)}\`).${by}\n\n` +
      `Reason given: ${reason}\n\n` +
      (input.command === 'host-isolate' ? '**Isolating a host cuts it off from the network until someone reverses it.**\n\n' : '') +
      (unknown ? '**Some agent names could not be looked up. Check the ids before approving.**\n\n' : '') +
      advisoryLine(ctx) + 'It runs on the listed agents immediately after approval. Approve to run it, or deny to do nothing.',
    what: { action: `Wazuh active response: ${words}`, target: shortTargets, summary: `${words} on ${shortTargets}` },
  };
}

// WAZ P12: a direct wazuh_incident_diagnose call. Incident facts come from trusted ctx._wazuh.incident (read from the
// store by lib/wazuhIncidentTools.js), never from model input; no host address on the card.
function describeDiagnose(input, ctx) {
  const agent = ((ctx && ctx.agentId) || 'argus').toUpperCase();
  const inc = (ctx && ctx._wazuh && ctx._wazuh.incident) || {};
  const id = oneLine(input.incident_id, 70);
  const host = inc.agent_name ? oneLine(inc.agent_name, 80) : (inc.agent_id ? `agent ${oneLine(inc.agent_id, 8)}` : 'its host');
  const rule = inc.rule_id ? ` (Wazuh rule ${oneLine(inc.rule_id, 20)}${inc.level != null ? `, level ${oneLine(inc.level, 4)}` : ''}${inc.rule_description ? `: ${oneLine(inc.rule_description, 160)}` : ''})` : '';
  const by = ctx && ctx.requestedBy ? ` Requested by ${oneLine(ctx.requestedBy, 80)}.` : '';
  return {
    targetId: id,
    reason: 'run the read-only Wazuh diagnosis',
    title: `${agent} proposes: run the read-only diagnosis of ${id} on ${host}`,
    bodyMd: `**${agent}** proposes to **run the read-only diagnosis of Wazuh incident \`${id}\` on ${host}**${rule}.${by}\n\n` +
      'It reads host uptime, sessions, auth failures, listening ports, top processes, last logins and the unit status through the fleet\'s read-only allowlist only, and records the result on the incident. Nothing on the host changes.\n\n' +
      'Approve to run it, or deny to run nothing.',
    what: { action: 'run the read-only Wazuh diagnosis', target: `Wazuh incident ${id} on ${host}`, summary: `run the read-only diagnosis of Wazuh incident ${id} on ${host} (allowlisted reads only)` },
  };
}

const WAZUH_DESCRIBERS = {
  wazuh_incident_diagnose: describeDiagnose,
  // WAZ P12 R2: a direct wazuh_patch_apply call; facts from trusted ctx._wazuh.patch (the stored proposal).
  wazuh_patch_apply: (input, ctx) => require('./wazuhPatchProposal.js').describePatch(input, ctx),
  wazuh_deploy_agent: describeDeploy,
  wazuh_agent_remove: describeRemove,
  wazuh_active_response: describeActiveResponse,
};

module.exports = { WAZUH_DESCRIBERS, AR_WORDS };
