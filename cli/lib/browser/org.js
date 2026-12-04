/**
 * The organisation a `quox browser` verb acts in (FND_01M85ZBBBWF8WAD2SC5TY1HY94, VULCAN 2026-11-24).
 *
 * --org wins. Otherwise an explicit -p/--profile means that profile's own organisation: an inherited QUOX_ORG_ID (a
 * resident shell exports one) never overrides it, or `-p scratch browser doctor` reported the owner's org. With no -p,
 * QUOX_ORG_ID keeps its documented meaning. The server still locks a user token to its own org; this keeps what the
 * CLI says and sends in line with it.
 */
export function browserOrgId({ auth, program, env = process.env } = {}) {
  let opts = {};
  try { opts = program && typeof program.opts === 'function' ? (program.opts() || {}) : {}; } catch { opts = {}; }
  const override = opts.org || (opts.profile ? undefined : env.QUOX_ORG_ID) || undefined;
  try { return (auth && typeof auth.getOrgId === 'function' && auth.getOrgId(override)) || null; } catch { return null; }
}
