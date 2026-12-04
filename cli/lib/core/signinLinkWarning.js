/**
 * signinLinkWarning.js: the ONE warning shown beside every sign-in link (owner requirement, 2026-11-24).
 *
 * A sign-in link (the one-time dashboard link from POST /api/auth/login-link, the install finale's link,
 * anything a holder can use to sign in) is a credential. Every surface that prints one shows this text right
 * beside it, and every --json output that carries one adds it as a `warning` field next to the link. Surfaces
 * import this constant; nobody retypes the sentence, so it cannot drift.
 *
 * Surfaces today: `quox dashboard` and Quoxon /dashboard (lib/quoxon/slash/dashboard.js dashboardLines),
 * `quox dashboard --json` (lib/commands/dashboard.js), `quox server install` (lib/commands/server.js human
 * line, lib/server/installFlow.js JSON result), and the Quoxon getting-started finale (lib/quoxon/onboarding/view.js).
 * Chat and slot replies never hand out a sign-in link: the collector never runs `quox dashboard`
 * (services/collector/lib/quoxCli/policy.js NEVER_GROUP_REASONS.dashboard).
 */
export const SIGNIN_LINK_WARNING = 'DO NOT SHARE THIS LINK. Anyone who has it can sign in as you until it expires.';

export default SIGNIN_LINK_WARNING;
