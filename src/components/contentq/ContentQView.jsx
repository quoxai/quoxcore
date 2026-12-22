/**
 * ContentQView: the ContentQ page (/content), ContentOps P8.
 *
 * Mirrors the QuoxSignal sibling (QuoxSignalView.jsx): one `qx-view`, a command
 * strip with `.qx-tabs` as ?tab= query panes, and an agent sidebar on the right.
 * Ships ONLY in the signed contentq plugin bundle (plugins-src/contentq/), never as
 * a core route; the free build reaches none of this (scripts/check-dist-clean.mjs).
 *
 * Data comes only from the collector's ContentQ routes
 * (services/collector/routes/contentq.js) through lib/api.js, as the signed-in
 * person in their current org. Tabs: Drafts, Briefs, Queue, Grants.
 *
 * The sidebar switches between SCRIBE (the writer, agent 'scribe') and HERALD
 * (the content lead, agent 'xtwitter'); both are thin AgentChatSidebar wrappers
 * on the shared /collector/chat dispatch.
 */
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import DraftsView from './views/DraftsView.jsx';
import BriefsView from './views/BriefsView.jsx';
import QueueView from './views/QueueView.jsx';
import GrantsView from './views/GrantsView.jsx';
import ScribeChatSidebar from './ScribeChatSidebar.jsx';
import HeraldChatSidebar from './HeraldChatSidebar.jsx';
import PluginLicenseNotice from '../plugins/PluginLicenseNotice';
import { usePluginLicenseDiagnosis } from '../../hooks/usePluginLicensed';

export const CONTENTQ_TABS = [
  { key: 'drafts', label: 'Drafts' },
  { key: 'briefs', label: 'Briefs' },
  { key: 'queue', label: 'Queue' },
  { key: 'grants', label: 'Grants' },
];

const AGENTS = [
  { key: 'scribe', label: 'SCRIBE', title: 'SCRIBE writes and rewrites drafts and explains their receipts' },
  { key: 'herald', label: 'HERALD', title: 'HERALD queues drafts for a person to approve' },
];

function CommandStrip({ tab, onTabChange }) {
  return (
    <div className="qx-card qx-card--bar qx-row qx-row--apart">
      <div className="qx-row qx-row--tight qx-row--wrap" style={{ alignItems: 'center' }}>
        <strong>ContentQ</strong>
        <span className="qx-hint qx-hint--sm" title="What this surface is for">
          Drafts written on brand, a queue a person approves, nothing published unseen.
        </span>
        <div className="qx-tabs" role="tablist" aria-label="Content tabs">
          {CONTENTQ_TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              className={`qx-tab${tab === t.key ? ' qx-tab--active' : ''}`}
              onClick={() => onTabChange(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function ContentQPage() {
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab');
  const tab = CONTENTQ_TABS.some((t) => t.key === asked) ? asked : 'drafts';
  const [agent, setAgent] = useState(tab === 'queue' ? 'herald' : 'scribe');
  const [collapsed, setCollapsed] = useState(false);
  const [focus, setFocus] = useState({});

  function switchTab(next) {
    const p = new URLSearchParams(params);
    p.set('tab', next);
    setParams(p, { replace: true });
    setFocus({});
  }

  const sidebarProps = {
    tab,
    draft: focus.draft || null,
    brief: focus.brief || null,
    slot: focus.slot || null,
    collapsed,
    onToggle: () => setCollapsed((v) => !v),
  };

  return (
    <div className="qx-stack" style={{ height: '100%' }}>
      <CommandStrip tab={tab} onTabChange={switchTab} />
      <div className="qx-row" style={{ flex: 1, minHeight: 0, alignItems: 'stretch' }}>
        <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
          {tab === 'drafts' && <DraftsView onFocus={setFocus} />}
          {tab === 'briefs' && <BriefsView onFocus={setFocus} />}
          {tab === 'queue' && <QueueView onFocus={setFocus} />}
          {tab === 'grants' && <GrantsView />}
        </div>
        <div className="qx-stack qx-stack--tight" style={{ width: collapsed ? 48 : 320, flexShrink: 0, minHeight: 0 }}>
          {!collapsed && (
            <div className="qx-seg" role="group" aria-label="Choose the ContentQ agent">
              {AGENTS.map((a) => (
                <button key={a.key} type="button" title={a.title} aria-pressed={agent === a.key}
                  className={`qx-seg__btn${agent === a.key ? ' qx-seg__btn--active' : ''}`}
                  onClick={() => setAgent(a.key)}>
                  {a.label}
                </button>
              ))}
            </div>
          )}
          <div style={{ flex: 1, minHeight: 0 }}>
            {agent === 'scribe'
              ? <ScribeChatSidebar {...sidebarProps} />
              : <HeraldChatSidebar {...sidebarProps} />}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function ContentQView() {
  // Same gate as every paid plugin view: the server-fetched entitlement cache. An org
  // without contentq never gets the bundle installed (entitlement-gated provisioning),
  // so the premium route stub covers that case; this covers a lapse mid-session.
  const diag = usePluginLicenseDiagnosis('contentq');
  if (!diag.licensed) {
    return <PluginLicenseNotice diag={diag} displayName="ContentQ" accentColor="#fb923c" />;
  }
  return (
    <div className="qx-view" style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <ContentQPage />
    </div>
  );
}
