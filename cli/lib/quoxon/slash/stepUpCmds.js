/**
 * QUOXON-STEPUP: /authenticate, /authorise and /override. Logic only; app.js wires the three entries.
 *
 *   /authenticate            PIN once: "human present" for 10 minutes (gold bar), so approvals and overrides
 *                            in that window do not ask again
 *   /authorise <n>           approve item n from /approvals with a PIN (prompts when no live step-up)
 *   /override <id|last> <reason>   a person with a fresh PIN overrides ONE blocked action; recorded and
 *                            witnessed server-side. Honest about block types no gate honours yet.
 */
import { mmss, NEEDS_PERSON } from './stepUp.js';
import { STEP_UP_HEADER } from '../../core/stepUpPrompt.js';
import { renderAnnounce } from '../../core/announce.js';

export const BLOCK_TYPES = ['safety', 'budget', 'aocl', 'ward'];
export const MIN_REASON = 8;
export const overrideUsage = '/override <block id|last> <reason>  (a person must confirm with a PIN; the reason is recorded)';

/** "safety:org:agent:RED" -> "safety". Anything that does not start with a known block type -> null. */
export const blockTypeOf = (id) => { const t = String(id || '').split(':')[0].toLowerCase(); return BLOCK_TYPES.includes(t) ? t : null; };

/** -> { ok:true, blockId, reason } | { ok:false, error } */
export function parseOverride(args, last = null) {
  const words = String(args || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { ok: false, error: `Usage: ${overrideUsage}` };
  let blockId = words[0];
  if (blockId.toLowerCase() === 'last') {
    if (!last?.blockId) return { ok: false, error: 'No policy block has stopped anything in this window yet. Pass the block id: /override <block id> <reason>' };
    blockId = last.blockId;
  }
  const reason = words.slice(1).join(' ').trim();
  if (reason.length < MIN_REASON) return { ok: false, error: `Give a reason (at least ${MIN_REASON} characters): it is recorded with your name. Usage: ${overrideUsage}` };
  if (!blockTypeOf(blockId)) return { ok: false, error: `"${blockId}" is not a block id (expected ${BLOCK_TYPES.map((t) => `${t}:...`).join(', ')}). Use "last" for the most recent block.` };
  return { ok: true, blockId, blockType: blockTypeOf(blockId), reason };
}

/** What a failed step-up means to the person, in one line. */
export function declinedText(reason) {
  switch (reason) {
    case 'agent_login': return NEEDS_PERSON;
    case 'cancelled': return 'PIN cancelled, nothing was sent';
    case 'locked': return 'PIN entry is locked: use your phone or a human session';
    case 'nopin': return 'no PIN set: set one in the dashboard (Settings > Account > Approval PIN)';
    case 'busy': return 'a PIN prompt is already open';
    default: return 'a person has not confirmed this';
  }
}

export const verifyEmailUsage = '/verify-email <email> --reason "<why>" [--user-id <id>]  (instance admin; a person confirms with a PIN; audited)';
const PIN_SHAPED = /(^|\D)\d{6}(\D|$)/;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;

/** Split on spaces, honouring "double" and 'single' quotes. */
function words(s) {
  const out = []; let cur = ''; let q = null; let has = false;
  for (const ch of String(s || '')) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += ch; has = true;
  }
  if (has || cur) out.push(cur);
  return out;
}

/** -> { ok:true, email, reason, userId } | { ok:false, error }. Never accepts a PIN-shaped argument. */
export function parseVerifyEmail(args) {
  const raw = String(args || '');
  if (PIN_SHAPED.test(raw)) return { ok: false, error: 'That looks like a PIN. Never type your PIN after a command: it is asked for in a private card.' };
  const w = words(raw);
  let email = null; let reason = null; let userId = null;
  for (let i = 0; i < w.length; i += 1) {
    const t = w[i];
    if (t === '--reason' || t.startsWith('--reason=')) {
      const parts = t.startsWith('--reason=') ? [t.slice(9)] : [];
      while (i + 1 < w.length && !w[i + 1].startsWith('--')) { i += 1; parts.push(w[i]); }
      reason = parts.join(' ').trim();
    } else if (t === '--user-id' || t.startsWith('--user-id=')) {
      userId = t.startsWith('--user-id=') ? t.slice(10) : (w[i + 1] && !w[i + 1].startsWith('--') ? w[++i] : '');
    } else if (!email && !t.startsWith('--')) email = t;
    else return { ok: false, error: `Unexpected "${t}". Usage: ${verifyEmailUsage}` };
  }
  if (!email) return { ok: false, error: `Give the email address. Usage: ${verifyEmailUsage}` };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: `"${email}" is not an email address. Usage: ${verifyEmailUsage}` };
  if (!reason) return { ok: false, error: `--reason is required: it is recorded in the audit log. Usage: ${verifyEmailUsage}` };
  return { ok: true, email, reason, userId: userId || null };
}

