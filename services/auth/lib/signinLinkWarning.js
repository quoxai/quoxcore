/**
 * signinLinkWarning.js: the auth service's copy of the ONE warning shown beside every sign-in link
 * (owner requirement, 2026-11-24).
 *
 * The CLI's canonical constant lives in cli/lib/core/signinLinkWarning.js, but the auth container cannot load
 * the CLI module, so this file holds the same sentence. tests/login-link-warning.test.js reads both files'
 * text and fails if the two sentences ever differ. Every auth reply that returns a sign-in link
 * (POST /api/auth/login-link, routes/loginLink.js) adds it as a `warning` field next to the link.
 */
export const SIGNIN_LINK_WARNING = 'DO NOT SHARE THIS LINK. Anyone who has it can sign in as you until it expires.';

export default SIGNIN_LINK_WARNING;
