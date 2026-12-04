/**
 * `quox browser` Inspect plane verbs: inspect, read, console, network, screenshot, origins list|add|remove
 * (BROWSERQ Phase 1 slice S2, PHASE1_DESIGN.md sections 2.2 and 7).
 *
 * Inspect = Qlarity through the collector proxy, the SAME `qlarity.*` calls `quox qlarity` makes. The helpers are
 * imported from lib/commands/qlarity.js (exported for this slice, behaviour unchanged), so the session lifecycle
 * (login-session reuse, close-on-open-failure quox#680) is one implementation, not two. `quox qlarity` keeps its own
 * output; these verbs answer one `quox.browser/v1` envelope and put the legacy payload under `data` verbatim
 * (read: {page, result, blocked}; console: {page, messages, total, dropped}; network: {page, events, total, dropped}).
 *
 * Session rule, every verb: a FRESH session is closed on every exit path; a reused one (explicit --session, or a
 * `quox qlarity login` session for the origin) is never closed, because closing it would log the caller out.
 *
 * Viewport honesty: only `screenshot` takes a real per-call viewport. `read` has no viewport field on the server, so
 * --viewport/--device on read exit 2 `viewport_not_supported` before any session. `inspect --device mobile` (or
 * --viewport WxH) runs the `responsive_sweep` inspector at that width instead of `layout_health`: a sweep, not
 * device emulation, and the envelope says so in `warnings`.
 *
 * `evidence.receipt_ref` is null: the collector proxy emits an AEE envelope but returns no id to the client.
 */

import fs from 'node:fs';
import path from 'node:path';
import { browserGroup } from './browser.js';
import {
  call, openSession, finishOneShot, shownUrl, settleOpts, annotate, screenshotDir, screenshotFilename,
  SELECTOR_INSPECTORS, normaliseOrigin, parseCaptureGeometryOptions,
} from './qlarity.js';
import { envelope, failure, fromError, emit } from '../browser/contract.js';
import { entryFor } from '../browser/registry.js';

const CHECKS = ['layout', 'console', 'network'];
const DEVICES = {
  mobile: { viewport: { width: 390, height: 844 }, device_scale_factor: 3 },
  desktop: { viewport: { width: 1280, height: 720 }, device_scale_factor: 1 },
};

function ctxOf(verb) {
  const e = entryFor(verb);
  return { verb, plane: e?.plane || 'inspect', engine: e?.engine || 'qlarity-playwright', effect: e?.effect || 'read' };
}

function usage(verb, code, message, hint = null) {
  const c = ctxOf(verb);
  return failure({ verb, plane: c.plane, engine: c.engine, code, message, hint, execution: { effect: c.effect } });
}

/** Thrown error -> failure envelope, with qlarity's own explanation as the hint when the house has none. */
function errorEnvelope(err, verb, execution = {}) {
  const c = ctxOf(verb);
  let annotated = err;
  try { annotate(err); } catch (e) { annotated = e; }
  const env = fromError(annotated, { verb, plane: c.plane, engine: c.engine, effect: c.effect });
  Object.assign(env.execution, execution);
  if (!env.error.hint) {
    const extra = String(annotated?.message || '').split('\n').slice(1).join(' ').trim();
    if (extra) env.error.hint = extra;
  }
  return env;
}

/**
 * The one-shot lifecycle every page verb shares: open (or reuse) a session, run `work`, close a fresh session on
 * every exit path. `work` returns { data, evidence?, warnings? }.
 *
 * qlarity#23 (as main's `quox qlarity` one-shots): on a reused session (--session, or a login) openSession takes a
 * page of this call's own and returns its pageId; `work` must target that page, and the exit path closes only that
 * page (finishOneShot), never the session, which may hold a login.
 */
async function withPage(client, verb, url, options, work) {
  const c = ctxOf(verb);
  const started = Date.now();
  let sessionId = null;
  let reused = false;
  let pageId = null;
  const execution = () => ({ effect: c.effect, session_id: sessionId, requested_url: url, elapsed_ms: Date.now() - started });
  try {
    const o = await openSession(client, url, { ...settleOpts(options), sessionId: options.session });
    sessionId = o.sessionId;
    reused = o.reused;
    pageId = o.pageId;
    const { data, evidence, warnings } = await work({ sessionId, pageId, opened: o.opened });
    return envelope({
      verb, plane: c.plane, engine: c.engine, data,
      execution: { ...execution(), final_url: shownUrl(o.opened) ?? null },
      evidence, warnings,
    });
  } catch (err) {
    return errorEnvelope(err, verb, execution());
  } finally {
    await finishOneShot(client, { sessionId, reused, pageId });
  }
}

