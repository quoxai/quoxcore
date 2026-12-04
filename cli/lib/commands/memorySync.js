/**
 * `quox memory sync`: also save agent file memory (Claude Code's
 * ~/.claude/projects/<slug>/memory/*.md) into Quox memory. ADDITIVE: the Claude
 * files are only read, never written, and a removed file never deletes a Quox
 * memory. Idempotent: each file has a stable source key
 * (claude-memory:<slug>/<file>) and a content hash; unchanged files are skipped,
 * changed files PATCH the same Quox memory. Files containing secret shapes are
 * refused (named, never echoed).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { secretKinds } from '../quoxon/secretShape.js';
import { resolveEndpoint } from '../api/endpoints.js';

const MAX_CONTENT = 20000;

/** Claude memory type -> closest Quox memory type (the API accepts fact, preference, decision, observation, entity). */
export function quoxTypeFor(claudeType) {
  switch (String(claudeType || '').toLowerCase()) {
    case 'user': return 'preference';
    case 'feedback': return 'decision';
    case 'project': return 'fact';
    case 'reference': return 'fact';
    default: return 'observation';
  }
}

const unquote = (v) => String(v ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');

/** -> { name, description, type, body } from a Claude memory file (frontmatter optional). */
export function parseMemoryFile(text, fallbackName = '') {
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  let front = '';
  let body = src;
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  if (m) { front = m[1]; body = src.slice(m[0].length); }
  const out = { name: '', description: '', type: '' };
  let inMeta = false;
  for (const raw of front.split('\n')) {
    const top = raw.match(/^([A-Za-z_]+):\s*(.*)$/);
    if (top) {
      inMeta = top[1] === 'metadata';
      if (top[1] === 'name') out.name = unquote(top[2]);
      else if (top[1] === 'description') out.description = unquote(top[2]);
      else if (top[1] === 'type') out.type = unquote(top[2]);
      continue;
    }
    const nested = raw.match(/^\s+type:\s*(.*)$/);
    if (inMeta && nested) out.type = unquote(nested[1]);
  }
  return { name: out.name || fallbackName, description: out.description, type: out.type, body: body.trim() };
}

/** Stable key: claude-memory:<project slug>/<file>. */
export function sourceKeyFor(file) {
  const abs = resolve(file);
  const parts = abs.split('/');
  const mi = parts.lastIndexOf('memory');
  const slug = mi > 0 ? parts[mi - 1] : createHash('sha256').update(dirname(abs)).digest('hex').slice(0, 8);
  const rel = mi >= 0 ? parts.slice(mi + 1).join('/') : basename(abs);
  return `claude-memory:${slug}/${rel}`;
}

/** Default memory dir for a cwd: ~/.claude/projects/<cwd with non-alnum -> '-'>/memory. */
export function defaultMemoryDir(cwd = process.cwd()) {
  return join(homedir(), '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), 'memory');
}

/** Expand dirs to their *.md files; MEMORY.md (the index) is skipped. */
export function expandPaths(paths) {
  const files = [];
  for (const p of paths) {
    const abs = resolve(p);
    if (!existsSync(abs)) { files.push({ file: abs, missing: true }); continue; }
    if (statSync(abs).isDirectory()) {
      for (const f of readdirSync(abs).sort()) if (f.endsWith('.md')) files.push({ file: join(abs, f) });
    } else files.push({ file: abs });
  }
  return files.filter((f) => f.missing || basename(f.file) !== 'MEMORY.md');
}

const statePathDefault = () => join(homedir(), '.quox', 'memory-sync-state.json');
function loadState(p) { try { return JSON.parse(readFileSync(p, 'utf8')) || {}; } catch { return {}; } }
function saveState(p, state) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, p);
}

/**
 * Sync files into Quox memory. client = the CLI http client; post/patch/get go to
 * the memory service paths. Returns [{ file, key, name, action, id?, kinds?, error? }]
 * where action is created | updated | unchanged | refused | missing | error | would-create | would-update.
 */
export async function syncMemoryFiles({ client, orgId = 'default', files, dryRun = false, statePath = statePathDefault(), memoryEp }) {
  const state = loadState(statePath);
  const mine = (state[orgId] ||= {});
  let remote; // lazily loaded recovery index: source_key -> {id, hash}
  const recover = async (key) => {
    if (!remote) {
      remote = {};
      try {
        const data = await client.get(memoryEp.path, { service: memoryEp.service, query: { limit: 1000 } });
        for (const m of (data?.memories || [])) {
          const sk = m?.metadata?.source_key;
          if (sk) remote[sk] = { id: m.id, hash: m.metadata.content_hash };
        }
      } catch { /* recovery is best effort; worst case a first-time key creates */ }
    }
    return remote[key];
  };

  const results = [];
  for (const entry of files) {
    const { file } = entry;
    const key = sourceKeyFor(file);
    if (entry.missing) { results.push({ file, key, name: basename(file), action: 'missing' }); continue; }
    let text;
    try { text = readFileSync(file, 'utf8'); } catch (e) { results.push({ file, key, name: basename(file), action: 'error', error: e.message }); continue; }
    const parsed = parseMemoryFile(text, basename(file, '.md'));
    const kinds = secretKinds(text, { precise: true });
    if (kinds.length) { results.push({ file, key, name: parsed.name, action: 'refused', rule: kinds[0], kinds }); continue; }
    let content = [parsed.name, parsed.description].filter(Boolean).join(': ');
    content = (content ? content + '\n\n' : '') + parsed.body;
    content = content.slice(0, MAX_CONTENT);
    const hash = createHash('sha256').update(content + '\0' + parsed.type).digest('hex');
    const known = mine[key] || await recover(key);
    if (known && known.hash === hash) { mine[key] = { id: known.id, hash }; results.push({ file, key, name: parsed.name, action: 'unchanged', id: known.id }); continue; }
    const metadata = { source: 'claude-memory', source_key: key, content_hash: hash, source_file: basename(file), claude_type: parsed.type || null };
    const tags = ['claude-memory', ...(parsed.type ? [`claude-memory:${parsed.type}`] : [])];
    if (dryRun) { results.push({ file, key, name: parsed.name, action: known ? 'would-update' : 'would-create', id: known?.id }); continue; }
    try {
      let id = known?.id;
      let action = 'created';
      if (id) {
        try {
          // quox#1979: resolve through the endpoint map so the id passes the path guard.
          const updateEp = resolveEndpoint('memory.update', { id });
          await client.patch(updateEp.path, { service: updateEp.service, body: { content, tags, metadata } });
          action = 'updated';
        } catch (e) {
          if (e?.status !== 404) throw e;
          id = null; // the Quox memory was removed; make a fresh one
        }
      }
      if (!id) {
        const created = await client.post(memoryEp.path, { service: memoryEp.service, body: { type: quoxTypeFor(parsed.type), content, tags, metadata } });
        id = created?.id || created?.memory?.id || null;
      }
      if (id) mine[key] = { id, hash };
      results.push({ file, key, name: parsed.name, action, id });
    } catch (e) {
      results.push({ file, key, name: parsed.name, action: 'error', error: e?.message || String(e) });
    }
  }
  if (!dryRun) { try { saveState(statePath, state); } catch { /* state is a cache; recovery covers it */ } }
  return results;
}
