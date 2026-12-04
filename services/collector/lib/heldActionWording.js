'use strict';
/**
 * QUOXON held-not-sent: the plain words for an action that a human must approve first.
 *
 * Demo proof of 519e4579b (approval 01M6P8M604SW7JYP119PC6ZXN6): contacts_send was held for approval and never
 * ran, yet the answer said "I sent it as a marketing email". The gate's held result never said the effect had NOT
 * happened. Two readers use this: the approval gate (the held result's `outcome`, the first thing the model reads)
 * and the grounding contract (which corrects a "sent" / "done" answer while the action is held or denied).
 */

// What the action does, by tool name: a send, a call, or anything else.
function heldActionKind(toolName) {
  const t = String(toolName || '').toLowerCase();
  if (/(?:^|_)(?:dial|call)(?:_|$)/.test(t)) return 'call';
  if (/(?:^|_)(?:send|email|sms|notify|notification|reply|message|post|publish|tweet)(?:_|$)/.test(t)) return 'send';
  return 'other';
}

/** The held (or denied) result's first line, for the model. */
function heldOutcomeText(toolName, approvalId, status = 'pending') {
  const kind = heldActionKind(toolName);
  const id = approvalId ? ` ${approvalId}` : '';
  const not = kind === 'send' ? 'NOT sent' : kind === 'call' ? 'NOT called' : `NOT done; ${toolName || 'this action'} has not run`;
  const past = kind === 'send' ? 'sent' : kind === 'call' ? 'called' : 'done';
  if (status === 'denied' || status === 'expired') {
    return `${not}; approval${id} was ${status}. Nothing happened: tell the user it was ${status} and not ${past}.`;
  }
  const nothing = kind === 'send' ? 'Nothing has gone out' : kind === 'call' ? 'No call was placed' : 'Nothing has changed';
  return `${not}; queued for approval${id}. ${nothing}: tell the user it is waiting for their approval, never that it was ${past}.`;
}

/** The sentence the grounding contract puts in place of a false "sent" / "done" claim. */
function heldCorrectionSentence(toolName, approvalId, status = 'pending') {
  const kind = heldActionKind(toolName);
  const not = kind === 'send' ? 'Not sent' : kind === 'call' ? 'Not called' : 'Not done yet';
  const nothing = kind === 'send' ? 'nothing went out' : kind === 'call' ? 'no call was placed' : 'nothing changed';
  if (status === 'denied' || status === 'expired') return `${not}: the approval (${approvalId || 'unknown'}) was ${status}, so ${nothing}.`;
  const unless = kind === 'send' ? 'nothing goes out' : kind === 'call' ? 'no call is placed' : 'nothing changes';
  return `${not}: it is queued for your approval (approval ${approvalId || 'pending'}), and ${unless} unless you approve it.`;
}

module.exports = { heldActionKind, heldOutcomeText, heldCorrectionSentence };
