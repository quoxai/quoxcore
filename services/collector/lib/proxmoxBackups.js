'use strict';

/**
 * HYPERION-NEXT P9 (Backups): "is each VM backed up?"
 *
 * PURE. No I/O. Used by proxmox_read view=backups per_vm:true (agentTools.js), which is what
 * `quox vm backup-status` and chat both call, so the CLI and chat give the same answer.
 *
 * Two sources:
 *  - storageReads (preferred): the backup volumes on every storage whose content includes backup
 *    (/nodes/<n>/storage/<s>/content?content=backup: {volid, vmid, ctime, size, verification?}).
 *    This is the per-VM truth: scheduled vzdump jobs (e.g. to PBS) log one job-wide task that
 *    names no VM, so the task list cannot say which VMs were backed up.
 *  - nodeReads: vzdump task history per node ([{upid,node,starttime,endtime,id,status}]). With
 *    storageReads it only drives the "last run failed after the last good backup" flag. Without
 *    storageReads (the storage list could not be read) it is the whole answer, with its limits.
 *
 * Honesty rules:
 *  - A storage that could not be read is a gap; a VM with no good backup found elsewhere, or a
 *    bad-looking one, is `unknown` (the unread storage may hold a newer backup), never `never`.
 *  - Task-only mode: an unread node, truncated history, or a newer job-wide run on the VM's node
 *    makes a bad-looking VM `unknown`.
 */

const DEFAULT_STALE_DAYS = 7;
const NEAR_FULL_PCT = 85;
const STATE_ORDER = { failed: 0, never: 1, stale: 2, unknown: 3, ok: 4 };

/** proxmox_backup_status output -> { tasks, jobs } or null when it is not a task list. */
function parseBackupTasks(output) {
  if (typeof output !== 'string') return null;
  const marker = output.indexOf('---TASKS---');
  let jobs = null;
  if (marker >= 0) {
    try { const j = JSON.parse(output.slice(0, marker).trim()); if (Array.isArray(j)) jobs = j; } catch { /* jobs are an extra */ }
  }
  const raw = marker >= 0 ? output.slice(marker + '---TASKS---'.length) : output;
  let tasks;
  try { tasks = JSON.parse(raw.trim()); } catch { return null; }
  if (!Array.isArray(tasks)) return null;
  return { tasks, jobs };
}

