'use strict';
/**
 * WAZ-6: governed install of Quox alert intake on the Wazuh manager. `quox wazuh hooks install` and the ARGUS tool
 * wazuh_hooks_install. The sibling of lib/wazuhCredentialInstall.js (WAZ-1), same shape:
 *
 * validate the inputs and resolve the Wazuh fleet host (BEFORE any approval is filed) -> withApprovalGate -> on the
 * approved resume only: create the org's alert hook (or rotate the one with the same label) in lib/wazuhAlerts.js,
 * build { secret, hook_url, level } server-side and deliver it on Bastion exec STDIN (callBastion opts.stdin, bound
 * into the approval grant by sha256). The remote command is ONE fixed string with no per-call values: it writes
 * /var/ossec/integrations/custom-quox (the runbook script, docs/wazuh/custom-quox-integration.md), backs up
 * ossec.conf, replaces or inserts the single custom-quox <integration> block, checks the result parses, and restarts
 * wazuh-manager. It prints only fixed non-secret markers (QUOX_CONF_BACKUP=, QUOX_CONF_WRITTEN, QUOX_RESTART=,
 * QUOX_HOOK_INSTALLED, QUOX_HOOK_FAILED=<reason>).
 *
 * The hook secret is therefore never in argv, a command string, the approval input/card, a log line, Bastion's audit
 * trail, an AEE payload or a result. If the install fails before ossec.conf was written, the hook change is undone (a
 * new hook is deleted, a rotated hook gets its previous secret back) so a running manager keeps delivering.
 * Held by the ONE shared gate: wazuh_hooks_install is in AGENT_ALWAYS_PROPOSE_TOOLS.
 */
const crypto = require('node:crypto');
const { resolveWazuhFleetHost, hostTransportPermitted, HOST_TRANSPORT_NOT_PERMITTED, HOST_TRANSPORT_REFUSAL_DETAIL } = require('./wazuhIndexerExec.js');

const TOOL = 'wazuh_hooks_install';
const INTENT = 'quox.wazuh.hooks.install';
const DEFAULT_LEVEL = 7;
const MIN_LEVEL = 3;
const MAX_LEVEL = 15;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,79}$/;
const REASON_RE = /^[a-z_]{1,40}$/;
const BACKUP_RE = /^\/[A-Za-z0-9._/-]{1,240}$/;

/** The integratord script, byte for byte the one in docs/wazuh/custom-quox-integration.md (a test pins this). */
const CUSTOM_QUOX_SCRIPT = String.raw`#!/var/ossec/framework/python/bin/python3
# custom-quox: post one Wazuh alert to a Quox Wazuh hook (WAZ P6).
# integratord calls: custom-quox <alert_file> <api_key> <hook_url> [debug] [options]
# The api_key is the hook secret; it is sent as the X-Quox-Wazuh-Secret header and never printed.
import json
import os
import ssl
import sys
import urllib.error
import urllib.request

LOG = "/var/ossec/logs/integrations.log"
CA_FILE = "/var/ossec/etc/quox-ca.pem"  # optional: your collector's CA if it is not publicly trusted


def log(msg):
    try:
        with open(LOG, "a") as f:
            f.write(f"custom-quox: {msg}\n")
    except OSError:
        pass


def lan_http(url):
    # Plain http is accepted only to a private or loopback address: the secret then stays on the LAN.
    try:
        import ipaddress
        from urllib.parse import urlsplit
        host = urlsplit(url).hostname
        return url.startswith("http://") and host is not None and ipaddress.ip_address(host).is_private
    except ValueError:
        return False


def main(argv):
    if len(argv) < 4:
        log("usage: custom-quox <alert_file> <api_key> <hook_url>")
        return 2
    alert_file, secret, hook_url = argv[1], argv[2], argv[3]
    if not hook_url.startswith("https://") and not lan_http(hook_url):
        log("refusing a hook_url that is neither https nor plain http to a private (LAN) address")
        return 2
    try:
        with open(alert_file) as f:
            body = f.read().encode("utf-8")
        json.loads(body)
    except (OSError, ValueError) as e:
        log(f"could not read the alert file: {e.__class__.__name__}")
        return 1
    req = urllib.request.Request(hook_url, data=body, method="POST", headers={
        "Content-Type": "application/json",
        "X-Quox-Wazuh-Secret": secret,
        "User-Agent": "wazuh-custom-quox/1",
    })
    ctx = ssl.create_default_context(cafile=CA_FILE) if os.path.exists(CA_FILE) else ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=10, context=ctx) as r:
            if r.status != 200:
                log(f"hook answered HTTP {r.status}")
                return 1
    except urllib.error.HTTPError as e:
        # 401 = wrong or rotated secret, 400 = unrecognised alert, 413 = alert over 64kb, 429 = rate limited
        log(f"hook answered HTTP {e.code}")
        return 1
    except (urllib.error.URLError, OSError) as e:
        log(f"could not reach the hook: {e.__class__.__name__}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
`;

