/**
 * devbox: DEVSUITE-TERMINAL P12 items 6 and 7, read-only mirrors of dev-box terminal tools (owner rule: the dashboard
 * MIRRORS terminal tools, never replaces them).
 *
 *   GET /api/v1/devbox/repobrain-feed?since=&limit=   the RepoBrain query feed (repobrain-feed session-mail inbox)
 *   GET /api/v1/devbox/usage                          Metron 5h block + subagent block, Precompacticus context pressure
 *   GET /api/v1/devbox/session-mail?latest=           per inbox unread counts and the latest message headers
 *
 * This is the instance operator's own dev box, so every route is OWNER-ONLY in the operator org: the same
 * instanceOperatorRouteGate other instance routes use, then a human-login owner role check. A service call, an MCP
 * token, an admin, a builder, and any other org are refused before a file is opened. Each route reads only the fixed
 * files lib/devboxFeeds.js names under QUOX_CLAUDE_ROOT and returns allowlisted fields. /session-mail is also
 * person only (no agent or agent-operated session) and its text is secret-redacted (VULCAN 2026-11-16).
 */

'use strict';

const express = require('express');
const { instanceOperatorRouteGate } = require('../lib/operatorOnlyTools.js');
const feeds = require('../lib/devboxFeeds.js');
const { isNonHumanPrincipal } = require('../utils/actorType');

const WHAT = 'Dev box data (session mail, usage, the RepoBrain feed)';

/** After the operator gate: only a human login holding the owner role. Never a service key, never an MCP token. */
function devboxOwnerGate(req, res, next) {
  const owner = !req.service && req.user && !req.mcpToken && req.user.dashboardRole === 'owner';
  if (owner) return next();
  return res.status(403).json({ success: false, error_code: 'owner_only', error: `${WHAT} is visible only to the owner of the instance operator org, so nothing was read.` });
}

/**
 * VULCAN 2026-11-16: session-mail lines are text written by other sessions, so handing them to a chat model is a
 * prompt-injection channel. /session-mail is for a person only: agent_ops, attach-bound, agent and every other
 * non-human principal is refused even with the owner role. repobrain-feed and usage are not gated this way.
 */
function devboxPersonOnlyGate(req, res, next) {
  if (!isNonHumanPrincipal(req)) return next();
  return res.status(403).json({ success: false, error_code: 'person_only', error: 'Session mail is shown to a person only, never to an agent or an agent-operated session, so nothing was read.' });
}

function intParam(v, fallback) {
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
}

function createDevboxRouter({ root, operatorDeps, now } = {}) {
  const router = express.Router();
  const rootDir = () => root || feeds.claudeRoot();
  router.use(instanceOperatorRouteGate(WHAT, operatorDeps || {}), devboxOwnerGate);

  router.get('/repobrain-feed', (req, res) => {
    const since = req.query.since;
    if (since !== undefined && (typeof since !== 'string' || Number.isNaN(new Date(since).getTime()))) {
      return res.status(400).json({ success: false, error_code: 'invalid_since', error: 'since must be an ISO time.' });
    }
    const limit = intParam(req.query.limit, 50);
    if (Number.isNaN(limit) || limit < 1 || limit > feeds.FEED_MAX_LIMIT) {
      return res.status(400).json({ success: false, error_code: 'invalid_limit', error: `limit must be a whole number from 1 to ${feeds.FEED_MAX_LIMIT}.` });
    }
    try {
      return res.json({ success: true, ...feeds.readRepobrainFeed({ root: rootDir(), since: since || null, limit }) });
    } catch (e) {
      return res.status(500).json({ success: false, error_code: 'read_failed', error: 'The RepoBrain feed could not be read.' });
    }
  });

  router.get('/usage', (req, res) => {
    try {
      return res.json({ success: true, ...feeds.readUsage({ root: rootDir(), now: now ? now() : Date.now() }) });
    } catch (e) {
      return res.status(500).json({ success: false, error_code: 'read_failed', error: 'Metron or Precompacticus state could not be read.' });
    }
  });

  router.get('/session-mail', devboxPersonOnlyGate, (req, res) => {
    const latest = intParam(req.query.latest, 5);
    if (Number.isNaN(latest) || latest < 1 || latest > 20) {
      return res.status(400).json({ success: false, error_code: 'invalid_latest', error: 'latest must be a whole number from 1 to 20.' });
    }
    try {
      return res.json({ success: true, ...feeds.readSessionMail({ root: rootDir(), latest }) });
    } catch (e) {
      return res.status(500).json({ success: false, error_code: 'read_failed', error: 'Session mail could not be read.' });
    }
  });

  return router;
}

module.exports = { createDevboxRouter, devboxOwnerGate, devboxPersonOnlyGate };