const taskState = (t) => {
  if (!t.endtime && !t.status) return 'running';
  const st = String(t.status || '');
  return st === 'OK' || /^WARNINGS/i.test(st) ? 'ok' : 'failed';
};
const iso = (sec) => new Date(sec * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
const r1 = (n) => Math.round(n * 10) / 10;
const verifyState = (v) => (v && v.verification && typeof v.verification === 'object' ? String(v.verification.state || '') || null : null);

/** Storage reads -> deduped storages (one per storage id) and deduped volumes per vmid. */
function collectStorages(storageReads) {
  const storages = new Map();
  for (const s of storageReads) {
    if (!s || !s.storage) continue;
    const prev = storages.get(s.storage);
    // A storage id seen from several nodes is one datastore when it is shared (PBS, NFS, Ceph). A good
    // read wins over a failed one; usage from the first read that has a total.
    if (prev) {
      if (!prev.ok && s.ok) storages.set(s.storage, { ...s, used: prev.total ? prev.used : s.used, total: prev.total || s.total });
      continue;
    }
    storages.set(s.storage, s);
  }
  const byVm = new Map();
  const seen = new Set();
  const perStorage = new Map();
  for (const s of storages.values()) {
    const vms = new Set();
    let count = 0;
    for (const v of (s.ok && Array.isArray(s.volumes) ? s.volumes : [])) {
      if (!v || typeof v !== 'object' || !(Number(v.ctime) > 0) || !Number.isInteger(Number(v.vmid))) continue;
      if (v.content && v.content !== 'backup') continue;
      const key = String(v.volid || `${s.storage}:${v.vmid}:${v.ctime}`);
      if (seen.has(key)) continue;
      seen.add(key);
      count += 1;
      vms.add(Number(v.vmid));
      const id = Number(v.vmid);
      if (!byVm.has(id)) byVm.set(id, []);
      byVm.get(id).push({ ...v, _storage: s.storage });
    }
    perStorage.set(s.storage, { volumes: count, vms: vms.size });
  }
  return { storages, byVm, perStorage };
}

/**
 * @param {object} a
 * @param {Array} a.vms           cluster resources rows ({vmid,name,node,type,template})
 * @param {Array} a.nodeReads     [{node, ok:true, tasks, limit} | {node, ok:false, error}]
 * @param {Array|null} [a.storageReads] [{storage, type, shared, read_from, ok, volumes, used, total} | {storage, ok:false, error}];
 *                                omit or null for task-only mode
 * @param {number} [a.staleDays=7]
 * @param {number} [a.now]        epoch seconds
 */
function aggregateBackups({ vms = [], nodeReads = [], storageReads = null, staleDays = DEFAULT_STALE_DAYS, now = Date.now() / 1000 } = {}) {
  const days = Number(staleDays) > 0 ? Number(staleDays) : DEFAULT_STALE_DAYS;
  const volumeMode = Array.isArray(storageReads);
  const guests = (Array.isArray(vms) ? vms : []).filter((v) => v && (v.type === 'qemu' || v.type === 'lxc')
    && Number(v.template) !== 1 && Number.isInteger(Number(v.vmid)));

  const nodeInfo = new Map();
  const tasksByVm = new Map();
  let unattributedRuns = 0;
  let unattributedFailed = 0;
  for (const nr of Array.isArray(nodeReads) ? nodeReads : []) {
    if (!nr || !nr.node) continue;
    if (!nr.ok) { nodeInfo.set(nr.node, { node: nr.node, ok: false, error: String(nr.error || 'no answer').slice(0, 200) }); continue; }
    const tasks = (Array.isArray(nr.tasks) ? nr.tasks : []).filter((t) => t && typeof t === 'object' && Number(t.starttime) > 0);
    const limit = Number(nr.limit) > 0 ? Number(nr.limit) : null;
    const jobWide = tasks.filter((t) => !/^\d+$/.test(String(t.id ?? '')));
    unattributedRuns += jobWide.length;
    const jobWideFailed = jobWide.filter((t) => taskState(t) === 'failed').length;
    unattributedFailed += jobWideFailed;
    nodeInfo.set(nr.node, {
      node: nr.node, ok: true, tasks: tasks.length,
      truncated: limit !== null && (Array.isArray(nr.tasks) ? nr.tasks.length : 0) >= limit, limit,
      unattributed: jobWide.length, unattributed_failed: jobWideFailed,
      newest_unattributed: jobWide.reduce((m, t) => Math.max(m, Number(t.starttime)), 0),
    });
    for (const t of tasks) {
      if (!/^\d+$/.test(String(t.id ?? ''))) continue;
      const id = Number(t.id);
      if (!tasksByVm.has(id)) tasksByVm.set(id, []);
      tasksByVm.get(id).push(t);
    }
  }

  const st = volumeMode ? collectStorages(storageReads) : null;
  const unreadStorages = volumeMode ? [...st.storages.values()].filter((s) => !s.ok).map((s) => s.storage) : [];

  const rows = guests.map((g) => {
    const vmid = Number(g.vmid);
    const node = g.node ? String(g.node) : null;
    const tasks = (tasksByVm.get(vmid) || []).slice().sort((a, b) => Number(b.starttime) - Number(a.starttime));
    const finished = tasks.filter((t) => taskState(t) !== 'running');
    const lastAttempt = finished[0] || null;
    const flags = [];
    let okAt = null;
    let verified;
    let failedAfter = false;
    let reason = null;
    let allVerifyFailed = false;

    if (volumeMode) {
      const vols = (st.byVm.get(vmid) || []).slice().sort((a, b) => Number(b.ctime) - Number(a.ctime));
      const good = vols.find((v) => verifyState(v) !== 'failed') || null;
      if (good) {
        okAt = Number(good.ctime);
        verified = verifyState(good) === 'ok' ? true : verifyState(good) ? false : null;
        if (vols.some((v) => Number(v.ctime) > okAt && verifyState(v) === 'failed')) flags.push('verify_failed');
      } else if (vols.length) allVerifyFailed = true;
      failedAfter = !!(lastAttempt && taskState(lastAttempt) === 'failed' && (okAt === null || Number(lastAttempt.starttime) > okAt));
    } else {
      const okTasks = tasks.filter((t) => taskState(t) === 'ok');
      const lastOk = okTasks[0] || null;
      okAt = lastOk ? Number(lastOk.endtime || lastOk.starttime) : null;
      failedAfter = !!(lastAttempt && taskState(lastAttempt) === 'failed' && (!lastOk || Number(lastAttempt.starttime) > Number(lastOk.starttime)));
    }
    const ageDays = okAt !== null ? r1(Math.max(0, now - okAt) / 86400) : null;

    if (failedAfter || allVerifyFailed) flags.unshift('failed');
    if (okAt === null && !allVerifyFailed) flags.push('never');
    else if (ageDays !== null && ageDays > days) flags.push('stale');
    let state = flags.includes('failed') ? 'failed' : flags.includes('never') ? 'never' : flags.includes('stale') ? 'stale' : 'ok';
    if (allVerifyFailed) reason = 'every backup volume found failed verification';

    if (state !== 'ok') {
      let why = null;
      if (volumeMode) {
        if (unreadStorages.length) why = `could not read storage ${unreadStorages.join(', ')}`;
      } else {
        const ni = node ? nodeInfo.get(node) : null;
        if (!ni || !ni.ok) why = `could not read node ${node || '?'}`;
        else if (ni.unattributed && ni.newest_unattributed > (okAt || 0)) why = `${ni.unattributed} job-wide backup run(s) on node ${node} do not name their VMs`;
        else if (state === 'never' && ni.truncated) why = `node ${node} history truncated at ${ni.limit} tasks, an older backup may exist`;
      }
      if (why) {
        state = 'unknown';
        reason = reason ? `${reason}; ${why}` : why;
        const i = flags.indexOf('never'); if (i >= 0) flags.splice(i, 1);
      }
    }
    return {
      vmid, name: g.name ? String(g.name).slice(0, 64) : null, node, type: g.type, state, flags,
      last_ok: okAt !== null ? iso(okAt) : null, age_days: ageDays,
      ...(volumeMode ? { verified: verified === undefined ? null : verified } : {}),
      last_attempt: failedAfter ? { status: String(lastAttempt.status || '').slice(0, 80), at: iso(Number(lastAttempt.starttime)) } : null,
      running: tasks.some((t) => taskState(t) === 'running'),
      ...(reason ? { reason } : {}),
    };
  });

  rows.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]
    || (b.age_days === null ? Infinity : b.age_days) - (a.age_days === null ? Infinity : a.age_days)
    || a.vmid - b.vmid);

  const count = (s) => rows.filter((r) => r.state === s).length;
  const c = { failed: count('failed'), never: count('never'), stale: count('stale'), unknown: count('unknown'), ok: count('ok') };
  const bad = c.failed + c.never + c.stale;

  const storageRows = volumeMode ? [...st.storages.values()].map((s) => {
    const used = Number(s.used) || 0;
    const total = Number(s.total) || 0;
    const pct = total > 0 ? Math.round((used / total) * 1000) / 10 : null;
    const ps = st.perStorage.get(s.storage) || { volumes: 0, vms: 0 };
    return {
      storage: s.storage, type: s.type || null, shared: !!s.shared, read_from: s.read_from || null, ok: !!s.ok,
      ...(s.ok ? {} : { error: String(s.error || 'no answer').slice(0, 200) }),
      volumes: ps.volumes, vms: ps.vms, used_bytes: total ? used : null, total_bytes: total || null,
      used_pct: pct, near_full: pct !== null && pct >= NEAR_FULL_PCT,
    };
  }) : null;

  const gaps = [];
  if (volumeMode) {
    if (!storageRows.length) gaps.push('no storage holds backups (no storage lists backup in its content)');
    for (const s of storageRows) if (!s.ok) gaps.push(`could not read storage ${s.storage}: ${s.error}`);
    for (const ni of nodeInfo.values()) if (!ni.ok) gaps.push(`could not read node ${ni.node} task history (${ni.error}); last-run failures not checked there`);
    if (unattributedFailed) gaps.push(`${unattributedFailed} job-wide backup run(s) failed; the task log names which VMs`);
  } else {
    for (const ni of nodeInfo.values()) {
      if (!ni.ok) gaps.push(`could not read node ${ni.node}: ${ni.error}`);
      else {
        if (ni.truncated) gaps.push(`node ${ni.node} history truncated (newest ${ni.limit} tasks only)`);
        if (ni.unattributed) gaps.push(`node ${ni.node}: ${ni.unattributed} job-wide backup run(s) do not name their VMs`);
      }
    }
  }
  const unreadVmNodes = volumeMode ? [] : [...new Set(rows.filter((r) => r.node && !nodeInfo.has(r.node)).map((r) => r.node))];
  for (const n of unreadVmNodes) gaps.push(`could not read node ${n}: not asked`);

  let verdict;
  const unit = `${days} day${days === 1 ? '' : 's'}`;
  if (!rows.length) verdict = 'No VMs found to check.';
  else if (bad === 0 && c.unknown === 0) verdict = `All ${rows.length} VMs have a good backup in the last ${unit}.`;
  else {
    const parts = [];
    if (c.failed) parts.push(`${c.failed} last run failed`);
    if (c.never) parts.push(`${c.never} never backed up`);
    if (c.stale) parts.push(`${c.stale} stale`);
    verdict = `${bad} of ${rows.length} VMs have no good backup in ${unit}${parts.length ? ` (${parts.join(', ')})` : ''}`;
    if (c.unknown) {
      const why = [];
      if (volumeMode) { if (unreadStorages.length) why.push(`could not read storage ${unreadStorages.join(', ')}`); }
      else {
        for (const ni of nodeInfo.values()) {
          if (!ni.ok) why.push(`could not read node ${ni.node}`);
          else {
            if (ni.truncated) why.push(`node ${ni.node} history truncated`);
            if (ni.unattributed) why.push(`job-wide runs on node ${ni.node} do not name their VMs`);
          }
        }
        for (const n of unreadVmNodes) why.push(`could not read node ${n}`);
      }
      verdict += `; ${c.unknown} could not be checked: ${why.join('; ')}`;
    }
    verdict += '.';
  }
  const full = (storageRows || []).filter((s) => s.near_full);
  if (full.length) verdict += ` ${full.map((s) => `Backup storage ${s.storage} is ${s.used_pct}% full`).join('. ')}.`;

  return {
    success: true, view: 'backups', per_vm: true, source: volumeMode ? 'storage' : 'tasks', stale_days: days, verdict,
    total: rows.length, healthy: c.ok, failed: c.failed, never: c.never, stale: c.stale, unknown: c.unknown,
    unattributed_runs: unattributedRuns,
    ...(storageRows ? { storages: storageRows } : {}),
    nodes: [...nodeInfo.values()].map(({ newest_unattributed, ...n }) => n), // eslint-disable-line no-unused-vars
    gaps, vms: rows,
  };
}

module.exports = { parseBackupTasks, aggregateBackups, DEFAULT_STALE_DAYS, NEAR_FULL_PCT };
