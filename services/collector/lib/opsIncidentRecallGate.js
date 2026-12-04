'use strict';
/**
 * quox#1560: recall that feeds an answer withholds internal ops incident memories.
 *
 * A customer-facing Legal-journey answer quoted "an unbounded verify once maxed out the
 * collector's CPU for about 10 minutes", lifted from the Brain2 note
 * memory/incident_ward_verify_wedges_collector_2026_09_26.md by recall. Ops incident notes are
 * internal operations history: they belong in an answer only when the user asks about ops or
 * incidents.
 *
 * An item is an ops incident when ANY of:
 *  - its name (title, path basename, frontmatter `name:`) starts incident_/incident-,
 *    postmortem_/post-mortem-/outage_ AND carries a date (incident_..._2026_09_26) or lives in a
 *    memory/ folder (the memory-file naming convention), or it sits under an incidents/ or
 *    postmortems/ folder;
 *  - its memory type or frontmatter `type:` is incident/postmortem/outage;
 *  - it is tagged incident/ops-incident/postmortem/outage/internal-ops;
 *  - its visibility is internal.
 * A customer document ABOUT incidents ("Incident response policy", incident-response-policy.md)
 * is not matched: it has no date and is not a memory file.
 */

const NAME_RE = /^(?:incident|ops[_-]incident|post[_-]?mortem|outage)[_-]/i;
const DIR_RE = /(?:^|\/)(?:incidents|postmortems|post-mortems|outages)\//i;
const TYPES = new Set(['incident', 'ops_incident', 'ops-incident', 'postmortem', 'post-mortem', 'outage']);
const TAGS = new Set(['incident', 'incidents', 'ops-incident', 'ops_incident', 'postmortem', 'post-mortem', 'outage', 'internal-ops', 'internal_ops']);
const DATE_RE = /\d{4}[_-]\d{2}[_-]\d{2}/;
const MEMORY_DIR_RE = /(?:^|\/)memory\//i;
const FRONT_NAME_RE = /(?:^|\n)\s*name:\s*["']?((?:incident|ops[_-]incident|post[_-]?mortem|outage)[_-][^\s"']*)/i;
const FRONT_TYPE_RE = /(?:^|\n)\s*type:\s*["']?(?:incident|postmortem|post-mortem|outage)\b/i;

// The user is asking about operations or incidents: then incident history is the answer.
const OPS_QUERY_RE = /\b(?:incidents?|outages?|post[\s-]?mortems?|downtime|went down|on[\s-]?call|sre|ops|devops|cpu|wedged?|crash(?:ed|es)?|root cause|what broke|degraded|pegged|runbooks?)\b/i;

function pick(item, key) {
  if (!item || typeof item !== 'object') return undefined;
  if (item[key] != null) return item[key];
  if (item.meta && item.meta[key] != null) return item.meta[key];
  if (item.citation && item.citation[key] != null) return item.citation[key];
  return undefined;
}

function basename(p) {
  const s = String(p || '');
  return s.slice(s.lastIndexOf('/') + 1);
}

function tagsOf(item) {
  let tags = pick(item, 'tags');
  if (typeof tags === 'string') {
    try { tags = JSON.parse(tags); } catch { tags = tags.split(/[,\s]+/); }
  }
  return Array.isArray(tags) ? tags.map((t) => String(t).toLowerCase().trim()) : [];
}

function isOpsIncidentItem(item) {
  if (!item || typeof item !== 'object') return false;
  const title = String(pick(item, 'title') || '');
  const relPath = String(pick(item, 'relPath') || pick(item, 'rel_path') || '');
  const inMemoryDir = MEMORY_DIR_RE.test(relPath);
  const recorded = (name) => NAME_RE.test(name) && (DATE_RE.test(name) || inMemoryDir);
  if (recorded(title.trim()) || recorded(basename(relPath)) || DIR_RE.test(relPath)) return true;
  const type = String(pick(item, 'memory_type') || pick(item, 'type') || '').toLowerCase();
  if (TYPES.has(type)) return true;
  if (tagsOf(item).some((t) => TAGS.has(t))) return true;
  if (String(pick(item, 'visibility') || '').toLowerCase() === 'internal') return true;
  // Brain chunks carry the note's frontmatter in the passage/snippet head.
  const head = [item.snippet, item.text, item.passage, pick(item, 'noteBody')]
    .filter((v) => typeof v === 'string').map((v) => v.slice(0, 600).replace(/[[\]]/g, '')).join('\n');
  const front = FRONT_NAME_RE.exec(head);
  return (!!front && (DATE_RE.test(front[1]) || inMemoryDir)) || FRONT_TYPE_RE.test(head);
}

function asksAboutOps(query) {
  return OPS_QUERY_RE.test(String(query || ''));
}

/** { kept, withheld }: items for an answer to `query`, with ops incidents removed unless asked. */
function withholdOpsIncidents(query, items) {
  const list = Array.isArray(items) ? items : [];
  if (asksAboutOps(query)) return { kept: list, withheld: 0 };
  const kept = list.filter((it) => !isOpsIncidentItem(it));
  return { kept, withheld: list.length - kept.length };
}

module.exports = { isOpsIncidentItem, asksAboutOps, withholdOpsIncidents };
