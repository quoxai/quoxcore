'use strict';
// Propose a contactability opt-in: files a human approval card and records NO consent (an agent can never grant it).
// Returns the card id as approval_id so chat can point the person at the exact card (QUOXON-TOOLS 2026-11-05).
async function proposeOptin({ orgId, body, fileInboxCard }) {
  body = body || {};
  const recipient = String(body.recipient || '').trim();
  const channel = String(body.channel || '').trim();
  if (!recipient || !channel) return { status: 400, json: { error: 'recipient_and_channel_required' } };
  let filed = false;
  let approvalId = null;
  try {
    const card = await fileInboxCard({
      orgId,
      kind: 'approval',
      title: `Contactability opt-in — ${recipient} via ${channel}`.slice(0, 120),
      bodyMd: `An agent proposes recording contact consent for **${recipient}** on **${channel}**.\n\nPurpose: ${String(body.purpose || 'unspecified').slice(0, 300)}\nProposed quiet hours: ${body.quiet_start || '—'}–${body.quiet_end || '—'}, caps: min ${body.min_interval_minutes || 0}m / max ${body.max_per_day || 0}/day.\n\nApproving alone records nothing. Consent is recorded only when the approver also gives the lawful basis (the quox terminal asks for it on approve); declining leaves contact denied-by-default. Approve ONLY with a lawful basis and the recipient's actual opt-in.`,
      payload: { kind_detail: 'contactability_optin', recipient, channel, proposed: body, what: { action: 'record contact consent', target: `${recipient} via ${channel}`, summary: `consider recording that ${recipient} opted in to contact on ${channel} (needs your lawful basis)` } },
    });
    filed = !!(card && card.ok);
    approvalId = filed ? (card.itemId || null) : null;
  } catch (e) { console.warn('[Contactability] propose card failed (non-fatal):', e.message); }
  return { status: 200, json: { proposed: true, approval_filed: filed, approval_id: approvalId, note: 'No consent recorded. A human must grant opt-in; contact stays denied by default until then.' } };
}

module.exports = { proposeOptin };
