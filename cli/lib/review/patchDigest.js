/**
 * TRUST-LAYER DI-1: the review PATCH DIGEST, the one value a review receipt is bound to.
 *
 * Definition (pinned by cli/test/commands/reviewPatchDigest.test.js; the offline gate has a byte-identical
 * mirror in scripts/guards/review-patch-digest.mjs and the same test proves both agree):
 *
 *   sha256 hex of the output bytes of
 *     git diff --no-color --no-ext-diff --full-index --binary -M <base> <head>
 *   after removing every `index <a>..<b>[ <mode>]` line.
 *
 * Why strip the index lines: they carry blob ids, which are a function of the whole file, not of the change,
 * so a rebase onto a new base that touched OTHER lines of the same file would change them. With them gone, a
 * pure replay onto a new base keeps the digest only if the patch text itself is identical (same hunks, same
 * context lines). Anything added after the review (one more commit, a changed line) changes the digest.
 *
 * The extra flags below only pin git's DEFAULTS so a user's git config (diff.algorithm, diff.context,
 * diff.noprefix, diff.mnemonicPrefix, diff.renames, color.diff, textconv drivers, core.quotePath) cannot change
 * the bytes; under a default config the output is exactly the command above.
 *
 * Throws on any git failure (unknown ref, not a repo): an error is never an empty digest.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export const PATCH_DIGEST_DIFF_ARGS = Object.freeze([
  '-c', 'core.quotePath=true',
  'diff', '--no-color', '--no-ext-diff', '--full-index', '--binary', '-M',
  '--no-textconv', '--diff-algorithm=myers', '--indent-heuristic', '-U3', '--inter-hunk-context=0',
  '--src-prefix=a/', '--dst-prefix=b/', '--no-relative',
]);

const INDEX_LINE = /^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]+)?$/;

/** Remove the `index <a>..<b> <mode>` lines from raw diff bytes (Buffer in, Buffer out; bytes preserved). */
export function stripIndexLines(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw);
  return Buffer.from(text.split('\n').filter((l) => !INDEX_LINE.test(l)).join('\n'), 'latin1');
}

function resolveCommit(ref, cwd) {
  const r = spawnSync('git', ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd, encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout.trim()) throw new Error(`git: ${ref} is not a commit in ${cwd || 'the current directory'}`);
  return r.stdout.trim();
}

/** sha256 hex patch digest of base..head in the repo at `cwd`. */
export function patchDigest(base, head, { cwd = process.cwd() } = {}) {
  const b = resolveCommit(base, cwd);
  const h = resolveCommit(head, cwd);
  const r = spawnSync('git', [...PATCH_DIGEST_DIFF_ARGS, b, h], { cwd, maxBuffer: 1024 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git diff ${b}..${h} failed: ${String(r.stderr || '').trim()}`);
  return createHash('sha256').update(stripIndexLines(r.stdout)).digest('hex');
}
