/**
 * BrandQView: the BrandQ brand profile page (ContentOps P8), mounted at /brand.
 *
 * Ships ONLY in the signed brandq plugin bundle (plugins-src/brandq/); there is
 * no core route, nav row or lazy() import, so the free build never contains it
 * (scripts/check-dist-clean.mjs, src/config/stripRegistry.js). Same shape as
 * QuoxSignalView: one qx-view, a command-strip header with .qx-tabs, the tab
 * pane below, and the plugin's agent (BRANDO) in a chat sidebar.
 *
 * Data comes ONLY from the auth service's brand routes
 * (services/auth/routes/brandCanon.js) through AuthContext's authFetch, for the
 * current org. The page's own calls are read-only: rule changes, archive and the
 * default brand are human CLI or admin actions, so the page shows the exact
 * `quox brand` command instead of a button. The BRANDO sidebar is NOT read-only:
 * through its chat tools it can ingest, record facets and create a brand, and the
 * toolbar says so (VULCAN CO-P8 review).
 */
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import PluginLicenseNotice from '../plugins/PluginLicenseNotice';
import { usePluginLicenseDiagnosis } from '../../hooks/usePluginLicensed';
import { listBrands, getBrand, describeError } from './lib/api.js';
import BrandoChatSidebar from './BrandoChatSidebar.jsx';
import CliCommand from './CliCommand.jsx';
import OverviewTab from './tabs/OverviewTab.jsx';
import RulesTab from './tabs/RulesTab.jsx';
import HistoryTab from './tabs/HistoryTab.jsx';
import GapsTab from './tabs/GapsTab.jsx';
import CheckTab from './tabs/CheckTab.jsx';

const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'rules', label: 'Rules' },
  { key: 'history', label: 'History' },
  { key: 'gaps', label: 'Gaps' },
  { key: 'check', label: 'Check' },
];
const TAB_KEYS = new Set(TABS.map((t) => t.key));

