/**
 * BROWSERQ P1: the static `quox browser` verb registry (PHASE1_DESIGN.md sections 2 and 4).
 *
 * The single source the verbs are built from: S2 to S4 read `effect`, `engine` and `tool` from their entry when they
 * register, so a verb cannot claim a different effect from what `quox browser describe` prints. It is complete from
 * day one (every section 2 verb, including the ones S2 to S4 register), and test/browser/registryParity.test.js
 * checks it against the registered commander leaves in both directions.
 *
 * Fields: verb, plane (meta | inspect | act | library), engine (null | qlarity-playwright | screencap-puppeteer), tool (the
 * Act TOOL_DEF name or null), endpoints (Inspect endpoint ids), effect (read | local_ui | external_write |
 * privileged), chat_class (read | write | never: what scripts/matrix/leaf-policy.mjs must produce), chat_class_source
 * (scan | override) with override_reason, approval, flags, input_schema_ref, output, proof, since, slice (the slice
 * that registers it). `tools_by_kind` (extract only) maps --kind to its tool.
 */

import { SCHEMA } from './contract.js';

export const EFFECTS = ['read', 'local_ui', 'external_write', 'privileged'];

const SINCE = '0.6.1';
const INSPECT = 'qlarity-playwright';
const ACT = 'screencap-puppeteer';
const unproven = () => ({ matrix_case_ids: [], status: 'unproven' });

const QLARITY_READ_FLAGS = [
  '--inspector <name>', '--selector <css>', '--properties <list>', '--key <key>', '--assert <kind>', '--value <v>',
  '--name <attr>', '--widths <list>', '--depth <n>', '--wait-until <state>', '--settle <ms>', '--session <id>', '--json',
];
const ONE_SHOT_FLAGS = ['--wait-until <state>', '--settle <ms>', '--session <id>', '--json'];
const ONE_SHOT_ENDPOINTS = ['qlarity.sessions.list', 'qlarity.session.create', 'qlarity.session.open', 'qlarity.session.close'];
const WRITE_FLAGS = ['--reason <text>', '--dry-run'];

function entry(e) {
  return {
    tool: null,
    endpoints: [],
    chat_class_source: 'scan',
    approval: 'none',
    flags: [],
    input_schema_ref: e.tool ? `tool:${e.tool}` : null,
    output: SCHEMA,
    proof: unproven(),
    since: SINCE,
    ...e,
  };
}