function pageLine(env) {
  const p = env.data?.page;
  return p ? `\u{1F50D} BROWSER │ ${p.url} (${p.status}) ${p.title || ''}`.trimEnd() : '';
}

function blockedLines(list) {
  if (!Array.isArray(list) || !list.length) return [];
  return ['', `blocked by egress policy (${list.length}):`, ...list.map((b) => `  ${b.url} -> ${b.reason}`)];
}

function warningLines(env) {
  return (env.warnings || []).map((w) => `note: ${w}`);
}

// ---------------------------------------------------------------- human renderers

function humanRead(env, inspector) {
  if (!env.ok) return null;
  return [pageLine(env), '', `${inspector || 'result'}:`, JSON.stringify(env.data.result, null, 2), ...blockedLines(env.data.blocked)].join('\n');
}

function humanConsole(env) {
  if (!env.ok) return null;
  const d = env.data;
  const lines = [pageLine(env), '', `console (${d.total}):`, JSON.stringify(d.messages, null, 2)];
  if (d.dropped) lines.push('', `${d.dropped} message(s) dropped (ring buffer full)`);
  return lines.join('\n');
}

function humanNetwork(env) {
  if (!env.ok) return null;
  const d = env.data;
  const lines = [pageLine(env), '', `network (${d.total}):`, JSON.stringify(d.events, null, 2)];
  if (d.dropped) lines.push('', `${d.dropped} event(s) dropped (ring buffer full)`);
  return lines.join('\n');
}

function humanInspect(env) {
  if (!env.ok) return null;
  const d = env.data;
  const lines = [pageLine(env)];
  if (d.layout) lines.push('', `layout (${d.layout.inspector}):`, JSON.stringify(d.layout.result, null, 2));
  if (d.console) lines.push('', `console (${d.console.total}):`, JSON.stringify(d.console.messages, null, 2));
  if (d.network) lines.push('', `network (${d.network.total}):`, JSON.stringify(d.network.events, null, 2));
  lines.push(...blockedLines(d.blocked), ...warningLines(env));
  return lines.join('\n');
}

function humanScreenshot(env) {
  if (!env.ok) return null;
  const d = env.data;
  const lines = [pageLine(env), `saved ${d.bytes} bytes to ${d.path}`, `sha256 ${d.sha256}`];
  if (d.viewport) lines.push(`viewport ${d.viewport.width}x${d.viewport.height} @${d.device_scale_factor ?? 1}x`);
  return lines.join('\n');
}

function humanOrigins(env) {
  if (!env.ok) return null;
  const d = env.data || {};
  const lines = [`policy: ${d.policy}`];
  if (d.origins?.length) {
    lines.push('this org:', ...d.origins.map((e) => `  ${e.origin}${e.note ? `  (${e.note})` : ''}`));
  } else {
    lines.push('this org: none declared yet; add one with `quox browser origins add <origin>`');
  }
  if (d.install_wide?.length) lines.push('install-wide (set by the operator, applies to every org):', ...d.install_wide.map((e) => `  ${e}`));
  return lines.join('\n');
}

function humanOriginsAdd(env) {
  if (!env.ok) return null;
  const d = env.data || {};
  return [...warningLines(env), `\u{1F50D} BROWSER │ origins add │ added ${d.entry?.origin}`, `  ${d.origins?.length ?? 0} origin(s) now declared for this org`].join('\n');
}

function humanOriginsRemove(env) {
  if (!env.ok) return null;
  return env.data?.removed
    ? `\u{1F50D} BROWSER │ origins remove │ removed ${env.execution.requested_url}`
    : `nothing to remove: ${env.execution.requested_url} was not declared for this org`;
}

// ---------------------------------------------------------------- verbs (exported for tests and chat reuse)

export function parseChecks(raw) {
  if (raw === undefined || raw === null || raw === true) return { checks: [...CHECKS] };
  const list = String(raw).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = list.filter((c) => !CHECKS.includes(c));
  if (!list.length || bad.length) return { error: `--checks takes a comma list of ${CHECKS.join(', ')}${bad.length ? `; unknown: ${bad.join(', ')}` : ''}` };
  return { checks: CHECKS.filter((c) => list.includes(c)) };
}

