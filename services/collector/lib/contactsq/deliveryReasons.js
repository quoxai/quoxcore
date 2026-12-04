'use strict';

/**
 * Plain-English reasons for a contacts_send that did not go out. Codes are stable; text is for the owner
 * and the chat model. Never carries a number or address: provider text is only mapped, never echoed raw.
 */

const POLICY_TEXT = {
  quiet_hours: 'quiet hours are in force for this contact',
  dnc: 'the number is on the do-not-call list',
  do_not_call: 'the contact is flagged do-not-call',
  do_not_sms: 'the contact is flagged do-not-SMS',
  do_not_email: 'the contact is flagged do-not-email',
  do_not_market: 'the contact is flagged do-not-market and this is a marketing message',
  org_do_not_market: 'their organisation is flagged do-not-market and this is a marketing message',
  human_only: 'the contact is marked human-only, so an agent may not message them',
  consent_withdrawn: 'the contact withdrew consent for this channel and purpose',
  objected: 'the contact objected to this kind of contact',
  no_marketing_consent: 'no marketing consent is recorded (marketing needs a granted consent; service and personal messages do not)',
  no_lawful_basis_recorded: 'no lawful basis is recorded for research contact',
  no_identifier: 'the contact has no phone number or email address on file for this channel',
  identifier_bounced: 'the address or number is marked bounced or dead',
  erased: 'the contact has been erased',
  deceased: 'the contact is marked deceased',
  minor: 'the contact is flagged as a minor',
  complainant: 'the contact is flagged as a complainant',
  tps_not_screened: 'the number has not been screened against the TPS',
};

function policyReasonText(codes, { name, channel } = {}) {
  const who = name ? ` for ${name}` : '';
  const list = (Array.isArray(codes) ? codes : []).map((c) => POLICY_TEXT[c] || c);
  const chan = channel ? ` ${String(channel).toUpperCase()}` : '';
  return `blocked${chan}${who}: ${list.length ? list.join('; ') : 'refused by contact policy'}`;
}

/** Map a provider result / thrown error to { code, reason }. */
function classifyDelivery(channel, result, thrown) {
  const msg = String((result && result.error) || (thrown && thrown.message) || '');
  const label = channel === 'sms' ? 'SMS' : channel === 'email' ? 'Email' : String(channel);
  if (/No driver registered/i.test(msg)) {
    return { code: 'provider_unavailable', reason: `${label} cannot be sent: no ${label} provider is registered on this server` };
  }
  if (/Twilio .*(required)|SID and auth token|"from" phone number/i.test(msg) || /SMTP host not configured/i.test(msg)) {
    const what = channel === 'sms'
      ? 'SMS provider (Twilio) is not configured: add the account SID, auth token and from-number under the org notification channels'
      : 'email provider (SMTP) is not configured: set the SMTP host under the org notification channels';
    return { code: channel === 'sms' ? 'sms_provider_not_configured' : 'email_provider_not_configured', reason: what };
  }
  if (/Invalid recipient|Recipient .* required|Email recipient not provided/i.test(msg)) {
    return { code: 'invalid_recipient', reason: `the stored ${channel === 'sms' ? 'phone number is not valid E.164' : 'address is not valid'}; correct it on the contact` };
  }
  if (/execution_ledger_unavailable/.test(msg)) {
    return { code: 'execution_ledger_unavailable', reason: 'the durable-intent ledger is unavailable, so the send was refused before dispatch (fail-closed)' };
  }
  if (!msg) return { code: 'provider_error', reason: `${label} provider reported a failure with no detail` };
  // Provider text is mapped, not echoed (it can contain the recipient). Keep only a digit-free, length-capped hint.
  const hint = msg.replace(/[+\d][\d\s().-]{5,}/g, '[redacted]').replace(/\S+@\S+/g, '[redacted]').slice(0, 160);
  return { code: 'provider_error', reason: `${label} provider rejected the message: ${hint}` };
}

module.exports = { POLICY_TEXT, policyReasonText, classifyDelivery };
