'use strict';
/**
 * FND_01M50XEEKX9ZGBEB2YAT9ZGBEB (SITE-CLI ruling 2026-10-15, option A): Wazuh indexer reads over governed Bastion
 * exec on the wazuh fleet host. The indexer credential lives ONLY on that host, in a root-only curl config
 * (CURLRC_PATH, placed once by the owner: ~/.quox/wazuh/install-wazuh-indexer-curlrc.sh). The command built here
 * names the config file, never a secret, so nothing sensitive reaches argv, the collector log or Bastion's audit.
 */
const CURLRC_PATH = '/etc/quox/wazuh-indexer.curlrc';
const CURLRC_MISSING_MARKER = 'QUOX_WAZUH_CURLRC_MISSING';
const SUDO_REFUSED_MARKER = 'QUOX_WAZUH_SUDO_REFUSED';
const INDEXES = new Set(['wazuh-alerts-*', 'wazuh-states-vulnerabilities-*']);

/**
 * VULCAN FND_01M6V0HJ89F23TTJZ1JHCAV97X: reaching the Wazuh host through Bastion resolves the org's WAZUH_HOST against
 * the INSTANCE fleet and runs on that host with the credential stored there, so it is the instance operator's door.
 * The same operator verdict as fleet_status and the /api/v1/fleet doors decides; anything else (another org, no org,
 * an unconfirmable verdict) is refused BEFORE the fleet is read, with one fixed answer that never says whether the
 * named host is in the operator's fleet. Shared by the indexer read, the indexer credential install and the hook install.
 */
const HOST_TRANSPORT_NOT_PERMITTED = 'wazuh_host_transport_not_permitted';
const HOST_TRANSPORT_REFUSAL_DETAIL = "Reaching Wazuh through Bastion uses this Quox instance's own server fleet, which only the instance operator's organisation can use. Connect this organisation's Wazuh indexer directly instead: set indexer_url, indexer_username and indexer_password in its Wazuh vault entry, with indexer_transport direct.";
async function hostTransportPermitted(orgId, deps = {}) {
  if (!orgId) return false;
  const verdict = typeof deps.operatorVerdict === 'function' ? deps.operatorVerdict : require('./operatorOnlyTools.js').instanceOperatorVerdict;
  try { const v = await verdict({ orgId }); return !!v && v.verdict === 'operator'; } catch { return false; }
}

/** The fleet host id for WAZUH_HOST (an ip or a host id), or null when the fleet does not know it. */
function resolveWazuhFleetHost(wazuhHost, agents) {
  const want = String(wazuhHost || '').trim();
  if (!want) return null;
  const hit = (Array.isArray(agents) ? agents : []).find((a) => a && (a.host_id === want || a.ip === want));
  return hit ? hit.host_id : null;
}

