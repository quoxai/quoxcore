// TUI-STATUS: which REGISTERED server this quox runs on (the fleet host registry, `quox fleet hosts`).
// Pure matcher + a once-per-session resolver. Unregistered or any failure -> null: the status line shows nothing,
// and never the raw hostname (screenshots).
import os from 'node:os';

/** This machine's non-internal IPv4 addresses. */
export function localIps(ifaces = os.networkInterfaces()) {
  return Object.values(ifaces || {}).flat().filter(a => a && a.family === 'IPv4' && !a.internal).map(a => a.address);
}

const bare = (s) => String(s || '').toLowerCase().split('.')[0];

/** hosts: [{ id, ip, group }] -> { name, role } for the host matching this machine's hostname or IP, else null. */
export function matchServer(hosts, { hostname, ips = [] } = {}, registry) {
  if (!Array.isArray(hosts)) return null;
  const hn = bare(hostname);
  const mine = new Set(ips);
  const hit = hosts.find(h => h && h.id && hn && bare(h.id) === hn)
    || hosts.find(h => h && h.id && h.ip && h.ip !== '0.0.0.0' && mine.has(h.ip));
  if (!hit) return null;
  // DEVFLEET: with a registry the role is the server's PURPOSE (e.g. "main dev"), never the Bastion group; no entry -> nothing.
  if (registry !== undefined) { const p = registry?.servers?.[hit.id]?.purpose; return { name: String(hit.id), role: p ? String(p) : null }; }
  return { name: String(hit.id), role: hit.group ? String(hit.group) : null };
}

/** The profile's instance host when it is NOT this machine (a remote instance), else null. */
export function remoteHost(url, { hostname, ips = [] } = {}) {
  let h;
  try { h = new URL(url).hostname.toLowerCase(); } catch { return null; }
  if (!h || h === 'localhost' || h === '::1' || h === '[::1]' || h.startsWith('127.') || mine(h, ips) || bare(h) === bare(hostname)) return null;
  return h;
}
function mine(h, ips) { return ips.includes(h); }

/** -> { name, role, remote } | null. Never throws; `listHosts` is async () => hosts[]. */
export async function resolveServerChip({ listHosts, hostname = os.hostname(), ips = localIps(), url = null, registry } = {}) {
  try {
    const m = matchServer(await listHosts(), { hostname, ips }, registry);
    if (!m) return null;
    return { ...m, remote: url ? remoteHost(url, { hostname, ips }) : null };
  } catch { return null; }
}
