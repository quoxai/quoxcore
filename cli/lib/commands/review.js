/**
 * `quox review attest|show|missing` (TRUST-LAYER DI-1): make "this exact candidate had an independent signed
 * review" a checkable property.
 *
 *   attest <head> --base <sha> --verdict pass|fail --author-session <name> [--session <name>] ...
 *       computes the patch digest of base..head locally (cli/lib/review/patchDigest.js) and asks auth to sign a
 *       review receipt for it. The server takes the reviewer's user id and actor type from the token; the session,
 *       author session, provider and model are the caller's claim and the statement labels them `asserted`.
 *   show [head] [--base <ref>] [--digest <sha256>]
 *       with --base: computes the digest of base..head and looks receipts up BY THAT DIGEST (so a rebased replay
 *       of the same patch still finds them); receipts whose head is on base..head but whose digest differs (a
 *       commit was added after the review) are listed apart as stale. Each receipt's signature is verified
 *       offline against scripts/guards/loosening-attestation-key.json. `--json` gives
 *       { patch_digest, receipts: [{ attestation, ... }], stale_receipts }, which feeds
 *       scripts/guards/check-review-receipt.mjs (`jq -r '.receipts[].attestation'`).
 *   missing [--since <ref>] [--branch main]
 *       first-parent commits on the branch since <ref> without PASS receipts from <require> distinct reviewer
 *       sessions (matched by the commit sha or by the commit's own patch digest).
 *
 * Exit codes: 0 ok (an empty list is ok), 2 refused / bad input, 4 not found (a ref, a repo, an org), 1 other.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verify as edVerify, createPublicKey } from 'node:crypto';
import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxUserError } from '../core/errors.js';
import { line as glyphLine, printEvent } from '../core/quoxglyph.js';
import { resolveOrgId } from './helpers.js';
import { patchDigest } from '../review/patchDigest.js';

export const KEY_PATH = 'scripts/guards/loosening-attestation-key.json';
const FINDING_RE = /^FND_[0-9A-Z]{26}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const BATCH = 100;

const refuse = (headline, next) => new QuoxUserError(headline, { next, exitCode: 2, code: 'refused' });
const notFound = (headline, next) => new QuoxUserError(headline, { next, exitCode: 4, code: 'not_found' });

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/** The repo toplevel for --repo (default cwd), or exit 4. */
export function repoRoot(dir) {
  const r = git(dir || process.cwd(), ['rev-parse', '--show-toplevel']);
  if (!r.ok || !r.out) throw notFound(`${dir || 'The current directory'} is not inside a git repository, so there is no patch to review.`, 'run this inside the repo, or pass --repo <path>.');
  return r.out;
}

