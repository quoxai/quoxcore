/**
 * Resolve the org a node acts for (VULCAN FND_01M7AT9EQVFCK0AFBCZEWSMWJ0,
 * FND_01M7NWBHB39ZQJXAEDJJA891M6).
 *
 * The run's authenticated org (context.orgId) wins. Candidates (node config,
 * workflow metadata, trigger input) are author- or client-controlled: when the
 * authenticated org is present and any candidate names a DIFFERENT org, the
 * caller must fail the node rather than silently pick one. Candidates are only
 * used when no authenticated org exists, in the order given.
 */
export type RunOrgResult =
  | { ok: true; orgId: string | undefined }
  | { ok: false; error: { code: 'org_mismatch'; message: string } };

function asOrg(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

export function resolveRunOrg(contextOrgId: string | undefined, ...candidates: unknown[]): RunOrgResult {
  const authed = asOrg(contextOrgId);
  const set = candidates.map(asOrg).filter((c): c is string => c !== undefined);
  if (authed) {
    if (set.some((c) => c !== authed)) {
      return {
        ok: false,
        error: {
          code: 'org_mismatch',
          message: "Node org (config, workflow metadata or trigger input) does not match the run's authenticated org; refusing to run against another tenant",
        },
      };
    }
    return { ok: true, orgId: authed };
  }
  return { ok: true, orgId: set[0] };
}
