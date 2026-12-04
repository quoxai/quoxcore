'use strict';
/**
 * COLLECTOR-RES P0b2: the process-wide job runner for lib/* schedulers.
 *
 * Schedulers in lib/ are built without a reference to server.js's collectorJobs, so they attribute their tick work
 * through runAttributed(name, fn, { org }). server.js calls setDefaultRunner(collectorJobs) once at boot; from then on
 * a loop block overlapping a scheduler tick names that job (and org). With no runner set (unit tests, scripts),
 * runAttributed just calls fn. Either way it is transparent: it returns or rethrows exactly what fn does.
 * This module never creates timers.
 */

let defaultRunner = null;

function setDefaultRunner(runner) {
  defaultRunner = runner && typeof runner.run === 'function' ? runner : null;
  return defaultRunner;
}

function getDefaultRunner() { return defaultRunner; }

function runAttributed(name, fn, opts = {}) {
  if (!defaultRunner) return fn();
  return defaultRunner.run(name, fn, { org: opts.org ?? null, ...(opts.cls ? { cls: opts.cls } : {}) });
}

module.exports = { setDefaultRunner, getDefaultRunner, runAttributed };
