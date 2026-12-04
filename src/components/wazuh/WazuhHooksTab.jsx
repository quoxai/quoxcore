/**
 * Alert hooks tab (WAZ P6): the per-org signed hooks Wazuh integratord posts alerts to.
 * Read-only view of `quox wazuh hooks list`. The list never carries a secret (the
 * collector stores a hash only). Installing, rotating and deleting stay on the
 * governed CLI / ARGUS paths, where install is held for a human approval.
 */

import { useState, useEffect, useCallback } from 'react'
import { listHooks } from '../../services/wazuhClient'
import { agoText } from '../../services/wazuhFormat'
import { WzIcon } from './WazuhIcons'
import { WzLoading, WzError, WzEmpty } from './WazuhStates'

export default function WazuhHooksTab() {
  const [hooks, setHooks] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setHooks((await listHooks()).hooks)
    } catch (err) {
      setError(err)
      setHooks(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  return (
    <div className="qx-stack">
      <div className="qx-row qx-row--apart">
        <span>{hooks ? `${hooks.length} hook${hooks.length === 1 ? '' : 's'}` : ''}</span>
        <button type="button" className="qx-btn qx-btn--sm" onClick={load} disabled={loading}><WzIcon name="refresh" /> Refresh</button>
      </div>

      {loading && <WzLoading label="Loading alert hooks" />}
      <WzError error={error} onRetry={load} />

      {!loading && !error && hooks && hooks.length === 0 && (
        <WzEmpty icon="◈" title="No alert hooks yet" body="Without a hook, Wazuh alerts do not open incidents here. Install one with the governed step below." />
      )}

      {!error && hooks && hooks.length > 0 && (
        <table className="qx-table">
          <thead><tr><th>Hook</th><th>Label</th><th>Created</th><th>Rotated</th><th>Last used</th><th>Path</th></tr></thead>
          <tbody>
            {hooks.map((h) => (
              <tr key={h.hookId}>
                <td><code className="qx-code">{h.hookId}</code></td>
                <td>{h.label || '-'}</td>
                <td title={h.created_at || ''}>{h.created_at ? agoText(h.created_at) : '-'}</td>
                <td title={h.rotated_at || ''}>{h.rotated_at ? agoText(h.rotated_at) : '-'}</td>
                <td title={h.last_used_at || ''}>{h.last_used_at ? agoText(h.last_used_at) : 'never'}</td>
                <td><code className="qx-code">{h.path || '-'}</code></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="qx-card qx-card--compact qx-stack qx-stack--tight">
        <div className="qx-section-title">Installing a hook</div>
        <p style={{ margin: 0 }}>
          One governed step wires the Wazuh manager to Quox: it creates (or rotates) the hook, installs the custom-quox integration,
          adds the ossec.conf block (backed up) and restarts the manager. It is held for a human approval, and the secret goes to the
          manager over Bastion stdin, so it is never shown here.
        </p>
        <pre className="qx-code-block" style={{ margin: 0, fontSize: 12 }}>quox wazuh hooks install --collector-url https://quox.example:9848 --level 7 --label wz-mgr-01</pre>
        <p style={{ margin: 0 }}>Or ask ARGUS in the sidebar to install the alert hook; it files the same approval.</p>
      </div>
    </div>
  )
}
