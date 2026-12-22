/**
 * ContentQ: first-party plugin entry (ContentOps CO-P8).
 *
 * A THIN entry on the quoxsignal / quoxseo pattern: it imports the view from the
 * dashboard source tree and Rollup follows the import, so ContentQView, its tab
 * views, the SCRIBE / HERALD sidebars and lib/* compile into plugin.esm.js and are
 * never reachable from the free dashboard build (there is no /content core row
 * and no lazy() import in App.jsx; scripts/check-dist-clean.mjs proves it).
 *
 * The ContentQ collector routes (/api/v1/content/*) are a BACKEND surface,
 * entitlement-gated in services/collector/server.js, and are not part of this bundle.
 *
 * Contract (src/services/thirdPartyPluginHost.js): React from
 * window.__quoxSharedDeps; registers through window.__quoxPluginRegister; the root
 * path (/content/*) is a signed-manifest privilege (unsigned it would land under
 * /plugins/contentq/).
 */

import ContentQView from '../../src/components/contentq/ContentQView.jsx'

const PLUGIN_ID = 'contentq'

const pluginExports = {
    routes: {
        '/content/*': ContentQView,
    },
    sidebar: [
        { path: '/content', label: 'Content', icon: 'file-text', badge: 'NEW' },
    ],
    // LL-7 review note 2: a property on the registered object survives minification.
    __qxSentinel: 'QX_P1_contentq',
}

if (typeof window !== 'undefined' && typeof window.__quoxPluginRegister === 'function') {
    window.__quoxPluginRegister(PLUGIN_ID, pluginExports)
}

export default pluginExports
