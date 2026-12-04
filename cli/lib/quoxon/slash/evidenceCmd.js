/**
 * /evidence: export this conversation's signed evidence bundle (the same call as `quox evidence bundle`) to
 * ~/quox-evidence/<conversation>-<timestamp>.zip and say what is in it. /ward lists the WARD receipts the export found
 * (newest ten, then N more). /envelope, /envelopes and /aee are pointers to /proof (the envelope ids); /volt is the
 * VOLT run, which travels inside the bundle. Pure formatting plus one api call; the lines are { text, tone }.
 */
import { wrapHang } from '../objects/model.js';
export const EVIDENCE_ALIASES = ['envelope', 'envelopes', 'aee', 'volt', 'ward'];
const SHOWN = 10;

export async function runEvidenceCommand({ cmd, api, conversationId, cols = Infinity }) {
  const W = Number.isFinite(cols) ? Math.max(20, cols - 4) : 1e9;
  const wrapT = (l) => wrapHang(l.text, W, 4).map(text => ({ ...l, text }));
  if (!api || typeof api.evidenceExport !== 'function') return [{ text: 'Evidence export is not available in this mode. In a terminal: quox evidence bundle', tone: 'warn' }].flatMap(wrapT);
  if (!conversationId) return [{ text: 'No conversation to export yet: send a message first, or in a terminal run quox evidence bundle <conversation id>.', tone: 'warn' }].flatMap(wrapT);
  let r;
  try { r = await api.evidenceExport(conversationId); } catch (e) {
    return [{ text: `Evidence export failed: ${e?.message || 'failed'}. Nothing was written.`, tone: 'warn' }].flatMap(wrapT);
  }
  const out = [];
  const ok = r.verify && r.verify.ok;
  out.push({ text: `${ok ? '✔' : '✖'} evidence bundle ${ok ? 'written and verified' : 'written but FAILED verification'}: ${r.path}`, tone: ok ? 'ok' : 'warn' });
  out.push({ text: `  ${r.envelopes} envelopes, ${r.receipts} WARD receipts, conversation ${r.corr}`, tone: 'dim' });
  if (cmd === '/ward') {
    out.push({ text: '  WARD receipts for this conversation (the same bundle /evidence writes):', tone: 'dim' });
    const rows = [...(r.receiptRows || [])].sort((a, b) => (b.seq || 0) - (a.seq || 0));
    for (const x of rows.slice(0, SHOWN)) out.push({ text: `  WARD seq ${x.seq}  envelope ${x.envelope_id}`, tone: 'dim' });
    if (rows.length > SHOWN) out.push({ text: `  ${rows.length - SHOWN} more in the bundle`, tone: 'dim' });
    if (!rows.length) out.push({ text: '  No WARD receipt was found for this conversation\'s envelopes yet (witnessing can lag a few seconds).', tone: 'warn' });
  }
  if (cmd === '/volt') out.push({ text: '  The VOLT run (if this conversation has one) is volt.json inside the bundle.', tone: 'dim' });
  out.push({ text: `  check it offline: quox evidence verify ${r.path}`, tone: 'dim' });
  return out.flatMap(wrapT);
}