function buildIndexerCommand(index, body) {
  if (!INDEXES.has(index)) throw new Error(`index not allowed: ${index}`);
  let parsed;
  try { parsed = JSON.parse(body); } catch { throw new Error('search body must be JSON'); }
  // Re-serialise: the body in the command is exactly the JSON we parsed, single-quoted for the remote shell.
  const json = JSON.stringify(parsed).replace(/'/g, "'\\''");
  // sudo first, with its own marker: otherwise a refused sudo reads as a missing file (live on dev 2026-10-16).
  return `sudo -n true 2>/dev/null || { echo ${SUDO_REFUSED_MARKER}; exit 4; }; `
    + `sudo -n test -r ${CURLRC_PATH} || { echo ${CURLRC_MISSING_MARKER}; exit 3; }; `
    + `sudo -n curl -sk --config ${CURLRC_PATH} -X POST 'https://127.0.0.1:9200/${index}/_search' -H 'Content-Type: application/json' -d '${json}'`;
}

/** One indexer search on the wazuh fleet host. Returns { ok, json } or { ok:false, error, detail }. */
async function runIndexerQuery({ index, body, wazuhHost, callBastion, listAgents, resolveHost, orgId, operatorVerdict }) {
  if (!(await hostTransportPermitted(orgId, { operatorVerdict }))) return { ok: false, error: HOST_TRANSPORT_NOT_PERMITTED, detail: HOST_TRANSPORT_REFUSAL_DETAIL };
  let agents = [];
  try { agents = await listAgents(); } catch (err) { return { ok: false, error: 'wazuh_fleet_unavailable', detail: err.message }; }
  // 2026-10-17: right after a collector restart the fleet list comes back EMPTY (200, still loading). That is not
  // "the host is not registered": say so honestly and run nothing, so nobody goes to fix a registration that is fine.
  if (!Array.isArray(agents) || agents.length === 0) return { ok: false, error: 'wazuh_fleet_not_loaded', detail: 'The fleet host list came back empty (the collector may still be loading it after a restart, or no hosts are registered), so the Wazuh host could not be looked up. Retry in a minute; if it stays empty, check `quox fleet list`.' };
  let hostId = resolveWazuhFleetHost(wazuhHost, agents);
  // The fleet agent list may carry no ip (live on dev 2026-10-16: wazuh01 had none), so an ip WAZUH_HOST also goes
  // through Bastion's own registry (resolveHostId). The result must still be a registered fleet host.
  if (!hostId && typeof resolveHost === 'function' && wazuhHost) {
    let viaBastion = null;
    try { viaBastion = await resolveHost(String(wazuhHost).trim()); } catch { viaBastion = null; }
    if (viaBastion && viaBastion !== String(wazuhHost).trim()) hostId = resolveWazuhFleetHost(viaBastion, agents);
  }
  if (!hostId) return { ok: false, error: 'wazuh_host_not_in_fleet', detail: `The Wazuh host ${wazuhHost || '(unset)'} is not a registered fleet host, so it cannot be reached through Bastion.` };
  let cmd;
  try { cmd = buildIndexerCommand(index, body); } catch (err) { return { ok: false, error: 'wazuh_bad_query', detail: err.message }; }
  const r = await callBastion(hostId, cmd);
  const out = String((r && (r.output || r.stdout)) || '');
  if (out.includes(SUDO_REFUSED_MARKER)) {
    return { ok: false, error: 'wazuh_sudo_refused', detail: `The Bastion exec user on ${hostId} cannot run sudo -n, so it cannot read ${CURLRC_PATH}. The owner grants that user a narrow NOPASSWD rule for the indexer read.` };
  }
  if (out.includes(CURLRC_MISSING_MARKER)) {
    return { ok: false, error: 'wazuh_indexer_credential_missing', detail: `The indexer credential file ${CURLRC_PATH} is not on ${hostId}. Governed fixes: (1) set indexer_url, indexer_username and indexer_password in the Wazuh vault entry with indexer_transport direct (nothing to install on the host); or (2) for a loopback-only indexer, install the file from that vault entry with: quox wazuh indexer install-credential (agent tool wazuh_indexer_credential_install; it asks a human to approve first).` };
  }
  if (!r || !r.success) {
    const e = String((r && r.error) || '');
    if (/sudo/i.test(e) && /password is required|not allowed|not in the sudoers/i.test(e)) return { ok: false, error: 'wazuh_sudo_refused', detail: `The Bastion exec user on ${hostId} cannot read ${CURLRC_PATH} with sudo -n.` };
    return { ok: false, error: 'wazuh_exec_failed', detail: execFailureDetail(hostId, r, e, out) };
  }
  let json;
  try { json = JSON.parse(out); } catch { return { ok: false, error: 'wazuh_parse_error', detail: out.slice(0, 200) }; }
  // The indexer answers a refused login or a bad index with a JSON error body and curl still exits 0: that is a
  // failure, never "zero alerts".
  if (json && json.error && !json.hits) {
    const type = String((json.error && json.error.type) || json.error);
    const reason = String((json.error && json.error.reason) || '');
    const status = json.status ? ` (HTTP ${json.status})` : '';
    if (json.status === 401 || json.status === 403 || /security_exception|unauthori[sz]ed/i.test(type + reason)) {
      return { ok: false, error: 'wazuh_indexer_auth_failed', detail: `The Wazuh indexer on ${hostId} refused the credential in ${CURLRC_PATH}${status}: ${reason || type}`.slice(0, 300) };
    }
    // A search_phase_execution_exception only wraps the cause; the real one sits in failed_shards or root_cause
    // (live 2026-11-04: "returned search_phase_execution_exception (HTTP 503)" told nobody what to fix).
    const err = json.error && typeof json.error === 'object' ? json.error : {};
    const inner = (Array.isArray(err.failed_shards) && err.failed_shards.map((s) => s && s.reason).find((x) => x && x.type))
      || (Array.isArray(err.root_cause) && err.root_cause.find((x) => x && x.type))
      || (err.caused_by && err.caused_by.type ? err.caused_by : null) || null;
    const cause = inner && inner.type !== type ? `; cause ${inner.type}${inner.reason ? `: ${inner.reason}` : ''}` : '';
    return { ok: false, error: 'wazuh_indexer_error', root_cause: inner ? String(inner.type) : null, detail: `The Wazuh indexer on ${hostId} returned ${type}${status}${reason ? `: ${reason}` : ''}${cause}`.slice(0, 400) };
  }
  return { ok: true, json };
}

// curl exit codes worth naming (curl -s prints nothing to stderr, so the exit code is the only reason we get).
const CURL_EXIT = { 6: 'could not resolve the indexer host', 7: 'could not connect to the indexer (nothing listening on 127.0.0.1:9200?)', 22: 'the indexer returned an HTTP error', 28: 'the indexer did not answer in time', 35: 'TLS handshake with the indexer failed', 52: 'the indexer closed the connection with no reply', 56: 'the connection to the indexer broke' };

function execFailureDetail(hostId, r, e, out) {
  const code = r && Number.isInteger(r.exit_code) ? r.exit_code : null;
  const parts = [];
  if (code !== null) parts.push(`exit ${code}${CURL_EXIT[code] ? `: ${CURL_EXIT[code]}` : ''}`);
  if (e) parts.push(e.trim());
  const tail = out.trim().slice(-160);
  if (tail) parts.push(`output: ${tail}`);
  return `The indexer read on ${hostId} failed${parts.length ? ` (${parts.join('; ')})` : ' with no reason from Bastion'}.`.slice(0, 300);
}

module.exports = { CURLRC_PATH, CURLRC_MISSING_MARKER, SUDO_REFUSED_MARKER, HOST_TRANSPORT_NOT_PERMITTED, HOST_TRANSPORT_REFUSAL_DETAIL, hostTransportPermitted, resolveWazuhFleetHost, buildIndexerCommand, runIndexerQuery };
