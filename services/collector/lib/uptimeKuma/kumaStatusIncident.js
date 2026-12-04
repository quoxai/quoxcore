/**
 * Customer-safe status-page incident comms (NQ-KUMA P8): an outage gets an honest public note.
 *
 *   draft   : kuma_status_incident_draft   read, no approval. Builds {title, content, style} from a P4/P5
 *             incident and its diagnosis, in plain customer words. NO hostnames, IPs, URLs, unit/container
 *             names or secrets: the house scrubber (kumaDiagnose.scrubLine -> contentRedactor) runs first,
 *             then the customer scrub, then a final residue check that refuses to emit an unsafe draft.
 *   publish : kuma_status_incident_publish  postIncident on the status page (HIGH, approval-gated,
 *             quox.kuma.status_incident.publish). The draft is built BEFORE the approval is filed and is
 *             part of the fingerprint-bound input, so the human approves the exact public text.
 *   resolve : kuma_status_incident_resolve  unpinIncident (HIGH, approval-gated, quox.kuma.status_incident.resolve)
 *
 * The verdict only picks a category sentence; the verdict string itself (it can carry a unit or container
 * name) never reaches the text.
 */

'use strict';

const alerts = require('./kumaAlerts');
const { scrubLine } = require('./kumaDiagnose');
const { validateIncident, validateSlug, ProtocolError } = require('./maintenanceProtocol');
const { KumaAdminError } = require('./adminClient');
const gated = require('./kumaGated');

const STATUS_OPS = Object.freeze({
  publish: { tool: 'kuma_status_incident_publish', intent: 'quox.kuma.status_incident.publish', risk: 'HIGH', corr: 'KUMA_STATUS_INCIDENT_PUBLISH' },
  resolve: { tool: 'kuma_status_incident_resolve', intent: 'quox.kuma.status_incident.resolve', risk: 'HIGH', corr: 'KUMA_STATUS_INCIDENT_RESOLVE' },
});

const GENERIC_LABEL = 'one of our services';

// What a customer must never see. Used both to clean a label and to refuse an unsafe final draft.
const LEAK_PATTERNS = [
  /\bhttps?:\/\/\S+/i,                                         // URLs
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/,                               // IPv4
  /\b(?:[0-9a-f]{0,4}:){3,}[0-9a-f]{0,4}\b/i,                  // IPv6
  /\b[a-z0-9_-]+(?:\.[a-z0-9_-]+)+\b/i,                        // dotted names (FQDNs, files, versions)
  /\b[a-z][a-z-]*\d{2,}\b/i,                                   // host-style ids (web01, hyp-04, db-02)
  /\[REDACTED[^\]]*\]/,                                        // scrubber output means a secret was near
  /[A-Za-z0-9+/_-]{32,}/,                                      // key-like blobs
];

const leaks = (text) => LEAK_PATTERNS.some((re) => re.test(String(text || '')));

/** A monitor name safe to show customers, else the generic label. */
function safeLabel(name) {
  const raw = String(name == null ? '' : name).replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!raw) return GENERIC_LABEL;
  const scrubbed = scrubLine(raw, 80);
  if (scrubbed !== raw || leaks(raw)) return GENERIC_LABEL;
  return raw;
}

// verdict category -> one plain sentence. The verdict string itself is never interpolated.
function categoryOf(verdict) {
  const v = String(verdict || '');
  if (v === 'not_reproducible') return 'intermittent';
  if (v === 'dns_fail') return 'network_naming';
  if (v === 'tls_expired' || v === 'tls_handshake_failed') return 'security_cert';
  if (v === 'http_5xx' || v === 'http_error' || v === 'http_4xx' || v === 'keyword_missing') return 'errors';
  if (v === 'tcp_refused' || v === 'timeout') return 'not_responding';
  if (v === 'host_disk_full' || v.startsWith('unit_failed') || v.startsWith('container_exited')) return 'server_problem';
  return 'unknown';
}
const CAUSE_SENTENCE = {
  intermittent: 'The problem appears to be intermittent and may already be clearing.',
  network_naming: 'We have identified a network addressing problem and are working on it.',
  security_cert: 'We have identified a security certificate problem and are working on it.',
  errors: 'The service is responding with errors and we are working on a fix.',
  not_responding: 'The service is not responding and we are working to restore it.',
  server_problem: 'We have identified a problem with one of our servers and are working to restore the service.',
  unknown: 'We are investigating the cause.',
};

