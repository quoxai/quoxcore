'use strict';
/**
 * DEVSUITE-TERMINAL P14: the /cli launcher's app list.
 *   GET /terminal/quox-cli/apps   -> { default, apps: [{ name, command, default }] }
 * Read straight from the browser terminal allowlist (services/shared/webPty.cjs WEB_APPS), the same list the upgrade
 * and the sandbox resolve against, so the launcher can never offer an app the server would refuse. Any signed-in
 * person may read it; whether they may OPEN a terminal is still decided on the socket upgrade.
 */

function loadWebPty() {
  for (const p of ['../../shared/webPty.cjs', '../services-shared/webPty.cjs']) {
    try { return require(p); } catch (e) { if (e && e.code !== 'MODULE_NOT_FOUND') throw e; }
  }
  throw new Error('webPty.cjs not found (services/shared in the tree, /app/services-shared in the image)');
}
const { listWebApps, DEFAULT_WEB_APP } = loadWebPty();

function registerQuoxCliAppsRoute(app, { requireAuth }) {
  app.get('/terminal/quox-cli/apps', requireAuth({ required: true }), (req, res) => {
    res.json({ default: DEFAULT_WEB_APP, apps: listWebApps() });
  });
}

module.exports = { registerQuoxCliAppsRoute };
