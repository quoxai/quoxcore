'use strict';
/**
 * quox#2247: the non-stream chat route (POST /chat/claude) bound no live turn, so a delegate's display block
 * (kuma_board) and a specialist's verbatim list/table answer (quox#1044) never reached its reply.
 *
 * This binds the same live-turn registry the streaming route uses (lib/delegatePassthrough.js), with a sink in
 * place of a stream: what a live turn would have shown is recorded, and compose() builds the final result from it
 * with the same one-frame-line rule (composeBatch). Nothing shown = the body is returned untouched.
 */
const pt = require('./delegatePassthrough.js');

function bindBatchPassthrough({ orgId, agentId, conversationIds = [] } = {}) {
  const gate = pt.createPassthroughGate();
  gate.attach(() => {}); // no stream: the gate records what it would have shown
  let unbind = () => {};
  if (orgId && agentId) {
    unbind = pt.registerLiveTurn({ orgId, agentId, conversationIds, show: gate.show, block: gate.showBlock, blocks: gate.displayBlocks });
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try { unbind(); } catch { /* never block the reply */ }
  };
  const compose = (body) => {
    if (!body || typeof body !== 'object' || body.success === false || body.error || typeof body.result !== 'string') return body;
    if (!gate.used() && !gate.blockShown()) return body;
    return { ...body, result: gate.composeBatch(body.result) };
  };
  return { compose, release, gate };
}

module.exports = { bindBatchPassthrough };
