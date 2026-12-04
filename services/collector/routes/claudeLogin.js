'use strict';
/**
 * QUOXON terminal login: the collector endpoints behind `quox provider login|status|logout claude` and /claude in
 * quoxon (owner 2026-11-13: the Settings "Open Terminal" button is the only other way, and it greys out exactly
 * when the dashboard cannot reach the collector).
 *
 *   GET    /api/v1/providers/claude/status           signed in? which account, plan, token expiry, limited until
 *   POST   /api/v1/providers/claude/login            start `claude auth login` -> { login_id, url }, or 202
 *                                                    { pending, login_id } when no URL came inside the wait
 *   GET    /api/v1/providers/claude/login/:id        how a start is going: starting | url | waiting_code | failed
 *   POST   /api/v1/providers/claude/login/:id/code   type the pasted code in -> { ok, logged_in, email }
 *   DELETE /api/v1/providers/claude/login/:id        stop a sign-in in progress
 *   POST   /api/v1/providers/claude/logout           { confirm: true } -> `claude auth logout`
 *
 * The Claude sign-in lives in the collector container, shared by every org on the instance, so the gate is a HUMAN
 * instance admin confirmed by auth: the same rule as `quox provider install` (routes/providerCli.js). An agent token
 * is never a human admin, so it gets 403 and nothing runs. Start, finish, failure and logout are audited (AEE,
 * witnessed downstream); the pasted code is never put in an envelope, a log line or a response.
 */

