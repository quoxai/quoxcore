/**
 * DevSuiteView — the Quox Dev Suite home: the FUNCTIONAL hub first, honest state second.
 *
 * Owner correction 2026-08-14 (DEV-SUITE-4): the first cut of this route was a
 * promo-style pitch board, which does not belong as an in-app landing. The route
 * now opens the real working surface (DevServersHubPanel: live dev_servers
 * registry, per-capability panels, skill-pack status + sync, plus DocsPanel),
 * with the honest capability/state map kept as a secondary tab. No promo hero.
 *
 * 2026-10-08 (owner): the "State map" tab is GONE. It was Quox's own
 * engineering notes (commit hashes, session ids, "decisions waiting on you")
 * gated only on workspace admin, so every customer org admin could read it,
 * and the hardcoded copy shipped in the bundle to everyone regardless. Stream
 * state lives in QuoxPlan (DEVSUITE) and docs/STATUS_AND_LIMITS_QLOOP.md.
 * A stale ?tab=state link falls back to Dev servers.
 *
 * 2026-10-29 (owner: "where's its agent? full width page, no gaps"): the view
 * was a 1080px centred column with dead gutters and no resident agent, despite
 * BOB being the Dev Suite's own agent. It is now a full-bleed glass shell like
 * the QuoxAgents console (InfraView): a header bar, the tab board filling the
 * content width, and BOB's chat rail on the right (DevServersChatSidebar),
 * collapsible and responsive. Same two problems, one layout: board + agent.
 */

import { useState, useEffect, useCallback } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import DevServersHubPanel from '../../components/core/devsuite/DevServersHubPanel';
import DevServersChatSidebar from '../../components/core/devsuite/DevServersChatSidebar';
// LICENSE-LAUNCH LL-7 quoxslots strip (2026-08-31): this file used to
// `import SlotsDeckPanel` directly. That single line compiled the whole $39
// QuoxSlots deck into the $39 Dev Servers bundle (this view is itself stripped,
// so rollup follows the import), which is a cross-plugin entitlement leak: a
// dev-servers customer got QuoxSlots for nothing. The deck now ships in the
// signed quoxslots bundle and registers itself as the 'dev.slots' capability
// panel on activation; core keeps only the metadata that renders the locked
// slot. Re-adding the import here silently un-strips a paid plugin, and both
// eslint.config.js and scripts/check-dist-clean.mjs fail on it now.
import {
  resolveCapabilityPanel,
  CAPABILITY_PANEL_CHANGE_EVENT,
} from '../../config/capabilityPanelRegistry';
import DoneEnginePanel from '../../components/devsuite/DoneEnginePanel';
import SessionsPanel from '../../components/devsuite/SessionsPanel';
// QUOXIDENTITY AS-7: the org sessions index (the same one `quox sessions` reads), read-only.
import SessionsBoard from '../../components/devsuite/SessionsBoard';
// DEVSUITE-TERMINAL P12: owner-only mirrors of Metron/Precompacticus (`quox devbox usage`) and session mail (`quox devbox mail`).
import DevboxUsageCard from '../../components/devsuite/DevboxUsageCard';
import SessionMailPanel from '../../components/devsuite/SessionMailPanel';
import './devsuite-view.css';

const LS_SHOW_CHAT = 'devsuite-show-chat';

const DoneEngineTabIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M5 21V4" strokeLinecap="round" />
    <path d="M5 4h13l-2.5 4L18 12H5" strokeLinejoin="round" />
  </svg>
);

const SessionsTabIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <rect x="3" y="4" width="18" height="12" rx="2" /><path d="M7 9l3 2-3 2M12 13h4" /><path d="M8 20h8" />
  </svg>
);

const SlotsTabIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <rect x="3" y="4" width="7" height="16" rx="1.5" /><rect x="14" y="4" width="7" height="16" rx="1.5" />
    <circle cx="6.5" cy="8" r="1" fill="currentColor" />
  </svg>
);

