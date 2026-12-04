'use strict';
/**
 * COLLECTOR-RES: warm the turn tool selector once per process, after the collector is listening.
 *
 * The first selectTurnTools call in a process pays a one-time cold start (lazy regex compilation over
 * GOVERNED_ROUTES, routed tool names, write intent text and the CLI candidate index build: ~1s on an idle host),
 * which otherwise lands on the first person to chat after every collector start. This runs the same path once on a
 * neutral message. It is a one-shot, not a scheduler: no retry, no interval. It makes no network call (the pool comes
 * from the synchronous getToolsForAgent, and selection is pure in-process work). It never throws.
 */

const NEUTRAL_MESSAGE = 'warm the tool selection caches';

async function warmTurnSelector({ log = console.log } = {}) {
  const say = (line) => { try { log(line); } catch { /* a broken logger must not break boot */ } };
  try {
    const t0 = performance.now();
    const at = require('./agentTools.js');
    const sel = require('./turnToolSelection.js');
    const pool = at.getToolsForAgent('quox', {});
    sel.selectTurnTools({ pool, message: NEUTRAL_MESSAGE, agent: 'quox', cap: sel.capForProvider('anthropic') });
    sel.governedRoutesFor(NEUTRAL_MESSAGE);
    say(`[TurnSelectorWarm] warmed in ${Math.round(performance.now() - t0)}ms`);
  } catch (err) {
    say(`[TurnSelectorWarm] failed: ${err && err.message ? err.message : String(err)}`);
  }
}

let _scheduled = false;
/** Schedule the warm once per process, deferred off the listen callback with setImmediate. Later calls are no-ops. */
function scheduleTurnSelectorWarm({ log = console.log } = {}) {
  if (_scheduled) return false;
  _scheduled = true;
  setImmediate(() => { warmTurnSelector({ log }); });
  return true;
}

module.exports = { warmTurnSelector, scheduleTurnSelectorWarm, NEUTRAL_MESSAGE };
