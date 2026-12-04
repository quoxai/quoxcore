// DEVFLEET: the dev-server list behind `quox server list|go|mark` and the TUI /server picker.
// A dev server is a Bastion host (`quox fleet hosts`) that has a local entry in dev-servers.json
// (purpose, and optionally project, repo, workdir, ci, user, jump). Bastion supplies address + state;
// the entry supplies what the server is FOR. Pure functions here; the file read/write is the only IO.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { matchServer, localIps } from '../quoxon/serverChip.js';
import { resolveEndpoint } from '../api/endpoints.js';

const FIELDS = ['purpose', 'project', 'repo', 'workdir', 'ci', 'user', 'jump', 'lastDeploy'];
const SAFE = /^[A-Za-z0-9._@:\/~+-]+$/;

export function registryPath(env = process.env) {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'quox', 'dev-servers.json');
}

/** -> { servers: { [name]: entry } }; a missing file is empty, a corrupt one throws (never clobbered). */
export function readRegistry(path = registryPath()) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { servers: {} }; throw e; }
  const j = JSON.parse(raw);
  const reg = { servers: j && typeof j.servers === 'object' && j.servers ? j.servers : {}, defaults: j && typeof j.defaults === 'object' && j.defaults ? j.defaults : {} };
  // from_server: this cache is a copy of some org's server-side registry, not entries made on this machine.
  if (j && j.from_server === true) reg.from_server = true;
  return reg;
}

/** Additive upsert of one server's entry; unspecified fields are kept. Atomic write. */
export function markServer(name, fields, path = registryPath()) {
  if (!name || !SAFE.test(name)) throw new Error(`invalid server name: ${name}`);
  const reg = readRegistry(path);
  const next = { ...(reg.servers[name] || {}) };
  for (const k of FIELDS) if (fields[k] != null && fields[k] !== '') next[k] = String(fields[k]);
  reg.servers[name] = next;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  return next;
}

