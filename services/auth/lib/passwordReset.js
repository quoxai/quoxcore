/**
 * The password-reset email flow, shared by POST /auth/forgot-password (a person
 * asks for their own reset) and POST /orgs/:orgId/members/:userId/password-reset
 * (an org admin sends the SAME email to a member). One flow, so the two cannot drift.
 *
 * The reset token is stored on the password auth_identity and only ever leaves
 * the server inside the email. Callers must never return or log it.
 */
import { generateToken } from '../utils/crypto.js';
import { resolveAppBaseUrl } from './instanceConfigOverrides.js';
import { sendEmail } from '../utils/emailService.js';

export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

export async function sendPasswordResetEmail(email, token) {
    const base = resolveAppBaseUrl();
    const link = `${base}/reset-password?token=${encodeURIComponent(token)}`;
    const plain = [
        `Hi,`,
        ``,
        `We received a request to reset your Quox password. This link expires in 1 hour:`,
        link,
        ``,
        `If you didn't request this, you can ignore this email.`,
    ].join('\n');
    const html = `
        <p>Hi,</p>
        <p>We received a request to reset your Quox password. This link expires in 1 hour.</p>
        <p><a href="${link}" style="background:#38bdf8;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block">Reset password</a></p>
        <p>Or paste this link into your browser:<br/><code>${link}</code></p>
        <p style="color:#888;font-size:12px">If you didn't request this, you can ignore this email.</p>
    `;
    try {
        const result = await sendEmail({
            to:      email,
            subject: 'Reset your Quox password',
            text:    plain,
            html,
        });
        if (!result.delivered) {
            console.log(`[EMAIL] password reset email not delivered (${result.reason}) — to=${email} at ${new Date().toISOString()}`);
        }
        return true;
    } catch (err) {
        console.error('[EMAIL] password reset email send failed:', err.message);
        return true;
    }
}

/**
 * Store a fresh reset token on the user's password identity and email the link.
 * Returns { identityUpdated } (false when the user has no password identity, e.g.
 * an SSO-only account). The token is never returned.
 */
export async function issuePasswordReset(db, { userId, email }) {
    const resetToken = generateToken(32);
    const resetExpires = new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString();
    const r = db.prepare(`
        UPDATE auth_identities
        SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.reset_token', ?, '$.reset_expires', ?)
        WHERE user_id = ? AND provider = 'password'
    `).run(resetToken, resetExpires, userId);
    await sendPasswordResetEmail(email, resetToken);
    return { identityUpdated: r.changes > 0 };
}
