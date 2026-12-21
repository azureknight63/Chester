/**
 * engagementBackoff.js
 *
 * How long unprompted work stays quiet after failed model calls: BACKOFF_START_MS after the first,
 * twice as long after each further one in a row, never more than BACKOFF_MAX_MS. An answer from the
 * model resets the doubling (the next failure pauses for BACKOFF_START_MS again); it does not cut
 * short a pause that is already running. It is told the time by whoever uses it (it never reads the
 * clock), and holds two numbers and nothing else.
 */

'use strict';

const { MINUTE_MS, HOUR_MS } = require('./engagementLimits');

const BACKOFF_START_MS = 5 * MINUTE_MS;   // the pause after a failed model call, which doubles up to...
const BACKOFF_MAX_MS = HOUR_MS;           // ...this

function createBackoff() {
  let stepMs = 0;        // the length of the pause the last failure began; 0 after an answer: the next one starts the doubling over
  let pausedUntil = 0;   // when that pause ends
  return {
    /** A call failed at time t. Returns the length of the pause that now begins. */
    failed(t) {
      stepMs = Math.min(stepMs ? stepMs * 2 : BACKOFF_START_MS, BACKOFF_MAX_MS);
      pausedUntil = t + stepMs;
      return stepMs;
    },
    /** The model answered: the next failure begins the doubling over. A pause already running is left to run out. */
    succeeded() {
      stepMs = 0;
    },
    pausedAt: (t) => t < pausedUntil,
  };
}

module.exports = { createBackoff, BACKOFF_START_MS, BACKOFF_MAX_MS };
