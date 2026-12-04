/**
 * ONBOARD-P1: per-profile trust for a server's own certificate (`quox connect`).
 *
 * A new QuoxCORE serves a self-signed edge certificate. The sanctioned fix is to trust THAT certificate, for the
 * profile that talks to that server, and nowhere else. This module:
 *   - reads the certificate chain a server presents (a handshake only: nothing is ever sent over it, the
 *     certificate is shown to the user and trusted only after they say yes),
 *   - refuses what trusting cannot fix (expired, wrong name),
 *   - stores the PEM under ~/.config/quox/certs/<profile>.pem and records it on the profile as `caCert`,
 *   - makes later requests for that profile trust it: bin/quox.js re-runs itself once with NODE_EXTRA_CA_CERTS
 *     set to the profile's file (Node 20 has no per-request CA for the built-in fetch). The global environment
 *     is never touched, and TLS verification is never turned off.
 */
import tls from 'node:tls';
import https from 'node:https';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, chmodSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { getConfigDir, getConfigFile, resolveProfileFlagFromArgv } from './config.js';

const CODES_TRUST_CAN_FIX = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']);
export const isTrustFixable = (code) => CODES_TRUST_CAN_FIX.has(code);

const TLS_SENTENCE_CODES = new Set([...CODES_TRUST_CAN_FIX, 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']);
/**
 * H4: one plain sentence for a TLS certificate failure, with the fix. undici reports all of these as a bare
 * "fetch failed". -> null when `code` is not a certificate-trust code.
 * A self-signed or unknown-issuer certificate is fixed by trusting it for one profile; an expired or wrong-name
 * certificate is NOT (trusting a file would not cure it), so those say what does.
 */
export function tlsFailureSentence(code, url) {
  if (!TLS_SENTENCE_CODES.has(code)) return null;
  if (code === 'CERT_HAS_EXPIRED') return `${url} presents a certificate that has expired (${code}). Trusting it would not help: the server needs a new certificate.`;
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return `${url} presents a certificate that does not name the address you used (${code}). Use an address the certificate names; trusting it would not help.`;
  return `${url} presents a certificate this machine does not trust: it is self-signed or its issuer is unknown (${code}). If this is your own server, check its fingerprint and trust it for one profile only: quox connect ${url} --trust-cert`;
}

export const certDir = () => join(getConfigDir(), 'certs');
const safeName = (profile) => String(profile).replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '_');
export const certPathFor = (profile) => join(certDir(), `${safeName(profile)}.pem`);

/** A short, filesystem- and shell-safe profile name derived from a server URL (203.0.113.10:3000 -> 203-0-113-10). */
export function profileNameForUrl(url) {
  try { return new URL(url).hostname.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'server'; } catch { return 'server'; }
}

const pemOf = (der) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
export const fingerprint256 = (der) => createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g).join(':');

/**
 * Read the certificate chain `url` presents. -> { host, port, chain: [{ subject, issuer, validFrom, validTo, san,
 * fingerprint256, pem, isCA, selfSigned }], leaf } . Throws a plain Error when there is no TLS answer.
 * The handshake runs with chain validation off ONLY so the certificate can be read; the socket is destroyed
 * before any byte of application data, so nothing is trusted and nothing is sent.
 */
export function readPeerChain(url, { timeout = 5000, connect = tls.connect } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') return Promise.reject(new Error('the address is not https://, so there is no certificate to trust'));
  const host = u.hostname;
  const port = Number(u.port || 443);
  return new Promise((resolve, reject) => {
    const isIp = /^[\d.]+$/.test(host) || host.includes(':');
    const sock = connect({ host, port, servername: isIp ? undefined : host, rejectUnauthorized: false, timeout }, () => {
      try {
        const peer = sock.getPeerCertificate(true);
        sock.destroy();
        if (!peer || !peer.raw) return reject(new Error('the server presented no certificate'));
        const seen = new Set();
        const chain = [];
        for (let c = peer; c && c.raw && !seen.has(c.fingerprint256); c = c.issuerCertificate) {
          seen.add(c.fingerprint256);
          let isCA = false;
          try { isCA = Boolean(new X509Certificate(c.raw).ca); } catch { /* unreadable: not a CA */ }
          const fp = fingerprint256(c.raw);
          chain.push({
            subject: c.subject?.CN || Object.values(c.subject || {}).join(' ') || '(no subject)',
            issuer: c.issuer?.CN || Object.values(c.issuer || {}).join(' ') || '(no issuer)',
            validFrom: c.valid_from, validTo: c.valid_to, san: c.subjectaltname || '',
            fingerprint256: fp, pem: pemOf(c.raw), isCA,
            selfSigned: JSON.stringify(c.subject) === JSON.stringify(c.issuer)
          });
        }
        resolve({ host, port, chain, leaf: peer });
      } catch (e) { sock.destroy(); reject(e); }
    });
    sock.on('error', (e) => reject(Object.assign(new Error(e.message), { code: e.code })));
    sock.on('timeout', () => { sock.destroy(); reject(Object.assign(new Error(`no answer within ${Math.round(timeout / 1000)} s`), { code: 'TIMEOUT' })); });
  });
}

