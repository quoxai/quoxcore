function buildInternalServiceHeaders(extraHeaders = {}) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
  return serviceKey ? { 'X-Service-Key': serviceKey, ...extraHeaders } : { ...extraHeaders };
}

// VULCAN #447 slice 1: capability-scoped service keys. auth accepts
// DECISION_SERVICE_KEY on the decision routes (inbox internal resolve, voice
// approval resolve, approval-grants/mint*) and CREDENTIAL_SERVICE_KEY on the
// credential routes (setup/internal/resolve*, service-decrypt, powers
// credential-env) once set there, and then REFUSES the plain key on them. A
// caller sends the scoped key when this process holds it, else INTERNAL (so
// nothing changes until the owner sets them). Use ONLY for calls to those
// routes: every other internal route still expects INTERNAL_SERVICE_KEY.
const SCOPED_SERVICE_KEY_ENV = Object.freeze({
  decision: 'DECISION_SERVICE_KEY',
  credential: 'CREDENTIAL_SERVICE_KEY',
});

function scopedServiceKey(scope) {
  const envName = SCOPED_SERVICE_KEY_ENV[scope];
  if (!envName) throw new Error(`unknown service key scope: ${scope}`);
  return process.env[envName] || process.env.INTERNAL_SERVICE_KEY || '';
}

function buildScopedServiceHeaders(scope, extraHeaders = {}) {
  const serviceKey = scopedServiceKey(scope);
  return serviceKey ? { 'X-Service-Key': serviceKey, ...extraHeaders } : { ...extraHeaders };
}

module.exports = {
  buildInternalServiceHeaders,
  buildScopedServiceHeaders,
  scopedServiceKey,
  SCOPED_SERVICE_KEY_ENV,
};
