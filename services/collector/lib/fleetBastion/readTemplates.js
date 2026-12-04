'use strict';

/**
 * The ONLY request bodies that ever reach an org's own Bastion as a POST (HYPERION-NEXT P13 S3, VULCAN amendment 6).
 *
 *   buildExecBody(templateId, host, args)       -> /api/v1/exec      { targets: [host], command }
 *   buildToolRunBody(builtin, host, params)     -> /api/v1/tools/run { tool_id, targets: [host], params }
 *
 * The command is a fixed server-side template; the only things filled in are values that passed a strict pattern
 * (a host id, a bounded whole number, a docker container name). No model text is ever concatenated into a command:
 * an arg that does not match is refused (TemplateError), never escaped. Unknown templates, ops or extra args are
 * refused too. The body is frozen and branded (a non-enumerable symbol naming its path), and client.bastionPost sends
 * nothing else, so a plain object, a spread copy or a body built for the other path is refused before any socket.
 *
 * Read only, by construction: failed_logins reads the ssh and sshd journal units; docker-read is Bastion's own read-only builtin
 * (RiskTier "safe"). Exec and actions for a bound org are a later phase with their own review.
 */

const BRAND = Symbol('fleetBastion.serverBuilt');

class TemplateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TemplateError';
    this.code = code;
  }
}

// A Bastion host id: letters, digits, dot, dash, underscore; starts with a letter or digit. No spaces, no shell.
const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
// A docker container name or id (lib/shellSafe.js container pattern).
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function hostId(host) {
  if (typeof host !== 'string' || !HOST_ID_RE.test(host)) throw new TemplateError('invalid_host', 'host must be a plain Bastion host id (letters, digits, . _ -)');
  return host;
}

/** A whole number in [min, max]: a JS integer or a string of digits only. Anything else is refused. */
function wholeNumber(v, name, min, max) {
  let n = NaN;
  if (typeof v === 'number' && Number.isInteger(v)) n = v;
  else if (typeof v === 'string' && /^\d{1,6}$/.test(v)) n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new TemplateError('invalid_arg', `${name} must be a whole number from ${min} to ${max}`);
  return n;
}

function onlyKeys(obj, allowed, what) {
  for (const k of Object.keys(obj || {})) {
    if (!allowed.includes(k)) throw new TemplateError('invalid_arg', `${what} takes no ${k}`);
  }
}

const FAILED_LOGINS_MAX_HOURS = 168;

// The same command the operator path builds for security.failed_logins (bastionSshExecutor.buildSecurityCommand),
// with hours the only value filled in, and only after wholeNumber.
const EXEC_TEMPLATES = Object.freeze({
  failed_logins: Object.freeze({
    args: ['hours'],
    build: (a) => {
      const hours = wholeNumber(a.hours, 'hours', 1, FAILED_LOGINS_MAX_HOURS);
      return `journalctl -u ssh -u sshd --since "${hours}h ago" --no-pager | grep -i "failed\\|invalid" | tail -200`;
    },
  }),
});

// Bastion's docker-read builtin ops a bound org may call, each with its own param check. Values go out as strings
// (Bastion tool params are map[string]string).
const DOCKER_READ_OPS = Object.freeze({
  info: () => ({}),
  ps: (p) => {
    if (typeof p.all !== 'boolean') throw new TemplateError('invalid_arg', 'all must be true or false');
    return { all: p.all ? 'true' : 'false' };
  },
  compose_ls: () => ({}),
  df: () => ({}),
  stats: (p) => {
    if (p.id === undefined) return {};
    if (typeof p.id !== 'string' || !CONTAINER_RE.test(p.id)) throw new TemplateError('invalid_arg', 'container id must be a docker name or id');
    return { id: p.id };
  },
  logs: (p) => {
    if (typeof p.id !== 'string' || !CONTAINER_RE.test(p.id)) throw new TemplateError('invalid_arg', 'container id must be a docker name or id');
    return { id: p.id, tail: String(wholeNumber(p.tail, 'tail', 1, 500)) };
  },
});
const DOCKER_READ_PARAM_KEYS = Object.freeze({ info: [], ps: ['all'], compose_ls: [], df: [], stats: ['id'], logs: ['id', 'tail'] });

function brand(body, path) {
  if (body.params) Object.freeze(body.params);
  Object.freeze(body.targets);
  Object.defineProperty(body, BRAND, { value: path, enumerable: false });
  return Object.freeze(body);
}

function buildExecBody(templateId, host, args = {}) {
  const t = Object.prototype.hasOwnProperty.call(EXEC_TEMPLATES, templateId) ? EXEC_TEMPLATES[templateId] : null;
  if (!t) throw new TemplateError('template_not_allowed', 'That command is not on the org Bastion read allowlist');
  onlyKeys(args, t.args, templateId);
  return brand({ targets: [hostId(host)], command: t.build(args || {}) }, '/api/v1/exec');
}

function buildToolRunBody(builtin, host, params = {}) {
  if (builtin !== 'docker-read') throw new TemplateError('template_not_allowed', 'That Bastion builtin is not on the org Bastion read allowlist');
  const op = params && params.op;
  if (typeof op !== 'string' || !Object.prototype.hasOwnProperty.call(DOCKER_READ_OPS, op)) {
    throw new TemplateError('template_not_allowed', 'That docker read is not on the org Bastion read allowlist');
  }
  const rest = { ...params };
  delete rest.op;
  onlyKeys(rest, DOCKER_READ_PARAM_KEYS[op], `docker-read ${op}`);
  return brand({ tool_id: 'docker-read', targets: [hostId(host)], params: { op, ...DOCKER_READ_OPS[op](rest) } }, '/api/v1/tools/run');
}

/** True only for a body this module built, for this exact path. */
function isServerBuilt(body, path) {
  return !!body && typeof body === 'object' && Object.isFrozen(body) && body[BRAND] === path;
}

module.exports = { buildExecBody, buildToolRunBody, isServerBuilt, TemplateError, HOST_ID_RE, CONTAINER_RE, FAILED_LOGINS_MAX_HOURS, EXEC_TEMPLATES, DOCKER_READ_OPS };