/**
 * The remote installer, run by the Wazuh framework python as root. Reads ONE JSON object from stdin. Paths can be
 * pointed at a temp dir with QUOX_WAZUH_TEST_ROOT, for tests only: the fixed command never sets it and sudo resets
 * the environment, so a production run always uses /var/ossec.
 */
const HOOK_INSTALL_PY = String.raw`import json, os, re, shutil, subprocess, sys, time
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape

TEST_ROOT = os.environ.get("QUOX_WAZUH_TEST_ROOT", "")
ROOT = TEST_ROOT or "/var/ossec"
CONF = os.path.join(ROOT, "etc", "ossec.conf")
SCRIPT = os.path.join(ROOT, "integrations", "custom-quox")
INTEGRATION = r'''${CUSTOM_QUOX_SCRIPT}'''
BLOCK_RE = re.compile(r"[ \t]*<integration\b[^>]*>(?:(?!</integration>).)*?</integration>[ \t]*\n?", re.S)
QUOX_NAME_RE = re.compile(r"<name>\s*custom-quox\s*</name>")


def out(line):
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


def fail(reason):
    out("QUOX_HOOK_FAILED=" + reason)
    sys.exit(1)


def parses(text):
    body = re.sub(r"^\s*<\?xml[^>]*\?>", "", text, count=1)
    try:
        ET.fromstring("<quox_wrap>" + body + "</quox_wrap>")
        return True
    except ET.ParseError:
        return False


def restore(backup):
    try:
        shutil.copy2(backup, CONF)
    except OSError:
        pass


def main():
    try:
        req = json.loads(sys.stdin.read())
    except ValueError:
        fail("bad_input")
    if not isinstance(req, dict):
        fail("bad_input")
    secret, hook_url, level = req.get("secret"), req.get("hook_url"), req.get("level")
    if not isinstance(secret, str) or not re.fullmatch(r"wks_[A-Za-z0-9_-]{16,128}", secret):
        fail("bad_secret")
    if not isinstance(hook_url, str) or not re.fullmatch(r"https?://[A-Za-z0-9.\-\[\]:]{1,260}/api/v1/wazuh/hooks/wh_[0-9a-f]{16}", hook_url):
        fail("bad_hook_url")
    if isinstance(level, bool) or not isinstance(level, int) or not 3 <= level <= 15:
        fail("bad_level")

    # 1. the integration script, root:wazuh 750
    try:
        os.makedirs(os.path.dirname(SCRIPT), exist_ok=True)
        tmp = SCRIPT + ".quox-tmp"
        with open(tmp, "w") as f:
            f.write(INTEGRATION)
        os.chmod(tmp, 0o750)
        if not TEST_ROOT:
            import grp
            os.chown(tmp, 0, grp.getgrnam("wazuh").gr_gid)
        os.replace(tmp, SCRIPT)
    except (OSError, KeyError):
        fail("script_write")

    # 2. back up ossec.conf
    try:
        with open(CONF) as f:
            original = f.read()
    except OSError:
        fail("conf_read")
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    backup = CONF + ".bak-quox-" + stamp
    n = 1
    while os.path.exists(backup):
        backup = "%s.bak-quox-%s-%d" % (CONF, stamp, n)
        n += 1
    try:
        shutil.copy2(CONF, backup)
    except OSError:
        fail("backup")
    out("QUOX_CONF_BACKUP=" + backup)

    # 3. exactly one custom-quox block, inside the first <ossec_config>; other integrations untouched
    stripped = BLOCK_RE.sub(lambda m: "" if QUOX_NAME_RE.search(m.group(0)) else m.group(0), original)
    m = re.search(r"<ossec_config\b[^>]*>", stripped)
    if not m:
        fail("no_ossec_config")
    block = ("  <integration>\n"
             "    <name>custom-quox</name>\n"
             "    <hook_url>%s</hook_url>\n"
             "    <api_key>%s</api_key>\n"
             "    <level>%d</level>\n"
             "    <alert_format>json</alert_format>\n"
             "  </integration>\n") % (escape(hook_url), escape(secret), level)
    at = m.end()
    if stripped[at:at + 1] == "\n":
        new = stripped[:at + 1] + block + stripped[at + 1:]
    else:
        new = stripped[:at] + "\n" + block + stripped[at:]
    if not parses(new):
        restore(backup)
        fail("conf_invalid")
    try:
        st = os.stat(CONF)
        tmp = CONF + ".quox-tmp"
        with open(tmp, "w") as f:
            f.write(new)
        os.chmod(tmp, st.st_mode & 0o7777)
        try:
            os.chown(tmp, st.st_uid, st.st_gid)
        except OSError:
            if not TEST_ROOT:
                raise
        os.replace(tmp, CONF)
        with open(CONF) as f:
            ok = f.read() == new
    except OSError:
        ok = False
    if not ok:
        restore(backup)
        fail("conf_write")
    out("QUOX_CONF_WRITTEN")

    # 4. restart the manager
    if TEST_ROOT:
        out("QUOX_RESTART=skipped")
    else:
        try:
            rc = subprocess.run(["systemctl", "restart", "wazuh-manager", "--no-block"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30).returncode
        except (OSError, subprocess.SubprocessError):
            rc = -1
        if rc != 0:
            fail("restart_failed")
        out("QUOX_RESTART=queued")
    out("QUOX_HOOK_INSTALLED")


try:
    main()
except SystemExit:
    raise
except BaseException:
    out("QUOX_HOOK_FAILED=internal")
    sys.exit(1)
`;

