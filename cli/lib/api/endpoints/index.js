/**
 * QuoxCLI endpoint map — aggregated from per-domain fragment files.
 *
 * Generated as part of WP0.1 (Stream CLI-PARITY, docs/STREAM_CLI_PARITY_PLAN.md §3.2 option C),
 * refactored into per-domain fragments so parallel command work packages can add endpoints
 * without colliding on one shared file. This is a PURE, behavior-preserving extraction: every
 * entry reproduces the exact method + service + path that the corresponding call site used
 * before migration. Do not "fix" a path here without also verifying the change against the
 * real route handler — see the plan doc's correctness table (§2.2) for entries that were
 * already corrected.
 *
 * Shape: name -> { method, service, path, tags }
 *   - method: HTTP verb (or 'STREAM' for SSE via client.stream()).
 *   - service: one of the SERVICE_PORTS keys in core/config.js (auth, files, memory,
 *     orchestrator, tasks, collector).
 *   - path: either a zero-arg function returning a static path, or a function of a params
 *     object returning the interpolated path (mirrors the original template literal).
 *   - tags: coarse live-contract tags (WP0.3/WP1.2 refine these).
 *       'live-safe'  — GET, safe to fire against a live stack with no side effects.
 *       'live-write' — mutating (POST/PUT/PATCH/DELETE), needs a create/verify/delete
 *                       cycle or a sandboxed org before it can run live.
 *       'skip-live'  — /internal/* or otherwise out of scope for the live contract test.
 *
 * Naming convention: '<resource>.<action>' (dot-separated for nested resources), where
 * action is one of list/get/create/update/delete/stream, or the literal trailing verb
 * segment of the route (e.g. 'vault.rotate', 'assistants.deploy') when the route itself
 * is an action rather than plain CRUD.
 *
 * Anti-drift rule: no new call site may use a raw path literal — resolve it through this
 * map via resolveEndpoint(name, params) instead. Enforced by test/api/endpoints-lint.test.js.
 *
 * FRAGMENT CONVENTION (read this before adding new endpoints):
 *   Every entry lives in a per-domain fragment file under this directory, named after the
 *   dot-prefix of its endpoint names (the segment before the first '.', e.g. all 'runs.*'
 *   entries live in './runs.js', all 'vault.*' entries live in './vault.js'). Each fragment
 *   exports a single plain object named after its domain (camelCased if the domain contains
 *   a hyphen, e.g. 'backup-schedules.js' exports 'backupSchedules').
 *
 *   To add a brand-new domain: create ONE new file './endpoints/<domain>.js' exporting its
 *   object, then add ONE import + ONE spread line to this file (index.js). That is the only
 *   shared file a new command work package needs to touch — no other fragment file changes,
 *   so parallel work packages adding different domains cannot collide.
 *
 *   To add an endpoint to an EXISTING domain: edit only that domain's fragment file.
 *
 *   Fragments are merged below with object spread in file order. test/api/endpoints-fragments.test.js
 *   asserts (a) no duplicate keys across fragments — spreading would otherwise silently let a
 *   later fragment overwrite an earlier one — and (b) every key exported by a fragment is
 *   actually prefixed by that fragment's own domain, so a misplaced entry fails loudly instead
 *   of silently landing in the wrong file.
 */