export async function runInspect(client, url, options = {}) {
  const verb = 'browser inspect';
  const parsed = parseChecks(options.checks);
  if (parsed.error) return usage(verb, 'bad_args', parsed.error, 'quox browser inspect <url> --checks layout,console,network');
  if (options.device !== undefined && !DEVICES[options.device]) {
    return usage(verb, 'bad_args', `--device must be mobile or desktop, not ${options.device}`, 'quox browser inspect <url> --device mobile');
  }
  let sweepWidth = null;
  if (options.viewport !== undefined) {
    try { sweepWidth = parseCaptureGeometryOptions({ viewport: options.viewport }).viewport.width; } catch (e) {
      return usage(verb, 'invalid_viewport', e.message, 'quox browser inspect <url> --viewport 390x844');
    }
  } else if (options.device === 'mobile') {
    sweepWidth = DEVICES.mobile.viewport.width;
  }
  const { checks } = parsed;
  const warnings = [];
  if (sweepWidth !== null) {
    if (checks.includes('layout')) {
      warnings.push(`layout ran responsive_sweep at width ${sweepWidth}: a sweep, not device emulation (Inspect has no per-session viewport yet)`);
    } else {
      warnings.push('--viewport/--device only changes the layout check, which was not requested');
    }
  }

  return withPage(client, verb, url, options, async ({ sessionId, pageId, opened }) => {
    const data = { page: opened, checks };
    if (checks.includes('layout')) {
      const body = sweepWidth !== null ? { inspector: 'responsive_sweep', widths: [String(sweepWidth)] } : { inspector: 'layout_health' };
      if (pageId) body.page_id = pageId;
      const r = await call(client, 'qlarity.session.inspect', { sessionId }, body);
      data.layout = { inspector: body.inspector, ...(body.widths ? { widths: body.widths } : {}), result: r.result };
    }
    if (checks.includes('console')) {
      const c = await call(client, 'qlarity.session.console', { sessionId, pageId });
      data.console = { messages: c.messages, total: c.total, dropped: c.dropped };
    }
    if (checks.includes('network')) {
      const n = await call(client, 'qlarity.session.network', { sessionId, pageId });
      data.network = { events: n.events, total: n.total, dropped: n.dropped };
    }
    const b = await call(client, 'qlarity.session.blocked', { sessionId });
    data.blocked = b.blocked;
    return { data, evidence: { blocked: Array.isArray(b.blocked) ? b.blocked : [] }, warnings };
  });
}

export async function runRead(client, url, options = {}) {
  const verb = 'browser read';
  if (options.viewport !== undefined || options.device !== undefined) {
    return usage(verb, 'viewport_not_supported',
      'read takes no viewport: the Inspect read runs at the session default, and a viewport here would be silently ignored',
      `quox browser screenshot ${url} --device mobile (real viewport), or quox browser inspect ${url} --device mobile (a width sweep)`);
  }
  const inspector = options.inspector || 'computed_style';
  if (SELECTOR_INSPECTORS.includes(inspector) && !options.selector) {
    return usage(verb, 'selector_required', `${inspector} needs --selector`, `quox browser read ${url} --inspector ${inspector} --selector 'body'`);
  }
  return withPage(client, verb, url, options, async ({ sessionId, pageId, opened }) => {
    const args = {};
    if (pageId) args.page_id = pageId;
    if (options.selector) args.selector = options.selector;
    if (options.key) args.key = options.key;
    if (options.properties) args.properties = options.properties.split(',').map((x) => x.trim());
    if (options.assert) args.assert = options.assert;
    if (options.value !== undefined) args.value = options.value;
    if (options.name) args.name = options.name;
    if (options.widths) args.widths = options.widths.split(',').map((x) => x.trim());
    if (options.depth !== undefined) args.depth = parseInt(options.depth, 10);
    const r = await call(client, 'qlarity.session.inspect', { sessionId }, { inspector, ...args });
    const b = await call(client, 'qlarity.session.blocked', { sessionId });
    return {
      data: { page: opened, result: r.result, blocked: b.blocked },
      evidence: { blocked: Array.isArray(b.blocked) ? b.blocked : [] },
    };
  });
}

export async function runConsole(client, url, options = {}) {
  return withPage(client, 'browser console', url, options, async ({ sessionId, pageId, opened }) => {
    const c = await call(client, 'qlarity.session.console', { sessionId, pageId });
    return { data: { page: opened, messages: c.messages, total: c.total, dropped: c.dropped } };
  });
}