/** Full commit id for a ref, or exit 4. */
export function resolveCommit(root, ref, what = 'ref') {
  const r = git(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
  if (!r.ok || !r.out) throw notFound(`The ${what} ${ref} is not a commit in ${root}.`, 'check it with `git log --oneline -5`, or `git fetch` if it is a remote ref.');
  return r.out;
}

/** A stable repo name to sign (owner/name from origin), never the local path. */
export function repoName(root) {
  const r = git(root, ['remote', 'get-url', 'origin']);
  const m = r.ok ? r.out.replace(/\.git$/, '').match(/([^/:]+)\/([^/:]+)$/) : null;
  return m ? `${m[1]}/${m[2]}` : basename(root);
}

function digestOf(root, base, head) {
  try { return patchDigest(base, head, { cwd: root }); } catch (e) {
    throw notFound(`Could not compute the patch digest of ${base.slice(0, 12)}..${head.slice(0, 12)}: ${e.message}`, 'check both commits exist here with `git log --oneline -5`.');
  }
}

/** The attestation public key: --key, else the repo's copy, else the copy beside this CLI. null when none. */
const MISSING_MATCH_NOTE = 'a receipt counts when its commit id or its patch digest matches; the commit id is what the reviewer asserted, so only the land gate (patch digest only) proves the patch itself was reviewed';

export function loadKeyText(keyOpt, root) {
  const candidates = keyOpt ? [keyOpt] : [root && join(root, KEY_PATH), fileURLToPath(new URL(`../../../${KEY_PATH}`, import.meta.url))].filter(Boolean);
  for (const p of candidates) {
    try { if (existsSync(p)) return readFileSync(p, 'utf8'); } catch { /* next */ }
  }
  if (keyOpt) throw notFound(`The key file ${keyOpt} could not be read.`, `pass the path of ${KEY_PATH}.`);
  return null;
}

/** Offline signature check of one attestation: { ok, payload?, reason? }. */
export function verifyReviewAttestation(token, keyText) {
  if (!keyText) return { ok: null, reason: `no public key (${KEY_PATH}) to check against` };
  const [b64, sig, extra] = String(token || '').split('.');
  if (!b64 || !sig || extra !== undefined) return { ok: false, reason: 'malformed attestation' };
  let good = false;
  try {
    const t = keyText.trim();
    const key = t.startsWith('{') ? createPublicKey({ key: Buffer.from(JSON.parse(t).spki_der_b64, 'base64'), format: 'der', type: 'spki' }) : createPublicKey(t);
    good = edVerify(null, Buffer.from(b64, 'utf8'), key, Buffer.from(sig, 'base64url'));
  } catch { good = false; }
  if (!good) return { ok: false, reason: 'signature does not verify (forged, altered, or another key)' };
  let p; try { p = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'payload unreadable' }; }
  if (!p || p.type !== 'quox.review-receipt' || p.v !== 1) return { ok: false, reason: 'not a review receipt' };
  return { ok: true, payload: p };
}

/** Plain words + Next: for each status the review routes answer. */
export function reviewApiError(err, verb) {
  const status = err && err.status;
  if (!status) return err;
  const code = (err.code || (err.body && err.body.error)) || '';
  const said = err.body && err.body.message ? ` (${err.body.message})` : '';
  const mk = (headline, next, exitCode) => new QuoxUserError(headline, { next, exitCode, code: code || 'api_error', status, body: err.body });
  if (status === 400 && code === 'reviewer_is_author') return mk('Refused: the reviewer session is the author session. A review receipt must come from an independent session; nothing was recorded.', 'run the review from a different session and pass it with --session <name>.', 2);
  if (status === 400) return mk(`The instance refused the ${verb} as invalid input${said}. Nothing was recorded.`, 'check the shas, the verdict (pass or fail) and finding ids (FND_ plus 26 characters), then re-run.', 2);
  if (status === 401) return mk(`The instance did not accept this session's login, so the ${verb} was refused.`, 'sign in again with `quox login`, then re-run.', 2);
  if (status === 403) return mk(`The instance refused the ${verb} for this principal.`, 'check you are an active member of the org with `quox whoami`, or switch org with `quox org switch`.', 2);
  if (status === 404) return mk(`No such org here, or you are not an active member of it, so there are no review receipts to ${verb === 'attest' ? 'write' : 'read'}.`, 'check the active org with `quox whoami`, or switch with `quox org switch`.', 4);
  return mk(`The instance could not ${verb} the review receipt right now (status ${status}). Treat it as not recorded.`, 'check the services with `quox doctor`, then re-run.', 1);
}

async function call(fn, verb) {
  try { return await fn(); } catch (e) { throw reviewApiError(e, verb); }
}

const isJson = (program) => program.opts().output === 'json' || program.opts().json === true;
const collect = (v, acc) => [...acc, v];

