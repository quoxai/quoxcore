/**
 * QUOXON 2026-11-08: planned-maintenance (deploy) markers.
 *
 * GET /api/auth/deploy-markers (requireAuth, read only).
 *
 * The build daemon writes <host home>/.quox/deploy-markers/<service>.json
 * (service, started_at, expected_max_s, by, ended_at) before it recreates a
 * service container. Auth stays up while the collector restarts, so it is the
 * service the dashboard alerter asks "is this down a planned deploy?". Only
 * service + window fields of well-formed markers from the last day are returned
 * (never `by`, the deployer name);
 * the window logic itself lives in the alerter (src/services/deployMarkers.js).
 */
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { requireAuth } from '../middleware/auth.js';
import { hostPath } from '../utils/hostPaths.js';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SERVICE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export function deployMarkersDir() {
    return hostPath('.quox', 'deploy-markers');
}

function cleanBy(v) {
    if (typeof v !== 'string') return null;
    return v.replace(/[^A-Za-z0-9 _.:@/-]/g, '').slice(0, 64) || null;
}

function isoOrNull(v) {
    return typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null;
}

export function readDeployMarkers(dir = deployMarkersDir(), now = Date.now()) {
    let names;
    try {
        names = fs.readdirSync(dir);
    } catch {
        return [];
    }
    const out = [];
    for (const name of names) {
        if (!name.endsWith('.json')) continue;
        let m;
        try {
            m = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        } catch {
            continue;
        }
        if (!m || typeof m !== 'object' || typeof m.service !== 'string' || !SERVICE_RE.test(m.service)) continue;
        const started = Date.parse(m.started_at);
        if (!Number.isFinite(started) || now - started > MAX_AGE_MS) continue;
        if (typeof m.expected_max_s !== 'number' || !Number.isFinite(m.expected_max_s) || m.expected_max_s <= 0) continue;
        out.push({
            service: m.service,
            started_at: m.started_at,
            expected_max_s: m.expected_max_s,
            by: cleanBy(m.by),
            ended_at: isoOrNull(m.ended_at),
        });
    }
    return out;
}

const router = Router();

// What any signed-in user may see. Markers are instance-level, and every org's
// alerter needs the window, but `by` names the deployer's session/terminal, so
// it never leaves this service (no cross-org disclosure).
export function publicDeployMarker(m) {
    return { service: m.service, started_at: m.started_at, expected_max_s: m.expected_max_s, ended_at: m.ended_at };
}

router.get('/deploy-markers', requireAuth, (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ markers: readDeployMarkers().map(publicDeployMarker) });
});

export default router;
