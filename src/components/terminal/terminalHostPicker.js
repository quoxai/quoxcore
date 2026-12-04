/**
 * terminalHostPicker: pure logic for the /terminal SSH host picker
 * (DEVSUITE-TERMINAL P14).
 *
 * A web terminal SSH session only connects to a host on the caller org's
 * allowlist with a pinned host key (P13, GET /terminal/webterm/ssh-hosts,
 * owner or admin). When that list is known, hosts without a pinned key are
 * marked and cannot be picked, instead of failing on connect. When it is not
 * known (the read failed), nothing is marked: the server still decides.
 */

export const SSH_HOSTS_URL = '/collector/terminal/webterm/ssh-hosts';
export const NO_PIN_NOTE = 'no pinned key, will not connect';

/** The ssh-hosts answer -> Set of pinned host ids, or null when it is not a usable answer. */
export function pinnedHostIds(body) {
    if (!body || !Array.isArray(body.hosts)) return null;
    const ids = new Set();
    for (const h of body.hosts) {
        if (h && typeof h.host_id === 'string' && typeof h.host_key === 'string' && h.host_key) ids.add(h.host_id);
    }
    return ids;
}

/** Load the pinned set. Any non-2xx or network failure is "unknown" (null), never "none pinned". */
export async function fetchPinnedHostIds(fetchImpl = fetch) {
    try {
        const res = await fetchImpl(SSH_HOSTS_URL, { credentials: 'same-origin' });
        if (!res.ok) return null;
        return pinnedHostIds(await res.json());
    } catch {
        return null;
    }
}

/**
 * Hosts -> grouped, filtered choices. Within a group, connectable hosts come
 * first, then by id. -> [[group, [{ id, ip, pinned, disabled, note }]]]
 * @param {Array<{id: string, ip?: string, group?: string}>} hosts
 * @param {Set<string>|null} pinned  null = unknown
 * @param {string} [query]  matches id, ip or group, case-insensitive
 */
export function buildHostChoices(hosts, pinned, query = '') {
    const q = String(query || '').trim().toLowerCase();
    const groups = new Map();
    for (const h of hosts || []) {
        if (!h || !h.id) continue;
        const group = h.group || 'ungrouped';
        if (q && ![h.id, h.ip, group].some((v) => String(v || '').toLowerCase().includes(q))) continue;
        const isPinned = pinned ? pinned.has(h.id) : null;
        const item = {
            id: h.id,
            ip: h.ip || '',
            pinned: isPinned,
            disabled: isPinned === false,
            note: isPinned === false ? NO_PIN_NOTE : '',
        };
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(item);
    }
    for (const items of groups.values()) {
        items.sort((a, b) => (Number(a.disabled) - Number(b.disabled)) || a.id.localeCompare(b.id));
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}
