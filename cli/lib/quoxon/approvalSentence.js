// TUI-APPROVE: "You approved WHO to do WHAT on WHERE", built only from fields the card already shows.
// A field that is unknown is left out, never printed as "unknown".

const PLAIN = { // tool -> [infinitive, gerund]
  ssh_exec: ['run a shell command', 'running a shell command'],
  host_exec: ['run a shell command', 'running a shell command'],
  host_restart: ['restart a service', 'restarting a service']
};

/** "VULCAN-SEC via FORGE (CLI) acting for Adam" -> "VULCAN-SEC". */
export function shortWho(raw) {
  let w = String(raw || '').replace(/\s+acting for .*$/i, '').trim();
  if (!w || /^unknown requester/i.test(w)) return '';
  const sess = w.match(/\(via\s+session\s+([^,)]+)/i); // "FORGE (via session VULCAN-SEC, CLI)": the session is who asked
  if (sess && sess[1].trim()) return sess[1].trim();
  w = w.split('→').pop().split(/\s+via\s+/i)[0].replace(/\s*\(.*$/, '').trim();
  return w;
}

const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();

/** "4 hosts: a, b, c (+1 more, /approvals 3 detail for all)" -> "4 hosts: a, b, c (+1 more)": the hint is for the card, not the sentence. */
const tidyWhere = (w) => String(w || '').replace(/\s*\(\+(\d+) more[^)]*\)/, ' (+$1 more)');

function whatOf(a) {
  const plain = PLAIN[a.tool];
  if (plain) return plain;
  const w = clean(a.what && a.what !== a.tool ? a.what : '');
  if (w) return [w, w];
  const t = clean(String(a.tool || '').replace(/_/g, ' '));
  return t ? [`use ${t}`, `using ${t}`] : ['', ''];
}

/** The one- or two-line confirmation for an answered card. */
export function approvalSentence(a, approved) {
  const who = shortWho(a.who);
  const [inf, ger] = whatOf(a);
  const where = tidyWhere(clean(a.where || a.target));
  const said = (t) => where && new RegExp(`\\bon ${where.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i').test(t); // WHAT already ends "on <where>"
  const multi = /^\d+ hosts?:/i.test(where || '');
  const at = where && !(multi && (/\bon \d+ hosts?:/i.test(inf) || /\bon \d+ hosts?:/i.test(ger))) && !(said(inf) || said(ger) || new RegExp(`\\b${where.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(inf)) ? ` on ${where}` : '';
  if (approved) {
    // Transcript HIGH fp 0ced32f8a1f2: approving is a decision, not an execution; never say it is running.
    const tail = a.foreign && !a.approvalId ? ' The requester runs it; its result isn\'t tracked here.' : '';
    const head = who ? `${who}${inf ? ` to ${inf}` : ''}` : (ger || 'the request');
    return `\u2714 You approved ${head}${at}.${tail || (a.foreign ? ' Its result shows here once it runs.' : '')}`;
  }
  return `\u2716 You denied ${who ? `${who} ` : ''}${ger || 'the request'}${at}.`;
}
