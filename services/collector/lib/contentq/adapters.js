'use strict';

/**
 * CO-P4 ContentQ channel adapters (docs/CONTENTQ_P4_CONTRACT.md "Publishing"). Each has
 *   preflight({ slot, draft })  -> { ok, error?, retryable?, cost_line?, ... }   nothing outward
 *   publish({ slot, draft, attempt, approver }) -> { ok, status, external_id, external_url, detail } | { ok:false, error, retryable }
 *
 * X: the EXISTING X posting path. publish calls xTools.executeXDecision (injected in tests), the same function the HITL
 * decide endpoint and the X scheduler drive, so credential binding, 429 handling, the x_post_claims budget/replay
 * ledger, the execution ledger and the X evidence are the same code. The claim key is contentq:<slot>:<attempt>, so a
 * retry is a fresh claim and a replay of one attempt never posts twice. Thread support: a body whose first post starts
 * "1/N" and whose posts are separated by a blank line (the P3 thread spec) goes out as x.thread.
 *
 * Blog: the website's blog block format (content/blog/<slug>.blocks.json, prose blocks of markdown) opened as a DRAFT
 * pull request on quox-website the way the blog-post skill does it: a branch, never main; a person does the rest of the
 * skill's checklist and merges. P4 marks the slot `submitted` with the PR link; `published` on merge is out of scope.
 */

const MAX_POST_CHARS = 280;
const MAX_THREAD_POSTS = 25;
const X_URL_COST_USD = 0.2;
const URL_RE = /\bhttps?:\/\/\S+|\bwww\.\S+/i;
const THREAD_HEAD_RE = /^1\/\d+\b/;
const WEBSITE_REPO = 'quoxai/quoxwebsite';

/** The posts an X slot publishes: one post, or the numbered thread split on blank lines. */
function xPostsOf(body) {
  const text = String(body ?? '').trim();
  const parts = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1 && THREAD_HEAD_RE.test(parts[0])) return parts;
  return [text];
}

/** X pay-per-use: a post carrying a URL costs $0.20 (owner contract). Recorded in the receipt before the send. */
function xCostLine(posts) {
  const withUrl = posts.filter((p) => URL_RE.test(p)).length;
  return {
    pricing: 'pay-per-use',
    usd_per_post_with_url: X_URL_COST_USD,
    posts: posts.length,
    posts_with_url: withUrl,
    estimated_usd: Math.round(withUrl * X_URL_COST_USD * 100) / 100,
    note: 'X API pay-per-use: each post with a URL is charged $0.20; posts without a URL are counted against the X posting budget.',
  };
}

async function defaultXCredentialCheck(orgId) {
  try {
    const { resolveConnectorCredentials } = require('../connectors/bridge');
    const r = await resolveConnectorCredentials(orgId, 'twitter');
    if (!r || r.error) return { ok: false, error: `No usable X credential for this organisation (${(r && r.error) || 'not connected'}).` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `The X credential could not be checked: ${err.message}` };
  }
}

/**
 * @param {object} [deps]
 * @param {Function} [deps.executeDecision] xTools.executeXDecision
 * @param {Function} [deps.checkCredential] async (orgId) -> { ok, error? }
 */
