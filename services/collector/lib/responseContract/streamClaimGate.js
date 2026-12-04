'use strict';
/**
 * QUOXON stream-contract (2026-11-05): the response contract for the STREAMED path (/chat/stream: dashboard, TUI,
 * proof engine). Before this, model text streamed as text.delta before any check, so a held contacts_send could
 * show "I sent it" live while only the stored answer was corrected afterwards.
 *
 * Design (the smallest safe one): a sentence hold-back that switches on ONLY once this turn has a held or denied
 * action (groundingContract.heldActionsThisTurn over the tool results seen so far). Until then every fragment is
 * emitted at once, so turns without a held action gain no latency. Once a held action exists, text is released a
 * whole sentence at a time, and a sentence claiming the held action happened (groundingContract.heldClaimIn, the
 * same check the post-stream grounding contract uses) is replaced by the plain correction, once per approval.
 * Scope: send and call actions (see heldNow); the 335-answer corpus is the regression gate for that choice.
 *
 * A retraction event was not used: the TUI moves settled text into Ink <Static>, which cannot be rewritten, so the
 * false sentence must never be emitted in the first place.
 */

const SENTENCE_END = /(?<=[.!?])[ \t]+|\n/g;

function createStreamClaimGate({ emit, toolResults, enabled } = {}) {
  const on = enabled === undefined
    ? (() => { try { return require('./contractSwitch.js').responseContractStatus().enabled; } catch { return true; } })()
    : enabled !== false;
  let buf = '';
  const said = new Set();
  const corrected = [];

  // tool results only grow during a turn, so the held set is recomputed only when their count changes
  let cacheLen = -1;
  let cacheHeld = [];
  const heldNow = () => {
    const items = (() => { try { return typeof toolResults === 'function' ? (toolResults() || []) : []; } catch { return []; } })();
    if (items.length !== cacheLen) { cacheLen = items.length; cacheHeld = computeHeld(items); }
    return cacheHeld;
  };
  const computeHeld = (items) => {
    try {
      // the same kind rule as the post-stream grounding contract (groundingContract.claimCheckedHeld): one decision
      const g = require('../groundingContract.js');
      return g.claimCheckedHeld(g.heldActionsThisTurn(items, []), { live: true });
    } catch { return []; }
  };

  function release(sentence, held) {
    if (!sentence) return;
    const { heldClaimIn } = require('../groundingContract.js');
    const h = held.length ? heldClaimIn(sentence, held) : null;
    if (!h) { emit(sentence); return; }
    corrected.push(sentence.trim().slice(0, 120));
    const { heldCorrectionSentence } = require('../heldActionWording.js');
    const fix = heldCorrectionSentence(h.tool, h.approvalId, h.status);
    if (said.has(fix)) return;
    said.add(fix);
    // keep the sentence's own trailing separator so the next sentence does not run on
    const tail = (sentence.match(/[ \t\n]+$/) || [''])[0];
    emit(fix + tail);
  }

  function drain(final) {
    const held = heldNow();
    let last = 0;
    SENTENCE_END.lastIndex = 0;
    let m;
    while ((m = SENTENCE_END.exec(buf)) !== null) {
      const end = m.index + m[0].length;
      release(buf.slice(last, end), held);
      last = end;
      if (m[0].length === 0) SENTENCE_END.lastIndex++;
    }
    buf = buf.slice(last);
    if (final && buf) { release(buf, held); buf = ''; }
  }

  function push(content) {
    if (typeof content !== 'string' || !content) return;
    if (!on) { emit(content); return; }
    if (!buf && !heldNow().length) { emit(content); return; } // fast path: nothing held, nothing pending
    buf += content;
    drain(false);
  }

  function flush() { if (buf) drain(true); }

  return { push, flush, corrected: () => corrected.slice(), pending: () => buf.length };
}

/** The whole answer through the same gate: the stored / final text matches what streamed. */
function correctStreamText(text, toolResults, opts = {}) {
  if (typeof text !== 'string' || !text) return text;
  const out = [];
  const g = createStreamClaimGate({ emit: (t) => out.push(t), toolResults: () => toolResults, enabled: opts.enabled });
  g.push(text);
  g.flush();
  return out.join('');
}

module.exports = { createStreamClaimGate, correctStreamText };
