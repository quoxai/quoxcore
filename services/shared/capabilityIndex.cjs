'use strict';
/**
 * CLI-QUOXON-13 (Plan 3, capability discovery): ONE answer to "can Quox do X, and how?".
 *
 * QINTEL concluded email did not exist because readiness (`quox capabilities`), the command lookup
 * (quox_command_lookup) and proof state lived behind three separate calls. find(words) joins them per matrix
 * domain: title, owning QuoxPlan stream and agent, CLI leaves with their policy class, chat tools, slash
 * commands and plugins.
 *
 * Two parts, both pure, no dependencies, CommonJS so the collector can require() it and the ESM CLI can import it:
 *  - the word tokeniser of commandGuidance (services/collector/lib/commandGuidance.js imports it from here, so
 *    there is one stop-word, synonym and plural rule, not two matchers).
 *  - buildSnapshot(sources) + find(snapshot, words). The snapshot is built from the matrix snapshots already in
 *    the repo (docs/matrix/domains.json, sources/cli-tree.json, cli-leaf-policy.json, tools.json, slash.json,
 *    plugins.json) by scripts/matrix/capability-snapshot.mjs and vendored to cli/lib/quoxon/capabilitySnapshot.json.
 *
 * The CLI ships a byte-identical copy at cli/lib/quoxon/capabilityIndex.cjs (the CLI package cannot reach
 * services/); cli/test/quoxon/capabilityFind.test.js pins the two together.
 *
 * Honesty rules (Plan 3, "What NOT to do"):
 *  - a leaf's class is read from the leaf policy only, never inferred here.
 *  - readiness and proven are 'unknown' in the snapshot: live readiness and board proof state are joined later
 *    (P2), and the absence of proof never makes a capability "missing".
 *  - no match says "no capability matches ...; nearest: ...". It never says Quox cannot do it.
 */

// ---------------------------------------------------------------------------------------------------------------
// The tokeniser (moved verbatim from commandGuidance.js; its history notes travel with it).
// ---------------------------------------------------------------------------------------------------------------
const STOP = new Set(('a an the and or but if then so to of in on at by for with from as is are was were be it its this that i me my we our you your '
  + 'what which who how when where why can could would should will do does did please just also there here about into up out only one get give show tell ok '
  // QINTEL (main red 2026-11-23, qintelPlanReadsOffered): pronouns are not command words. 'them' scored a /sessions
  // match on a plan ask once that entry's detail named stream types, offering the lookup and pushing quoxplan_roadmaps out.
  + 'they them their '
  + 'yes no not said say it\'s im i\'m use using want need like let quox command commands cli tui terminal').split(/\s+/));
const SYN = {
  new: 'create', make: 'create', add: 'create', creat: 'create', created: 'create', creating: 'create', setup: 'create',
  join: 'checkout', claim: 'checkout', take: 'checkout', hold: 'checkout',
  remove: 'delete', rm: 'delete', del: 'delete',
  show: 'list', ls: 'list', view: 'list',
  // CONTACTS-Q 2026-11-23: "which calendars have I got connected" means the `connections` subcommand.
  connected: 'connection',
  slots: 'slot', agents: 'agent', approvals: 'approval', grants: 'grant', skills: 'skill',
  // #913: the roadmap is the `plan` CLI group; users say QuoxPlan, roadmap or stream.
  quoxplan: 'plan', roadmap: 'plan', stream: 'plan',
  // CONTACTS-Q 2026-11-19: users say ContactsQ for the `contacts` group (norm strips the plural, so map to 'contact').
  contactsq: 'contact',
  // INBOX-Q 2026-12-13 (gc-mail-withdraw-howto): users say InboxQ for the `mail` group. Plain 'inbox' is left alone:
  // `quox inbox` is the approvals inbox.
  inboxq: 'mail',
  // quox#1505: "I can't prove the engagement is witnessed" is about `verify` (no CLI leaf is named prove).
  prove: 'verify',
  // QINTEL 4a: the `investigate` group is asked for by its noun ("open an investigation", "list my investigations").
  investigation: 'investigate', investigating: 'investigate',
};
// quox#1505: "that new one" / "the new finding" is an adjective, not the verb create ("make a new slot" still is).
const ADJ_NEW = /\b(the|that|this|these|those|its|their|our|my|your|his|her)\s+new\b/gi;

/**
 * -> { norm, toks } bound to a CLI group check. isGroup(name) answers whether `quox <name>` is a real top-level
 * group; it decides whether a product name (quox + group) normalises to that group.
 */
function makeTokeniser({ isGroup = () => false } = {}) {
  function norm(w) {
    let s = String(w || '').toLowerCase();
    if (SYN[s]) return SYN[s];
    // SCOUT 2026-11-23: a product name is quox + its CLI group (QuoxSignal -> signal, QuoxLens -> lens). Only when that
    // group really exists in the command tree, so quoxify or quoxon stay as they are.
    if (s.length > 5 && s.startsWith('quox') && isGroup(s.slice(4))) return s.slice(4);
    if (s.length > 4 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
    return SYN[s] || s;
  }
  function toks(text) {
    return String(text || '').replace(ADJ_NEW, '$1').toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w && w.length > 1 && !STOP.has(w)).map(norm);
  }
  return { norm, toks };
}

