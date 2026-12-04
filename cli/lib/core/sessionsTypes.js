/**
 * QUOXIDENTITY AS-22 (owner: "Sometimes I just want my dev stream sessions only, not 63 other agent sessions"):
 * every sessions row has a TYPE, derived automatically (nobody tags):
 *   stream  a dev stream session: its status names a stream, or its name is a QuoxPlan stream id
 *   crew    one of the standing crew sessions (QUOXON, VULCAN, SEER ...)
 *   agent   started by an agent, a loop or a supervisor, or a chat with an agent
 *   adhoc   everything else
 * First match wins, in this order: a person's override (`quox sessions type set`), crew, stream, agent, adhoc.
 *
 * Pure helpers, plus the small local override file (~/.quox/session-types.json). Known gap: the override is LOCAL
 * to this machine. The register's only writable per-row route (`quox sessions status set`) writes a session's OWN
 * row, never another session's, so a server-side override needs a new collector route (not added here).
 */
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SESSION_TYPES = ['stream', 'crew', 'agent', 'adhoc'];
/** The standing crew sessions (matched case-insensitively). ctx.crew replaces this list. */
export const DEFAULT_CREW = Object.freeze(['QUOXON', 'OCULUS', 'VULCAN', 'SEER', 'HYPERION', 'SCOUT', 'SULLY', 'HERALD']);
/** What plain `quox sessions` and `/sessions` show: the others fold into the footer. */
export const DEFAULT_VIEW_TYPES = Object.freeze(['stream', 'crew']);
/** One plain glyph per type, distinct from the status glyphs (● ⏸ ○ ✖). */
export const TYPE_GLYPH = Object.freeze({ stream: '◆', crew: '★', agent: '◎', adhoc: '·' });

const WORDS = {
  stream: 'stream', streams: 'stream',
  crew: 'crew', crews: 'crew',
  agent: 'agent', agents: 'agent',
  adhoc: 'adhoc', adhocs: 'adhoc', 'ad-hoc': 'adhoc', other: 'adhoc', others: 'adhoc',
};
/** A typed word -> its type, or null. Plurals are fine (`streams`, `agents`). */
export const parseTypeWord = (w) => WORDS[String(w ?? '').trim().toLowerCase()] || null;

/**
 * --type values (repeatable, or comma separated) -> { types } (in SESSION_TYPES order, no repeats) | { error }.
 * Nothing given -> { types: null } (the caller's default).
 */
export function parseTypes(values) {
  const list = (Array.isArray(values) ? values : values == null ? [] : [values])
    .flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
  if (!list.length) return { types: null };
  const got = new Set();
  for (const w of list) {
    const t = parseTypeWord(w);
    if (!t) return { error: `"${w.slice(0, 40)}" is not a session type: use ${SESSION_TYPES.join(', ')}.` };
    got.add(t);
  }
  return { types: SESSION_TYPES.filter((t) => got.has(t)) };
}

const lc = (v) => String(v ?? '').trim().toLowerCase();
const AGENT_KINDS = new Set(['objective', 'loop', 'workflow', 'resident']);
const AGENT_ORIGINS = new Set(['agent', 'loop', 'supervisor']);

/**
 * The context, normalised once per listing (never per row): crew and stream ids lower-cased, overrides by
 * lower-case name, statusStreams (lower-case session name -> its status stream, from the register). Safe to pass
 * an already-normalised context again.
 */
export function typeContext(ctx = {}) {
  if (ctx && ctx.normalised) return ctx;
  const c = ctx || {};
  const toSet = (v) => new Set([...(v instanceof Set || Array.isArray(v) ? v : [])].map(lc).filter(Boolean));
  const overrides = new Map();
  const o = c.overrides instanceof Map ? Object.fromEntries(c.overrides) : (c.overrides || {});
  for (const [k, v] of Object.entries(o)) if (SESSION_TYPES.includes(v)) overrides.set(lc(k), v);
  const statusStreams = new Map();
  const ss = c.statusStreams instanceof Map ? c.statusStreams : new Map(Object.entries(c.statusStreams || {}));
  for (const [k, v] of ss) if (v) statusStreams.set(lc(k), String(v));
  return { normalised: true, crew: toSet(c.crew || DEFAULT_CREW), streamIds: toSet(c.streamIds), overrides, statusStreams };
}