export function createStepUpCmds({ api, stepUp, say, lastBlock = () => null, orgOf = () => null, confirm = null }) {
  return {
    /** The composer line after the /verify-email preview: true when consumed as the y/n answer. */
    answer: (text) => Boolean(confirm?.answer(text)),
    pending: () => Boolean(confirm?.pending()),
    touch: () => confirm?.touch(),
    /**
     * /verify-email: the TUI front of `quox admin users verify-email`. Same endpoint, same scope ('override'); the
     * server (instance admin, human caller, one-shot step-up token, reason) is the only gate. Preview + y/N first,
     * then the hidden PIN card, always fresh: a live /authenticate token is never reused or spent here.
     */
    async verifyEmail(args) {
      const p = parseVerifyEmail(args);
      if (!p.ok) return say(p.error, 'warn');
      if (!confirm) return say('/verify-email is not available in this mode.', 'warn');
      const verb = `admin verify-email ${p.email}`;
      const glyph = (opts) => renderAnnounce('quox', verb, opts).replace(ANSI, '');
      say(`This will mark ${p.email} as email-verified WITHOUT a mailbox check${p.userId ? ` (only if it belongs to user ${p.userId})` : ''}. Reason (recorded in the audit log under your name): ${p.reason}`, 'warn');
      say('A person must confirm with the step-up PIN next, asked in a private card. Instance admins only.');
      return confirm.ask([], async () => {
        const r = await stepUp.request({ scope: 'override', fresh: true, orgId: orgOf(), title: 'VERIFYING AN EMAIL NEEDS A PERSON', subject: { line1: `verify ${p.email}` } });
        if (!r.ok) return say(`Not verified: ${declinedText(r.reason)}.`, 'warn');
        try {
          const data = await api.verifyEmail({ email: p.email, reason: p.reason, userId: p.userId, stepUp: { [STEP_UP_HEADER]: r.token } });
          say(glyph({ result: `verified · user ${data.user_id}` }), 'ok');
          say(`Email ${data.email} is now verified. Reason recorded in the audit log.`, 'ok');
        } catch (e) {
          say(glyph({ result: String(e?.body?.message || e?.body?.error || e?.message || e).replace(/\s+/g, ' ').trim(), status: 'fail' }), 'error');
        }
        return undefined;
      }, { prompt: 'Go ahead and ask for your PIN?' });
    },
    async authenticate() {
      const r = await stepUp.request({ window: true, orgId: orgOf(), subject: { line1: 'confirm a person is at this keyboard' } });
      if (!r.ok) return say(`Not authenticated: ${declinedText(r.reason)}.`, 'warn');
      return say(`✔ AUTHORISED · human present for ${mmss(stepUp.presentMs())}. Approvals and /override will not ask again in that window.`, 'ok');
    },
    /** One override. Returns the server answer or null. */
    async override(args) {
      const p = parseOverride(args, lastBlock());
      if (!p.ok) return say(p.error, 'warn');
      const lb = lastBlock();
      const body = { blockId: p.blockId, blockType: p.blockType, reason: p.reason, agentId: lb?.blockId === p.blockId ? lb.agentId : null, action: lb?.blockId === p.blockId ? lb.text : null };
      const subject = { line1: `override ${p.blockId}`, raisedBy: lb?.agentId ? `${lb.agentId} (blocked)` : null, risk: p.blockType === 'safety' ? 'high' : null };
      const go = () => api.override({ ...body, stepUp: stepUp.headers('override') });
      const ask = async () => {
        const r = await stepUp.request({ scope: 'override', orgId: orgOf(), subject, title: 'OVERRIDE REQUIRES A PERSON' });
        return r.ok ? null : declinedText(r.reason);
      };
      let res;
      try {
        if (!stepUp.token('override')) { const no = await ask(); if (no) return say(`Override not made: ${no}.`, 'warn'); }
        try { res = await go(); }
        catch (e) {
          if (e?.status === 403 && e?.body?.error === 'step_up_required') { stepUp.drop('override'); const no = await ask(); if (no) return say(`Override not made: ${no}.`, 'warn'); res = await go(); }
          else throw e;
        }
      } catch (e) { return say(`Override failed: ${e?.body?.message || e?.message || e}`, 'error'); }
      say(`✔ Override ${res.override_id} recorded for ${p.blockId} by you, reason witnessed (AEE/WARD). ${res.note || ''}`.trim(), res.enforced ? 'ok' : 'warn');
      return res;
    }
  };
}
