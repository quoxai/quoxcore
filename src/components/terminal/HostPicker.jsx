/**
 * HostPicker: the /terminal SSH host dropdown (DEVSUITE-TERMINAL P14).
 *
 * The house popover menu (.qx-popover + .qx-menu, the shared Popover that
 * portals to <body> so the pane header cannot clip it), searchable by host
 * id, address or group. Hosts the server will refuse for want of a pinned
 * key are shown, marked and not pickable (terminalHostPicker.js).
 */

import { useState } from 'react';
import { Popover } from '../contactsq/shared';
import { buildHostChoices, NO_PIN_NOTE } from './terminalHostPicker';

function ServerIcon() {
    return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="3" width="20" height="8" rx="2" />
            <rect x="2" y="13" width="20" height="8" rx="2" />
            <line x1="6" y1="7" x2="6.01" y2="7" />
            <line x1="6" y1="17" x2="6.01" y2="17" />
        </svg>
    );
}

export default function HostPicker({ hosts, pinned, hostId, loading, disabled, onPick }) {
    const [query, setQuery] = useState('');
    const groups = buildHostChoices(hosts, pinned, query);
    const current = (hosts || []).find((h) => h.id === hostId);
    const currentUnpinned = !!(pinned && hostId && !pinned.has(hostId));
    const label = loading ? 'Loading...' : hostId ? `${hostId}${current?.ip ? ` (${current.ip})` : ''}` : 'Select host...';

    if (disabled) {
        return <span className="qx-hint qx-hint--sm">{label}</span>;
    }

    return (
        <Popover
            label={<span title={currentUnpinned ? NO_PIN_NOTE : undefined}>{label}{currentUnpinned ? ` · ${NO_PIN_NOTE}` : ''}</span>}
            icon={ServerIcon}
            ariaLabel="Choose an SSH host"
        >
            {(close) => (
                <>
                    <div className="qx-menu__search">
                        <input
                            className="qx-input"
                            type="search"
                            placeholder="Search hosts"
                            aria-label="Search hosts"
                            value={query}
                            autoFocus
                            onChange={(e) => setQuery(e.target.value)}
                        />
                    </div>
                    {groups.length === 0 && (
                        <div className="qx-menu__header">{loading ? 'Loading hosts' : 'No matching hosts'}</div>
                    )}
                    {groups.map(([group, items]) => (
                        <div key={group}>
                            <div className="qx-menu__header">{group}</div>
                            {items.map((h) => (
                                <button
                                    key={h.id}
                                    type="button"
                                    role="menuitem"
                                    className={`qx-menu__item${h.id === hostId ? ' qx-menu__item--active' : ''}`}
                                    disabled={h.disabled}
                                    title={h.note || undefined}
                                    onClick={() => { onPick(h.id); setQuery(''); close(); }}
                                >
                                    <ServerIcon />
                                    <span className="qx-menu__item-text">
                                        {h.id}
                                        {(h.ip || h.note) && <small>{[h.ip, h.note].filter(Boolean).join(' · ')}</small>}
                                    </span>
                                </button>
                            ))}
                        </div>
                    ))}
                </>
            )}
        </Popover>
    );
}