function createClaudeLoginHandlers({
  broker,
  readStatus,
  logout: runLogout,
  credentialStatus = () => ({}),
  providerHealth = () => [],
  checkInstanceAdmin,
  audit = () => {},
  onSignedIn = () => {},
  // COLLECTOR-RES-P7: no status read holds a request past this cap (the exec under it is capped at 5 s too).
  statusTimeoutMs = 5000,
  // COLLECTOR-RES-P7: how long POST login waits for the URL before answering 202 pending (the broker keeps waiting).
  startWaitMs = 8000,
  now = Date.now,
}) {
  const safeAudit = (env) => { try { audit({ type: 'intent', to: 'audit.system', ...env }); } catch { /* audit failure never blocks */ } };
  const by = (req) => req.user?.id || 'unknown';

  async function gate(req, res) {
    let v;
    try { v = await checkInstanceAdmin(req); } catch { v = 'unavailable'; }
    if (v === 'yes') return true;
    if (v === 'unavailable') res.status(503).json({ error: 'admin_check_unavailable', message: 'Could not confirm you are an instance admin right now. Try again in a moment.' });
    else res.status(403).json({ error: 'instance_admin_required', message: 'Only a person who is an instance admin can sign this server in or out of Claude. Agents cannot.' });
    return false;
  }

  // The last good status read and when it was taken: answered (flagged stale) when a later read fails or times out,
  // so a slow box never reads as "not signed in".
  let lastGood = null;

  async function readBounded({ force = false } = {}) {
    let timer = null;
    const cap = new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: 'status_timeout' }), statusTimeoutMs); });
    let st;
    try {
      st = await Promise.race([Promise.resolve().then(() => (force ? readStatus({ force: true }) : readStatus())), cap]);
    } catch (e) {
      st = { ok: false, error: (e && e.message) || 'status unreadable' };
    } finally {
      clearTimeout(timer);
    }
    if (!st || typeof st !== 'object') st = { ok: false, error: 'status unreadable' };
    if (st.ok !== false) { lastGood = { st, at: now() }; return st; }
    if (lastGood) return { ...lastGood.st, ok: true, stale: true, as_of: new Date(lastGood.at).toISOString(), read_error: st.error || 'status unreadable' };
    return st;
  }

  async function snapshot(req, opts) {
    const st = await readBounded(opts);
    let cred = {};
    try { cred = credentialStatus() || {}; } catch { cred = {}; }
    let lim = null;
    try { lim = (providerHealth(req.user?.org_id || null) || []).find((e) => e && e.provider === 'anthropic') || null; } catch { lim = null; }
    const active = broker.active ? broker.active() : null;
    return {
      ok: st.ok !== false,
      ...(st.ok === false ? { error: st.error || 'status unreadable' } : {}),
      installed: st.installed !== false,
      logged_in: st.logged_in === true,
      email: st.email || null,
      org_name: st.org_name || null,
      subscription: st.subscription || null,
      auth_method: st.auth_method || null,
      expires_in_minutes: cred.valid ? (cred.expiresIn ?? null) : null,
      credential_reason: cred.valid ? null : (cred.reason || null),
      limited: !!lim,
      limited_state: lim ? lim.state || 'limited' : null,
      limited_until: lim ? lim.resets_at || null : null,
      limited_line: lim ? lim.line || null : null,
      login_in_progress: !!active,
      ...(st.stale ? { stale: true, as_of: st.as_of, read_error: st.read_error } : {}),
    };
  }

  async function status(req, res) {
    if (!(await gate(req, res))) return;
    return res.json(await snapshot(req));
  }

  async function loginStart(req, res) {
    if (!(await gate(req, res))) return;
    const started = broker.start();
    // The login id exists as soon as the broker spawns (start sets it synchronously), so a pending answer can name it.
    const act = broker.active ? broker.active() : null;
    const settle = (r) => {
      if (!r.ok) {
        safeAudit({ from: `human.${by(req)}`, intent: 'quox.provider.claude.login_failed', corr: act?.id || `CLAUDE_LOGIN_${Date.now()}`, payload: { stage: 'start', error: r.error, requested_by: by(req), org_id: req.user?.org_id || null } });
      } else {
        safeAudit({ from: `human.${by(req)}`, intent: 'quox.provider.claude.login_started', corr: r.id, payload: { login_id: r.id, requested_by: by(req), org_id: req.user?.org_id || null } });
      }
      return r;
    };
    const audited = Promise.resolve(started).then(settle, (e) => settle({ ok: false, error: 'start_failed', message: (e && e.message) || 'The Claude sign-in did not start.' }));
    let timer = null;
    const wait = new Promise((resolve) => { timer = setTimeout(() => resolve(null), startWaitMs); });
    const r = await Promise.race([audited, wait]);
    clearTimeout(timer);
    if (!r) {
      return res.status(202).json({ ok: true, pending: true, login_id: act?.id || null, message: 'The server is busy: the Claude sign-in is still starting. Ask again for its link.' });
    }
    if (!r.ok) return res.status(502).json({ ok: false, error: r.error, message: r.message });
    return res.json({ ok: true, login_id: r.id, url: r.url, needs_code: r.needs_code !== false, expires_at: r.expires_at || null });
  }

  async function loginPoll(req, res) {
    if (!(await gate(req, res))) return;
    const id = String(req.params?.id || '');
    const st = broker.state ? broker.state(id) : null;
    if (!st) return res.status(404).json({ ok: false, error: 'no_login', message: 'That sign-in is not known here (it may have finished or expired). Start again.' });
    return res.json({
      ok: st.state !== 'failed',
      state: st.state,
      login_id: st.id,
      ...(st.url ? { url: st.url, needs_code: st.needs_code !== false } : {}),
      ...(st.expires_at ? { expires_at: st.expires_at } : {}),
      ...(st.error ? { error: st.error } : {}),
      ...(st.message ? { message: st.message } : {}),
    });
  }

  async function loginCode(req, res) {
    if (!(await gate(req, res))) return;
    const id = String(req.params?.id || '');
    const code = req.body?.code;
    if (typeof code !== 'string' || !code.trim()) return res.status(400).json({ ok: false, error: 'code_required', message: 'Paste the code the browser page shows.' });
    const r = await broker.submitCode(id, code);
    if (!r.ok) {
      safeAudit({ from: `human.${by(req)}`, intent: 'quox.provider.claude.login_failed', corr: id, payload: { stage: 'code', login_id: id, error: r.error, requested_by: by(req), org_id: req.user?.org_id || null } });
      return res.status(r.error === 'no_login' ? 404 : 400).json({ ok: false, error: r.error, message: r.message });
    }
    try { await onSignedIn(); } catch { /* the probes re-read on their own */ }
    const snap = await snapshot(req, { force: true });
    safeAudit({ from: `human.${by(req)}`, intent: 'quox.provider.claude.login_completed', corr: id, payload: { login_id: id, account: snap.email, subscription: snap.subscription, requested_by: by(req), org_id: req.user?.org_id || null } });
    return res.json({ ...snap, ok: true });
  }

  async function loginCancel(req, res) {
    if (!(await gate(req, res))) return;
    const id = String(req.params?.id || '');
    const stopped = broker.cancel(id);
    return res.json({ ok: true, stopped });
  }

  async function logout(req, res) {
    if (!(await gate(req, res))) return;
    if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: 'confirm_required', message: 'Signing out stops chat on the Claude subscription for everyone on this server. Send { "confirm": true } to do it.' });
    const before = await snapshot(req);
    const r = await runLogout();
    safeAudit({ from: `human.${by(req)}`, intent: 'quox.provider.claude.logout', corr: `CLAUDE_LOGOUT_${Date.now()}`, payload: { ok: !!r.ok, account: before.email, requested_by: by(req), org_id: req.user?.org_id || null, error: r.ok ? null : r.error } });
    if (!r.ok) return res.status(502).json({ ok: false, error: 'logout_failed', message: r.error });
    return res.json({ ok: true, signed_out: before.email || null });
  }

  return { status, loginStart, loginPoll, loginCode, loginCancel, logout };
}

module.exports = { createClaudeLoginHandlers };
