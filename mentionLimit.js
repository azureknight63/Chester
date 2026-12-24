/**
 * mentionLimit.js
 *
 * How often one person may have Chester answer a mention. Every answer is a call to a language model on a
 * shared, limited allowance, so one person mentioning him over and over could use it up for everybody.
 * Slash commands have their own short pause (see chester.js); this is the limit for mentions.
 *
 * Kept in memory only: a restart forgets it.
 */

'use strict';

/** At most `max` answered mentions from one person in any `ms`, for each of these. */
const WINDOWS = Object.freeze([
  Object.freeze({ ms: 60_000, max: 5 }),
  Object.freeze({ ms: 60 * 60_000, max: 30 }),
]);

// Past this many people remembered, those with nothing recent are dropped.
const PRUNE_AT = 500;

/**
 * @param {object} [options]
 * @param {Function} [options.now]      () => epoch milliseconds
 * @param {ReadonlyArray<{ms: number, max: number}>} [options.windows]
 */
function createMentionLimit({ now = Date.now, windows = WINDOWS } = {}) {
  const longest = Math.max(...windows.map((w) => w.ms));
  const people = new Map();   // userId -> { times: when each answered mention came, toldUntil }

  function prune(t) {
    for (const [userId, person] of people) {
      if (person.times.every((at) => t - at >= longest)) people.delete(userId);
    }
  }

  return {
    /**
     * Counts one mention if it is within the limits. A refused one is not counted.
     * @returns {{ok: true} | {ok: false, retryAt: number, tell: boolean}}  `retryAt`: when the next one
     *   will be answered. `tell`: true only for the first refusal of a pause, so that saying "wait" does
     *   not itself become the thing that floods the channel.
     */
    take(userId) {
      const t = now();
      if (people.size >= PRUNE_AT) prune(t);
      const person = people.get(userId) ?? { times: [], toldUntil: 0 };
      people.set(userId, person);
      person.times = person.times.filter((at) => t - at < longest);

      let retryAt = 0;
      for (const { ms, max } of windows) {
        const inside = person.times.filter((at) => t - at < ms);
        if (inside.length >= max) retryAt = Math.max(retryAt, inside[inside.length - max] + ms);
      }
      if (retryAt === 0) {
        person.times.push(t);
        return { ok: true };
      }
      const tell = t >= person.toldUntil;
      if (tell) person.toldUntil = retryAt;
      return { ok: false, retryAt, tell };
    },
    /** For tests: how many people are remembered. */
    size: () => people.size,
  };
}

module.exports = { createMentionLimit, WINDOWS, PRUNE_AT };
