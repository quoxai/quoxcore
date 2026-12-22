/**
 * QuoxCLIView: the Quox conversation app in a browser terminal.
 *
 * Renders through TerminalEmbed (TerminalKit) on its plain protocol, connected
 * to the WebSocket endpoint which spawns bare `quox` (the conversation app) in
 * a PTY, signed in as the current user. Closing the page closes the socket,
 * which ends the session.
 *
 * DEVSUITE-TERMINAL P14: a launcher row opens any app on the server's
 * allowlist in one click (the list comes from the server, never a copy here).
 * A cap refusal is explained in the error strip.
 *
 * DEVSUITE-TERMINAL phase 15 (owner, 2026-11-28): switching app keeps the
 * other sessions running. Each opened app keeps its own terminal, hidden while
 * another is shown, up to the per-person cap (MAX_KEPT_TABS); opening one more
 * ends the least recently shown session first, so a switch never trips the cap.
 * Host tool tabs (btop; qllama became the qllama-deck app in phase 17), one per tool and host, ride the web terminal
 * SSH session (org allowlist, pinned keys); the host chooser lists only hosts
 * that session would accept.
 */

import { useRef, useState, useCallback, useEffect } from 'react';
import TerminalEmbed from '../../components/terminal/TerminalEmbed';
import TerminalFontSizeControl, { useTerminalFontSize, CLI_FONT_SIZE_KEY } from '../../components/terminal/TerminalFontSize';
import {
    VIEW_TITLE,
    VIEW_SUBTITLE,
    buildQuoxCliWsUrl,
    statusLabel,
    showReconnect,
    statusForClose,
    fetchQuoxCliApps,
    errorText,
    DEFAULT_TAB,
    tabIdFor,
    showTab,
    HOST_TOOLS,
    hostToolTabId,
    hostToolOf,
    hostToolWsUrl,
    fetchToolHosts,
} from './quoxCliViewModel';

const TERM_THEME = {
    background: '#0a0e14',
    foreground: '#e4e4e7',
    cursor: '#3b82f6',
    cursorAccent: '#0a0e14',
    selectionBackground: '#1a1f29',
    selectionForeground: '#e6e1cf',
    black: '#01060e',
    red: '#ef4444',
    green: '#22c55e',
    yellow: '#fbbf24',
    blue: '#3b82f6',
    magenta: '#c084fc',
    cyan: '#38bdf8',
    white: '#e4e4e7',
    brightBlack: '#71717a',
    brightRed: '#ef4444',
    brightGreen: '#22c55e',
    brightYellow: '#fbbf24',
    brightBlue: '#3b82f6',
    brightMagenta: '#c084fc',
    brightCyan: '#38bdf8',
    brightWhite: '#ffffff',
};

const TERM_OPTIONS = {
    fontFamily: '"Fira Code", "JetBrains Mono", "Cascadia Code", monospace',
    scrollback: 5000,
};

