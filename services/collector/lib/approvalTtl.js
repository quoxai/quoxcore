'use strict';

/**
 * approvalTtl.js — the ONE approval lifetime both sides read.
 *
 * toolResume.js refuses to execute an approval older than this (QUOXTRUST
 * T-AUTH), and approvalExpirySweeper.js closes the human-facing card at the
 * same age. They used to disagree: the sweeper only closed "do it now" cards,
 * so a note save, a post or a PR card stayed approvable in the inbox after the
 * resume path would already refuse it. A human then clicked Approve, the card
 * said approved, and nothing ran (live 2026-10-10, notesq_update at 84 min).
 */
const APPROVAL_MAX_AGE_MS = 60 * 60 * 1000; // 1h, matches the system HITL approval timeout default

// QORTEX-VNEXT P7 (live 2026-11-20): the overnight brain gardener's cards were swept an hour after filing, unseen.
// A named, short list of tools may live longer; nothing may exceed APPROVAL_MAX_AGE_CAP_MS. The card timeout
// (approvalGate GARDEN_CARD_TIMEOUT_MS), the expiry sweeper and every resume check read this one lookup.
const APPROVAL_MAX_AGE_CAP_MS = 7 * 24 * 60 * 60 * 1000;
const LONG_LIVED_APPROVAL_TOOLS = Object.freeze({
  brain_garden_apply: APPROVAL_MAX_AGE_CAP_MS, // archive or merge your own private notes; hash re-checked on apply
  brain_tags_apply: APPROVAL_MAX_AGE_CAP_MS, // add tags to your own private notes; hash re-checked on apply
});
function approvalMaxAgeFor(toolName) {
  const ms = Object.prototype.hasOwnProperty.call(LONG_LIVED_APPROVAL_TOOLS, toolName) ? LONG_LIVED_APPROVAL_TOOLS[toolName] : APPROVAL_MAX_AGE_MS;
  return Math.min(ms, APPROVAL_MAX_AGE_CAP_MS);
}

module.exports = { APPROVAL_MAX_AGE_MS, APPROVAL_MAX_AGE_CAP_MS, approvalMaxAgeFor };