function humanDuration(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60); const r = m % 60;
  return `${h} hour${h === 1 ? '' : 's'}${r ? ` ${r} minutes` : ''}`;
}

/** Pure: build the public {title, content, style} from an incident row and its diagnosis (or null). */
function composeDraft(incident, diagnosis) {
  const label = safeLabel(incident.monitor_name);
  const cap = label === GENERIC_LABEL ? 'One of our services' : label;
  let draft;
  if (incident.closed_at) {
    const ms = new Date(incident.closed_at).getTime() - new Date(incident.opened_at).getTime();
    const took = Number.isFinite(ms) && ms > 0 ? ` after about ${humanDuration(ms)}` : '';
    draft = {
      title: `${cap} is working again`,
      content: `${cap} has recovered${took}. Thank you for your patience. If you still see a problem, please contact support.`,
      style: 'info',
    };
  } else {
    const cat = categoryOf(diagnosis && diagnosis.verdict);
    draft = {
      title: `${cap} is currently unavailable`,
      content: `We are aware that ${label} is not available right now and some users may be unable to use it. ${CAUSE_SENTENCE[cat]} We will update this notice as soon as we know more.`,
      style: cat === 'intermittent' ? 'warning' : 'danger',
    };
  }
  if (leaks(draft.title) || leaks(draft.content)) {
    const e = new Error('the draft still contains internal detail and was not produced'); e.code = 'unsafe_draft'; throw e;
  }
  return draft;
}

function draftFor(orgId, incidentId) {
  const inc = alerts.getIncident(orgId, incidentId);
  if (!inc) { const e = new Error('incident not found'); e.code = 'not_found'; throw e; }
  const draft = composeDraft(inc, alerts.getDiagnosis(orgId, inc.id));
  return { incident_id: inc.id, open: !inc.closed_at, ...draft };
}

/** Read tool/route entry. Never needs a Kuma credential or approval. */
async function statusIncidentDraft(incidentId, ctx) {
  if (!ctx || !ctx.orgId) return gated.failure('org_required', 'No organisation on this request');
  if (typeof incidentId !== 'string' || !incidentId.trim()) return gated.failure('invalid_input', 'incident_id is required');
  try { return { success: true, draft: draftFor(ctx.orgId, incidentId.trim()) }; } catch (err) { return gated.errorResult(err); }
}

const toKuma = (fn) => { try { return fn(); } catch (e) { if (e instanceof ProtocolError) throw new KumaAdminError('invalid_input', e.message); throw e; } };

const SPEC = {
  ops: STATUS_OPS,
  key: 'status_incident',
  buildInput(op, args, ctx) {
    const slug = toKuma(() => validateSlug(args.slug));
    if (op === 'resolve') return { slug };
    if (typeof args.incident_id !== 'string' || !args.incident_id.trim()) throw new KumaAdminError('invalid_input', 'incident_id is required');
    const d = draftFor(ctx.orgId, args.incident_id.trim()); // org-scoped: another org's incident is not_found
    const incident = toKuma(() => validateIncident({ title: d.title, content: d.content, style: d.style }));
    return { slug, incident_id: d.incident_id, ...incident };
  },
  perform: async (op, input, client) => (op === 'publish'
    ? client.postStatusIncident(input.slug, { title: input.title, content: input.content, style: input.style })
    : client.unpinStatusIncident(input.slug)),
  // The public title is customer-safe by construction; the body is not repeated in evidence.
  payload: (input, result) => ({ slug: input.slug, incident_id: input.incident_id || null, title: input.title || null, status_incident_id: (result && result.id) ?? null }),
};

function statusIncidentWrite(op, args, ctx, deps = {}) { return gated.runGated(SPEC, op, args, ctx, deps); }

module.exports = { STATUS_OPS, composeDraft, draftFor, statusIncidentDraft, statusIncidentWrite, safeLabel, leaks, setAuditFn: gated.setAuditFn };
