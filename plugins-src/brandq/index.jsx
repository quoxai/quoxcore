/**
 * BrandQ: first-party plugin entry (ContentOps P8, the brand profile page).
 *
 * A THIN entry, following plugins-src/quoxsignal/index.jsx exactly. It imports
 * the view from its home in the dashboard source tree; Rollup follows the import
 * from here, so BrandQView (its tabs, BrandoChatSidebar and lib/*) compiles into
 * plugin.esm.js. The view was born as a plugin: there is NO core /brand route,
 * nav row or lazy() import, so it is never reachable from the free build
 * (scripts/check-dist-clean.mjs, src/config/stripRegistry.js 'brandq').
 *
 * The brand routes (services/auth/routes/brandCanon.js) are a BACKEND surface,
 * licence-gated server-side (hasPlugin 'brandq', 402 LICENSE_REQUIRED), and are
 * not touched here.
 *
 * Contract (src/services/thirdPartyPluginHost.js):
 *   - React/JSX runtime come from window.__quoxSharedDeps (externalised).
 *   - The bundle registers itself through window.__quoxPluginRegister(id, exports).
 *   - The route keeps its ROOT path (/brand) only because the host verifies the
 *     Ed25519 signature over this manifest against a Quox publisher key.
 *     Unsigned, it lands under /plugins/brandq/.
 */

import BrandQView from '../../src/components/brandq/BrandQView.jsx'

const PLUGIN_ID = 'brandq'

const pluginExports = {
    routes: {
        '/brand': BrandQView,
    },
    sidebar: [
        { path: '/brand', label: 'Brand', icon: 'award', badge: 'NEW' },
    ],
    // Minification-surviving dist-scan sentinel (LL-7 review note 2): a property
    // on the object handed to __quoxPluginRegister cannot be tree-shaken.
    __qxSentinel: 'QX_P1_brandq',
}

if (typeof window !== 'undefined' && typeof window.__quoxPluginRegister === 'function') {
    window.__quoxPluginRegister(PLUGIN_ID, pluginExports)
}

export default pluginExports