function createXAdapter(deps = {}) {
  const executeDecision = deps.executeDecision || ((...a) => require('../xTools.js').executeXDecision(...a));
  const checkCredential = deps.checkCredential || defaultXCredentialCheck;
  // QUOXHAT #657 P-C.5 at publish time, the SAME function handleApprovalDecide runs (xTools.revalidateHatForPublish):
  // approving the CONTENT is not a re-grant of AUTHORITY. Looked up per call (never re-implemented here).
  const revalidateHat = deps.revalidateHat || ((a) => require('../xTools.js').revalidateHatForPublish(a));

  async function preflight({ slot, draft }) {
    const posts = xPostsOf(draft.body);
    if (!posts.length || !posts[0]) return { ok: false, retryable: false, error: 'The X post is empty.' };
    if (posts.length > MAX_THREAD_POSTS) return { ok: false, retryable: false, error: `An X thread is limited to ${MAX_THREAD_POSTS} posts here (this one has ${posts.length}).` };
    const long = posts.findIndex((p) => p.length > MAX_POST_CHARS);
    if (long !== -1) return { ok: false, retryable: false, error: `Post ${long + 1} is ${posts[long].length} characters; X allows ${MAX_POST_CHARS}.` };
    // The acting agent is the one that queued the slot (initiated_by agent:<id>); a person's own queue falls back to
    // 'quox', exactly as the decide path does for cards with no acting agent.
    const initiated = String(slot.initiated_by || '');
    const actingAgent = initiated.startsWith('agent:') && initiated.slice(6) ? initiated.slice(6) : 'quox';
    const toolName = posts.length > 1 ? 'x_thread' : 'x_post';
    let reval;
    try {
      reval = await revalidateHat({ orgId: slot.org_id, agentId: actingAgent, toolName });
    } catch (err) {
      reval = { authorized: false, reason: `revalidation_error:${err && err.message}` };
    }
    if (!reval || !reval.authorized) {
      return { ok: false, retryable: false, error: `hat_denied (${(reval && reval.reason) || 'unauthorized'}): acting agent '${actingAgent}' not authorized for ${toolName} under the current hat, so nothing was published` };
    }
    const cred = await checkCredential(slot.org_id);
    if (!cred || !cred.ok) return { ok: false, retryable: true, error: (cred && cred.error) || 'No usable X credential.' };
    return { ok: true, posts, cost_line: xCostLine(posts) };
  }

  async function publish({ slot, draft, attempt, approver }) {
    const posts = xPostsOf(draft.body);
    const thread = posts.length > 1;
    const action = thread ? 'x.thread' : 'x.post';
    const actionParams = thread
      ? { action, texts: posts, org_id: slot.org_id, credential_id: null, approver: approver || null }
      : { action, text: posts[0], reply_to_tweet_id: null, org_id: slot.org_id, credential_id: null, approver: approver || null };
    let r;
    try {
      r = await executeDecision({ action, actionParams, orgId: slot.org_id, inboxItemId: `contentq:${slot.id}:${attempt}` }, { approver: approver || null });
    } catch (err) {
      r = { success: false, error: `X publish threw: ${err.message}` };
    }
    if (!r || !r.success) {
      const posted = Array.isArray(r && r.posted_tweet_ids) ? r.posted_tweet_ids : [];
      // A thread that failed part-way has posts live on X: retrying would repeat them. Not retryable; a person looks.
      return { ok: false, retryable: posted.length === 0, error: (r && r.error) || 'unknown X publish failure', detail: posted.length ? { posted_before_failure: posted } : undefined };
    }
    const ids = r.tweet_id ? [r.tweet_id] : (r.tweet_ids || []);
    const first = ids[0] || null;
    return {
      ok: true,
      status: 'published',
      external_id: first,
      external_url: first ? `https://x.com/i/web/status/${first}` : null,
      detail: { post_ids: ids, action },
    };
  }

  return { channel: 'x', preflight, publish };
}

// ── blog ────────────────────────────────────────────────────────────────────

function slugify(title) {
  return String(title || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/g, '');
}

function plain(md) {
  return String(md || '').replace(/^#+\s.*$/gm, '').replace(/[*_`>#[\]()]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * The website's blog block JSON for a ContentQ blog draft. Sections split on "## " headings into prose blocks; the
 * notes carry the ContentQ provenance (slot, approver, hash) and what the human still owes per the blog-post skill.
 */
function buildBlogBlocks(draft, { slot = {}, now = new Date() } = {}) {
  const title = String(draft.title || '').trim();
  const body = String(draft.body || '').trim();
  const sections = body.split(/\n(?=##\s)/).map((s) => s.trim()).filter(Boolean);
  const first = plain(body).slice(0, 300);
  const excerpt = first.length > 157 ? `${first.slice(0, 157).replace(/\s+\S*$/, '')}...` : first;
  return {
    slug: slugify(title),
    title,
    meta_title: title,
    meta_description: excerpt,
    excerpt,
    author_name: 'Quox',
    published_at: new Date(now).toISOString().slice(0, 7),
    notes: [
      `Opened by ContentQ slot ${slot.id || '?'} from draft ${draft.id || '?'}; approved by ${slot.approved_by || '?'}; payload sha256 ${slot.payload_sha256 || '?'}.`,
      'Body converted from the approved draft verbatim. Before merge: hero image, wiring and the gate chain per the blog-post skill.',
    ],
    blocks: sections.map((markdown) => ({ type: 'prose', markdown })),
  };
}

const PR_CHECKLIST = [
  'Load /writing and read the copy once more (UK English, no em dashes).',
  'Pick the right internal non-blog link (gate:blog-links) and check every link resolves.',
  'Hero via /blog-hero: compressed .webp as feature_image + feature_image_thumb, in this same branch.',
  'Wiring: App.jsx route, STATIC_BLOG_SLUGS in server.js, staticPostsManifest.js, api/test/blog.test.js, node scripts/build-route-manifest.mjs, node scripts/refresh-sitemap-fallback.mjs.',
  'npm run build && npm run gate:wall-budget && npm run gate:fold-budget, then npm test; privacy sweep.',
];

/**
 * The default PR opener: a throwaway git worktree of a local quox-website clone (CONTENTQ_WEBSITE_REPO_DIR), one
 * commit on a contentq/ branch, pushed, then `gh pr create --draft`. Never touches main. The worktree is removed on
 * every exit path. Unproven on a live box in P4.
 */
function createGitPrOpener({ repoDir, exec } = {}) {
  const run = exec || ((cmd, args, opts) => new Promise((resolve, reject) => {
    require('node:child_process').execFile(cmd, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) { err.message = `${cmd} ${args[0]} failed: ${String(stderr || err.message).trim().slice(0, 300)}`; reject(err); } else resolve(String(stdout));
    });
  }));
  return async function openPr({ branch, base, files, title, body, draft }) {
    if (!branch || branch === base || branch === 'main') throw new Error('refusing to push to the base branch');
    const fs = require('node:fs');
    const path = require('node:path');
    const os = require('node:os');
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'contentq-pr-'));
    try {
      await run('git', ['fetch', 'origin', base], { cwd: repoDir });
      await run('git', ['worktree', 'add', '-b', branch, wt, `origin/${base}`], { cwd: repoDir });
      for (const f of files) {
        const dest = path.join(wt, f.path);
        if (!dest.startsWith(wt + path.sep)) throw new Error(`refusing a path outside the worktree: ${f.path}`);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, f.content);
        await run('git', ['add', '--', f.path], { cwd: wt });
      }
      await run('git', ['commit', '-m', title], { cwd: wt });
      await run('git', ['push', 'origin', `${branch}:${branch}`], { cwd: wt });
      const out = await run('gh', ['pr', 'create', '--base', base, '--head', branch, '--title', title, '--body', body, ...(draft ? ['--draft'] : [])], { cwd: wt });
      const url = (out.match(/https:\/\/github\.com\/\S+\/pull\/\d+/) || [])[0] || null;
      if (!url) throw new Error('gh pr create returned no PR URL');
      return { url, number: Number(url.split('/').pop()) };
    } finally {
      try { await run('git', ['worktree', 'remove', '--force', wt], { cwd: repoDir }); } catch { /* best effort */ }
      try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  };
}