/** One display row for a receipt: the signed payload wins over the server's row when the signature verifies. */
function describeReceipt(r, keyText, expectedDigest) {
  const v = verifyReviewAttestation(r.attestation, keyText);
  const p = v.ok ? v.payload : null;
  const digest = p ? p.patch_digest : r.patch_digest;
  return {
    receipt_id: p ? p.receipt_id : r.receipt_id,
    verdict: p ? p.verdict : r.verdict,
    reviewer_session: p ? p.asserted?.session ?? null : r.reviewer_session ?? null,
    author_session: p ? p.asserted?.author_session ?? null : r.author_session ?? null,
    base_sha: p ? p.base_sha : r.base_sha,
    head_sha: p ? p.head_sha : r.head_sha,
    patch_digest: digest,
    digest_matches: expectedDigest ? digest === expectedDigest : null,
    signature_ok: v.ok,
    ...(v.ok ? {} : { signature_reason: v.reason }),
    reviewed_at: p ? p.reviewed_at : r.reviewed_at ?? null,
    witnessed: r.witnessed ?? null,
    attestation: r.attestation,
  };
}

function printReceipt(d) {
  const sig = d.signature_ok === true ? 'signature ok' : d.signature_ok === false ? `signature FAILS (${d.signature_reason})` : `signature not checked (${d.signature_reason})`;
  const dig = d.digest_matches === true ? 'digest matches' : d.digest_matches === false
    ? `digest MISMATCH: it reviewed ${String(d.base_sha).slice(0, 12)}..${String(d.head_sha).slice(0, 12)}, and the patch has changed since`
    : 'digest not checked';
  console.log(`  ${d.receipt_id}  ${d.verdict}  by ${d.reviewer_session} (author ${d.author_session})  ${sig}, ${dig}`);
}

