/**
 * #957: the one call every Browser-Q tool makes to ScreenCap /execute.
 *
 * ScreenCap needs 46-56 s to load a real page (quox.ai, 2026-10-15), so the old per-tool 30 s
 * abort failed every read, and each tool's bare catch reported the abort as "service unavailable"
 * while ScreenCap was up and finishing the job. Each failure now says what actually happened.
 */

'use strict';

const { wrap: wrapUntrusted } = require('./browserBoundary');

const SCREENCAP_TIMEOUT_MS = 90000;
// quox#1090: ScreenCap runs Lighthouse in its own Chrome with a 120 s hard timeout, so the collector
// waits past that (to get the honest timeout or result back), and stays inside Browser-Q's 180 s wait.
const LIGHTHOUSE_TIMEOUT_MS = 150000;
// t2-browser-pdf (2026-10-19): a long page's PDF is real render work; ScreenCap gives page.pdf 110 s, so the collector
// waits past that (to get the honest timeout or the file back), and stays inside Browser-Q's 180 s wait.
const PDF_TIMEOUT_MS = 125000;
const toolTimeoutMs = (toolId) => (toolId === 'browser_lighthouse' ? LIGHTHOUSE_TIMEOUT_MS
  : toolId === 'browser_pdf' ? PDF_TIMEOUT_MS : SCREENCAP_TIMEOUT_MS);

// VULCAN FND_01M6MD7ZXY1C1GA1QFDN5MVHWM: ScreenCap keys live browser pages by session_id, and almost
// every Browser-Q tool sent none, so every org's calls landed on ScreenCap's one 'default' session (same
// page, same cookies, same logins). The VERIFIED caller org (ctx.orgId from executeTool's ctx, never a
// model-supplied value) now reaches this one call path through AsyncLocalStorage: every TOOL_DEFS
// browser_* execute is wrapped once in agentTools.js (withBrowserCallerOrg), so no call site can forget.
// The session id is namespaced `org:<orgId>:<id or 'default'>` and the org is sent as context.orgId,
// which ScreenCap binds to the session and checks on every reuse.
// A call with no org on it (a genuinely internal collector call outside any org-scoped tool run) keeps
// the old unscoped behaviour; nothing org-scoped reaches ScreenCap that way.
const { AsyncLocalStorage } = require('node:async_hooks');
const browserCallerOrg = new AsyncLocalStorage();

/** Run fn with the verified caller org as the Browser-Q org for every screencapExecute inside it. */
function runWithBrowserCallerOrg(orgId, fn, identity = {}) {
  // BROWSERQ P0-B: the verified agent and user ids (from executeTool's ctx, never model input) ride
  // along so ScreenCap can pass the agent to the Vault lease gate and attribute the user.
  const agentId = identity && identity.agentId ? String(identity.agentId) : null;
  const userId = identity && identity.userId ? String(identity.userId) : null;
  return browserCallerOrg.run({ orgId: orgId ? String(orgId) : null, agentId, userId }, fn);
}

/** Wrap a tool's execute(input, ctx) so its ScreenCap calls carry ctx.orgId. */
function withBrowserCallerOrg(execute) {
  if (typeof execute !== 'function' || execute.browserCallerOrgScoped) return execute;
  const wrapped = function browserOrgScopedExecute(input, ctx) {
    return runWithBrowserCallerOrg(ctx && ctx.orgId, () => execute.call(this, input, ctx),
      { agentId: ctx && ctx.agentId, userId: ctx && ctx.userId });
  };
  wrapped.browserCallerOrgScoped = true;
  return wrapped;
}

function currentBrowserCallerOrg() {
  const store = browserCallerOrg.getStore();
  return (store && store.orgId) || null;
}

function currentBrowserCallerIdentity() {
  const store = browserCallerOrg.getStore();
  return { agentId: (store && store.agentId) || null, userId: (store && store.userId) || null };
}

// ScreenCap handlers that fall back to its shared 'default' session when no session_id is sent
// (services/screencap/server.js TOOL_HANDLERS, `input.session_id || 'default'`). For these an
// org-scoped call always sends the org's own default. Other tools keep their own fallback (a monitor's
// or objective's own id) and only get a given session_id namespaced. Pinned against server.js by
// test/screencapSessionOrgScope.test.js.
const DEFAULT_SESSION_TOOLS = new Set([
  'browser_navigate', 'browser_click', 'browser_type', 'browser_extract', 'browser_extract_table',
  'browser_extract_schema', 'browser_extract_template', 'browser_extract_links', 'browser_extract_metadata',
  'browser_scroll', 'browser_select', 'browser_wait', 'browser_fill_form', 'browser_analyze_forms',
  'browser_pdf', 'browser_download', 'browser_lighthouse', 'browser_new_tab', 'browser_switch_tab',
  'browser_list_tabs', 'browser_find_element', 'browser_session_destroy', 'browser_screenshot',
  'browser_a11y_snapshot', 'browser_session_close', 'browser_login', 'browser_save_cookies',
  'browser_restore_cookies', 'browser_record_start', 'browser_record_stop', 'browser_replay',
  'browser_video_start', 'browser_video_stop', 'browser_verify', 'browser_target_describe',
]);