const TABS = [
  {
    id: 'servers', label: 'Dev servers',
    icon: (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="2" y="3" width="20" height="7" rx="2" /><rect x="2" y="14" width="20" height="7" rx="2" />
        <circle cx="6.5" cy="6.5" r="0.5" fill="currentColor" /><circle cx="6.5" cy="17.5" r="0.5" fill="currentColor" />
      </svg>
    ),
  },
  // Slots was reachable only by scrolling past two panels inside the Dev
  // servers tab, so a product with its own promo page had no entry point of
  // its own (bundle audit theme S2). It gets a tab.
  // DEVSUITE phase 20 (owner 2026-10-08): the sessions register, the same
  // list the Sesha switchboard reads.
  { id: 'sessions', label: 'Sessions', icon: SessionsTabIcon },
  { id: 'slots', label: 'Slots', icon: SlotsTabIcon },
  // DONEENGINE phase 9: the mirror panel ("dashboard panel, last, once the
  // verbs are real"). Chequered flag per the icon registry.
  { id: 'doneengine', label: 'DoneEngine', icon: DoneEngineTabIcon },
];

const ChatToggleIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>
);

/**
 * The Slots tab's content, resolved LATE (LICENSE-LAUNCH LL-7 quoxslots strip).
 *
 * Entitled, this is the real SlotsDeckPanel, carried by the signed quoxslots
 * bundle and registered as 'dev.slots' from its onActivate hook. Unentitled, it
 * is the locked upsell slot built from PREMIUM_CAPABILITY_PANELS metadata —
 * honest about the deck existing rather than pretending nothing was built.
 *
 * The event subscription matters: plugin activation is asynchronous (bundle
 * fetch + verify + inject), so a customer who lands directly on ?tab=slots can
 * render this before their own bundle has registered. Without it they would
 * hold a locked slot they had paid for until they reloaded.
 */
function SlotsTab() {
  const [, bump] = useState(0);
  useEffect(() => {
    const onChange = (e) => {
      if (!e?.detail?.capability || e.detail.capability === 'dev.slots') bump((n) => n + 1);
    };
    window.addEventListener(CAPABILITY_PANEL_CHANGE_EVENT, onChange);
    return () => window.removeEventListener(CAPABILITY_PANEL_CHANGE_EVENT, onChange);
  }, []);
  const Panel = resolveCapabilityPanel('dev.slots');
  return <Panel />;
}

