'use strict';
// DEVFLEET CX-1 (WORKER2 2026-10-20): ONE address for the knowledge brain. Today the collector derives the brain URL
// four different ways (QUOXBRAIN_URL; QUOXBRAIN_HOST + QUOXBRAIN_PORT; a bare default), so repointing it means hunting
// every reader. This is the single source of truth: registry role "brain" first (an operator can point it off-box with
// `quox server roles set brain <url>`, CX-2), then the env values, then the in-container/local default.
//
// Precedence (via resolveServiceUrl's {role} path): registry "brain" > QUOXBRAIN_URL > QUOXBRAIN_HOST:PORT > default.
// Always returns an absolute http(s) origin with NO trailing slash, so callers can do `${brainUrl()}/brain/search`.
// It does NOT fetch and never throws: resolution is pure, so a reader stays degrade-not-hang (the caller still applies
// its own bounded timeout). lazy-warm stays BRAIN2's concern; this only decides the address.
const { resolveServiceUrl } = require('../utils/runtimePaths.js');

const DEFAULT_CONTAINER = 'http://quoxbrain:3106';
const DEFAULT_LOCAL = 'http://localhost:3106';

function envBrainUrl() {
  if (process.env.QUOXBRAIN_URL) return process.env.QUOXBRAIN_URL;
  // The host/port pair is the older shape several readers use; fold it in so there is one answer, not two.
  if (process.env.QUOXBRAIN_HOST || process.env.QUOXBRAIN_PORT) {
    return `http://${process.env.QUOXBRAIN_HOST || 'quoxbrain'}:${process.env.QUOXBRAIN_PORT || '3106'}`;
  }
  return '';
}

// The brain origin, registry-first then env then default, trailing slash stripped. opts.override (an explicit per-call
// URL) still wins over the registry, same contract as resolveServiceUrl.
function brainUrl(opts = {}) {
  const url = resolveServiceUrl(envBrainUrl(), DEFAULT_CONTAINER, DEFAULT_LOCAL, { role: 'brain', override: opts.override });
  return String(url).replace(/\/+$/, '');
}

module.exports = { brainUrl, DEFAULT_CONTAINER, DEFAULT_LOCAL };
