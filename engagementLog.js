/**
 * engagementLog.js
 *
 * The two small things the engagement modules do when they write to the log, in one place so that
 * they behave the same everywhere: cut an error down to one short line, and say the same
 * complaint only once in a while.
 */

'use strict';

const HOUR_MS = 60 * 60_000;
const MAX_LINE_CHARS = 200;
const DEFAULT_MAX_KEPT = 500;

/** The first line of an error's message, cut short: nothing that follows it (a response body, a stack) reaches the log. */
const firstLine = (err) => String(err?.message ?? err).split(/[\r\n]/)[0].slice(0, MAX_LINE_CHARS);

/**
 * A function `(key, message, t)` that logs `message` as a warning, but the same `key` only once
 * every `gapMs`. The keys are remembered in memory, and forgotten wholesale if there are ever
 * more than `maxKept` (a complaint then repeats once, which is better than a list that grows).
 *
 * @param {object} options
 * @param {object} options.log        console-like: warn
 * @param {number} [options.gapMs]    default one hour
 * @param {number} [options.maxKept]  default 500
 */
function createComplainer({ log, gapMs = HOUR_MS, maxKept = DEFAULT_MAX_KEPT }) {
  const complaints = new Map();   // key -> when it was last logged
  return function complain(key, message, t) {
    if (t - (complaints.get(key) ?? -Infinity) < gapMs) return;
    if (complaints.size >= maxKept) complaints.clear();
    complaints.set(key, t);
    log.warn(message);
  };
}

module.exports = { firstLine, createComplainer, HOUR_MS, MAX_LINE_CHARS };
