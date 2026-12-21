/**
 * engagementBackoff.js
 *
 * How long unprompted work stays quiet after failed model calls: 5 minutes, doubling each time in
 * a row up to an hour, and the next success starts it over. It is told the time by whoever uses
 * it (it never reads the clock), and holds two numbers and nothing else.
 */

'use strict';

const BACKOFF_START_MS = 5 * 60_000;          // pause after a failed model call, doubling up to...
const BACKOFF_MAX_MS = 60 * 60_000;

/** How long unprompted work stays quiet after failed model calls: 5 minutes, doubling each time up to an hour. */
function createBackoff() {
  let stepMs = 0;
  let until = 0;
  return {
    /** A call failed at time t. Returns the length of the pause that now begins. */
    failed(t) {
      stepMs = Math.min(stepMs ? stepMs * 2 : BACKOFF_START_MS, BACKOFF_MAX_MS);
      until = t + stepMs;
      return stepMs;
    },
    succeeded() {
      stepMs = 0;
    },
    pausedAt: (t) => t < until,
  };
}

module.exports = { createBackoff, BACKOFF_START_MS, BACKOFF_MAX_MS };
