'use strict';
// The only schedule intervals calculateComplianceNextRun (server.js) and the job
// runner's period both understand. Anything else used to loop every scheduler tick
// (VULCAN FND_01M84H4N24B1K26V9ANHMPJA7C). Shared by POST/PATCH /compliance/jobs and
// lib/complianceJobRunner.js so the routes and the runner agree on one list.
const ALLOWED_SCHEDULE_INTERVALS = Object.freeze(['daily', 'weekly', 'monthly']);
const ECHO_MAX = 40;

// null when the interval is allowed, otherwise the 400 body to send.
function scheduleIntervalRefusal(interval) {
  if (typeof interval === 'string' && ALLOWED_SCHEDULE_INTERVALS.includes(interval)) return null;
  // Control characters (ANSI escapes, newlines) become '?' before clipping.
  // eslint-disable-next-line no-control-regex
  const shown = String(interval ?? '').replace(/[\x00-\x1f\x7f]/g, '?').slice(0, ECHO_MAX);
  return {
    error: 'invalid_schedule_interval',
    message: `schedule.interval must be one of ${ALLOWED_SCHEDULE_INTERVALS.join(', ')}; got '${shown}'`,
    allowed: [...ALLOWED_SCHEDULE_INTERVALS],
  };
}

// The runner retires a job with an unknown interval by setting next_run NULL and
// last_error to this prefix plus the (clipped) value. There is no retired status
// column; the list derives `retired` from those two fields so a person does not
// read a job that will never run again as 'active'.
const RETIRED_ERROR_PREFIX = 'unknown schedule interval';

function annotateRetiredJob(job) {
  const retired = job.next_run == null
    && typeof job.last_error === 'string'
    && job.last_error.startsWith(RETIRED_ERROR_PREFIX);
  return { ...job, retired };
}

module.exports = { scheduleIntervalRefusal, annotateRetiredJob, ALLOWED_SCHEDULE_INTERVALS, RETIRED_ERROR_PREFIX };