export async function runNetwork(client, url, options = {}) {
  return withPage(client, 'browser network', url, options, async ({ sessionId, pageId, opened }) => {
    const n = await call(client, 'qlarity.session.network', { sessionId, pageId });
    return { data: { page: opened, events: n.events, total: n.total, dropped: n.dropped } };
  });
}

export async function runScreenshot(client, url, options = {}) {
  const verb = 'browser screenshot';
  if (options.device !== undefined && !DEVICES[options.device]) {
    return usage(verb, 'bad_args', `--device must be mobile or desktop, not ${options.device}`, 'quox browser screenshot <url> --device mobile');
  }
  let geometry;
  try {
    geometry = {
      ...(options.device ? { viewport: { ...DEVICES[options.device].viewport }, device_scale_factor: DEVICES[options.device].device_scale_factor } : {}),
      ...parseCaptureGeometryOptions({ viewport: options.viewport, deviceScaleFactor: options.deviceScaleFactor }),
    };
  } catch (e) {
    return usage(verb, 'invalid_viewport', e.message, 'quox browser screenshot <url> --viewport 1440x900');
  }
  return withPage(client, verb, url, options, async ({ sessionId, pageId, opened }) => {
    const body = { ...geometry };
    if (pageId) body.page_id = pageId;
    if (options.selector) body.selector = options.selector;
    if (options.fullPage) body.full_page = true;
    if (options.waitFor) body.wait_for = options.waitFor;
    if (Number.isFinite(options.waitMs)) body.wait_ms = options.waitMs;
    if (options.reducedMotion === false) body.reduced_motion = false;
    const shot = await call(client, 'qlarity.session.screenshot', { sessionId }, body);
    const dir = screenshotDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, screenshotFilename(opened?.url || url));
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    return {
      data: { page: opened, path: file, bytes: shot.bytes, sha256: shot.sha256, viewport: shot.viewport ?? null, device_scale_factor: shot.device_scale_factor ?? null },
      evidence: { screenshot_ref: file },
    };
  });
}

export async function runOriginsList(client) {
  const verb = 'browser origins list';
  const c = ctxOf(verb);
  try {
    const d = await call(client, 'qlarity.orgAllowlist.list');
    return envelope({ verb, plane: c.plane, engine: c.engine, data: d, execution: { effect: c.effect } });
  } catch (err) {
    return errorEnvelope(err, verb);
  }
}

const ADMIN_HINT = (sub, origin) => `adding or removing an origin is an org-admin action by design (an agent cannot self-authorize egress); retry as an org admin: quox -p <admin-profile> browser origins ${sub} ${origin}`;

export async function runOriginsAdd(client, rawOrigin, options = {}) {
  const verb = 'browser origins add';
  const c = ctxOf(verb);
  const origin = normaliseOrigin(rawOrigin);
  const warnings = origin !== rawOrigin ? [`allowlisting ${origin} (scheme+host+port of ${rawOrigin})`] : [];
  const execution = { effect: c.effect, requested_url: origin };
  try {
    const d = await call(client, 'qlarity.orgAllowlist.add', {}, { origin, note: options.note });
    return envelope({ verb, plane: c.plane, engine: c.engine, data: d, execution, warnings });
  } catch (err) {
    const env = errorEnvelope(err, verb, execution);
    if (err?.status === 403 && env.error.code === 'forbidden') env.error.hint = ADMIN_HINT('add', origin);
    env.warnings = warnings;
    return env;
  }
}

export async function runOriginsRemove(client, origin) {
  const verb = 'browser origins remove';
  const c = ctxOf(verb);
  const execution = { effect: c.effect, requested_url: origin };
  try {
    const d = await call(client, 'qlarity.orgAllowlist.remove', { origin });
    return envelope({ verb, plane: c.plane, engine: c.engine, data: d, execution });
  } catch (err) {
    const env = errorEnvelope(err, verb, execution);
    if (err?.status === 403 && env.error.code === 'forbidden') env.error.hint = ADMIN_HINT('remove', origin);
    return env;
  }
}

// ---------------------------------------------------------------- registrar

const desc = (verb, fallback) => entryFor(verb)?.summary || fallback;

