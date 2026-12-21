/**
 * engagementTraffic.js
 *
 * Mentions have priority. A counter of the mentions being handled: chester.js begins one when it
 * notices a mention and ends it when the reply has been sent, and the runner starts no unprompted
 * work (and breaks off a look that has not yet reached the model) while the count is above zero.
 * It holds a number and nothing else.
 */

'use strict';

/**
 * Counts the mentions being handled. chester.js calls begin() when it notices a mention and the
 * function it returns when the reply has been sent; unprompted work does not start while the count
 * is above zero.
 */
function createTraffic() {
  let active = 0;
  return {
    /** @returns {() => void} call it when the mention has been dealt with (calling it twice counts once) */
    begin() {
      active += 1;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        active -= 1;
      };
    },
    active: () => active,
  };
}

/** The counter chester.js uses, and that a runner built without one of its own looks at. */
const mentionTraffic = createTraffic();

module.exports = { createTraffic, mentionTraffic };
