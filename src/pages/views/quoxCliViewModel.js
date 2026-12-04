/**
 * Pure view logic for QuoxCLIView: the dashboard /cli page, which opens the
 * Quox conversation app (bare `quox`) in a browser terminal.
 */

import { buildQuoxCliWsUrl, buildShellWsUrl } from '../../components/terminal/terminalWsUrl';
import { pinnedHostIds, SSH_HOSTS_URL } from '../../components/terminal/terminalHostPicker';
import { refusalText } from '../../components/terminal/terminalLimits';

export const VIEW_TITLE = 'Quox';
export const VIEW_SUBTITLE = 'Conversation app';

/** Auth rides the httpOnly access_token cookie on the upgrade; nothing goes in the query. */
export { buildQuoxCliWsUrl };

const LABELS = {
    connected: 'Connected',
    connecting: 'Connecting...',
    disconnected: 'Disconnected',
    ended: 'Session ended',
    error: 'Connection error',
};

export function statusLabel(status) {
    return LABELS[status] || '';
}

export function showReconnect(status) {
    return status === 'disconnected' || status === 'error' || status === 'ended';
}

/** On socket close, keep a more specific state (error, ended) instead of overwriting it. */
export function statusForClose(current) {
    return current === 'error' || current === 'ended' ? current : 'disconnected';
}

/**
 * DEVSUITE-TERMINAL P14: the launcher row. The list comes from the server
 * (GET /collector/terminal/quox-cli/apps, read from the one allowlist the
 * socket checks), so the page never offers an app the server would refuse.
 */
export const QUOX_CLI_APPS_URL = '/collector/terminal/quox-cli/apps';

const NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;