function writeCache(reg, path) {
  reg = { ...reg, from_server: true }; // every cache write is a server copy (loadRegistry, saveServer)
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(reg, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

const pickFields = (e) => Object.fromEntries(FIELDS.filter(k => e && e[k] != null && e[k] !== '').map(k => [k, String(e[k])]));

/**
 * The registry lives SERVER-SIDE (org-scoped, collector); the local file is an offline cache only.
 * -> { servers, source: 'server' | 'cache', migrated }. A good server read refreshes the cache. If the server
 * has no entries and the cache has some, they are uploaded once (migration). Unreachable or a non-registry
 * answer -> the cache (a corrupt cache throws, never clobbered).
 */
export async function loadRegistry({ client, path = registryPath() } = {}) {
  let remote = null;
  let defaults = {}; // local-only preferences (e.g. defaults.jump, the ssh ProxyJump alias): never uploaded, kept across cache refreshes
  try { defaults = readRegistry(path).defaults; } catch { /* corrupt cache: no local defaults */ }
  try {
    const ep = resolveEndpoint('devServerRegistry.list');
    const d = await client.get(ep.path, { service: ep.service, retries: 0, timeout: 5000 });
    if (d && typeof d.servers === 'object' && d.servers && !Array.isArray(d.servers)) remote = d.servers;
  } catch { /* offline: fall back to the cache */ }
  if (!remote) return { servers: readRegistry(path).servers, defaults, source: 'cache', migrated: 0 };
  let migrated = 0;
  let intact = true;
  if (!Object.keys(remote).length) {
    let local = {};
    // SDK-TEAM (FND_01M7DDA6R8F8Y6F8DAE7J85778): the cache is machine-wide and holds whichever org was read last.
    // A server copy is never "migrated": that uploaded one org's servers into another org's empty registry.
    try { const c = readRegistry(path); if (!c.from_server) local = c.servers; } catch { /* unreadable cache: nothing to migrate */ }
    for (const [name, e] of Object.entries(local)) {
      try {
        const ep = resolveEndpoint('devServerRegistry.put', { name });
        await client.put(ep.path, { service: ep.service, body: pickFields(e) });
        remote[name] = pickFields(e); migrated++;
      } catch { intact = false; break; /* the cache keeps what did not upload; the next read retries */ }
    }
    // A failed upload must never be followed by a cache overwrite: the cache is then the only copy.
    if (!intact) return { servers: { ...local, ...remote }, defaults, source: 'cache', migrated };
  }
  try { writeCache({ servers: remote, defaults }, path); } catch { /* cache is best effort */ }
  return { servers: remote, defaults, source: 'server', migrated };
}

/** Upsert one entry on the server (additive), then refresh the cache. Offline -> throws, nothing written. */
export async function saveServer({ client, name, fields, path = registryPath() }) {
  if (!name || !SAFE.test(name)) throw new Error(`invalid server name: ${name}`);
  const ep = resolveEndpoint('devServerRegistry.put', { name });
  let r;
  try { r = await client.put(ep.path, { service: ep.service, body: pickFields(fields) }); }
  catch (e) { throw new Error(`could not save to the Quox server (${e?.message || 'failed'}); nothing was recorded`); }
  let entry = r && r.entry && typeof r.entry === 'object' ? pickFields(r.entry) : null;
  if (!entry) { try { entry = markServer(name, fields, path); } catch { entry = pickFields(fields); } }
  else { try { const reg = readRegistry(path); reg.servers[name] = entry; writeCache(reg, path); } catch { /* cache is best effort */ } }
  return entry;
}

/** Delete one entry from the org's server-side registry, then from the cache. Offline -> throws, nothing changed. */
export async function removeServer({ client, name, path = registryPath() }) {
  if (!name || !SAFE.test(name) || name.includes('..')) throw new Error(`invalid server name: ${name}`);
  const ep = resolveEndpoint('devServerRegistry.remove', { name });
  let r;
  try { r = await client.delete(ep.path, { service: ep.service }); }
  catch (e) { throw new Error(`could not reach the Quox server (${e?.message || 'failed'}); nothing was removed`); }
  try { const reg = readRegistry(path); if (name in reg.servers) { delete reg.servers[name]; writeCache(reg, path); } } catch { /* cache is best effort */ }
  return { name, removed: Boolean(r && r.removed) };
}

/** Bastion host list + registry -> rows for each registered server. `here` = { hostname, ips }. */
export function buildRows(hosts, registry, here = {}) {
  const list = Array.isArray(hosts) ? hosts : [];
  const me = matchServer(list, here);
  return Object.entries(registry?.servers || {}).map(([name, e]) => {
    const h = list.find(x => x && x.id === name) || null;
    return {
      name, purpose: e.purpose || null, project: e.project || null, repo: e.repo || null, workdir: e.workdir || null,
      ci: e.ci || null, lastDeploy: e.lastDeploy || null,
      ip: h?.ip || null,
      registered: Boolean(h),
      reachable: h ? (h.status?.state ?? h.state) === 'active' : false,
      current: Boolean(me && me.name === name),
      user: e.user || null, jump: e.jump || null, defaultJump: registry?.defaults?.jump || null
    };
  });
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * What `go` will run. -> { error } | { local: true, cmd, args, cwd, text } | { cmd:'ssh', args, text }.
 * Remote: the user's own ssh config/keys via the jump host alias; nothing is copied anywhere.
 */
export function planGo(row) {
  if (!row) return { error: 'unknown server' };
  if (!row.registered) return { error: `${row.name} is not in the Bastion host registry (quox fleet hosts), so go cannot reach it` };
  if (!row.reachable) return { error: `${row.name} is not reachable according to the Bastion registry; try: quox fleet ping ${row.name}` };
  if (row.current) {
    const cwd = row.workdir || process.cwd();
    return { local: true, cmd: 'quox', args: [], cwd, text: `cd ${cwd} && quox   (this is ${row.name}; local)` };
  }
  if (!row.ip) return { error: `${row.name} has no address in the Bastion registry` };
  const target = `${row.user || 'control'}@${row.ip}`;
  const remote = `${row.workdir ? `cd ${shq(row.workdir)} && ` : ''}exec quox`;
  const jump = row.jump || row.defaultJump || null; // a per-server --jump, else the registry's defaults.jump, else a direct ssh
  const args = ['-t', ...(jump ? ['-o', `ProxyJump=${jump}`] : []), target, remote];
  return { cmd: 'ssh', args, text: `ssh ${args.slice(0, 4).join(' ')} ${shq(remote)}` };
}

export const hereIdentity = () => ({ hostname: hostname(), ips: localIps() });