export default function DevSuiteView() {
  // Tabs are URL-addressable (?tab=slots). Three reasons this matters and none
  // of them are cosmetic: the sidebar can deep-link a bundle member the
  // customer actually paid for instead of dumping them on the hub, a tab
  // becomes shareable and bookmarkable, and a support answer can be a link.
  //
  // The valid set is derived from TABS rather than written out, because a
  // hand-maintained allowlist is exactly how a new section ends up needing two
  // clicks to activate (the settings-hash trap in the design-system skill).
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const [tab, setTabState] = useState(
    () => (TABS.some((t) => t.id === requestedTab) ? requestedTab : 'servers')
  );
  const setTab = useCallback((next) => {
    setTabState(next);
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      if (next === 'servers') p.delete('tab');
      else p.set('tab', next);
      return p;
    }, { replace: true });
  }, [setSearchParams]);

  // A later ?tab= change (a sidebar click while already on this page) must
  // move the tab, or the nav link silently does nothing on the second use.
  useEffect(() => {
    if (requestedTab && TABS.some((t) => t.id === requestedTab) && requestedTab !== tab) {
      setTabState(requestedTab);
    }
  }, [requestedTab, tab]);

  // BOB's rail is on by default (the Dev Suite's own agent should be visible),
  // and the choice is remembered per browser. localStorage is a per-viewer
  // convenience only — nothing here is state the server must know about.
  const [showChat, setShowChat] = useState(() => {
    try {
      const saved = localStorage.getItem(LS_SHOW_CHAT);
      return saved !== null ? saved === 'true' : true;
    } catch { return true; }
  });
  useEffect(() => {
    try { localStorage.setItem(LS_SHOW_CHAT, String(showChat)); } catch { /* private mode */ }
  }, [showChat]);

  const activeTab = TABS.find((t) => t.id === tab) || TABS[0];

  return (
    <div className="ds-view" data-testid="dev-suite-view">

      {/* Header bar: what this is, where to start, and the agent toggle. */}
      <header className="ds-head">
        <div className="ds-head__left">
          <span className="ds-head__title">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <rect x="2" y="3" width="20" height="7" rx="2" /><rect x="2" y="14" width="20" height="7" rx="2" />
              <circle cx="6.5" cy="6.5" r="0.6" fill="currentColor" /><circle cx="6.5" cy="17.5" r="0.6" fill="currentColor" />
            </svg>
            Dev Suite
          </span>
          {/* Was leaking a fleet hostname and IP plus four raw protocol
              acronyms to every customer (bundle audit theme S3). Same
              information, said in a way a buyer can read. */}
          <span className="ds-head__sub">
            Register your development machines, run governed AI coding loops on them, and see what each one is doing.
          </span>
        </div>
        <div className="ds-head__right">
          {/*
            BUNDLE POLISH B: the hub named QLoop as the flagship and then offered
            no way to start one. Loops are created at /objectives, which a
            customer landing here has no reason to guess, so the marketed surface
            was a description of a capability rather than a door to it.

            A link, not a duplicate form: the creation flow lives in one place and
            gains nothing from a second implementation here that would drift.
          */}
          <Link to="/objectives" className="qx-btn qx-btn--sm qx-btn--primary" data-testid="dev-suite-create-loop">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 3l14 9-14 9V3z" />
            </svg>
            Start a loop
          </Link>
          <button
            type="button"
            className={`ds-chat-toggle${showChat ? ' ds-chat-toggle--active' : ''}`}
            onClick={() => setShowChat((v) => !v)}
            aria-pressed={showChat}
            title={showChat ? 'Hide BOB' : 'Ask BOB'}
            data-testid="dev-suite-chat-toggle"
          >
            {ChatToggleIcon}
            <span className="ds-chat-toggle__label">BOB</span>
          </button>
        </div>
      </header>

      {/* Tabs row, full width under the header. */}
      <div className="ds-tabs" role="tablist" aria-label="Dev suite tabs">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={`ds-tab${tab === t.id ? ' ds-tab--active' : ''}`}
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            type="button"
          >
            {t.icon}
            <span>{t.label}</span>
          </button>
        ))}
        <span className="ds-tabs__spacer" aria-hidden="true" />
        <span className="ds-tabs__here">{activeTab.label}</span>
      </div>

      {/* Body: the board fills the content width, BOB rides the right rail. */}
      <div className="ds-body">
        <div className="ds-centre" role="tabpanel">
          {tab === 'servers' && (
            <>
              {/* The functional hub: live dev_servers registry, capability panels,
                  skill-pack status/sync. Bare mounts: these panels own their chrome. */}
              <DevServersHubPanel />
              {/* DocsPanel removed 2026-10-08: it listed Quox's own repo maps and STATUS docs to every org. Customer replacement is an owner call (DEVSUITE phase 25). */}
            </>
          )}
          {/* DEVSUITE-SLOTS phase 11: Slots gets its own tab rather than sitting
              below two other panels inside Dev servers. */}
          {tab === 'slots' && (
            <>
              <SlotsTab />
              <SessionMailPanel />
            </>
          )}
          {tab === 'sessions' && (
            <>
              <DevboxUsageCard />
              <SessionsBoard />
              <SessionsPanel />
            </>
          )}
          {tab === 'doneengine' && <DoneEnginePanel />}
        </div>

        <aside className={`ds-chat${showChat ? '' : ' ds-chat--collapsed'}`} aria-label="BOB, the Dev Suite agent">
          <DevServersChatSidebar />
        </aside>
      </div>

    </div>
  );
}
