/**
 * doneEngineScoreboard: pure mapping from the DoneEngine estate board reading (the JSON `quox done board --json`
 * prints, mirrored by GET /collector/api/v1/doneengine/board) to what the Dev Suite tab shows
 * (DEVSUITE-TERMINAL P12).
 *
 * Three rungs per surface, each pass / fail / unknown, never summed into one number:
 *   BUILD   the repo: every attested gate except live_verified, plus build-stage machine gates (tests_pass)
 *   DEPLOY  the box: the running code compared with the repo (deploy.status)
 *   PROVE   the claim: the live_verified gate (claims driven live, not just tested)
 * Unknown is never a pass, the engine's own rule.
 *
 * No can-ship verdict is computed here. The engine's verdict (`quox done check`, gauge.mjs canShip) is not in
 * any reading on disk, and a second implementation of its rules could disagree with the CLI, which breaks
 * parity. The tab names the command instead.
 */

const PROVE_GATE = 'live_verified'

function stateOf(values) {
  if (values.some((v) => v === false)) return 'fail'
  if (values.some((v) => v !== true)) return 'unknown'
  return 'pass'
}

const DEPLOY_STATE = { current: 'pass', stale: 'fail', not_running: 'fail' }

export function surfaceRungs(s) {
  const attested = (s?.gates || []).filter((g) => g.id !== PROVE_GATE)
  const machineBuild = (s?.machine_gates || []).filter((g) => (g.stage || 'build') === 'build' && !g.na)
  const buildGates = [...attested, ...machineBuild]
  const build = {
    state: stateOf(buildGates.map((g) => g.pass)),
    attested: { passed: attested.filter((g) => g.pass === true).length, total: attested.length },
    machine: { passed: machineBuild.filter((g) => g.pass === true).length, total: machineBuild.length },
    failing: buildGates.filter((g) => g.pass === false).map((g) => g.label),
    unknown: buildGates.filter((g) => g.pass !== true && g.pass !== false).map((g) => g.label),
  }

  const dep = s?.deploy || null
  const status = dep?.status || null
  const deploy = {
    state: (status && DEPLOY_STATE[status]) || 'unknown',
    status,
    evidence: dep?.evidence || null,
    services: dep?.services || [],
  }

  const pg = (s?.gates || []).find((g) => g.id === PROVE_GATE)
  const prove = { state: pg ? stateOf([pg.pass]) : 'unknown', label: pg?.label || 'Claims live-verified, not just tested' }

  return { build, deploy, prove }
}

function deployBlocker(deploy) {
  if (deploy.state !== 'fail') return null
  const how = deploy.evidence ? `, ${deploy.evidence} evidence` : ''
  return deploy.status === 'not_running'
    ? `Service is not running (${deploy.status}${how})`
    : `Running code is behind the repo (${deploy.status}${how})`
}

/** One row per surface in the engine's own order (it ranks by score). */
export function scoreboardRows(board) {
  const list = Array.isArray(board?.surfaces) ? board.surfaces : []
  return list.map((s) => {
    const rungs = surfaceRungs(s)
    const blockers = [...rungs.build.failing]
    if (rungs.prove.state === 'fail') blockers.push(rungs.prove.label)
    const db = deployBlocker(rungs.deploy)
    if (db) blockers.push(db)
    return { surface: s.surface, repo: s.repo || null, score: s.score ?? null, rows: s.rows ?? null, counts: s.counts || null, rungs, blockers }
  })
}

export function boardSummary(board) {
  const rows = scoreboardRows(board)
  const tally = (key) => rows.reduce((t, r) => { t[r.rungs[key].state] += 1; return t }, { pass: 0, fail: 0, unknown: 0 })
  const rated = rows.filter((r) => r.score != null)
  return {
    surfaces: rows.length,
    rated: rated.length,
    mean_score: rated.length ? Math.round(rated.reduce((n, r) => n + r.score, 0) / rated.length) : null,
    build: tally('build'),
    deploy: tally('deploy'),
    prove: tally('prove'),
  }
}