// A holder that is a session NAME: plain words, not a prefixed id (resident:...) and not carrying a UUID (a chat id).
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const isSessionName = (v) => typeof v === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(v) && !UUID_RE.test(v) && !isClientHolder(v);
/**
 * A slot holder that is not a session a person names: a resident principal (resident:<host>), a chat id (a UUID) or
 * the bare client name `quox`. Such a slot row shows as `slot <name>` and is never a stream.
 */
export function isClientHolder(v) {
  const h = String(v ?? '').trim();
  return /^resident:/i.test(h) || UUID_RE.test(h) || h.toLowerCase() === 'quox';
}

/** The names a row answers to, in order: its own name, the session holding it (a slot), the slot it holds. */
function namesOf(row) {
  return [row.name, row.holder_session, row.slot].map(lc).filter(Boolean);
}

/**
 * row -> 'stream' | 'crew' | 'agent' | 'adhoc'. Fields read (all optional):
 *  - name, holder_session, slot: matched against overrides, the crew list and QuoxPlan stream ids;
 *  - stream, self_status.stream (a status stream on the row) and ctx.statusStreams (the register's, by name);
 *  - kind: objective, loop, workflow and resident rows are agent work; a conversation is agent when it has an agent;
 *  - origin (agent | loop | supervisor), supervisor (truthy) and registered_by (`agent:...`): started by an agent;
 *  - slot (a terminal row) or holder_session (a slot row): a named session holding a slot, not crew or agent, is a stream.
 */
export function sessionType(row, ctx = {}) {
  const r = row || {};
  const c = typeContext(ctx);
  const names = namesOf(r);
  for (const n of names) if (c.overrides.has(n)) return c.overrides.get(n);
  if (names.some((n) => c.crew.has(n))) return 'crew';
  const own = r.stream || (r.self_status && r.self_status.stream);
  if (own || names.some((n) => c.statusStreams.has(n) || c.streamIds.has(n))) return 'stream';
  if (AGENT_KINDS.has(r.kind)) return 'agent';
  if (r.kind === 'conversation' && r.agent) return 'agent';
  if (AGENT_ORIGINS.has(lc(r.origin)) || r.supervisor || /^agent:/.test(String(r.registered_by || ''))) return 'agent';
  if (r.kind === 'slot' && /^resident:/i.test(String(r.holder_session || ''))) return 'agent'; // a resident agent holds it
  // A named session that holds a slot (a terminal row's slot, or a slot row someone holds) is a dev stream session:
  // stream sessions hold their own slot (LADON holds ladon) and rarely set a status stream or match a stream id.
  if ((r.kind !== 'slot' && r.kind !== 'conversation' && r.name && r.slot) || (r.kind === 'slot' && isSessionName(r.holder_session))) return 'stream';
  return 'adhoc';
}

/** Counts by type of the given rows -> { stream, crew, agent, adhoc }. */
export function typeCounts(rows, ctx = {}) {
  const c = typeContext(ctx);
  const out = { stream: 0, crew: 0, agent: 0, adhoc: 0 };
  for (const r of Array.isArray(rows) ? rows : []) out[sessionType(r, c)] += 1;
  return out;
}

const NOUN = { stream: ['stream', 'streams'], crew: ['crew', 'crew'], agent: ['agent', 'agents'], adhoc: ['adhoc', 'adhoc'] };
/** `12 streams · 5 crew · 46 agents · 3 adhoc`: only the types there are, singular or plural. '' when none. */
export function typeCountsText(counts = {}) {
  return SESSION_TYPES.filter((t) => counts[t] > 0).map((t) => `${counts[t]} ${NOUN[t][counts[t] === 1 ? 0 : 1]}`).join(' · ');
}

/**
 * The one footer line of a typed listing: the counts, then (when some are hidden) how many and how to see them.
 * `12 streams · 5 crew · 46 agents · 3 adhoc · 49 hidden: /sessions all`
 */
export function typeFooterText(counts, { hidden = 0, allCmd = '/sessions all' } = {}) {
  const t = typeCountsText(counts);
  if (!t) return '';
  return hidden > 0 ? `${t} · ${hidden} hidden: ${allCmd}` : t;
}

