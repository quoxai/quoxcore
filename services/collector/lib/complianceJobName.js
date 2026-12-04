'use strict';
// Optional human name for a scheduled compliance job: trimmed plain text, max 80 chars.
// Shared by the compliance tools and POST /compliance/jobs so both normalise identically.
const JOB_NAME_MAX = 80;

function normalizeJobName(raw) {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, JOB_NAME_MAX).trim();
  return cleaned || null;
}

module.exports = { normalizeJobName, JOB_NAME_MAX };
