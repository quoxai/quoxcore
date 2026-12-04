/**
 * 'terminal.*' endpoints: DEVSUITE-TERMINAL P11. Shell session recordings (asciicast v2, output only, redacted),
 * readable by the session's own user or an owner/admin of the same org (services/collector/lib/shellRecording.cjs).
 * `quox terminal recordings|recording`.
 *
 * See cli/lib/api/endpoints/index.js for the fragment convention.
 */

export const terminal = {
  'terminal.recordings': {
    method: 'GET',
    service: 'collector',
    path: () => `/terminal/shell/recordings`,
    tags: ['live-safe'],
  },
  'terminal.recording': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/terminal/shell/recordings/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
};
