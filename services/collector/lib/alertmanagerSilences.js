/**
 * WAZ: governed, org-scoped read of Alertmanager silences, behind
 * GET /api/v1/monitoring/silences and `quox mon silences`.
 *
 * The Alertmanager URL comes from the same boundary the alerts_silences tool
 * uses (alertmanagerConfig.resolveAlertmanagerTarget): the caller org's own
 * ALERTMANAGER_URL setting, or the instance layers for the operator org only.
 * Any other org gets the honest not-configured error and no request is sent.
 *
 * An error is never an empty list: a non-2xx (redirects included, since
 * redirect is manual), an unreachable Alertmanager or a body that is not a
 * list all come back as { ok: false }.
 */

'use strict';

/** One silence in the documented shape. */
function shapeSilence(s) {
  return {
    id: s.id,
    state: (s.status && s.status.state) || 'unknown',
    matchers: (Array.isArray(s.matchers) ? s.matchers : []).map((m) => ({
      name: m.name,
      value: m.value,
      isRegex: !!m.isRegex,
      isEqual: m.isEqual === undefined ? true : !!m.isEqual,
    })),
    startsAt: s.startsAt,
    endsAt: s.endsAt,
    createdBy: s.createdBy,
    comment: s.comment,
  };
}

/**
 * @param {{ orgId: string|null|undefined, all?: boolean }} opts
 * @param {{ amDeps?: object, fetch?: Function }} [deps]
 * @returns {Promise<{ ok: true, silences: object[] } | { ok: false, status: number, code: string, error: string }>}
 */
async function listAlertmanagerSilences({ orgId, all = false } = {}, deps = {}) {
  const amConfig = require('./alertmanagerConfig.js');
  const am = await amConfig.resolveAlertmanagerTarget(orgId || null, deps.amDeps || {});
  if (!am.url) {
    if (am.refused) return { ok: false, status: 400, code: 'refused', error: am.error };
    return {
      ok: false,
      status: 404,
      code: 'not_configured',
      error: am.error || amConfig.MONITORING_NOT_CONFIGURED_FOR_ORG,
    };
  }
  const doFetch = deps.fetch || fetch;
  let resp;
  try {
    resp = await doFetch(`${am.url}/api/v2/silences`, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  } catch (err) {
    return { ok: false, status: 502, code: 'unreachable', error: `Alertmanager unreachable: ${err.message}` };
  }
  if (!resp || !resp.ok) {
    return { ok: false, status: 502, code: 'upstream_error', error: `Alertmanager returned ${resp ? resp.status : 'no response'}` };
  }
  let body;
  try {
    body = await resp.json();
  } catch (err) {
    return { ok: false, status: 502, code: 'upstream_error', error: `Alertmanager returned an unreadable body: ${err.message}` };
  }
  if (!Array.isArray(body)) {
    return { ok: false, status: 502, code: 'upstream_error', error: 'Alertmanager returned a body that is not a list of silences' };
  }
  const silences = body
    .filter((s) => s && (all || (s.status && s.status.state === 'active')))
    .map(shapeSilence);
  return { ok: true, silences };
}

/** Express handler: GET /api/v1/monitoring/silences[?all=1]. */
async function handleListSilences(req, res, deps = {}) {
  const orgId = req.user && req.user.org_id;
  const q = (req.query && req.query.all) || '';
  const all = q === '1' || q === 'true';
  let r;
  try {
    r = await listAlertmanagerSilences({ orgId, all }, deps);
  } catch (err) {
    return res.status(500).json({ success: false, error: 'internal_error', detail: err.message });
  }
  if (!r.ok) return res.status(r.status).json({ success: false, error: r.code, detail: r.error });
  return res.json({ success: true, silences: r.silences, count: r.silences.length, all });
}

module.exports = { listAlertmanagerSilences, handleListSilences, shapeSilence };
