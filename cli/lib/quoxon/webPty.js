/**
 * QUOXON web PTY: the dashboard /cli page runs this app in a browser terminal whose process lives on the
 * collector host. The collector marks that PTY with QUOX_WEB_PTY=1, and every path that would start a local
 * program (a `!` command, a terminal hand-off, $EDITOR, a command row, a restart re-exec, a URL opener, the
 * docker offer, an extension import) checks isWebPty() and refuses. A browser user gets the conversation,
 * never a shell on the server.
 */
export const WEB_PTY_ENV = 'QUOX_WEB_PTY';
export const SHELL_REFUSED = 'shell commands are not available in the browser terminal';
export const EXTENSIONS_REFUSED = 'extensions are not available in the browser terminal';

export function isWebPty(env = process.env) {
  return env?.[WEB_PTY_ENV] === '1';
}
export const FILES_REFUSED = 'local files are not available in the browser terminal';