// BROWSERQ-P2 S6: tools whose result is ScreenCap's own bookkeeping, never page content, so the
// untrusted boundary is not applied (browser_session_list is post-filtered by org in agentTools.js).
const NO_PAGE_CONTENT_TOOLS = new Set(['browser_session_list', 'browser_session_close']);

/** The org's own ScreenCap session id. A model-supplied id can never name another org's session. */
function orgSessionId(orgId, sessionId) {
  const prefix = `org:${encodeURIComponent(String(orgId))}:`; // encoded: an org id can never forge another's prefix
  const given = sessionId == null || sessionId === '' ? 'default' : String(sessionId);
  return given.startsWith(prefix) ? given : `${prefix}${given}`;
}

function orgScopedInput(toolId, input, orgId) {
  if (!orgId) return input;
  const base = input && typeof input === 'object' ? input : {};
  const given = base.session_id;
  if ((given == null || given === '') && !DEFAULT_SESSION_TOOLS.has(toolId)) return input;
  return { ...base, session_id: orgSessionId(orgId, given) };
}

async function screencapExecute(toolId, input, { timeoutMs = toolTimeoutMs(toolId) } = {}) {
  const screencapUrl = process.env.SCREENCAP_URL || 'http://screencap:3300';
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  const orgId = currentBrowserCallerOrg();
  const body = { tool_id: toolId, input: orgScopedInput(toolId, input, orgId), agent_id: 'browser-q' };
  if (orgId) body.context = { orgId };
  if (body.context) {
    // BROWSERQ P0-B: verified agent/user ids from ctx (never input), for the lease gate and attribution.
    const { agentId, userId } = currentBrowserCallerIdentity();
    if (agentId) body.context.agentId = agentId;
    if (userId) body.context.userId = userId;
  }
  let resp;
  try {
    resp = await fetch(`${screencapUrl}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(serviceKey ? { 'x-service-key': serviceKey } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { success: false, error_code: 'screencap_timeout', error: `ScreenCap took longer than ${Math.round(timeoutMs / 1000)} s for ${toolId}, so this call stopped waiting. ScreenCap may still finish it; nothing was confirmed.` };
    }
    return { success: false, error_code: 'screencap_unavailable', error: `ScreenCap service unavailable for ${toolId}: ${(err && err.cause && err.cause.code) || (err && err.message) || 'request failed'}` };
  }
  if (!resp.ok) return { success: false, error_code: 'screencap_http_error', error: `ScreenCap returned HTTP ${resp.status} for ${toolId}` };
  const data = await resp.json();
  const result = data.result || data;
  // Session bookkeeping is ScreenCap's own data (the collector filters it by org next), not page content.
  if (NO_PAGE_CONTENT_TOOLS.has(toolId)) return withoutImageBytes(result, { boundary: false });
  return withoutImageBytes(result, { url: input && typeof input.url === 'string' ? input.url : undefined });
}

// quox#1034: this is the one path every Browser-Q tool result takes to a model, on every provider.
// ScreenCap stores images and returns a reference; if bytes ever arrive here anyway (an older
// ScreenCap, a new tool), they are dropped, never passed to the model, and the result is bounded.
const MAX_BROWSER_RESULT_CHARS = 16000;
const MAX_FIELD_CHARS = 6000;
// BROWSERQ-P2 S6 (PHASE2_DESIGN section 3): page content leaves here only inside the untrusted
// boundary (lib/browserBoundary.js). Image bytes are dropped and long fields cut first, then the
// page-derived fields move under `untrusted` with a fresh nonce. `fallback.url` (the requested URL)
// names the origin only when ScreenCap returned no page URL of its own.
function withoutImageBytes(result, fallback = {}) {
  if (!result || typeof result !== 'object') return result;
  let out = result;
  if ('screenshot_base64' in result) {
    // eslint-disable-next-line no-unused-vars
    const { screenshot_base64: _b, screenshot_media_type: _m, ...rest } = result;
    out = { ...rest, screenshot_summary: rest.screenshot_summary || 'A screenshot was taken; its image bytes were not passed to the model. Call browser_screenshot for a stored copy.' };
    if (JSON.stringify(out).length > MAX_BROWSER_RESULT_CHARS) {
      const cut = [];
      for (const [k, v] of Object.entries(out)) {
        if (typeof v === 'string' && v.length > MAX_FIELD_CHARS) { out[k] = `${v.slice(0, MAX_FIELD_CHARS)}… [cut: ${v.length} chars]`; cut.push(k); }
      }
      if (cut.length) out.truncated_fields = cut;
    }
  }
  if (fallback.boundary === false) return out;
  const pageUrl = out.final_url || out.url || out.current_url || fallback.url;
  return wrapUntrusted(out, pageUrl ? { url: pageUrl } : {});
}

module.exports = { screencapExecute, runWithBrowserCallerOrg, withBrowserCallerOrg, currentBrowserCallerOrg, currentBrowserCallerIdentity, orgSessionId, DEFAULT_SESSION_TOOLS, SCREENCAP_TIMEOUT_MS, LIGHTHOUSE_TIMEOUT_MS, PDF_TIMEOUT_MS, toolTimeoutMs, MAX_BROWSER_RESULT_CHARS, withoutImageBytes, NO_PAGE_CONTENT_TOOLS };