// ---------------------------------------------------------------------------------------------------------------
// The snapshot.
// ---------------------------------------------------------------------------------------------------------------
const STALE_DAYS = 14;
const DESC_MAX = 160;
const clip = (s) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > DESC_MAX ? `${t.slice(0, DESC_MAX - 1)}…` : t; };
const rowsOf = (x) => (x && Array.isArray(x.rows) ? x.rows : []);

/**
 * sources: { domains (array), cliTree, leafPolicy, tools, slash, plugins } as parsed from docs/matrix.
 * -> { sources: {name: collected_at}, groups: [top-level CLI groups], domains: [...] } with every array sorted, so
 * the same inputs always give the same bytes.
 */
function buildSnapshot({ domains, cliTree, leafPolicy, tools, slash, plugins } = {}) {
  if (!Array.isArray(domains) || !domains.length) throw new Error('buildSnapshot: domains missing');
  const desc = new Map(rowsOf(cliTree).map((r) => [r.path, r.desc]));
  const leaves = [...rowsOf(leafPolicy), ...((leafPolicy && leafPolicy.groupActions) || [])];
  if (!leaves.length) throw new Error('buildSnapshot: leaf policy has no rows');
  const toolRows = rowsOf(tools);
  const slashById = new Map(rowsOf(slash).map((r) => [r.id, r]));
  const pluginById = new Map(rowsOf(plugins).map((r) => [r.id, r]));
  const groups = [...new Set(rowsOf(cliTree).map((r) => String(r.path).split(' ')[0]))].sort();
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const out = domains.map((d) => {
    const owned = new Set(d.cli || []);
    const re = d.tools && d.tools !== '^$' ? new RegExp(d.tools) : null;
    return {
      id: d.id,
      title: d.title,
      stream: d.stream === undefined ? null : d.stream,
      owner_agent: d.owner_agent === undefined ? null : d.owner_agent,
      groups: [...owned].sort(),
      agents: [...(d.agents || [])].sort(),
      plugins: (d.plugins || []).map((id) => {
        const p = pluginById.get(id);
        return { id, name: p ? p.name : null, licence: p ? (p.license || p.tier || null) : null };
      }).sort((a, b) => (a.id < b.id ? -1 : 1)),
      cli: leaves.filter((r) => owned.has(String(r.path).split(' ')[0]))
        .map((r) => ({ path: r.path, class: r.class, desc: clip(desc.get(r.path)) })).sort(byPath),
      tools: re ? toolRows.filter((t) => re.test(t.name)).map((t) => ({ name: t.name, desc: clip(t.desc) })).sort((a, b) => (a.name < b.name ? -1 : 1)) : [],
      slash: (d.slash || []).map((id) => ({ id, desc: clip(slashById.get(id) && slashById.get(id).desc) })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    };
  });
  const at = (x, k = 'collected_at') => (x && x[k]) || null;
  return {
    sources: {
      'cli-tree.json': at(cliTree), 'cli-leaf-policy.json': at(leafPolicy, 'built_at'), 'tools.json': at(tools),
      'slash.json': at(slash), 'plugins.json': at(plugins),
    },
    groups,
    domains: out,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// find(): rank domains by the words.
// ---------------------------------------------------------------------------------------------------------------
// Where a query word met the domain, strongest first. A domain's score is the sum, over query words, of the
// strongest place each word met it.
const WEIGHTS = [
  ['group', 6, (w) => `"${w}" is the \`quox ${w}\` group`],
  ['id', 6, (w) => `"${w}" is the domain`],
  ['title', 5, (w) => `"${w}" is in the title`],
  ['owner', 4, (w) => `"${w}" names its plugin or agent`],
  ['leaf', 3, (w) => `"${w}" is in a CLI leaf`],
  ['slash', 2, (w) => `"${w}" is a slash command`],
  ['tool', 1.5, (w) => `"${w}" names a chat tool`],
  ['desc', 1, (w) => `"${w}" is in a description`],
];
const HIT_MIN = 3;
const LIST_MAX = 8;
const NEAREST_MAX = 3;
const CLASS_ORDER = { read: 0, write: 1, never: 2 };

const _prep = new WeakMap();
function prepare(snapshot) {
  let p = _prep.get(snapshot);
  if (p) return p;
  const groupSet = new Set(snapshot.groups || []);
  const tk = makeTokeniser({ isGroup: (g) => groupSet.has(g) });
  const words = (s) => tk.toks(String(s || '').replace(/[_.]/g, ' '));
  const domains = (snapshot.domains || []).map((d) => {
    const f = {
      group: new Set(d.groups.map(tk.norm)),
      id: new Set([tk.norm(d.id)]),
      title: new Set(words(d.title)),
      owner: new Set([...d.agents, ...d.plugins.map((x) => x.id), ...d.plugins.map((x) => x.name || '')].flatMap(words)),
      leaf: new Set(d.cli.flatMap((l) => words(l.path))),
      slash: new Set(d.slash.map((s) => tk.norm(s.id))),
      tool: new Set(d.tools.flatMap((t) => words(t.name))),
      desc: new Set([...d.cli.map((l) => l.desc), ...d.tools.map((t) => t.desc), ...d.slash.map((s) => s.desc)].flatMap(words)),
    };
    return { d, f, vocab: [...new Set([...f.group, ...f.id, ...f.title, ...f.owner])] };
  });
  p = { tk, words, domains };
  _prep.set(snapshot, p);
  return p;
}

function bigrams(s) { const b = new Set(); for (let i = 0; i < s.length - 1; i += 1) b.add(s.slice(i, i + 2)); return b; }
function dice(a, b) {
  if (a === b) return 1;
  const x = bigrams(a), y = bigrams(b);
  if (!x.size || !y.size) return 0;
  let n = 0; for (const g of x) if (y.has(g)) n += 1;
  return (2 * n) / (x.size + y.size);
}

function daysOld(iso, now) { const t = Date.parse(iso); return Number.isFinite(t) ? Math.floor((now - t) / 86400000) : null; }

/**
 * -> { query, words, hits: CapabilityHit[], nearest: [{domain,title}], message, stale: [{source, collected_at, days}] }
 * CapabilityHit { domain, title, stream, owner_agent, cli:[{path,class}], cli_total, tools:[name], tools_total,
 *   slash:[id], plugin:[{id,name,licence}], readiness:'unknown', proven:'unknown', score, why:[...] }
 */
function find(snapshot, input, { max = 5, now = Date.now() } = {}) {
  const query = Array.isArray(input) ? input.join(' ') : String(input || '');
  const { tk, words, domains } = prepare(snapshot);
  const q = [...new Set(tk.toks(query))];
  const scored = domains.map(({ d, f, vocab }) => {
    let score = 0;
    const why = [];
    for (const w of q) {
      const hit = WEIGHTS.find(([k]) => f[k].has(w));
      if (!hit) continue;
      score += hit[1];
      why.push(hit[2](w));
    }
    let near = 0;
    for (const w of q) for (const v of vocab) near = Math.max(near, dice(w, v));
    return { d, score, why, near };
  });
  const rank = (a, b) => b.score - a.score || (a.d.id < b.d.id ? -1 : 1);
  const hits = scored.filter((s) => s.score >= HIT_MIN).sort(rank).slice(0, max).map(({ d, score, why }) => {
    const rel = (text) => words(text).filter((w) => q.includes(w)).length;
    // Most relevant first; on a tie, reads before writes before never (a reader can try a read right away).
    const cli = d.cli.map((l) => ({ l, r: rel(`${l.path} ${l.desc}`) }))
      .sort((a, b) => b.r - a.r || CLASS_ORDER[a.l.class] - CLASS_ORDER[b.l.class] || (a.l.path < b.l.path ? -1 : 1))
      .slice(0, LIST_MAX).map(({ l }) => ({ path: `quox ${l.path}`, class: l.class }));
    const tools = d.tools.map((t) => ({ t, r: rel(`${t.name.replace(/_/g, ' ')} ${t.desc}`) })).sort((a, b) => b.r - a.r || (a.t.name < b.t.name ? -1 : 1))
      .slice(0, LIST_MAX).map(({ t }) => t.name);
    return {
      domain: d.id, title: d.title, stream: d.stream, owner_agent: d.owner_agent,
      cli, cli_total: d.cli.length, tools, tools_total: d.tools.length, slash: d.slash.map((s) => `/${s.id}`),
      plugin: d.plugins, readiness: 'unknown', proven: 'unknown', score, why,
    };
  });
  const nearest = hits.length ? [] : [...scored].sort((a, b) => b.score - a.score || b.near - a.near || (a.d.id < b.d.id ? -1 : 1))
    .slice(0, NEAREST_MAX).map(({ d }) => ({ domain: d.id, title: d.title }));
  const said = query.trim() || '(nothing)';
  const message = hits.length
    ? `${hits.length} ${hits.length === 1 ? 'capability matches' : 'capabilities match'} "${said}"`
    : `no capability matches "${said}"; nearest: ${nearest.map((n) => `${n.domain} (${n.title})`).join(', ')}`;
  const stale = Object.entries(snapshot.sources || {})
    .map(([source, at]) => ({ source, collected_at: at, days: at ? daysOld(at, now) : null }))
    .filter((s) => s.days !== null && s.days > STALE_DAYS);
  return { query: said, words: q, hits, nearest, message, stale };
}

module.exports = { STOP, SYN, ADJ_NEW, makeTokeniser, buildSnapshot, find, STALE_DAYS, HIT_MIN };