/** The index with only the rows of these types (counts kept as the server sent them). types null: unchanged. */
export function filterIndexByTypes(index, types, ctx = {}) {
  if (!index || !Array.isArray(index.groups) || !Array.isArray(types)) return index;
  const c = typeContext(ctx);
  const want = new Set(types);
  return { ...index, groups: index.groups.map((g) => ({ ...g, rows: (g.rows || []).filter((r) => want.has(sessionType(r, c))) })).filter((g) => g.rows.length) };
}

/** The index with `type` on every row (for --json: additive, nothing filtered). */
export function withRowTypes(index, ctx = {}) {
  if (!index || !Array.isArray(index.groups)) return index;
  const c = typeContext(ctx);
  return { ...index, groups: index.groups.map((g) => ({ ...g, rows: (g.rows || []).map((r) => ({ ...r, type: sessionType(r, c) })) })) };
}

// ---- the local override file -------------------------------------------------------------------------------

export const TYPES_PATH = () => path.join(os.homedir(), '.quox', 'session-types.json');
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** -> { [lower-case name]: type }. A missing or broken file is no overrides, never an error. */
export function readTypeOverrides({ fs = nodeFs, file = TYPES_PATH() } = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const t = j && typeof j.types === 'object' && j.types ? j.types : {};
    const out = {};
    for (const [k, v] of Object.entries(t)) if (NAME_RE.test(k) && SESSION_TYPES.includes(v)) out[lc(k)] = v;
    return out;
  } catch { return {}; }
}

function writeTypeOverrides(types, { fs = nodeFs, file = TYPES_PATH() } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, types }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * `quox sessions type set <name> <type>` / `quox sessions type clear <name>`. -> exit code; one line written.
 * io: { fs, file, write }.
 */
export function runTypeOverride(action, name, type, io = {}) {
  const write = io.write || ((s) => process.stdout.write(s));
  const usage = 'Usage: quox sessions type set <name> <stream|crew|agent|adhoc>  ·  quox sessions type clear <name>';
  if (action !== 'set' && action !== 'clear') { write(`${usage}\n`); return 2; }
  if (!NAME_RE.test(String(name || '')) || String(name).startsWith('-')) {
    write(`${name ? `"${String(name).slice(0, 40)}" is not a session name: letters, digits, . _ - only. ` : ''}${usage}\nNothing was changed.\n`);
    return 2;
  }
  const cur = readTypeOverrides(io);
  const key = lc(name);
  if (action === 'clear') {
    if (!(key in cur)) { write(`${name} has no type set here; it is worked out automatically.\n`); return 0; }
    delete cur[key];
    writeTypeOverrides(cur, io);
    write(`${name}: type cleared, worked out automatically again (this machine only).\n`);
    return 0;
  }
  const t = parseTypeWord(type);
  if (!t) { write(`${type ? `"${String(type).slice(0, 40)}" is not a session type. ` : ''}${usage}\nNothing was changed.\n`); return 2; }
  cur[key] = t;
  writeTypeOverrides(cur, io);
  write(`${name} is now ${t} (this machine only: ~/.quox/session-types.json).\n`);
  return 0;
}

/**
 * The type context for one listing, best effort: each read that fails is simply missing (never a failed list).
 * d: { streamIds?: async () => iterable of ids, register?: async () => [{ name, stream?, self_status? }],
 *      overrides?: () => { name: type }, crew?: string[] }.
 */
export async function loadTypeContext(d = {}) {
  const safe = async (f, dflt) => { try { return typeof f === 'function' ? (await f()) ?? dflt : dflt; } catch { return dflt; } };
  const [ids, reg, overrides] = await Promise.all([safe(d.streamIds, []), safe(d.register, []), safe(d.overrides, {})]);
  const statusStreams = new Map();
  for (const r of Array.isArray(reg) ? reg : []) {
    const s = (r && r.self_status && r.self_status.stream) || (r && r.stream);
    if (r && r.name && s) statusStreams.set(lc(r.name), String(s));
  }
  return typeContext({ streamIds: [...(ids || [])], statusStreams, overrides, ...(d.crew ? { crew: d.crew } : {}) });
}
