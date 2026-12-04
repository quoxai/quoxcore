/**
 * FND_01M7129C9S2RVW1PC9Z4MW2AGR: the linked-envelope lookup behind
 * GET /governance/incidents/:id, moved out of server.js so it can be tested.
 *
 * Envelopes are matched by corr AND the incident's org_id. Corrs are not
 * unique across tenants (anomaly corrs are ANOM_<agent>_<metric>_<hour> and
 * core agent ids are the same in every org), so a corr-only match listed other
 * orgs' envelopes on an incident.
 *
 * The envelopes that belong to an incident carry the incident's org at the
 * storeAuditEnvelope choke point (deriveEnvelopeOrgId): the governance
 * self-envelopes (created/updated/witnessed) put the incident org in
 * payload.org_id, and AOCL layer envelopes put it in payload.orgId, which is
 * the same field mapEnvelopeToIncident reads for the incident org. Untagged
 * (NULL org) rows are never returned: they have no tenant, so no tenant may
 * claim them, and their payloads carry no org to match on either.
 */

'use strict';

const ENVELOPE_LIMIT = 200;

function listIncidentEnvelopes(aeeDb, incident) {
  if (!aeeDb || !incident || !incident.corr || !incident.org_id) return [];
  return aeeDb
    .prepare(`SELECT id, ts, type, "from", "to", intent FROM envelopes WHERE corr = ? AND org_id = ? ORDER BY ts ASC LIMIT ${ENVELOPE_LIMIT}`)
    .all(incident.corr, incident.org_id);
}

module.exports = { listIncidentEnvelopes, ENVELOPE_LIMIT };