function CommandStrip({ brands, selected, onSelect, tab, onTabChange }) {
  return (
    <div className="qx-card qx-card--bar qx-row qx-row--apart qx-row--wrap">
      <div className="qx-row qx-row--tight qx-row--wrap" style={{ alignItems: 'center' }}>
        <strong>BrandQ</strong>
        <span className="qx-hint qx-hint--sm" title="What this surface is for">
          Your brand profile and the rules every draft is checked against.
        </span>
        <span className="qx-hint qx-hint--sm" data-testid="brandq-brando-writes">
          The page itself only reads. BRANDO in the sidebar can write: it can read a page or text you give it, record facts you state or accept, and create a brand, through its chat tools. Rules, archive and the default brand stay CLI or admin actions.
        </span>
        {brands.length > 0 && (
          <select className="qx-select" aria-label="Brand" value={selected || ''} onChange={(e) => onSelect(e.target.value)}>
            {brands.map((b) => (
              <option key={b.id} value={b.slug}>{b.name}{b.is_default ? ' (default)' : ''}</option>
            ))}
          </select>
        )}
        <div className="qx-tabs" role="tablist" aria-label="Brand profile sections">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              className={`qx-tab${tab === t.key ? ' qx-tab--active' : ''}`}
              onClick={() => onTabChange(t.key)}
              disabled={brands.length === 0}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function BrandWorkspace() {
  const { authFetch } = useAuth();
  const { currentOrg } = useWorkspace();
  const orgId = currentOrg?.id || null;
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab = TAB_KEYS.has(tabParam) ? tabParam : 'overview';
  const brandParam = params.get('brand');

  const [list, setList] = useState({ loading: true, error: null, brands: [] });
  const [detail, setDetail] = useState({ loading: false, error: null, data: null });
  const [chatCollapsed, setChatCollapsed] = useState(false);

  useEffect(() => {
    if (!orgId) { setList({ loading: false, error: null, brands: [] }); return undefined; }
    let cancelled = false;
    setList({ loading: true, error: null, brands: [] });
    listBrands(authFetch, orgId)
      .then((d) => { if (!cancelled) setList({ loading: false, error: null, brands: Array.isArray(d?.brands) ? d.brands : [] }); })
      .catch((err) => { if (!cancelled) setList({ loading: false, error: describeError(err), brands: [] }); });
    return () => { cancelled = true; };
  }, [authFetch, orgId]);

  // The asked-for brand when it exists, else the org default, else the first.
  const selected = useMemo(() => {
    const brands = list.brands;
    if (brands.length === 0) return null;
    if (brandParam && brands.some((b) => b.slug === brandParam)) return brandParam;
    return (brands.find((b) => b.is_default) || brands[0]).slug;
  }, [list.brands, brandParam]);

  useEffect(() => {
    if (!orgId || !selected) { setDetail({ loading: false, error: null, data: null }); return undefined; }
    let cancelled = false;
    setDetail({ loading: true, error: null, data: null });
    getBrand(authFetch, orgId, selected)
      .then((d) => { if (!cancelled) setDetail({ loading: false, error: null, data: d }); })
      .catch((err) => { if (!cancelled) setDetail({ loading: false, error: describeError(err), data: null }); });
    return () => { cancelled = true; };
  }, [authFetch, orgId, selected]);

  function update(patch) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) next.set(k, v);
    setParams(next, { replace: true });
  }

  const data = detail.data;
  const brand = data?.brand || null;

  let body;
  if (!orgId) {
    body = <div className="qx-banner qx-banner--warn">No organisation is selected, so there are no brands to show.</div>;
  } else if (list.loading) {
    body = <div className="qx-skeleton qx-skeleton--block" aria-label="Loading brands" />;
  } else if (list.error) {
    body = <div className="qx-banner qx-banner--error" data-testid="brandq-error">{list.error}</div>;
  } else if (list.brands.length === 0) {
    body = (
      <div className="qx-empty" data-testid="brandq-empty">
        <div className="qx-empty__title">No brands yet</div>
        <div className="qx-empty__body">
          This organisation has no brand profile. Ask BRANDO in the sidebar to create one in your own words, or create it from the CLI:
        </div>
        <CliCommand command="quox brand new <name> --domain <domain>" />
      </div>
    );
  } else if (detail.error) {
    body = <div className="qx-banner qx-banner--error" data-testid="brandq-error">{detail.error}</div>;
  } else if (!data) {
    body = <div className="qx-skeleton qx-skeleton--block" aria-label="Loading brand" />;
  } else {
    const common = { authFetch, orgId, brand, definition: data.definition };
    body = (
      <>
        {tab === 'overview' && <OverviewTab detail={data} />}
        {tab === 'rules' && <RulesTab {...common} />}
        {tab === 'history' && <HistoryTab {...common} />}
        {tab === 'gaps' && <GapsTab {...common} />}
        {tab === 'check' && <CheckTab {...common} />}
      </>
    );
  }

  return (
    <div className="qx-stack" style={{ height: '100%', minHeight: 0 }}>
      <CommandStrip
        brands={list.brands}
        selected={selected}
        onSelect={(slug) => update({ brand: slug })}
        tab={tab}
        onTabChange={(t) => update({ tab: t })}
      />
      <div className="qx-row" style={{ flex: 1, minHeight: 0, alignItems: 'stretch' }}>
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto' }}>{body}</div>
        <div style={{ width: chatCollapsed ? 48 : 320, flexShrink: 0 }}>
          <BrandoChatSidebar
            brand={brand}
            revision={data?.revision}
            digest={data?.digest}
            tab={tab}
            collapsed={chatCollapsed}
            onToggle={() => setChatCollapsed((v) => !v)}
          />
        </div>
      </div>
    </div>
  );
}

export default function BrandQView() {
  // Same gate as every paid plugin view: the server-fetched entitlement cache,
  // reactive to late refreshes. brandq is licence-governed server-side
  // (services/auth/lib/entitlements.js); the brand routes also refuse 402.
  const diag = usePluginLicenseDiagnosis('brandq');

  if (!diag.licensed) {
    return <PluginLicenseNotice diag={diag} displayName="BrandQ" accentColor="#f59e0b" />;
  }

  return (
    <div className="qx-view" style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <BrandWorkspace />
    </div>
  );
}
