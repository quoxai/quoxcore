/**
 * `quox shortcut add|remove` (QUOXON-Q): a short command (default `q`) that is a symlink to this quox.
 *
 * Rules: never shadow an existing command (a `q` already on PATH that is not ours is refused and named);
 * a user-writable directory only (the one quox lives in, else ~/.local/bin); no sudo; no shell rc edits (a symlink
 * works in every shell and script); idempotent; remove only ever removes a link that points at this quox.
 * Local only: nothing is sent anywhere.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_NAME = 'q';
export const NAME_OK = /^[A-Za-z][A-Za-z0-9_.-]{0,30}$/;
export const QUOX_ENTRY = fileURLToPath(new URL('../../bin/quox.js', import.meta.url));

const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const isExec = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };
const writable = (d) => { try { fs.accessSync(d, fs.constants.W_OK); return fs.statSync(d).isDirectory(); } catch { return false; } };
const pathDirs = (env) => String(env.PATH || '').split(path.delimiter).filter(Boolean);

/** `command -v name` over PATH -> the first executable path, or null. */
export function whichOnPath(name, env = process.env) {
  for (const d of pathDirs(env)) { const p = path.join(d, name); if (isExec(p)) return p; }
  return null;
}

/** Where the link goes: { dir, onPath, target }. target is what `q` will point at. */
export function planShortcut({ env = process.env, home = os.homedir(), entry = QUOX_ENTRY } = {}) {
  const realEntry = real(entry) || entry;
  const quoxOnPath = whichOnPath('quox', env);
  // The `quox` on PATH may be a wrapper script rather than a link to this entry: it is still "this quox".
  const onPathReal = quoxOnPath;
  const target = onPathReal || realEntry;
  const reals = new Set([realEntry, quoxOnPath && real(quoxOnPath)].filter(Boolean));
  const dirs = pathDirs(env).map(d => path.resolve(d));
  const local = path.join(home, '.local', 'bin');
  const cands = [];
  if (onPathReal) cands.push(path.dirname(onPathReal));
  cands.push(local);
  const dir = cands.find(writable) || (fs.existsSync(local) ? null : local);
  return { dir, onPath: dir ? dirs.includes(path.resolve(dir)) : false, target, realEntry, reals };
}

const ours = (p, reals) => { try { return fs.lstatSync(p).isSymbolicLink() && reals.has(real(p)); } catch { return false; } };

/** -> { ok, status: 'created'|'exists'|'refused'|'error', message, link?, onPath? } */
export function addShortcut({ name = DEFAULT_NAME, env = process.env, home = os.homedir(), entry = QUOX_ENTRY } = {}) {
  if (!NAME_OK.test(name)) return { ok: false, status: 'error', message: `"${name}" is not a usable command name (letters, digits, _ . -, starting with a letter).` };
  const plan = planShortcut({ env, home, entry });
  const found = whichOnPath(name, env);
  if (found && plan.reals.has(real(found))) return { ok: true, status: 'exists', link: found, message: `${name} already runs quox (${found}). Nothing changed.` };
  if (found) return { ok: false, status: 'refused', message: `Not created: "${name}" already runs ${found}. Quox never shadows an existing command. Pick another name with: quox shortcut add --name <name>` };
  if (!plan.dir) return { ok: false, status: 'error', message: 'No writable directory for the link (tried the one quox lives in and ~/.local/bin). Nothing changed.' };
  const link = path.join(plan.dir, name);
  if (ours(link, plan.reals)) return { ok: true, status: 'exists', link, onPath: plan.onPath, message: `${name} already points at quox (${link}).${plan.onPath ? '' : ` ${plan.dir} is not on your PATH, so ${name} will not run yet.`}` };
  let present = false;
  try { fs.lstatSync(link); present = true; } catch { /* free */ }
  if (present) return { ok: false, status: 'refused', message: `Not created: ${link} already exists and is not a link to quox. Left alone.` };
  try {
    fs.mkdirSync(plan.dir, { recursive: true });
    fs.symlinkSync(plan.target, link);
  } catch (e) { return { ok: false, status: 'error', message: `Could not create ${link}: ${e.message}` }; }
  const warn = plan.onPath ? '' : ` ${plan.dir} is not on your PATH, so ${name} will not run until you add it.`;
  return { ok: true, status: 'created', link, onPath: plan.onPath, message: `Created ${link} -> ${plan.target}.${warn}` };
}

/** Removes the link only if it points at this quox. */
export function removeShortcut({ name = DEFAULT_NAME, env = process.env, home = os.homedir(), entry = QUOX_ENTRY } = {}) {
  if (!NAME_OK.test(name)) return { ok: false, status: 'error', message: `"${name}" is not a usable command name.` };
  const plan = planShortcut({ env, home, entry });
  const dirs = [...new Set([...(plan.dir ? [plan.dir] : []), ...pathDirs(env), path.join(home, '.local', 'bin')])];
  for (const d of dirs) {
    const link = path.join(d, name);
    if (ours(link, plan.reals)) {
      try { fs.unlinkSync(link); } catch (e) { return { ok: false, status: 'error', message: `Could not remove ${link}: ${e.message}` }; }
      return { ok: true, status: 'removed', link, message: `Removed ${link}.` };
    }
  }
  const other = whichOnPath(name, env);
  return { ok: true, status: 'none', message: other ? `Nothing removed: ${name} (${other}) is not a link to quox, so it is left alone.` : `Nothing to remove: no ${name} link to quox found.` };
}
