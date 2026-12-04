'use strict';

/**
 * ContactsQ retention scheduler (P4). Deliberately NOT boot-triggered: start()
 * only arms a wall-clock interval (no setTimeout warm-up, no immediate tick), and
 * each wake-up is a cheap check that acts only inside the org's run window
 * (default 03:15 UTC) once per day, honouring the per-org kill switch
 * (retention_reaper_enabled) and the failure backoff. See retention.js for the
 * triad. The interval is unref()'d so it never holds the process open.
 */

const { runAttributed } = require('../jobs/defaultRunner.js');
const { setSchedulerArmed } = require('./retention.js');

const CHECK_MS = 5 * 60 * 1000;
const SEND_CHECK_MS = 30 * 1000;

/** @param {{ service: { retentionTick: Function }, checkMs?: number, logger?: Function, now?: Function }} deps */
function createContactsqScheduler({ service, checkMs = CHECK_MS, logger, now } = {}) {
  if (!service || typeof service.retentionTick !== 'function') throw new Error('createContactsqScheduler requires service.retentionTick');
  const log = logger || ((m) => console.log(m));
  let timer = null;

  function check() {
    try {
      runAttributed('contactsq-retention', () => service.retentionTick({ nowMs: now ? now() : Date.now(), log }));
    } catch (e) {
      // Surface it: a thrown tick must not look like an idle one.
      console.error(`[contactsq] retention check failed code=${(e && e.code) || 'error'}`);
    }
    // Erasure follow-ups (AQ-9H): propagation that could not finish at erase time. Same wall-clock tick, never at boot.
    if (typeof service.erasureFollowupTick === 'function') {
      try {
        runAttributed('contactsq-erasure-followup', () => service.erasureFollowupTick({ nowMs: now ? now() : Date.now(), log }));
      } catch (e) {
        console.error(`[contactsq] erasure follow-up check failed code=${(e && e.code) || 'error'}`);
      }
    }
    // Recurring compliance report: same wall-clock tick, async, optional (older service shapes lack it).
    if (typeof service.reportTick === 'function') {
      Promise.resolve()
        .then(() => runAttributed('contactsq-report', () => service.reportTick({ nowMs: now ? now() : Date.now(), log })))
        .catch((e) => console.error(`[contactsq] report check failed code=${(e && e.code) || 'error'}`));
    }
    // P7 CardDAV pull sync: same wall-clock tick (never at boot), async, one source at a time, re-entry guarded inside syncTick.
    const syncDone = typeof service.syncTick === 'function'
      ? Promise.resolve()
        .then(() => runAttributed('contactsq-sync', () => service.syncTick({ nowMs: now ? now() : Date.now(), log })))
        .catch((e) => console.error(`[contactsq] sync check failed code=${(e && e.code) || 'error'}`))
      : Promise.resolve();
    // LUCID awareness (dimension 21): heartbeat + asks, after sync so a source retired this tick is seen this tick.
    if (typeof service.awareTick === 'function') {
      syncDone.then(() => runAttributed('contactsq-aware', () => service.awareTick())).catch((e) => console.error(`[contactsq] aware tick failed code=${(e && e.code) || 'error'}`));
    }
  }

  // Scheduled sends are time-of-day sensitive, so they get their own short wall-clock interval (not the 5 minute check).
  let sendTimer = null;
  let sendBusy = false;
  function sendCheck() {
    if (typeof service.sendTick !== 'function' || sendBusy) return;
    sendBusy = true;
    Promise.resolve()
      .then(() => runAttributed('contactsq-scheduled-send', () => service.sendTick({ nowMs: now ? now() : Date.now() })))
      .catch((e) => console.error(`[contactsq] scheduled send check failed code=${(e && e.code) || 'error'}`))
      .finally(() => { sendBusy = false; });
  }

  function start() {
    if (timer) return;
    timer = setInterval(check, checkMs);
    if (timer.unref) timer.unref();
    if (typeof service.sendTick === 'function') {
      sendTimer = setInterval(sendCheck, SEND_CHECK_MS);
      if (sendTimer.unref) sendTimer.unref();
    }
    setSchedulerArmed(true);
    log(`[contactsq] retention reaper armed (check every ${Math.round(checkMs / 1000)}s, runs once a day inside the org's UTC window; kill switch: Settings > retention_reaper_enabled)`);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (sendTimer) clearInterval(sendTimer);
    sendTimer = null;
    setSchedulerArmed(false);
  }

  return { start, stop, check, sendCheck };
}

module.exports = { createContactsqScheduler, CHECK_MS };
