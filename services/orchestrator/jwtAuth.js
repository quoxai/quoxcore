'use strict'
/**
 * Bearer JWT login check for the orchestrator (moved out of server.js so it can
 * be tested without booting Docker and app.listen).
 */
const jwt = require('jsonwebtoken')

function createRequireAuth({ secret, auditLog }) {
  return function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      auditLog('auth_failed', { reason: 'missing_token', ip: req.ip, path: req.path })
      return res.status(401).json({ error: 'Authentication required' })
    }

    const token = authHeader.substring(7)

    try {
      const decoded = jwt.verify(token, secret, {
        algorithms: ['HS256'],
        maxAge: '1h'
      })

      // VULCAN FND_01M7EBKGGYABCE0T6SWBGS5XJN: an audience-bearing token (the
      // collector's per-turn tools token, aud 'quox:tools-execute') is never a
      // login here, and only an access token (or a legacy token with no type)
      // is: step_up and refresh JWTs are refused, same rule as quoxbrain.
      if (decoded.aud !== undefined) {
        auditLog('auth_failed', { reason: 'audience_token', ip: req.ip, path: req.path })
        return res.status(401).json({ error: 'Invalid or expired token' })
      }
      if (decoded.type !== undefined && decoded.type !== 'access') {
        auditLog('auth_failed', { reason: 'wrong_token_type', ip: req.ip, path: req.path })
        return res.status(401).json({ error: 'Invalid or expired token' })
      }

      req.user = decoded
      next()
    } catch (err) {
      auditLog('auth_failed', { reason: err.message, ip: req.ip, path: req.path })
      return res.status(401).json({ error: 'Invalid or expired token' })
    }
  }
}

module.exports = { createRequireAuth }