export const BROWSER_VERBS = [
  // 2.1 Meta (no plane)
  entry({ verb: 'browser capabilities', slice: 'S1', plane: 'meta', engine: null, effect: 'read', chat_class: 'read',
    endpoints: ['qlarity.inspectors.list'], flags: ['--plane <plane>', '--search <text>', '--json'],
    summary: 'List every browser verb, its plane, effect and approval; merges the live inspector list' }),
  entry({ verb: 'browser describe', slice: 'S1', plane: 'meta', engine: null, effect: 'read', chat_class: 'read',
    endpoints: ['v1.tools.list'], flags: ['--exit-codes', '--json'],
    summary: 'One verb or tool in full: effect, approval, input schema, exit codes, proving cases' }),
  entry({ verb: 'browser doctor', slice: 'S1', plane: 'meta', engine: null, effect: 'read', chat_class: 'read',
    chat_class_source: 'override', override_reason: 'the optional --url probe opens and closes one Inspect session; it only reads an allowlisted page',
    endpoints: ['qlarity.health', 'qlarity.orgAllowlist.list', 'qlarity.sessions.list', 'v1.tools.execute', 'qlarity.session.create', 'qlarity.session.open', 'qlarity.session.inspect', 'qlarity.session.close'],
    flags: ['--url <url>', '--fix', '--json'],
    summary: 'Check sign-in, both planes, licence, origins, sessions and local bookkeeping' }),

  // Library (gripe quox#1886): saved sequences and recorded videos over the screencap REST routes (org from the
  // verified token, cli/lib/api/endpoints/browser.js). No chat tool and no browser session: a plain org-scoped GET or
  // a person-approved DELETE. Registered by browser.js, so slice S1.
  entry({ verb: 'browser sequence list', slice: 'S1', plane: 'library', engine: ACT, effect: 'read', chat_class: 'read',
    endpoints: ['browser.sequences.list'], flags: ['--json'],
    summary: 'The saved browser sequences in this org' }),
  entry({ verb: 'browser sequence delete', slice: 'S1', plane: 'library', engine: ACT, effect: 'privileged', chat_class: 'never',
    chat_class_source: 'override', override_reason: 'person-approved delete: screencap refuses a non-human principal (403 human_required), so a chat approval card cannot satisfy it',
    approval: 'person', endpoints: ['browser.sequences.delete'], flags: [],
    summary: 'Delete a saved sequence (a person only; asks first unless -y)' }),
  entry({ verb: 'browser video list', slice: 'S1', plane: 'library', engine: ACT, effect: 'read', chat_class: 'read',
    endpoints: ['browser.videos.list'], flags: ['--json'],
    summary: 'The recorded browser videos in this org' }),
  entry({ verb: 'browser video delete', slice: 'S1', plane: 'library', engine: ACT, effect: 'privileged', chat_class: 'never',
    chat_class_source: 'override', override_reason: 'person-approved delete: screencap refuses a non-human principal (403 human_required), so a chat approval card cannot satisfy it',
    approval: 'person', endpoints: ['browser.videos.delete'], flags: [],
    summary: 'Delete a recorded video (a person only; asks first unless -y)' }),

  // 2.2 Inspect plane (Qlarity via the collector proxy)
  entry({ verb: 'browser inspect', slice: 'S2', plane: 'inspect', engine: INSPECT, effect: 'read', chat_class: 'read',
    endpoints: ['qlarity.session.create', 'qlarity.session.open', 'qlarity.session.inspect', 'qlarity.session.console', 'qlarity.session.network', 'qlarity.session.blocked', 'qlarity.session.close'],
    flags: ['--checks <list>', '--viewport <WxH>', '--device <mobile|desktop>', '--wait-until <state>', '--settle <ms>', '--session <id>', '--json'],
    summary: 'Layout, console and network health of one page in one session' }),
  entry({ verb: 'browser read', slice: 'S2', plane: 'inspect', engine: INSPECT, effect: 'read', chat_class: 'read',
    endpoints: [...ONE_SHOT_ENDPOINTS, 'qlarity.session.inspect'], flags: QLARITY_READ_FLAGS,
    summary: 'One named inspector read, as quox qlarity read' }),
  entry({ verb: 'browser console', slice: 'S2', plane: 'inspect', engine: INSPECT, effect: 'read', chat_class: 'read',
    endpoints: [...ONE_SHOT_ENDPOINTS, 'qlarity.session.console'], flags: ONE_SHOT_FLAGS,
    summary: 'Console messages of one page, as quox qlarity console' }),
  entry({ verb: 'browser network', slice: 'S2', plane: 'inspect', engine: INSPECT, effect: 'read', chat_class: 'read',
    endpoints: [...ONE_SHOT_ENDPOINTS, 'qlarity.session.network'], flags: ONE_SHOT_FLAGS,
    summary: 'Failed requests and error responses of one page, as quox qlarity network' }),
  entry({ verb: 'browser screenshot', slice: 'S2', plane: 'inspect', engine: INSPECT, effect: 'read', chat_class: 'read',
    chat_class_source: 'override', override_reason: 'the word "screenshot" is not in the READ word set; it writes a PNG to the caller\'s local dir only',
    endpoints: [...ONE_SHOT_ENDPOINTS, 'qlarity.session.screenshot'],
    flags: ['--selector <css>', '--full-page', '--viewport <WxH>', '--device-scale-factor <n>', '--device <mobile|desktop>', ...ONE_SHOT_FLAGS],
    summary: 'PNG of one page or element, stored locally by path and sha256' }),
  entry({ verb: 'browser origins list', slice: 'S2', plane: 'inspect', engine: INSPECT, effect: 'read', chat_class: 'read',
    endpoints: ['qlarity.orgAllowlist.list'], flags: ['--json'],
    summary: 'Origins this org may inspect' }),
  entry({ verb: 'browser origins add', slice: 'S2', plane: 'inspect', engine: INSPECT, effect: 'privileged', chat_class: 'write',
    approval: 'org_admin_or_card', endpoints: ['qlarity.orgAllowlist.add'], flags: ['--note <text>', '--json'],
    summary: 'Declare an origin this org may inspect (org admin)' }),
  entry({ verb: 'browser origins remove', slice: 'S2', plane: 'inspect', engine: INSPECT, effect: 'privileged', chat_class: 'write',
    approval: 'org_admin_or_card', endpoints: ['qlarity.orgAllowlist.remove'], flags: ['--json'],
    summary: 'Remove a declared origin (org admin)' }),

  // 2.3 Act plane (screencap browser_* via executeGovernedTool)
  entry({ verb: 'browser session open', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_navigate', effect: 'local_ui', chat_class: 'write',
    approval: 'collector_policy_or_card', endpoints: ['v1.tools.execute'], flags: ['--name <id>', '--json'],
    summary: 'Open a page in an Act session (session id namespaced to this org by the collector)' }),
  entry({ verb: 'browser session list', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_session_list', effect: 'read', chat_class: 'read',
    chat_class_source: 'override', override_reason: 'tools/execute is a POST; the tool only lists this org\'s sessions',
    endpoints: ['v1.tools.execute'], flags: ['--json'],
    summary: 'This org\'s open Act sessions' }),
  entry({ verb: 'browser session close', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_session_close', effect: 'local_ui', chat_class: 'write',
    approval: 'card', endpoints: ['v1.tools.execute'], flags: ['--json'],
    summary: 'Close an Act session' }),
  entry({ verb: 'browser state', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_a11y_snapshot', effect: 'read', chat_class: 'read',
    chat_class_source: 'override', override_reason: 'tools/execute is a POST; an accessibility snapshot only reads the page',
    endpoints: ['v1.tools.execute'], flags: ['--max-elements <n>', '--focus <css>', '--json'],
    summary: 'What is on the page and clickable (accessibility snapshot)' }),
  entry({ verb: 'browser click', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_click', effect: 'external_write', chat_class: 'write',
    approval: 'card', endpoints: ['v1.tools.execute'], flags: ['--selector <css>', '--text <text>', ...WRITE_FLAGS, '--json'],
    summary: 'Click an element by selector or visible text' }),
  entry({ verb: 'browser type', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_type', effect: 'external_write', chat_class: 'write',
    approval: 'card', endpoints: ['v1.tools.execute'], flags: ['--selector <css>', '--text <text>', ...WRITE_FLAGS, '--json'],
    summary: 'Type text into an element' }),
  entry({ verb: 'browser fill', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_fill_form', effect: 'external_write', chat_class: 'write',
    approval: 'card', endpoints: ['v1.tools.execute'], flags: ['--fields <json>', '--fields-file <path>', ...WRITE_FLAGS, '--json'],
    summary: 'Fill several form fields' }),
  entry({ verb: 'browser select', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_select', effect: 'external_write', chat_class: 'write',
    approval: 'card', endpoints: ['v1.tools.execute'], flags: ['--selector <css>', '--value <v>', ...WRITE_FLAGS, '--json'],
    summary: 'Pick an option in a select element' }),
  entry({ verb: 'browser extract', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_extract', effect: 'read', chat_class: 'read',
    chat_class_source: 'override', override_reason: 'tools/execute is a POST; every extract kind only reads the open page',
    tools_by_kind: { text: 'browser_extract', links: 'browser_extract_links', table: 'browser_extract_table', metadata: 'browser_extract_metadata', template: 'browser_extract_template' },
    endpoints: ['v1.tools.execute'], flags: ['--kind <text|links|table|metadata|template>', '--selector <css>', '--template <name>', '--json'],
    summary: 'Read text, links, a table, metadata or a template from the open page' }),
  entry({ verb: 'browser pdf', slice: 'S3', plane: 'act', engine: ACT, tool: 'browser_pdf', effect: 'local_ui', chat_class: 'write',
    approval: 'card', endpoints: ['v1.tools.execute'], flags: ['--json'],
    summary: 'Save the open page as a PDF (stored by reference)' }),

  // 2.3 runs (long-running work behind a run id, section 3)
  entry({ verb: 'browser run start', slice: 'S4', plane: 'act', engine: ACT, tool: 'browser_objective_run', effect: 'external_write', chat_class: 'write',
    approval: 'card', endpoints: ['v1.tools.execute'], flags: ['--reason <text>', '--json'],
    summary: 'Start a multi-step browser run; returns its run id at once' }),
  entry({ verb: 'browser run list', slice: 'S4', plane: 'act', engine: ACT, tool: 'browser_objective_list', effect: 'read', chat_class: 'read',
    chat_class_source: 'override', override_reason: 'tools/execute is a POST; listing runs only reads',
    endpoints: ['v1.tools.execute'], flags: ['--status <status>', '--json'],
    summary: 'This org\'s browser runs' }),
  entry({ verb: 'browser run show', slice: 'S4', plane: 'act', engine: ACT, tool: 'browser_objective_get', effect: 'read', chat_class: 'read',
    chat_class_source: 'override', override_reason: 'tools/execute is a POST; showing a run only reads',
    endpoints: ['v1.tools.execute'], flags: ['--json'],
    summary: 'One run\'s status and result' }),
  entry({ verb: 'browser run wait', slice: 'S4', plane: 'act', engine: ACT, tool: 'browser_objective_get', effect: 'read', chat_class: 'never',
    chat_class_source: 'override', override_reason: 'long-running poll; matches the leaf-policy NEVER rule for wait verbs',
    endpoints: ['v1.tools.execute'], flags: ['--timeout <s>', '--interval <s>', '--json'],
    summary: 'Poll a run until it ends or the timeout passes (the run keeps going)' }),
  entry({ verb: 'browser run cancel', slice: 'S4', plane: 'act', engine: ACT, tool: 'browser_objective_cancel', effect: 'local_ui', chat_class: 'write',
    approval: 'card', endpoints: ['v1.tools.execute'], flags: ['--reason <text>', '--json'],
    summary: 'Cancel a run' }),
];

for (const e of BROWSER_VERBS) {
  if (e.tool && e.tool_def === undefined) e.tool_def = 'existing';
  Object.freeze(e.proof);
  Object.freeze(e);
}
Object.freeze(BROWSER_VERBS);

/** Find an entry by full verb ("browser click"), short verb ("click", "session open"), tool name or endpoint id. */
export function entryFor(verbOrTool) {
  const q = String(verbOrTool ?? '').trim().replace(/\s+/g, ' ');
  if (!q) return null;
  const full = q.startsWith('browser ') ? q : `browser ${q}`;
  return BROWSER_VERBS.find((e) => e.verb === full)
    || BROWSER_VERBS.find((e) => e.tool === q)
    || BROWSER_VERBS.find((e) => e.tools_by_kind && Object.values(e.tools_by_kind).includes(q))
    || BROWSER_VERBS.find((e) => e.plane !== 'meta' && e.endpoints.length === 1 && e.endpoints[0] === q)
    || null;
}
