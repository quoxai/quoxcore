'use strict';

/**
 * VAULT-OAUTH P6: the XOAUTH2 sign-in for a mailbox connected by Google consent.
 *
 * A Google-connected `gmail` credential has no password: it holds oauth_provider 'google' and an
 * oauth_refresh_token that never leaves the auth service. resolveEmailCredential asks the auth broker
 * for a short-lived access token and puts it in `password` as this opaque object, so every existing
 * call site (which checks `cred.password` and passes `pass`) keeps working unchanged, and each ImapFlow
 * construction turns it into `{ user, accessToken }` (ImapFlow's XOAUTH2) through imapAuth.
 *
 * The token is held in a closure, not a property: JSON.stringify, String() and util.inspect show
 * only "[xoauth2]", so a log line or a stored object can never carry it.
 */

const util = require('util');

const MARK = Symbol('quox.inboxq.xoauth2');

function makeXoauth2Pass(accessToken) {
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('makeXoauth2Pass requires an access token');
  const read = () => accessToken;
  const p = Object.create(null);
  Object.defineProperty(p, MARK, { value: read, enumerable: false });
  Object.defineProperty(p, 'toJSON', { value: () => '[xoauth2]', enumerable: false });
  Object.defineProperty(p, 'toString', { value: () => '[xoauth2]', enumerable: false });
  Object.defineProperty(p, util.inspect.custom, { value: () => '[xoauth2]', enumerable: false });
  return Object.freeze(p);
}

function isXoauth2Pass(p) {
  return Boolean(p) && typeof p === 'object' && typeof p[MARK] === 'function';
}

/** ImapFlow `auth` for a sign-in: XOAUTH2 for the opaque pass, else the password. */
function imapAuth(user, pass) {
  if (isXoauth2Pass(pass)) return { user, accessToken: pass[MARK]() };
  return { user, pass };
}

module.exports = { makeXoauth2Pass, isXoauth2Pass, imapAuth };