export function registerBrowserInspectCommands(program, ctx = {}) {
  const { client } = ctx;
  const b = browserGroup(program);
  const out = (env, options, human) => emit(env, { program, options, human });

  const settle = (cmd) => cmd
    .option('--wait-until <cond>', 'navigation wait: load | domcontentloaded | networkidle')
    .option('--settle <ms>', 'extra settle time after navigation, ms')
    .option('--session <id>', 'reuse an existing Inspect session (never closed by this verb)')
    .option('--json', 'print the quox.browser/v1 envelope');

  settle(b.command('inspect <url>')
    .description(desc('browser inspect', 'Layout, console and network health of one page in one session'))
    .option('--checks <list>', 'comma list of layout, console, network (default all three)')
    .option('--viewport <WxH>', 'layout check as a responsive_sweep at this width (a sweep, not emulation)')
    .option('--device <name>', 'mobile (a responsive_sweep at 390) or desktop (layout_health)'))
    .action(async (url, options) => out(await runInspect(client, url, options), options, humanInspect));

  settle(b.command('read <url>')
    .description(desc('browser read', 'One named inspector read, as quox qlarity read'))
    .option('--inspector <name>', 'named inspector', 'computed_style')
    .option('--selector <css>', 'CSS selector for the inspector')
    .option('--properties <list>', 'comma-separated CSS properties to narrow the result')
    .option('--key <key>', 'storage key (storage inspector)')
    .option('--assert <type>', 'assertion for the `expect` inspector')
    .option('--value <value>', 'expected value for the `expect` inspector')
    .option('--name <attr>', 'attribute name (attribute / expect attribute_equals inspectors)')
    .option('--widths <list>', 'comma-separated viewport widths for the `responsive_sweep` inspector')
    .option('--depth <n>', 'tree depth for the `dom_summary` inspector')
    .option('--viewport <WxH>', 'not supported on read: exits 2 viewport_not_supported (use screenshot or inspect)')
    .option('--device <name>', 'not supported on read: exits 2 viewport_not_supported (use screenshot or inspect)'))
    .action(async (url, options) => out(await runRead(client, url, options), options, (env) => humanRead(env, options.inspector)));

  settle(b.command('console <url>')
    .description(desc('browser console', 'Console messages of one page, as quox qlarity console')))
    .action(async (url, options) => out(await runConsole(client, url, options), options, humanConsole));

  settle(b.command('network <url>')
    .description(desc('browser network', 'Failed requests and error responses of one page, as quox qlarity network')))
    .action(async (url, options) => out(await runNetwork(client, url, options), options, humanNetwork));

  settle(b.command('screenshot <url>')
    .description(desc('browser screenshot', 'PNG of one page or element, stored locally by path and sha256'))
    .option('--selector <css>', 'CSS selector to capture a single element instead of the viewport')
    .option('--full-page', 'capture the full scrollable page, not just the viewport')
    .option('--wait-for <css>', 'wait for this element to be visible before the shot (capped 10s)')
    .option('--wait-ms <n>', 'wait this many ms right before the shot, capped 10s', (v) => parseInt(v, 10))
    .option('--no-reduced-motion', 'do NOT emulate prefers-reduced-motion')
    .option('--viewport <WxH>', 'capture viewport, e.g. 1440x900 (320x320 to 3840x2160); overrides --device')
    .option('--device-scale-factor <n>', 'device pixel ratio, 1 to 3; overrides --device')
    .option('--device <name>', 'mobile = 390x844 @3, desktop = 1280x720 @1'))
    .action(async (url, options) => out(await runScreenshot(client, url, options), options, humanScreenshot));

  const origins = b.command('origins')
    .description('The origins this org may inspect (add/remove are org-admin actions)');

  origins.command('list', { isDefault: true })
    .description(desc('browser origins list', 'Origins this org may inspect'))
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(async (options) => out(await runOriginsList(client), options, humanOrigins));

  origins.command('add <origin>')
    .description(desc('browser origins add', 'Declare an origin this org may inspect (org admin)'))
    .option('--note <text>', 'why it is allowed, shown alongside it later')
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(async (origin, options) => out(await runOriginsAdd(client, origin, options), options, humanOriginsAdd));

  origins.command('remove <origin>')
    .description(desc('browser origins remove', 'Remove a declared origin (org admin)'))
    .option('--json', 'print the quox.browser/v1 envelope')
    .action(async (origin, options) => out(await runOriginsRemove(client, origin), options, humanOriginsRemove));

  return b;
}

export default registerBrowserInspectCommands;
