/**
 * safetyGateSchedule.js: retry schedules for the kill-switch / DEFCON gate read (safetyGate.js).
 *
 * Kept apart from safetyGate.js so a caller can import the schedule without importing the gate client (several suites
 * replace safetyGate.js wholesale with a mock that only knows checkSafetyGate).
 */

/** Default: a blip. Two quick retries (~1.3 s) before an unreachable gate counts as unreachable. */
export const GATE_RETRY_DELAYS_MS = [300, 1000]

/**
 * A LOOP's own checks (pre-spawn, every turn boundary) ride out a collector deploy (~10-20 s of ECONNREFUSED) instead of
 * halting a healthy loop: ~20 s in total. Still fail-closed after that, and the verdict says it is infrastructure.
 */
export const GATE_RETRY_DELAYS_LOOP_MS = [500, 2000, 6000, 12000]