/** A display label from an app name: the default app is the conversation, the rest read as words. */
export function appLabel(name, isDefault = false) {
    if (isDefault) return 'Conversation';
    const words = String(name || '').split('-').filter(Boolean);
    if (!words.length) return '';
    const text = words.join(' ');
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The server's answer -> launcher entries, in the server's order. Anything
 * malformed is dropped; nothing is added. -> { defaultApp, apps: [{ name, label, command }] }
 */
export function launcherApps(body) {
    const list = body && Array.isArray(body.apps) ? body.apps : [];
    const apps = [];
    const seen = new Set();
    for (const a of list) {
        if (!a || typeof a.name !== 'string' || !NAME_RE.test(a.name) || seen.has(a.name)) continue;
        seen.add(a.name);
        apps.push({ name: a.name, label: appLabel(a.name, a.default === true), command: typeof a.command === 'string' ? a.command : '' });
    }
    const defaultApp = body && typeof body.default === 'string' && seen.has(body.default) ? body.default : null;
    return { defaultApp, apps };
}

/** Load the launcher list. A non-2xx is an error, never an empty list. */
export async function fetchQuoxCliApps(fetchImpl = fetch) {
    const res = await fetchImpl(QUOX_CLI_APPS_URL, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`app list unavailable (HTTP ${res.status})`);
    return launcherApps(await res.json());
}

/** The socket query value for an app: none for the server default (so the URL stays bare), else its name. */
export function appQueryFor(app, defaultApp) {
    return !app || app === defaultApp ? undefined : app;
}

/** The error strip's text: a cap refusal explained (terminalLimits.js), else the server's message. */
export function errorText(message, frame) {
    return refusalText(frame) || message;
}

/**
 * DEVSUITE-TERMINAL phase 15 (owner, 2026-11-28): switching app keeps the other
 * sessions alive instead of ending them. Each opened app keeps its terminal
 * (hidden when not shown), up to the per-person cap of the terminal sandbox
 * (services/webterm/lib/sessionManager.cjs, perUser 3). Opening one more ends
 * the least recently shown session first, so a switch never trips the cap.
 */
export const MAX_KEPT_TABS = 3;

/** The default app always has the same tab id, before and after the app list loads, so it never remounts. */
export const DEFAULT_TAB = '';

export function tabIdFor(name, defaultApp) {
    return !name || name === defaultApp ? DEFAULT_TAB : name;
}

/**
 * Show a tab. -> { tabs, evicted }
 * tabs.open keeps the order tabs were opened in (so terminals never move in the page);
 * tabs.recent is most recently shown last. evicted lists the tabs whose sessions end.
 */
export function showTab(tabs, id, max = MAX_KEPT_TABS) {
    const open = tabs && Array.isArray(tabs.open) ? tabs.open : [];
    const recent = tabs && Array.isArray(tabs.recent) ? tabs.recent : [];
    const nextRecent = [...recent.filter((t) => t !== id), id];
    let nextOpen = open.includes(id) ? open : [...open, id];
    const evicted = [];
    const limit = Math.max(1, max);
    while (nextOpen.length > limit) {
        const oldest = nextRecent.find((t) => nextOpen.includes(t) && t !== id);
        if (oldest === undefined) break;
        evicted.push(oldest);
        nextOpen = nextOpen.filter((t) => t !== oldest);
    }
    return {
        tabs: { open: nextOpen, recent: nextRecent.filter((t) => nextOpen.includes(t)) },
        evicted,
    };
}

/**
 * DEVSUITE-TERMINAL phase 15: host tool tabs (btop, qllama), one per tool and
 * host. They ride the existing web terminal SSH session (/terminal/shell/ws?
 * mode=ssh, owner or admin, hosts on the org's allowlist with a pinned key,
 * P13), so they add no new way onto a host. The shell replaces itself with the
 * tool. The Quox server shows here only when it is on that allowlist itself.
 */
export const HOST_TOOLS = Object.freeze([
    Object.freeze({
        key: 'btop',
        label: 'btop',
        command: "if command -v btop >/dev/null 2>&1; then exec btop; else echo 'btop is not installed on this host, showing top'; exec top; fi",
    }),
    Object.freeze({
        key: 'qllama',
        label: 'qllama',
        // Loaded models (ollama ps) and installed ones (ollama list), refreshed every 2 s.
        command: "if ! command -v ollama >/dev/null 2>&1; then echo 'Ollama is not installed on this host'; elif command -v watch >/dev/null 2>&1; then exec watch -n 2 'ollama ps; echo; ollama list'; else while :; do clear; ollama ps; echo; ollama list; sleep 2; done; fi",
    }),
]);

export function hostToolTabId(toolKey, hostId) {
    return `${toolKey}:${hostId}`;
}

/** The tool and host of a host tool tab id, or null for any other tab. -> { tool, host } | null */
export function hostToolOf(id) {
    if (typeof id !== 'string') return null;
    const at = id.indexOf(':');
    if (at < 1 || at === id.length - 1) return null;
    const tool = HOST_TOOLS.find((t) => t.key === id.slice(0, at));
    return tool ? { tool, host: id.slice(at + 1) } : null;
}

export function hostToolWsUrl(loc, hostId) {
    return buildShellWsUrl(loc.protocol, loc.host, 'ssh', hostId);
}

/** Hosts a host tool tab can open: the pinned ones, sorted. A failed read is an error, never "no hosts". */
export async function fetchToolHosts(fetchImpl = fetch) {
    const res = await fetchImpl(SSH_HOSTS_URL, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`host list unavailable (HTTP ${res.status})`);
    const ids = pinnedHostIds(await res.json());
    if (!ids) throw new Error('host list unreadable');
    return [...ids].sort((a, b) => a.localeCompare(b));
}

/** btop is one host tool; these name it directly (the phase 15 btop tab, 46d326366). */
export const BTOP_PREFIX = 'btop:';
export const BTOP_COMMAND = HOST_TOOLS.find((t) => t.key === 'btop').command;
export function btopTabId(hostId) {
    return hostToolTabId('btop', hostId);
}
/** The host of a btop tab id, or null for any other tab. */
export function btopHostOf(id) {
    const t = hostToolOf(id);
    return t && t.tool.key === 'btop' ? t.host : null;
}
export const btopWsUrl = hostToolWsUrl;
export const fetchBtopHosts = fetchToolHosts;