export function registerReviewCommands(program, { client, auth }) {
  const review = program
    .command('review')
    .description('Signed review receipts: attest that a session reviewed one exact patch (base..head digest), show them, list commits missing them');

  review
    .command('attest <head>')
    .description('Record a signed review receipt for the patch base..head (digest computed here from the repo)')
    .option('--base <sha>', 'the base commit the patch is against (required)')
    .option('--verdict <verdict>', 'pass or fail')
    .option('--finding <id>', 'a finding id (FND_...) this review raised; repeatable', collect, [])
    .option('--note <text>', 'a short note on the review')
    .option('--author-session <name>', 'the session that wrote the change (required; must differ from yours)')
    .option('--session <name>', 'your (reviewer) session name (default: $QUOX_SESSION)')
    .option('--provider <name>', 'the model provider the reviewer ran on (asserted, not verified)')
    .option('--model <name>', 'the model the reviewer ran on (asserted, not verified)')
    .option('--repo <path>', 'the repo to diff (default: current directory)')
    .action(async (head, opts) => {
      auth.requireAuth();
      if (!opts.base) throw refuse('A review receipt needs the base commit the patch is against.', 'pass --base <sha>, for example --base origin/main.');
      if (opts.verdict !== 'pass' && opts.verdict !== 'fail') throw refuse(`The verdict must be pass or fail, not ${opts.verdict === undefined ? 'missing' : `"${opts.verdict}"`}.`, 'pass --verdict pass or --verdict fail.');
      const bad = opts.finding.filter((f) => !FINDING_RE.test(f));
      if (bad.length) throw refuse(`Not a finding id: ${bad.join(', ')}.`, 'finding ids look like FND_ plus 26 characters (from `quox engagement` findings).');
      const session = String(opts.session || process.env.QUOX_SESSION || '').trim();
      if (!session) throw refuse('A review receipt needs your reviewer session name.', 'pass --session <name> or set QUOX_SESSION.');
      const author = String(opts.authorSession || '').trim();
      if (!author) throw refuse('A review receipt needs the session that wrote the change.', 'pass --author-session <name>.');
      if (session.toLowerCase() === author.toLowerCase()) throw refuse(`Refused: you (${session}) are the author session. A review receipt must come from an independent session; nothing was recorded.`, 'have a different session review it and run this there.');
      const root = repoRoot(opts.repo);
      const headSha = resolveCommit(root, head, 'head');
      const baseSha = resolveCommit(root, opts.base, 'base');
      const digest = digestOf(root, baseSha, headSha);
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('reviews.create', { orgId });
      const body = {
        repo: repoName(root), base_sha: baseSha, head_sha: headSha, patch_digest: digest, verdict: opts.verdict,
        findings: opts.finding, note: opts.note || null, session, author_session: author, provider: opts.provider || null, model: opts.model || null,
      };
      const data = await call(() => client.post(ep.path, { service: ep.service, body }), 'attest');
      if (!data || !data.receipt_id || !data.attestation) {
        throw new QuoxUserError('The instance answered but returned no receipt; treat the review as not recorded.', { next: 'run `quox review show <head> --base <base>` to check, then re-run.', exitCode: 1 });
      }
      if (isJson(program)) { console.log(JSON.stringify(data, null, 2)); return; }
      printEvent(glyphLine('quox', 'review attested', { result: `${opts.verdict} ${headSha.slice(0, 12)}`, status: 'ok' }));
      console.log(`  receipt_id:   ${data.receipt_id}`);
      console.log(`  patch digest: ${digest} (${baseSha.slice(0, 12)}..${headSha.slice(0, 12)})`);
      console.log(`  attestation:  ${data.attestation}`);
      console.log('  Signed by the instance: the org, your user id and actor type, the time. Your session, the author session, provider and model are recorded as asserted.');
    });

  review
    .command('show [head]')
    .description('List review receipts for a patch (by digest with --base, or by head), with offline signature and digest checks')
    .option('--base <ref>', 'compute the patch digest of base..head and look receipts up by it')
    .option('--digest <sha256>', 'look receipts up by this patch digest')
    .option('--repo <path>', 'the repo (default: current directory)')
    .option('--key <file>', `public key to verify signatures (default: ${KEY_PATH} in the repo)`)
    .action(async (head, opts) => {
      auth.requireAuth();
      if (opts.digest !== undefined && !DIGEST_RE.test(String(opts.digest).toLowerCase())) throw refuse(`${opts.digest} is not a patch digest.`, 'a patch digest is 64 hex characters (sha256), as printed by `quox review attest`.');
      if (!head && !opts.digest) throw refuse('Say which patch: a head commit (with --base for its digest), or --digest <sha256>.', 'for the gate: `quox review show HEAD --base origin/main`.');
      // Chat runs the CLI where there is no git checkout. A FULL commit id can still be looked up by head on the
      // server and its signature checked offline; only the patch digest cannot be checked, and the output says so.
      if (head && !opts.base && !opts.digest && !opts.repo && /^[0-9a-f]{40}$/i.test(head) && !git(process.cwd(), ['rev-parse', '--show-toplevel']).ok) {
        const sha = head.toLowerCase();
        const orgId = resolveOrgId(auth, program);
        // quox#2061: with no --key, ask the instance for its public review key (a repo-bundled copy is only right
        // for one instance). It proves the receipt is unaltered since this instance signed it, not that an independent
        // party vouches for the key, and the output says so. A failed fetch falls back to the bundled copy.
        let keyText = opts.key ? loadKeyText(opts.key, null) : null;
        let keySource = opts.key ? 'file' : null;
        if (!keyText) {
          try {
            const kep = resolveEndpoint('reviews.key', { orgId });
            const k = await client.get(kep.path, { service: kep.service });
            if (k && k.spki_der_b64) { keyText = JSON.stringify({ alg: k.alg, key_id: k.key_id, spki_der_b64: k.spki_der_b64 }); keySource = 'instance'; }
          } catch { /* fall back below */ }
        }
        if (!keyText) { keyText = loadKeyText(null, null); keySource = keyText ? 'bundled' : null; }
        const ep = resolveEndpoint('reviews.list', { orgId });
        const data = await call(() => client.get(ep.path, { service: ep.service, query: { head: sha } }), 'show');
        const rows = (data && Array.isArray(data.receipts) ? data.receipts : []).filter((r) => r && r.attestation).map((r) => describeReceipt(r, keyText, null));
        if (isJson(program)) {
          console.log(JSON.stringify({ head: sha, base: null, patch_digest: null, digest_checked: false, key_source: keySource, receipts: rows, stale_receipts: [] }, null, 2));
          return;
        }
        printEvent(glyphLine('quox', 'review receipts', { result: `${rows.length} for ${sha.slice(0, 12)}`, status: rows.length ? 'ok' : 'warn' }));
        console.log('  Not checked against a local patch: there is no git repo here, so only the signatures were checked. Run it inside the repo with --base <ref> to check the patch digest too.');
        if (keySource === 'instance') console.log('  Signatures checked with the key served by this instance: it shows each receipt is unaltered since this instance signed it, not an independent check of the key.');
        else if (!keySource) console.log('  No public key here or from the instance, so the signatures could not be checked either.');
        if (!rows.length) console.log('  No review receipts for this commit yet. Next: a reviewer session runs `quox review attest`.');
        for (const d of rows) printReceipt(d);
        return;
      }
      const root =head || opts.base || !opts.digest ? repoRoot(opts.repo) : (git(opts.repo || process.cwd(), ['rev-parse', '--show-toplevel']).out || null);
      const keyText = loadKeyText(opts.key, root);
      const headSha = head ? resolveCommit(root, head, 'head') : null;
      const baseSha = head && opts.base ? resolveCommit(root, opts.base, 'base') : null;
      let expected = opts.digest ? String(opts.digest).toLowerCase() : null;
      if (headSha && baseSha) expected = digestOf(root, baseSha, headSha);
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('reviews.list', { orgId });
      const found = new Map();
      const fetchBy = async (query) => {
        const data = await call(() => client.get(ep.path, { service: ep.service, query }), 'show');
        for (const r of (data && Array.isArray(data.receipts) ? data.receipts : [])) if (r && r.attestation && !found.has(r.attestation)) found.set(r.attestation, r);
      };
      if (expected) await fetchBy({ patch_digest: expected });
      if (headSha) {
        // the heads this candidate has had on base..head (first parent), so a receipt for an earlier head shows as stale
        const heads = baseSha ? (git(root, ['rev-list', '--first-parent', '--max-count=200', `${baseSha}..${headSha}`]).out.split('\n').filter(Boolean)) : [headSha];
        for (let i = 0; i < heads.length; i += BATCH) await fetchBy({ head: heads.slice(i, i + BATCH).join(',') });
      }
      const rows = [...found.values()].map((r) => {
        let exp = expected;
        if (!exp && headSha && r.base_sha) { // no --base: recompute from the receipt's own base to the given head
          const b = git(root, ['rev-parse', '--verify', '-q', `${r.base_sha}^{commit}`]);
          exp = b.ok ? digestOf(root, b.out, headSha) : null;
        }
        return describeReceipt(r, keyText, exp);
      });
      const receipts = rows.filter((d) => d.digest_matches === true);
      const stale = rows.filter((d) => d.digest_matches !== true);
      if (isJson(program)) {
        console.log(JSON.stringify({ head: headSha, base: baseSha, patch_digest: expected, receipts, stale_receipts: stale }, null, 2));
        return;
      }
      printEvent(glyphLine('quox', 'review receipts', { result: `${receipts.length} match${stale.length ? `, ${stale.length} stale` : ''}`, status: receipts.length ? 'ok' : 'warn' }));
      if (expected) console.log(`  patch digest: ${expected}${baseSha ? ` (${baseSha.slice(0, 12)}..${headSha.slice(0, 12)})` : ''}`);
      if (!rows.length) console.log('  No review receipts for this patch yet. Next: a reviewer session runs `quox review attest`.');
      for (const d of receipts) printReceipt(d);
      if (stale.length) {
        console.log('  Receipts that do not match this patch (a commit was added or changed after the review, or another base):');
        for (const d of stale) printReceipt(d);
      }
    });

  review
    .command('missing')
    .description('First-parent commits on a branch since <ref> without PASS receipts from enough distinct reviewer sessions. Advisory: a receipt counts when its commit id OR its patch digest matches, and the commit id is what the reviewer asserted; only the land gate (patch digest only) proves the patch itself was reviewed')
    .option('--since <ref>', 'start after this commit (default: <branch>~20)')
    .option('--branch <ref>', 'the branch to walk', 'main')
    .option('--require <n>', 'distinct reviewer sessions needed', '2')
    .option('--repo <path>', 'the repo (default: current directory)')
    .action(async (opts) => {
      auth.requireAuth();
      if (!/^[1-9][0-9]?$/.test(String(opts.require))) throw refuse(`--require must be a whole number from 1 to 99, not ${opts.require}.`, 'pass --require 2.');
      const root = repoRoot(opts.repo);
      const tip = resolveCommit(root, opts.branch, 'branch');
      const since = resolveCommit(root, opts.since || `${opts.branch}~20`, 'since ref');
      const list = git(root, ['rev-list', '--first-parent', '--reverse', '--max-count=500', `${since}..${tip}`]).out.split('\n').filter(Boolean);
      const commits = [];
      for (const sha of list) {
        const parent = git(root, ['rev-parse', '--verify', '-q', `${sha}^1`]);
        if (!parent.ok) continue; // a root commit has no patch to review
        commits.push({ sha, subject: git(root, ['log', '-1', '--format=%s', sha]).out, patch_digest: digestOf(root, parent.out, sha) });
      }
      // quox#2197: nothing in range means nothing was checked. "0 of 0 short" read as every commit reviewed.
      if (!commits.length) {
        throw new QuoxUserError(`UNKNOWN: no first-parent commits on ${opts.branch} after ${since.slice(0, 12)}, so nothing was checked. This is not a pass.`,
          { next: `pass --since a commit that is an ancestor of ${opts.branch}, for example --since ${opts.branch}~5.`, exitCode: 2, code: 'unknown' });
      }
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('reviews.missing', { orgId });
      const bySha = new Map();
      for (let i = 0; i < commits.length; i += BATCH) {
        const part = commits.slice(i, i + BATCH);
        const data = await call(() => client.get(ep.path, { service: ep.service, query: { shas: part.map((c) => c.sha).join(','), digests: part.map((c) => c.patch_digest).join(','), require: Number(opts.require) } }), 'check');
        for (const r of (data && Array.isArray(data.results) ? data.results : [])) bySha.set(r.sha, r);
      }
      const rows = commits.map((c) => {
        const r = bySha.get(c.sha);
        return { ...c, count: r ? r.count : 0, sessions: r && r.sessions ? r.sessions : [], missing: r ? !!r.missing : true };
      });
      const missing = rows.filter((r) => r.missing);
      if (isJson(program)) {
        console.log(JSON.stringify({ branch: opts.branch, since, require: Number(opts.require), checked: rows.length, matched_by: MISSING_MATCH_NOTE, missing }, null, 2));
        return;
      }
      printEvent(glyphLine('quox', 'review gaps', { result: `${missing.length} of ${rows.length} short of ${opts.require}`, status: missing.length ? 'warn' : 'ok' }));
      for (const m of missing) console.log(`  ${m.sha.slice(0, 12)}  ${m.count} of ${opts.require}  ${m.subject}`);
      if (!missing.length) console.log(`  Every first-parent commit on ${opts.branch} since ${since.slice(0, 12)} has ${opts.require} distinct PASS reviewer sessions.`);
      console.log(`  Advisory: ${MISSING_MATCH_NOTE}.`);
    });
}
