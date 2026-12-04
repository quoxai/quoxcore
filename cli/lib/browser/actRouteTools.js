/** Dependency-free so the collector's pin test can import it without the CLI command graph. */
// The Act tools the collector's person-only route runs as browser-q (services/collector/lib/browserActPersonRoute.js
// ACT_PERSON_TOOLS, pinned equal by services/collector/test/browserActPersonRoute.test.js). browser_navigate (session
// open) and browser_extract (--kind text) are not on it: quox holds both, so they stay on /api/v1/tools/execute.
export const ACT_ROUTE_TOOLS = Object.freeze([
  'browser_session_list', 'browser_session_close', 'browser_a11y_snapshot',
  'browser_click', 'browser_type', 'browser_fill_form', 'browser_select',
  'browser_extract_links', 'browser_extract_table', 'browser_extract_metadata', 'browser_extract_template',
  'browser_pdf',
]);
