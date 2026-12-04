/**
 * APPROVALS: opaque-id tools must never reach a human as a bare id.
 *
 * A tool that takes an id (Kuma monitor id first) resolves the id to a human label at card-filing
 * time and hands the result to the gate through trusted ctx. This module turns that resolution
 * into the label, the risk and the loud failure wording, so every tool says it the same way.
 * (2026-10-25: "run kuma_monitor_delete: id=1" was approved; id 1 was the quox.ai monitor.)
 */
'use strict';

const SAFE_NAME = /proof|test/i;

/** A name that is not obviously a throwaway looks like production. */
function looksProduction(name) {
  const n = String(name == null ? '' : name).trim();
  return !!n && !SAFE_NAME.test(n);
}

const oneLine = (v, n = 120) => String(v == null ? '' : v).replace(/[\r\n`]+/g, ' ').replace(/,/g, ';').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * @param {object} p { noun, id, name, detail, lookupFailed }
 * @returns {{label:string, resolved:boolean}}
 */
function targetLabel({ noun, id, name, detail, lookupFailed } = {}) {
  const nm = oneLine(name);
  if (nm && !lookupFailed) {
    const d = oneLine(detail, 160);
    return { label: `${noun} '${nm}'${d ? ` (${d})` : ''}`, resolved: true };
  }
  return { label: `${noun} ${oneLine(id, 40)}: name unknown, could not look it up`, resolved: false };
}

module.exports = { looksProduction, targetLabel, SAFE_NAME };