export default function QuoxCLIView() {
    const [launcher, setLauncher] = useState({ defaultApp: null, apps: [] });
    const [launcherError, setLauncherError] = useState(null);
    const [toolHosts, setToolHosts] = useState([]);
    const [chooser, setChooser] = useState(null);
    const [tabs, setTabs] = useState({ open: [DEFAULT_TAB], recent: [DEFAULT_TAB] });
    const [statuses, setStatuses] = useState({});
    const [errors, setErrors] = useState({});
    // The socket handlers outlive a render, so they read status through a ref.
    const statusRef = useRef({});
    // Per tab: its clear/reconnect hooks, the pending error frame and stable handlers.
    const tabRefs = useRef({});
    const { fontSize, increase, decrease, reset } = useTerminalFontSize(CLI_FONT_SIZE_KEY);

    useEffect(() => {
        let live = true;
        fetchQuoxCliApps()
            .then((l) => { if (live) { setLauncher(l); setLauncherError(null); } })
            .catch((e) => { if (live) setLauncherError(e.message); });
        // Owner or admin only (the SSH session's own gate); anyone else simply gets no host tool buttons.
        fetchToolHosts()
            .then((h) => { if (live) setToolHosts(h); })
            .catch(() => { if (live) setToolHosts([]); });
        return () => { live = false; };
    }, []);

    const activeId = tabs.recent.length ? tabs.recent[tabs.recent.length - 1] : DEFAULT_TAB;
    const activeApp = activeId === DEFAULT_TAB ? launcher.defaultApp : activeId;
    const status = statuses[activeId] || 'connecting';
    const error = errors[activeId] || null;

    const setStatus = useCallback((id, next) => {
        statusRef.current = { ...statusRef.current, [id]: next };
        setStatuses((s) => ({ ...s, [id]: next }));
    }, []);
    const setTabError = useCallback((id, message) => {
        setErrors((e) => ({ ...e, [id]: message }));
    }, []);

    const refsFor = (id) => {
        if (!tabRefs.current[id]) {
            const r = { clearRef: { current: null }, reconnectRef: { current: null }, errorFrame: null };
            r.handlers = {
                onConnect: () => setStatus(id, 'connected'),
                onExit: () => setStatus(id, 'ended'),
                // The error frame arrives just before its message; a cap refusal is explained from it.
                onErrorFrame: (frame) => { r.errorFrame = frame; },
                onError: (message) => {
                    setTabError(id, errorText(message, r.errorFrame));
                    r.errorFrame = null;
                    setStatus(id, 'error');
                },
                onDisconnect: () => setStatus(id, statusForClose(statusRef.current[id])),
            };
            tabRefs.current[id] = r;
        }
        return tabRefs.current[id];
    };

    const forget = (ids) => {
        if (!ids.length) return;
        for (const id of ids) delete tabRefs.current[id];
        const drop = (m) => Object.fromEntries(Object.entries(m).filter(([k]) => !ids.includes(k)));
        statusRef.current = drop(statusRef.current);
        setStatuses(drop);
        setErrors(drop);
    };

    // One click shows another tab; the one being left keeps running.
    const handleShow = (id) => {
        setChooser(null);
        if (id === activeId) return;
        const { tabs: next, evicted } = showTab(tabs, id);
        forget(evicted);
        if (!tabs.open.includes(id)) {
            setStatus(id, 'connecting');
            setTabError(id, null);
        }
        setTabs(next);
    };
    const handleLaunch = (name) => handleShow(tabIdFor(name, launcher.defaultApp));
    const openToolTabs = tabs.open.filter((id) => hostToolOf(id));

    // Reconnect button handler (the tab being shown)
    const handleReconnect = () => {
        const r = refsFor(activeId);
        if (r.clearRef.current) r.clearRef.current();
        setStatus(activeId, 'connecting');
        setTabError(activeId, null);
        if (r.reconnectRef.current) r.reconnectRef.current();
    };

    return (
        <div style={{
            display: 'flex',
            flexDirection: 'column',
            height: '100%',
            background: '#0a0e14',
        }}>
            {/* Header */}
            <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '8px 16px',
                background: '#111827',
                borderBottom: '1px solid #1e293b',
            }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="4 17 10 11 4 5" />
                        <line x1="12" y1="19" x2="20" y2="19" />
                    </svg>
                    <span style={{ color: '#e4e4e7', fontWeight: 'bold', fontSize: '14px' }}>{VIEW_TITLE}</span>
                    <span style={{ color: '#a1a1aa', fontSize: '12px' }}>{VIEW_SUBTITLE}</span>
                    {(launcher.apps.length > 1 || toolHosts.length > 0) && (
                        <div className="qx-seg" role="group" aria-label="Open a terminal app">
                            {launcher.apps.map((a) => (
                                <button
                                    key={a.name}
                                    type="button"
                                    className={`qx-seg__btn${a.name === activeApp ? ' qx-seg__btn--active' : ''}`}
                                    aria-pressed={a.name === activeApp}
                                    title={a.command ? `Runs ${a.command}` : a.label}
                                    onClick={() => handleLaunch(a.name)}
                                >
                                    {a.label}
                                    {a.name !== activeApp && tabs.open.includes(tabIdFor(a.name, launcher.defaultApp)) && (
                                        <span className="qx-dot qx-dot--sm qx-dot--online" style={{ marginLeft: '6px' }} aria-label="running" title="Still running" />
                                    )}
                                </button>
                            ))}
                            {openToolTabs.map((id) => {
                                const t = hostToolOf(id);
                                return (
                                    <button
                                        key={id}
                                        type="button"
                                        className={`qx-seg__btn${id === activeId ? ' qx-seg__btn--active' : ''}`}
                                        aria-pressed={id === activeId}
                                        title={`${t.tool.label} on ${t.host}`}
                                        onClick={() => handleShow(id)}
                                    >
                                        {`${t.tool.label} · ${t.host}`}
                                        {id !== activeId && (
                                            <span className="qx-dot qx-dot--sm qx-dot--online" style={{ marginLeft: '6px' }} aria-label="running" title="Still running" />
                                        )}
                                    </button>
                                );
                            })}
                            {toolHosts.length > 0 && HOST_TOOLS.map((tool) => (
                                <span key={tool.key} style={{ position: 'relative' }}>
                                    <button
                                        type="button"
                                        className="qx-seg__btn"
                                        aria-expanded={chooser === tool.key}
                                        aria-haspopup="menu"
                                        title={`Open ${tool.label} on a host`}
                                        onClick={() => setChooser((c) => (c === tool.key ? null : tool.key))}
                                    >
                                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ marginRight: '4px' }}>
                                            <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
                                        </svg>
                                        {tool.label}
                                    </button>
                                    {chooser === tool.key && (
                                        <div
                                            role="menu"
                                            aria-label={`Open ${tool.label} on a host`}
                                            style={{ position: 'absolute', top: '100%', left: 0, zIndex: 20, marginTop: '4px', minWidth: '180px', maxHeight: '320px', overflowY: 'auto', background: '#111827', border: '1px solid #1e293b', borderRadius: '6px', padding: '4px' }}
                                        >
                                            {toolHosts.map((h) => (
                                                <button
                                                    key={h}
                                                    type="button"
                                                    role="menuitem"
                                                    className="qx-btn qx-btn--sm qx-btn--ghost"
                                                    style={{ display: 'flex', width: '100%', justifyContent: 'flex-start' }}
                                                    onClick={() => handleShow(hostToolTabId(tool.key, h))}
                                                >
                                                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                                        <rect x="2" y="3" width="20" height="14" rx="2" />
                                                        <line x1="8" y1="21" x2="16" y2="21" />
                                                        <line x1="12" y1="17" x2="12" y2="21" />
                                                    </svg>
                                                    {h}
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                </span>
                            ))}
                        </div>
                    )}
                    {launcherError && (
                        <span className="qx-hint qx-hint--sm" title={launcherError}>Other apps could not be listed</span>
                    )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <TerminalFontSizeControl
                        fontSize={fontSize}
                        onIncrease={increase}
                        onDecrease={decrease}
                        onReset={reset}
                    />
                    <span className={`qx-dot qx-dot--sm qx-dot--${status === 'connected' ? 'online' : status === 'connecting' ? 'loading' : 'offline'}`} />
                    <span style={{ color: '#a1a1aa', fontSize: '12px' }}>
                        {statusLabel(status)}
                    </span>
                    {showReconnect(status) && (
                        <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={handleReconnect}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <polyline points="23 4 23 10 17 10" />
                                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
                            </svg>
                            Reconnect
                        </button>
                    )}
                </div>
            </div>

            {/* Error banner */}
            {error && (
                <div className="qx-banner qx-banner--error" role="alert">
                    {error}
                </div>
            )}

            {/* Terminal */}
            <div
                style={{
                    flex: 1,
                    minHeight: 0,
                }}
            >
                {tabs.open.map((id) => {
                    const r = refsFor(id);
                    const shown = id === activeId;
                    const hostTool = hostToolOf(id);
                    return (
                        <div key={id || 'default'} style={{ display: shown ? 'block' : 'none', height: '100%' }}>
                            <TerminalEmbed
                                wsUrl={hostTool ? hostToolWsUrl(window.location, hostTool.host) : buildQuoxCliWsUrl(window.location, id === DEFAULT_TAB ? undefined : id)}
                                protocol={hostTool ? 'shell' : 'plain'}
                                initialCommand={hostTool ? hostTool.tool.command : null}
                                initialCommandAfterPrompt={!!hostTool}
                                showHeader={false}
                                theme={TERM_THEME}
                                terminalOptions={TERM_OPTIONS}
                                fontSize={fontSize}
                                visible={shown}
                                onConnect={r.handlers.onConnect}
                                onDisconnect={r.handlers.onDisconnect}
                                onExit={r.handlers.onExit}
                                onError={r.handlers.onError}
                                onErrorFrame={r.handlers.onErrorFrame}
                                clearRef={r.clearRef}
                                reconnectRef={r.reconnectRef}
                            />
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