/** Trusting a certificate only fixes an untrusted-but-valid one. -> null when fine, else the reason it cannot be trusted. */
export function untrustableReason(peer, host, { now = Date.now(), checkServerIdentity = tls.checkServerIdentity } = {}) {
  const from = Date.parse(peer.leaf?.valid_from), to = Date.parse(peer.leaf?.valid_to);
  if (Number.isFinite(to) && to < now) return `its certificate expired on ${peer.leaf.valid_to}. Trusting it would not help; the server needs a new certificate.`;
  if (Number.isFinite(from) && from > now) return `its certificate is not valid until ${peer.leaf.valid_from} (check this machine's clock).`;
  const err = checkServerIdentity(host, peer.leaf);
  if (err) return `its certificate does not name ${host} (${(peer.leaf?.subjectaltname || 'no names').replace(/IP Address:/g, '')}). Trusting it would not help; use an address the certificate names.`;
  return null;
}

/** The card the user compares with `quox server status` on the server. */
export function certCard(url, peer) {
  const leaf = peer.chain[0];
  const lines = [
    `${url} presents this certificate:`,
    `  Subject      ${leaf.subject}`,
    `  Issuer       ${leaf.selfSigned ? `${leaf.issuer} (self-signed)` : leaf.issuer}`,
    `  Names        ${leaf.san.replace(/IP Address:/g, 'IP:') || '(none listed)'}`,
    `  Valid        ${leaf.validFrom} to ${leaf.validTo}`,
    `  SHA256       ${leaf.fingerprint256}`
  ];
  for (const c of peer.chain.slice(1)) lines.push(`  Signed by    ${c.subject}  SHA256 ${c.fingerprint256}`);
  lines.push('Compare the SHA256 with the one on the server (run `quox server status` there) before you trust it.');
  return lines.join('\n');
}

/** Write the chain's PEM for `profile` (0600 file in a 0700 directory). -> the path. */
export function storeProfileCert(profile, peer) {
  const dir = certDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort */ }
  const file = certPathFor(profile);
  writeFileSync(file, peer.chain.map((c) => c.pem).join(''), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
  return file;
}
export function removeProfileCert(profile) { try { unlinkSync(certPathFor(profile)); } catch { /* not there */ } }

/** A fetch-shaped function that trusts exactly `ca` (a PEM string) for this one request. For probeQuoxCore. */
export function fetchTrusting(ca, { request = https.request } = {}) {
  return (target, { signal, headers } = {}) => new Promise((resolve, reject) => {
    const req = request(target, { ca, headers, signal, method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => body });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** The CA file recorded on `profileName` in a parsed config object, if it exists on disk. */
export function profileCaPath(configData, profileName, { exists = existsSync } = {}) {
  const f = configData?.profiles?.[profileName]?.caCert;
  return typeof f === 'string' && f && exists(f) ? f : null;
}

/**
 * bin/quox.js calls this first. When the profile this run uses has a stored server certificate (and the user has
 * not set their own NODE_EXTRA_CA_CERTS), re-run the same command with NODE_EXTRA_CA_CERTS set to it, for this
 * process tree only. -> an exit code when it ran the command, or null (carry on in this process).
 */
export function reexecWithProfileTrust(argv, env = process.env, {
  readConfig = () => JSON.parse(readFileSync(getConfigFile(), 'utf8')),
  spawn = spawnSync, exists = existsSync, execPath = process.execPath, execArgv = process.execArgv, script = process.argv[1]
} = {}) {
  // A NODE_EXTRA_CA_CERTS the user set themselves always wins. One WE set (QUOX_PROFILE_TRUST_APPLIED names the file)
  // belongs to the profile that set it: a nested `quox -p other` must not inherit it.
  const ours = env.QUOX_PROFILE_TRUST_APPLIED && env.NODE_EXTRA_CA_CERTS === env.QUOX_PROFILE_TRUST_APPLIED;
  if (env.NODE_EXTRA_CA_CERTS && !ours) return null;
  let data;
  try { data = readConfig(); } catch { return null; }
  const name = resolveProfileFlagFromArgv(argv) || env.QUOX_PROFILE || data?.activeProfile;
  const ca = name ? profileCaPath(data, name, { exists }) : null;
  if (ours ? ca === env.NODE_EXTRA_CA_CERTS : !ca) return null; // already right, or nothing to apply
  const childEnv = { ...env };
  if (ca) { childEnv.NODE_EXTRA_CA_CERTS = ca; childEnv.QUOX_PROFILE_TRUST_APPLIED = ca; }
  else { delete childEnv.NODE_EXTRA_CA_CERTS; delete childEnv.QUOX_PROFILE_TRUST_APPLIED; }
  // Ctrl-C reaches the whole foreground group; the child handles it, this parent must outlive it to pass on the code.
  const hold = () => {};
  process.on('SIGINT', hold);
  try {
    const r = spawn(execPath, [...execArgv, script, ...argv], { stdio: 'inherit', env: childEnv });
    if (typeof r.status === 'number') return r.status;
    return r.signal === 'SIGINT' ? 130 : 1;
  } finally { process.removeListener('SIGINT', hold); }
}