import { actions } from './actions.js';
import { admin } from './admin.js';
import { aee } from './aee.js';
import { agentAttach } from './agent-attach.js';
import { agents } from './agents.js';
import { assistants } from './assistants.js';
import { audit } from './audit.js';
import { auth } from './auth.js';
import { awareness } from './awareness.js';
import { router } from './router.js';
import { mind } from './mind.js';
import { lucid } from './lucid.js';
import { lens } from './lens.js';
import { loops } from './loops.js';
import { away } from './away.js';
import { presence } from './presence.js';
import { tui } from './tui.js';
import { devbox } from './devbox.js';
import { oculus } from './oculus.js';
import { cliSnapshots } from './cliSnapshots.js';
import { invites } from './invites.js';
import { agentSchedules } from './agent-schedules.js';
import { backupSchedules } from './backup-schedules.js';
import { backups } from './backups.js';
import { brain } from './brain.js';
import { budgets } from './budgets.js';
import { calendarq } from './calendarq.js';
import { commitments } from './commitments.js';
import { proposals } from './proposals.js';
import { opportunities } from './opportunities.js';
import { intel } from './intel.js';
import { outcomes } from './outcomes.js';
import { ladon } from './ladon.js';
import { llama } from './llama.js';
import { nucleus } from './nucleus.js';
import { reports } from './reports.js';
import { catalog } from './catalog.js';
import { chat } from './chat.js';
import { compliance } from './compliance.js';
import { consent } from './consent.js';
import { conversations } from './conversations.js';
import { customRoles } from './custom-roles.js';
import { divisions } from './divisions.js';
import { domains } from './domains.js';
import { engagement } from './engagement.js';
import { entity } from './entity.js';
import { engine } from './engine.js';
import { executions } from './executions.js';
import { file } from './file.js';
import { files } from './files.js';
import { evidence } from './evidence.js';
import { governance } from './governance.js';
import { inbox } from './inbox.js';
import { inboxq } from './inboxq.js';
import { notesq } from './notesq.js';
import { blog } from './blog.js';
import { browser } from './browser.js';
import { contactsq } from './contactsq.js';
import { x } from './x.js';
import { llmPolicy } from './llm-policy.js';
import { hat } from './hat.js';
import { brand } from './brand.js';
import { content } from './content.js';
import { mcp } from './mcp.js';
import { members } from './members.js';
import { memory } from './memory.js';
import { mfa } from './mfa.js';
import { mon } from './mon.js';
import { objectives } from './objectives.js';
import { orgs } from './orgs.js';
import { plugins } from './plugins.js';
import { powers } from './powers.js';
import { prompts } from './prompts.js';
import { quoxbox } from './quoxbox.js';
import { quoxchat } from './quoxchat.js';
import { quoxflow } from './quoxflow.js';
import { quoxplan } from './quoxplan.js';
import { qlarity } from './qlarity.js';
import { fetchAllowlist } from './fetchAllowlist.js';
import { devServerRegistry } from './devServerRegistry.js';
import { quoxseo } from './quoxseo.js';
import { signal } from './signal.js';
import { telephony } from './telephony.js';
import { voice } from './voice.js';
import { reach } from './reach.js';
import { research } from './research.js';
import { github } from './github.js';
import { reviews } from './reviews.js';
import { runs } from './runs.js';
import { scim } from './scim.js';
import { scopes } from './scopes.js';
import { security } from './security.js';
import { server } from './server.js';
import { setup } from './setup.js';
import { skills } from './skills.js';
import { sso } from './sso.js';
import { tags } from './tags.js';
import { terminal } from './terminal.js';
import { teams } from './teams.js';
import { tg } from './tg.js';
import { tools } from './tools.js';
import { traces } from './traces.js';
import { trust } from './trust.js';
import { collector } from './collector.js';
import { triggers } from './triggers.js';
import { userLibrary } from './user-library.js';
import { users } from './users.js';
import { v1 } from './v1.js';
import { vault } from './vault.js';
import { volt } from './volt.js';
import { safety } from './safety.js';
import { stepup } from './stepup.js';
import { ward } from './ward.js';
import { webhooks } from './webhooks.js';
import { workflows } from './workflows.js';
import { QuoxError } from '../../core/errors.js';

export const ENDPOINTS = {
  ...actions,
  ...admin,
  ...aee,
  ...agentAttach,
  ...agents,
  ...assistants,
  ...audit,
  ...auth,
  ...awareness,
  ...router,
  ...mind,
  ...lucid,
  ...lens,
  ...loops,
  ...away,
  ...presence,
  ...tui,
  ...devbox,
  ...oculus,
  ...cliSnapshots,
  ...invites,
  ...agentSchedules,
  ...backupSchedules,
  ...backups,
  ...brain,
  ...budgets,
  ...calendarq,
  ...commitments,
  ...proposals,
  ...opportunities,
  ...intel,
  ...outcomes,
  ...ladon,
  ...llama,
  ...nucleus,
  ...reports,
  ...catalog,
  ...chat,
  ...compliance,
  ...consent,
  ...conversations,
  ...customRoles,
  ...divisions,
  ...domains,
  ...engagement,
  ...entity,
  ...engine,
  ...executions,
  ...file,
  ...files,
  ...evidence,
  ...governance,
  ...inbox,
  ...inboxq,
  ...notesq,
  ...blog,
  ...browser,
  ...contactsq,
  ...x,
  ...llmPolicy,
  ...hat,
  ...brand,
  ...content,
  ...mcp,
  ...members,
  ...memory,
  ...mfa,
  ...mon,
  ...objectives,
  ...orgs,
  ...plugins,
  ...powers,
  ...prompts,
  ...quoxbox,
  ...quoxchat,
  ...quoxflow,
  ...quoxplan,
  ...qlarity,
  ...fetchAllowlist,
  ...devServerRegistry,
  ...quoxseo,
  ...signal,
  ...telephony,
  ...voice,
  ...reach,
  ...research,
  ...github,
  ...reviews,
  ...runs,
  ...scim,
  ...scopes,
  ...security,
  ...server,
  ...setup,
  ...skills,
  ...sso,
  ...tags,
  ...terminal,
  ...teams,
  ...tg,
  ...tools,
  ...traces,
  ...trust,
  ...collector,
  ...triggers,
  ...userLibrary,
  ...users,
  ...v1,
  ...vault,
  ...volt,
  ...safety,
  ...stepup,
  ...ward,
  ...webhooks,
  ...workflows,
};

