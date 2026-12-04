/**
 * terminalAccess: who may open which collector terminal, in one place.
 *
 * Mirrors the collector's shell gate (owner decision 2026-11-15):
 *   - host-local shell (mode=local), the settings login terminal
 *     (/terminal/ws) and observer streams (/terminal/shell/observe):
 *     org OWNER only.
 *   - ssh panes: owner or admin.
 *   - everyone else: no web terminal until the sandboxed terminal ships.
 *
 * The server is the enforcement point; this only keeps the UI from offering
 * sockets that would 403 on connect. The org role lives on the workspace
 * membership (currentOrg.membership.role), not on the auth user.
 */

/**
 * The caller's org role, read the same way WorkspaceContext does: the
 * membership role first, then the org row's own role field.
 */
export function orgRoleOf(currentOrg) {
  return currentOrg?.membership?.role || currentOrg?.role || null;
}

const NONE = Object.freeze({
  role: null,
  canLocal: false,
  canSsh: false,
  canObserve: false,
  canIntegrationLogin: false,
  canUseWorkspace: false,
  defaultPaneMode: 'ssh',
});

/**
 * @param {string|null|undefined} role  org membership role
 * @returns {{role: string|null, canLocal: boolean, canSsh: boolean, canObserve: boolean,
 *   canIntegrationLogin: boolean, canUseWorkspace: boolean, defaultPaneMode: 'local'|'ssh'}}
 */
export function terminalAccess(role) {
  if (role === 'owner') {
    return Object.freeze({
      role,
      canLocal: true,
      canSsh: true,
      canObserve: true,
      canIntegrationLogin: true,
      canUseWorkspace: true,
      defaultPaneMode: 'local',
    });
  }
  if (role === 'admin') {
    return Object.freeze({
      ...NONE,
      role,
      canSsh: true,
      canUseWorkspace: true,
    });
  }
  return Object.freeze({ ...NONE, role: role || null });
}
