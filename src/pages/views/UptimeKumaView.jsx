/**
 * UptimeKumaView - Uptime Kuma Plugin
 *
 * Quox surface for Uptime Kuma (NQ-KUMA P9): Status, Monitors, Incidents,
 * Coverage, Reports and Maintenance tabs plus the VIGIL agent sidebar, in
 * components/uptime-kuma/UptimeKumaWorkspace. The compact UptimePanel (NOC)
 * is untouched.
 */

import { useState, useEffect, useCallback } from 'react'
import { PageLayout } from '../../components/layout'
import UptimeKumaWorkspace from '../../components/uptime-kuma/UptimeKumaWorkspace'
import { useAuth } from '../../contexts/AuthContext'
import { useWorkspace } from '../../contexts/WorkspaceContext'
import { MonitoringSetup } from '../../components/monitoring/MonitoringSetup'
import PluginLicenseNotice from '../../components/plugins/PluginLicenseNotice'
import { usePluginLicenseDiagnosis } from '../../hooks/usePluginLicensed'
import './views.css'

export default function UptimeKumaView() {
  const { authFetch } = useAuth()
  const { currentOrg } = useWorkspace()
  const orgId = currentOrg?.id
  const diag = usePluginLicenseDiagnosis('uptime-kuma')
  const licensed = diag.licensed
  const [connected, setConnected] = useState(null) // null | true | false | 'reconfigure'
  const [adding, setAdding] = useState(false)
  const [panelKey, setPanelKey] = useState(0)
  const [currentUrl, setCurrentUrl] = useState('')

  useEffect(() => {
    if (!licensed) return
    checkConnection()
  }, [licensed])

  const checkConnection = useCallback(async () => {
    try {
      const resp = await fetch('/collector/api/v1/monitoring/config', { credentials: 'include', signal: AbortSignal.timeout(10000) })
      const data = await resp.json()
      const kumaConfig = data.services?.['uptime-kuma']
      if (kumaConfig?.url) setCurrentUrl(kumaConfig.url)
      const hasPages = kumaConfig?.statusPages?.length > 0 || !!kumaConfig?.statusPageSlug
      if (data.success && kumaConfig?.configured && hasPages) {
        const testResp = await fetch('/collector/api/v1/monitoring/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({ url: kumaConfig.url, service: 'uptime-kuma' })
        })
        const testData = await testResp.json()
        setConnected(testData.success)
      } else {
        setConnected(false)
      }
    } catch {
      setConnected(false)
    }
  }, [])

  const handlePageAdded = useCallback(() => {
    setAdding(false)
    // Force UptimePanel to remount and refetch pages
    setPanelKey(k => k + 1)
    // If this was the first page, recheck connection
    if (!connected) checkConnection()
  }, [connected, checkConnection])

  function handleReconfigure() {
    setConnected('reconfigure')
  }

  if (!licensed) {
    return <PluginLicenseNotice diag={diag} displayName="Uptime Kuma" accentColor="#10b981" />
  }

  // NQ-KUMA P9 fix: never block the workspace on the legacy status-page probe. Monitors, incidents,
  // coverage, reports and maintenance use the org's vault Kuma; only the Status tab's setup slot waits.
  const isConnected = connected === true

  // The Status tab shows the status-page setup flow until a page is connected, or
  // while the user is adding / reconfiguring one. The other tabs use the governed
  // admin API (vault credential) and work regardless of the status-page setup.
  let setupSlot = null
  if (adding) {
    setupSlot = (
      <div className="qx-stack">
        <div className="qx-row">
          <button className="qx-btn qx-btn--sm" onClick={() => setAdding(false)}>Back</button>
          <strong>Add Status Page</strong>
        </div>
        <MonitoringSetup serviceId="uptime-kuma" onConnected={handlePageAdded} />
      </div>
    )
  } else if (connected === null) {
    setupSlot = (
      <div className="qx-empty"><div className="qx-spinner" /><p className="qx-empty__body">Checking the public status page...</p></div>
    )
  } else if (!isConnected) {
    setupSlot = (
      <MonitoringSetup
        serviceId="uptime-kuma"
        currentUrl={currentUrl}
        onConnected={(url) => {
          if (url) setCurrentUrl(url)
          checkConnection()
        }}
      />
    )
  }

  return (
    <PageLayout>
      <UptimeKumaWorkspace
        orgId={orgId}
        authFetch={authFetch}
        connected={isConnected && !adding}
        setupSlot={setupSlot}
        onAddPage={() => setAdding(true)}
        onReconfigure={handleReconfigure}
        reloadKey={panelKey}
      />
    </PageLayout>
  )
}