// quox#1936 / VULCAN FND_01M7Z50S6Z8DA58NYHEFVSZRZ7: most templates put ids into the URL raw and new URL() normalises
// '..', so an id like x/../../members aimed a request (a chat-filed write card's visible verb included) at another
// route. A string param that lands in the PATH (found by rendering the template with markers; a param that lands in the
// query string is left alone) may not hold / \ ? # %, a control character, or be '.' or '..'. Re-encoding here would
// double-encode the templates that already encode, so this refuses instead. An endpoint whose param legitimately holds
// '/' names it in pathParamsMayHoldSlash; its segments still may not be '.' or '..'.
const PATH_PARAM_BAD = /[\\?#%\u0000-\u001f\u007f]/;
// quox#1950 (VULCAN follow-up): a string param the template interpolates RAW after the literal '?' could add query
// parameters, so it may not hold & = # ? or a control character. Templates that encode their query values are left
// alone (no re-encoding, which would double-encode), as is a trailing pre-built '?...' suffix. An endpoint whose raw
// query param legitimately holds & or = names it in queryParamsMayHoldAmp; # ? and control characters stay refused.
const QUERY_PARAM_BAD = /[&=#?\u0000-\u001f\u007f]/;
const QUERY_PARAM_BAD_AMP_OK = /[#?\u0000-\u001f\u007f]/;
// Render the template with a marker per string param. The marker carries a '/', so a template that encodes the param
// shows it as %2F (encoded) and one that interpolates it raw shows the '/' (raw). A marker after the first literal '?'
// is a query param (raw ones are returned as query kinds, encoded ones are left alone); a trailing marker whose value
// starts with '?' is a pre-built query suffix and is left alone.
function pathParamKinds(entry, params) {
  const keys = Object.keys(params).filter((k) => typeof params[k] === 'string');
  if (!keys.length) return [];
  const mark = (i) => `QXPG${i}/Z`;
  const marked = { ...params };
  keys.forEach((k, i) => { marked[k] = mark(i); });
  let out;
  try { out = String(entry.path(marked)); } catch { return keys.map((k) => ({ k, raw: true })); }
  const q = out.indexOf('?');
  const pathPart = q === -1 ? out : out.slice(0, q);
  const queryPart = q === -1 ? '' : out.slice(q + 1);
  const kinds = [];
  keys.forEach((k, i) => {
    const raw = pathPart.indexOf(mark(i));
    const enc = pathPart.indexOf(encodeURIComponent(mark(i)));
    if (raw === -1 && enc === -1) {
      // quox#1950: a marker that lands raw after the first '?' is a raw query param; an encoded one is left alone.
      if (queryPart.includes(mark(i))) kinds.push({ k, query: true });
      return;
    }
    if (raw !== -1 && raw + mark(i).length === pathPart.length && String(params[k]).startsWith('?')) return;
    kinds.push({ k, raw: raw !== -1 });
  });
  return kinds;
}
function guardPathParams(name, entry, params) {
  if (!params || typeof params !== 'object') return;
  const mayHoldSlash = new Set(Array.isArray(entry.pathParamsMayHoldSlash) ? entry.pathParamsMayHoldSlash : []);
  const mayHoldAmp = new Set(Array.isArray(entry.queryParamsMayHoldAmp) ? entry.queryParamsMayHoldAmp : []);
  for (const { k, raw, query } of pathParamKinds(entry, params)) {
    const v = params[k];
    if (query) {
      if ((mayHoldAmp.has(k) ? QUERY_PARAM_BAD_AMP_OK : QUERY_PARAM_BAD).test(v)) {
        throw new QuoxError(`Refused: "${k}" for ${name} holds characters that would add or change query parameters (& = # ?, or a control character). Pass the plain value.`, 2);
      }
      continue;
    }
    let bad;
    if (!raw) bad = v === '.' || v === '..'; // encoded: only a whole dot segment survives encodeURIComponent
    else {
      const segs = mayHoldSlash.has(k) ? v.split('/') : [v];
      bad = PATH_PARAM_BAD.test(v) || (!mayHoldSlash.has(k) && v.includes('/')) || segs.some((s) => s === '.' || s === '..');
    }
    if (bad) {
      throw new QuoxError(`Refused: "${k}" for ${name} holds characters that would change which address is called (/ \\ ? # %, a control character, or a . or .. path segment). Pass the plain id.`, 2);
    }
  }
}

/**
 * Resolve an endpoint by name to its concrete { method, service, path } for this call.
 *
 * @param {string} name - key into ENDPOINTS, e.g. 'agents.list'
 * @param {object} [params] - path params, e.g. { orgId, agentId }
 * @returns {{ method: string, service: string, path: string }}
 */
export function resolveEndpoint(name, params = {}) {
  const entry = ENDPOINTS[name];
  if (!entry) {
    throw new Error(`Unknown endpoint: "${name}" (no entry in cli/lib/api/endpoints/)`);
  }
  guardPathParams(name, entry, params);
  return {
    method: entry.method,
    service: entry.service,
    path: entry.path(params),
  };
}