/** The ONE fixed remote command. No secret and no per-call value: everything variable arrives on stdin. */
const HOOK_INSTALL_COMMAND = `PY=/var/ossec/framework/python/bin/python3; [ -x "$PY" ] || PY=python3; QUOX_PY=$(cat <<'QUOX_PY_EOF'
${HOOK_INSTALL_PY}
QUOX_PY_EOF
); sudo -n "$PY" -c "$QUOX_PY"`;

const failure = (code, message, extra = {}) => ({ success: false, error_code: code, error: message, ...extra });
const invalid = (message) => failure('invalid_input', message);
function sha256Hex(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }

/** "https://host:port" from --collector-url, or null. http/https only, no credentials, no path, query or fragment. */
/**
 * A private, loopback or documentation IPv4 literal: the addresses Python's ipaddress.is_private accepts that the
 * custom-quox script will send plain http to (so the hook secret stays on the LAN). Hostnames are never LAN here.
 */
function isLanAddress(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host || ''));
  if (!m) return false;
  const [a, b, c] = m.slice(1, 4).map(Number);
  if (m.slice(1).some((x) => Number(x) > 255)) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

function normaliseCollectorUrl(raw, { allowHttp = false } = {}) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.length > 300 || /[?#\s]/.test(s)) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.protocol === 'http:' && !(allowHttp && isLanAddress(u.hostname))) return null;
  if (u.username || u.password || s.includes('@')) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  if (!/^[A-Za-z0-9.\-[\]:]{1,260}$/.test(u.host)) return null;
  return `${u.protocol}//${u.host}`;
}

/** Integer 3..15 from a number or a digit string, else null. Missing is the default (7). */
function normaliseLevel(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_LEVEL;
  if (typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && !/^\d{1,2}$/.test(raw.trim())) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= MIN_LEVEL && n <= MAX_LEVEL ? n : null;
}

function defaultLabel(hostId) {
  return `wazuh-${String(hostId).replace(/[^A-Za-z0-9._:@-]/g, '-')}`.slice(0, 80);
}

