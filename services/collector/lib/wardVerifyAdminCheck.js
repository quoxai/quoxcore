'use strict';

/**
 * VULCAN FND_01M7391KT61BM0RDQDD6SAAZZ5: the instance-admin check POST /ward/verify asks before it
 * verifies a chain outside the caller's own org (the meta chain, another org's chain).
 *  - a user session: pluginBackendAdmin.checkInstanceAdmin (human admin, confirmed by auth);
 *  - a service-key call that names an acting user (the chat tool ward_verify_chain sends X-User-Id;
 *    the ward route puts it on req.wardActingUser): auth's instance-admin answer for that user id;
 *  - a service-key call with no acting user never reaches this check (internal job).
 * -> 'yes' | 'no' | 'unavailable'. Anything that cannot be confirmed is not admin.
 */
async function wardInstanceAdminCheck(req, deps = {}) {
  if (req && req.service === true) {
    const userId = req.wardActingUser && req.wardActingUser.id;
    if (!userId) return 'no';
    const isAdminUser = deps.isInstanceAdminUser || require('./operatorOnlyTools.js').isInstanceAdminUser;
    try {
      return (await isAdminUser(userId)) === true ? 'yes' : 'no';
    } catch {
      return 'unavailable';
    }
  }
  const isHumanAdmin = deps.isHumanAdmin || require('../utils/httpAuth').isHumanAdmin;
  return require('./pluginBackendAdmin.js').checkInstanceAdmin(req, { ...deps, isHumanAdmin });
}

module.exports = { wardInstanceAdminCheck };
