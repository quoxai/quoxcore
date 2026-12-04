/**
 * ProxmoxPoolSection: the read-only "VM pool" section on /proxmox (DEVSUITE-TERMINAL P12).
 *
 * Mirrors what `quox hyperion deck` and `quox vm pool status` show, from the same read
 * (GET /api/v1/proxmox/pool, via the shared usePoolStatus state): lanes, ready VMs, leases with
 * their expiry, and VMs building to order. No lease, release or settings controls here; those
 * stay in the Pool tab (ProxmoxPoolPanel) and the CLI.
 *
 * Operator only: HYPERION is not org scoped (quox#1587), so the collector gate answers 403
 * not_fleet_operator to every other org. This section renders only after a successful read, so
 * a refused or failed first read shows nothing at all.
 */

const MIN = 60000

function span(ms) {
  const m = Math.max(0, Math.floor(ms / MIN))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

const toMs = (v) => {
  if (v == null || v === '') return null
  const n = Date.parse(v)
  return Number.isFinite(n) ? n : null
}

export function expiryText(at, now = Date.now()) {
  const t = toMs(at)
  if (t == null) return 'no expiry recorded'
  return t >= now ? `expires in ${span(t - now)}` : `expired ${span(now - t)} ago`
}

function agoText(at, now) {
  const t = toMs(at)
  return t == null ? '--' : `${span(now - t)} ago`
}

const sizeOf = (vm) => `${vm.cores ?? '?'}c / ${vm.mem_gb ?? '?'}G / ${vm.disk_gb ?? '?'}G`

export function poolSectionModel(data, now = Date.now()) {
  if (!data || !data.config) return null
  const vms = data.vms || []
  const expiry = (v) => toMs(v.lease_expires_at) ?? Infinity
  return {
    enabled: !!data.config.enabled,
    warmTarget: data.config.warm_target ?? 0,
    paused: data.paused || null,
    lanes: (data.config.lanes || []).map((l) => ({
      node: l.node,
      max: l.max,
      used: vms.filter((v) => v.node === l.node && v.state !== 'failed').length,
      ready: vms.filter((v) => v.node === l.node && v.state === 'ready').length,
      clone_mode: l.clone_mode || 'linked',
    })),
    ready: vms.filter((v) => v.state === 'ready'),
    leases: vms.filter((v) => v.state === 'leased').sort((a, b) => expiry(a) - expiry(b)),
    toOrder: vms.filter((v) => v.state === 'building' && v.lessee),
    warmBuilding: vms.filter((v) => v.state === 'building' && !v.lessee).length,
    failed: vms.filter((v) => v.state === 'failed').length,
    now,
  }
}

function Table({ label, empty, head, rows }) {
  if (!rows.length) return <div className="qx-field__hint">{empty}</div>
  return (
    <table className="qx-table qx-table--dense" aria-label={label}>
      <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows}</tbody>
    </table>
  )
}

export function ProxmoxPoolSection({ pool, now }) {
  const at = now ?? Date.now()
  const m = poolSectionModel(pool && pool.data, at)
  if (!m) return null

  return (
    <section className="qx-card qx-stack" aria-label="VM pool" style={{ flex: 'none', maxHeight: '40%', minHeight: 0, overflowY: 'auto' }}>
      <div className="qx-row qx-row--apart qx-row--wrap">
        <h3 className="qx-section-title">VM pool</h3>
        {m.enabled && (
          <div className="qx-row qx-row--tight qx-row--wrap">
            <span className="qx-chip qx-chip--static">Warm target {m.warmTarget}</span>
            <span className="qx-chip qx-chip--static">{m.ready.length} ready</span>
            <span className="qx-chip qx-chip--static">{m.leases.length} leased</span>
            {m.warmBuilding > 0 && <span className="qx-chip qx-chip--static">{m.warmBuilding} warm VM{m.warmBuilding === 1 ? '' : 's'} building</span>}
            {m.failed > 0 && <span className="qx-pill qx-pill--danger">{m.failed} failed</span>}
          </div>
        )}
      </div>

      {pool.error && <div className="qx-banner qx-banner--warn" role="alert">Refresh failed: {pool.error}. Showing the last good read.</div>}

      {!m.enabled ? (
        <div className="qx-field__hint">The VM pool is switched off. An org admin turns it on in the Pool tab or with quox vm pool config.</div>
      ) : (
        <>
          {m.paused && (
            <div className="qx-banner qx-banner--warn">Warming is paused: a host command needs approval {m.paused.approval_id}.</div>
          )}

          <Table label="Pool lanes" empty="No lanes configured." head={['Lane', 'Clone', 'Ready', 'Used / max']}
            rows={m.lanes.map((l) => (
              <tr key={l.node}><td>{l.node}</td><td>{l.clone_mode}</td><td>{l.ready}</td><td>{l.used} / {l.max}</td></tr>
            ))} />

          <h4 className="qx-section-title">Ready</h4>
          <Table label="Ready VMs" empty="No ready VMs." head={['VMID', 'Name', 'Lane', 'IP', 'Size', 'Warm for']}
            rows={m.ready.map((v) => (
              <tr key={v.vmid}><td>{v.vmid}</td><td>{v.name}</td><td>{v.node}</td><td>{v.ip || '--'}</td><td>{sizeOf(v)}</td><td>{agoText(v.created_at, at)}</td></tr>
            ))} />

          <h4 className="qx-section-title">Leases</h4>
          <Table label="Leases" empty="No leases." head={['VMID', 'Name', 'Lane', 'Lessee', 'Purpose', 'Expiry']}
            rows={m.leases.map((v) => (
              <tr key={v.vmid}><td>{v.vmid}</td><td>{v.name}</td><td>{v.node}</td><td>{v.lessee || '--'}</td><td>{v.purpose || '--'}</td><td>{expiryText(v.lease_expires_at, at)}</td></tr>
            ))} />

          <h4 className="qx-section-title">Building to order</h4>
          <Table label="Building to order" empty="Nothing building to order." head={['VMID', 'Lane', 'For', 'Purpose', 'Size', 'Started']}
            rows={m.toOrder.map((v) => (
              <tr key={v.vmid}><td>{v.vmid}</td><td>{v.node}</td><td>{v.lessee}</td><td>{v.purpose || '--'}</td><td>{sizeOf(v)}</td><td>{agoText(v.created_at, at)}</td></tr>
            ))} />
        </>
      )}
    </section>
  )
}

export default ProxmoxPoolSection