function defaults(deps) {
  const lazy = {
    resolveCredentialForAgent: () => require('./agentTools.js').resolveCredentialForAgent,
    resolveHost: () => (h) => require('./agentTools.js').resolveHostId(h),
    callBastion: () => require('./bastionSshExecutor.js')._internal.callBastion,
    mintGrantForCtx: () => require('./bastionSshExecutor.js')._internal.mintGrantForCtx,
    withApprovalGate: () => require('./approvalGate.js').withApprovalGate,
    listFleetAgents: () => async () => {
      const r = await fetch(`http://127.0.0.1:${process.env.PORT || 9848}/api/v1/agents`, {
        headers: process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {},
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) throw new Error(`fleet list returned ${r.status}`);
      return (await r.json()).agents || [];
    },
  };
  const out = { ...deps };
  for (const k of Object.keys(lazy)) if (typeof out[k] !== 'function') out[k] = lazy[k]();
  if (!out.alerts) out.alerts = require('./wazuhAlerts.js');
  return out;
}

/** The Wazuh host named in the org's Wazuh credential (the same default WAZ-1 uses). No secret is read or kept. */
async function credentialHost(orgId, d) {
  const resolved = await d.resolveCredentialForAgent(orgId, 'argus', 'wazuh');
  const conn = require('./wazuhCredentials.js').resolveWazuhIndexerConnection(resolved, await require('./wazuhEnvScope.js').wazuhEnvForOrg(orgId, d));
  return conn && conn.host ? String(conn.host) : '';
}

async function resolveHostId(wanted, d) {
  const want = String(wanted || '').trim();
  let agents;
  try { agents = await d.listFleetAgents(); } catch (err) { return { error: failure('wazuh_fleet_unavailable', `The fleet host list could not be read: ${err.message}`) }; }
  if (!Array.isArray(agents) || agents.length === 0) return { error: failure('wazuh_fleet_not_loaded', 'The fleet host list came back empty (still loading, or no hosts registered). Retry in a minute.') };
  let id = resolveWazuhFleetHost(want, agents);
  if (!id && want) {
    let via = null;
    try { via = await d.resolveHost(want); } catch { via = null; }
    if (via && via !== want) id = resolveWazuhFleetHost(via, agents);
  }
  if (!id) return { error: failure('wazuh_host_not_in_fleet', `The Wazuh host ${want || '(unset)'} is not a registered fleet host, so it cannot be reached through Bastion.`) };
  return { id };
}

function parseMarkers(stdout) {
  const m = { installed: false, written: false, failed: null, backup: null };
  for (const raw of String(stdout || '').split('\n')) {
    const line = raw.trim();
    if (line === 'QUOX_HOOK_INSTALLED') m.installed = true;
    else if (line === 'QUOX_CONF_WRITTEN') m.written = true;
    else if (line.startsWith('QUOX_HOOK_FAILED=')) { const r = line.slice(17); m.failed = REASON_RE.test(r) ? r : 'unknown'; }
    else if (line.startsWith('QUOX_CONF_BACKUP=')) { const p = line.slice(17); if (BACKUP_RE.test(p)) m.backup = p; }
  }
  return m;
}

const FAILURE_WORDS = {
  bad_input: 'the install payload was not readable', bad_secret: 'the hook secret was refused', bad_hook_url: 'the hook URL was refused',
  bad_level: 'the level was refused', script_write: 'the custom-quox script could not be written (is there a wazuh group?)',
  conf_read: 'ossec.conf could not be read', backup: 'ossec.conf could not be backed up', no_ossec_config: 'ossec.conf has no <ossec_config> section',
  conf_invalid: 'the edited ossec.conf would not parse, so the original was kept', conf_write: 'ossec.conf could not be written, so the backup was restored',
  restart_failed: 'ossec.conf was updated but wazuh-manager did not accept the restart request', internal: 'the installer stopped unexpectedly',
};

function sudoRefused(r) {
  const e = String((r && (r.error || r.stderr)) || '');
  return /sudo/i.test(e) && /password is required|not allowed|not in the sudoers|a terminal is required/i.test(e);
}

/**
 * @param {{collector_url: string, level?: number|string, label?: string, host?: string, _approvalId?: string, _resumeToken?: string}} args
 * @param {object} ctx  { orgId, requestedBy, hitlApprovedItemId (on the approved resume), emitEnvelope? }
 * @param {object} [deps] injectable for tests
 */
async function installWazuhHook(args, ctx, deps = {}) {
  if (!ctx || !ctx.orgId) return failure('org_required', 'No organisation on this request');
  const d = defaults(deps);
  const a = args || {};

  const allowHttp = a.allow_http === true || a.allow_http === 'true';
  const base = normaliseCollectorUrl(a.collector_url, { allowHttp });
  if (!base) {
    if (/^\s*http:/i.test(String(a.collector_url || ''))) return invalid('plain http sends the hook secret unencrypted: it needs --allow-http (allow_http) and a private LAN IP address, otherwise use https');
    return invalid('collector_url must be an https base URL (or LAN http with --allow-http) with no credentials, path, query or fragment, for example https://quox.example:9848');
  }
  const level = normaliseLevel(a.level);
  if (level === null) return invalid(`level must be a whole number from ${MIN_LEVEL} to ${MAX_LEVEL}`);
  if (a.label !== undefined && a.label !== null && a.label !== '' && !LABEL_RE.test(String(a.label))) return invalid('label may use letters, digits and . _ : @ - (up to 80 characters, no spaces)');

  let wanted = typeof a.host === 'string' ? a.host.trim().slice(0, 200) : '';
  if (!wanted) {
    try { wanted = await credentialHost(ctx.orgId, d); } catch (err) {
      if (err && err.leaseBlocked) return failure('lease_required', 'A credential lease is required before the Wazuh credential can be read.');
      return failure('wazuh_credential_unavailable', 'The Wazuh credential could not be read from the vault.');
    }
  }
  if (!(await hostTransportPermitted(ctx.orgId, d))) return failure(HOST_TRANSPORT_NOT_PERMITTED, HOST_TRANSPORT_REFUSAL_DETAIL);
  const h = await resolveHostId(wanted, d);
  if (h.error) return h.error;
  const hostId = h.id;
  const label = a.label ? String(a.label) : defaultLabel(hostId);

  const gateInput = { host: hostId, collector_url: base, level, label };
  if (base.startsWith('http:')) gateInput.allow_http = true;
  if (a._approvalId) {
    gateInput._approvalId = a._approvalId;
    if (a._resumeToken) gateInput._resumeToken = a._resumeToken;
  }
  const gateCtx = { ...ctx, agentId: ctx.agentId || 'argus' };

  return d.withApprovalGate(TOOL, gateInput, async () => {
    // Only now, after a human approved: make or rotate the hook. The secret lives only in this closure.
    let hook; let rotated = false; let undo = () => {};
    try {
      const existing = d.alerts.listHooks(ctx.orgId).find((x) => x.label === label);
      if (existing) {
        const r = d.alerts.rotateHookWithUndo(ctx.orgId, existing.hookId);
        if (!r) return failure('store_unavailable', 'The existing hook could not be rotated.');
        hook = r; rotated = true; undo = r.undo;
      } else {
        hook = d.alerts.createHook(ctx.orgId, { label, createdBy: ctx.requestedBy || null, createdById: ctx.userId || null });
        undo = () => d.alerts.deleteHook(ctx.orgId, hook.hookId);
      }
    } catch {
      return failure('store_unavailable', 'The Wazuh hook store is unavailable.');
    }
    const rollback = () => { try { undo(); } catch { /* best effort; reported below */ } };
    const hookUrl = `${base}${hook.path}`;
    let stdin = JSON.stringify({ secret: hook.secret, hook_url: hookUrl, level });
    hook = { hookId: hook.hookId };

    let grant = null;
    try {
      grant = await d.mintGrantForCtx(gateCtx, { action: 'exec', command: HOOK_INSTALL_COMMAND, stdinSha256: sha256Hex(stdin), targets: [hostId] });
    } catch (err) {
      rollback();
      if (err && err.code === 'grant_mint_failed') return failure('grant_mint_failed', 'The approval could not be turned into a Bastion grant. Re-approve and retry.');
      throw err;
    }

    const put = await d.callBastion(hostId, HOOK_INSTALL_COMMAND, grant || undefined, 60000, { stdin });
    stdin = null;
    const facts = { hook_id: hook.hookId, host: hostId, level, label, rotated };
    if (put && put.error_code === 'bastion_stdin_unsupported') { rollback(); return failure('bastion_stdin_unsupported', 'Bastion on this install does not support secure secret delivery yet; update Bastion.'); }
    const mk = parseMarkers(put && put.stdout);

    if (mk.failed || !mk.installed || !put || put.success === false) {
      if (!mk.written) rollback();
      if (!mk.failed && sudoRefused(put)) return failure('wazuh_sudo_refused', 'The Bastion exec user on the Wazuh host cannot run sudo -n, so the integration could not be installed. The owner grants that user a narrow NOPASSWD rule for the Wazuh framework python.');
      const reason = mk.failed || 'no_result';
      const words = FAILURE_WORDS[reason] || `the install did not report success${put && Number.isFinite(put.exit_code) ? ` (exit ${put.exit_code})` : ''}`;
      return failure('wazuh_hook_install_failed', `The alert hook install on ${hostId} failed (${reason}): ${words}.${mk.written ? '' : ' The hook change was undone.'}`,
        { reason, host: hostId, backup: mk.backup, ...(mk.written ? { hook_id: hook.hookId, hook_url: hookUrl } : {}) });
    }

    const emit = d.emitEnvelope || (ctx.emitEnvelope ? (e) => ctx.emitEnvelope(e) : null);
    if (emit) {
      try {
        emit({ type: 'event', intent: INTENT, payload: { org_id: ctx.orgId, ...facts, backup: mk.backup, approval_id: a._approvalId || null, requested_by: ctx.requestedBy || null } });
      } catch { /* evidence only */ }
    }
    return {
      success: true, installed: true, ...facts, backup: mk.backup, hook_url: hookUrl, restart: 'queued',
      message: `${rotated ? 'Rotated' : 'Created'} hook ${hook.hookId} and installed the custom-quox integration on ${hostId} (ossec.conf backed up to ${mk.backup || 'a .bak-quox file'}); wazuh-manager is restarting. Alerts at level ${level} and above will be sent to ${hookUrl}.`,
    };
  }, gateCtx);
}

const WAZUH_HOOK_TOOLS = { wazuh_hooks_install: {
  name: 'wazuh_hooks_install',
  description: "Wire the Wazuh manager to Quox alert intake in one step: creates (or rotates) this org's Wazuh alert hook, installs the custom-quox integration on the Wazuh host, adds it to ossec.conf (backed up first) and restarts wazuh-manager. It files an approval first and returns pending; it runs only after a human approves. The hook secret is never shown. collector_url is the base URL the Wazuh manager reaches Quox on (no path).",
  input_schema: {
    type: 'object',
    properties: {
      collector_url: { type: 'string', description: 'Base URL of the Quox collector as the Wazuh manager reaches it, for example https://quox.example:9848 (http or https, no path).' },
      level: { type: 'integer', minimum: MIN_LEVEL, maximum: MAX_LEVEL, description: 'Lowest Wazuh rule level sent to Quox. Default 7.' },
      label: { type: 'string', description: 'Hook label. A hook with this label is rotated instead of a second one being made. Default wazuh-<host>.' },
      host: { type: 'string', description: 'Optional: the Wazuh fleet host id. Defaults to the host in the Wazuh credential.' },
    },
    required: ['collector_url'],
  },
  execute: async (input, ctx = {}) => installWazuhHook(input || {}, ctx),
} };

// VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the approval card's grant_scope. The command is a constant and
// the host is the one the card names. stdin is NOT bound (stdin_unbound): the secret it carries is
// read or created only AFTER the human approves (just-in-time, never on the card), so its hash cannot
// be known when the card is filed. Command + host are still bound, and the mint is single use.
require('./grantScope.js').registerGrantScopeProvider(TOOL, (input) => {
  const e = require('./grantScope.js').execEntry(HOOK_INSTALL_COMMAND, [input.host], { stdin_unbound: true });
  return e ? [e] : null;
});

module.exports = {
  isLanAddress,
  WAZUH_HOOK_TOOLS, TOOL, INTENT, HOOK_INSTALL_COMMAND, HOOK_INSTALL_PY, CUSTOM_QUOX_SCRIPT, DEFAULT_LEVEL,
  normaliseCollectorUrl, normaliseLevel, parseMarkers, installWazuhHook,
};