/**
 * @param {object} [deps]
 * @param {Function} [deps.openPr]  async ({ repo, branch, base, files, title, body, draft }) -> { url, number }
 * @param {string}   [deps.repoDir] local quox-website clone for the default opener (default env CONTENTQ_WEBSITE_REPO_DIR)
 * @param {string}   [deps.repo]    owner/name (default quoxai/quoxwebsite)
 */
function createBlogAdapter(deps = {}) {
  const repo = deps.repo || WEBSITE_REPO;
  const repoDir = deps.repoDir === undefined ? (process.env.CONTENTQ_WEBSITE_REPO_DIR || null) : deps.repoDir;
  const openPr = deps.openPr || (repoDir ? createGitPrOpener({ repoDir }) : null);
  const now = deps.now || (() => new Date());

  async function preflight({ draft }) {
    if (!String(draft.title || '').trim()) return { ok: false, retryable: false, error: 'A blog post needs a title.' };
    if (!slugify(draft.title)) return { ok: false, retryable: false, error: 'The blog title gives no usable slug.' };
    if (!String(draft.body || '').trim()) return { ok: false, retryable: false, error: 'The blog body is empty; an empty post is never opened.' };
    if (typeof openPr !== 'function') return { ok: false, retryable: true, error: 'Blog publishing is not configured on this collector (no quox-website clone: CONTENTQ_WEBSITE_REPO_DIR is unset), so no PR was opened.' };
    return { ok: true };
  }

  async function publish({ slot, draft }) {
    const blocks = buildBlogBlocks(draft, { slot, now: now() });
    const branch = `contentq/${blocks.slug}-${String(slot.id).slice(-8).toLowerCase()}`;
    const title = `[website] blog: ${blocks.title} (ContentQ ${slot.id})`;
    const body = [
      `ContentQ opened this from slot \`${slot.id}\` (draft \`${draft.id}\`, approved by ${slot.approved_by || '?'}, payload sha256 \`${slot.payload_sha256}\`).`,
      '',
      'Only the post body is here (content/blog/<slug>.blocks.json). ContentQ never merges and never pushes to main. A person merges, after the rest of the blog-post skill:',
      '',
      ...PR_CHECKLIST.map((c) => `- [ ] ${c}`),
    ].join('\n');
    let pr;
    try {
      pr = await openPr({ repo, branch, base: 'main', draft: true, title, body, files: [{ path: `content/blog/${blocks.slug}.blocks.json`, content: `${JSON.stringify(blocks, null, 2)}\n` }] });
    } catch (err) {
      return { ok: false, retryable: true, error: `Opening the quox-website PR failed: ${err.message}` };
    }
    if (!pr || !pr.url) return { ok: false, retryable: true, error: 'The PR opener returned no PR URL.' };
    return { ok: true, status: 'submitted', external_id: pr.number !== undefined && pr.number !== null ? String(pr.number) : null, external_url: pr.url, detail: { branch, slug: blocks.slug, repo } };
  }

  return { channel: 'blog', preflight, publish };
}

module.exports = {
  createXAdapter, createBlogAdapter, createGitPrOpener, buildBlogBlocks, xPostsOf, xCostLine, slugify,
  MAX_POST_CHARS, MAX_THREAD_POSTS, X_URL_COST_USD, WEBSITE_REPO,
};
