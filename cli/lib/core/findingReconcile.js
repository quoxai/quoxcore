/**
 * SITREP-FINDINGS: gather the evidence that a security finding was fixed, on the host where
 * git and gh live, for `quox engagement reconcile`. The collector makes the decision
 * (securityFindings.reconcileFinding); this module only finds facts and never guesses:
 *   - issue: the stored issue_ref, the gripe_url Quox filed, a --link, or quox#N / #N in the
 *     title (quox#N in the description). Its state comes from `gh issue view`; unreadable = left out.
 *   - fix: commits on origin/main whose message cites the finding id or the linked issue
 *     number, or a --link commit. landed = an ancestor of origin/main; deployed = an ancestor of
 *     the build tree's HEAD (the tree quox-build last built from). A commit not on main is no fix.
 */

const GH_ISSUE_URL = /github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/;

export function issueRefsFor(finding, link = {}, issueRepo = 'quoxai/quox') {
  const out = [];
  const add = (r) => { if (r && !out.includes(r)) out.push(r); };
  if (finding.issue_ref) add(finding.issue_ref);
  const m = GH_ISSUE_URL.exec(finding.gripe_url || '');
  if (m) add(`${m[1]}/${m[2]}#${m[3]}`);
  if (link.issue) add(normIssue(link.issue, issueRepo));
  const t = /(?:quox)?#(\d{1,6})\b/.exec(String(finding.title || ''));
  if (t) add(`${issueRepo}#${t[1]}`);
  const d = /\bquox#(\d{1,6})\b/.exec(String(finding.description || ''));
  if (d) add(`${issueRepo}#${d[1]}`);
  return out;
}

export function normIssue(ref, issueRepo = 'quoxai/quox') {
  const s = String(ref).trim();
  const m = GH_ISSUE_URL.exec(s);
  if (m) return `${m[1]}/${m[2]}#${m[3]}`;
  if (/^[\w.-]+\/[\w.-]+#\d+$/.test(s)) return s;
  const n = /^(?:quox)?#?(\d+)$/.exec(s);
  return n ? `${issueRepo}#${n[1]}` : null;
}

function issueState(ref, run) {
  const [repo, n] = ref.split('#');
  const r = run('gh', ['issue', 'view', n, '-R', repo, '--json', 'state']);
  if (!r.ok) return null;
  try {
    const st = String(JSON.parse(r.out).state || '').toLowerCase();
    return st === 'open' || st === 'closed' ? st : null;
  } catch { return null; }
}

function commitsCiting(term, regex, { repoDir, run }) {
  const r = run('git', ['-C', repoDir, 'log', 'origin/main', '--format=%H', ...(regex ? ['-E'] : ['--fixed-strings']), `--grep=${term}`]);
  if (!r.ok) return [];
  return r.out.split('\n').map((x) => x.trim()).filter((x) => /^[0-9a-f]{40}$/i.test(x));
}

export function gatherEvidence(finding, link = {}, { repoDir, buildDir, issueRepo = 'quoxai/quox', run }) {
  const ev = {};
  const refs = issueRefsFor(finding, link, issueRepo);
  if (refs.length) {
    ev.issue_ref = refs[0];
    const st = issueState(refs[0], run);
    if (st) ev.issue_state = st;
  }

  const shas = [];
  const add = (s) => { if (s && !shas.includes(s)) shas.push(s); };
  if (link.commit) {
    const full = run('git', ['-C', repoDir, 'rev-parse', '--verify', `${link.commit}^{commit}`]);
    add(full.ok && /^[0-9a-f]{40}$/i.test(full.out.trim()) ? full.out.trim() : link.commit);
  }
  if (finding.fix_commit) add(finding.fix_commit);
  for (const s of commitsCiting(finding.id, false, { repoDir, run })) add(s);
  if (ev.issue_ref && ev.issue_ref.startsWith(`${issueRepo}#`)) {
    const n = ev.issue_ref.split('#')[1];
    for (const s of commitsCiting(`#${n}([^0-9]|$)`, true, { repoDir, run })) add(s);
  }
  if (!shas.length) return ev;

  const head = run('git', ['-C', buildDir, 'rev-parse', 'HEAD']);
  const buildHead = head.ok ? head.out.trim() : null;
  const isAnc = (dir, sha, tip) => run('git', ['-C', dir, 'merge-base', '--is-ancestor', sha, tip]).ok;
  const landed = shas.filter((s) => isAnc(repoDir, s, 'origin/main'));
  const deployed = buildHead ? landed.filter((s) => isAnc(buildDir, s, buildHead)) : [];
  if (deployed.length) { ev.fix_commit = deployed[0]; ev.fix_state = 'deployed'; } else if (landed.length) { ev.fix_commit = landed[0]; ev.fix_state = 'landed'; }
  return ev;
}

export function evidenceChanged(finding, ev) {
  for (const k of ['issue_ref', 'issue_state', 'fix_commit', 'fix_state']) {
    if (ev[k] != null && ev[k] !== (finding[k] ?? null)) return true;
  }
  return false;
}
