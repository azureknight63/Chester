/**
 * engagementRunnerState.js
 *
 * What a runner remembers between looks, created in one place and owned there: the other
 * engagement*.js modules that make up the runner are handed this one object (as `state` in their
 * context) and read and write the very same maps; none of them keeps a copy. All of it is in
 * memory: a restart forgets it (see the top of engagementRunner.js for what that costs).
 */

'use strict';

const { createComplainer } = require('./engagementLog');
const { createBackoff } = require('./engagementBackoff');

/**
 * @param {object} options
 * @param {object} options.log   console-like: warn (for the complaints)
 * @returns {{channels: Map, blockedUntil: Map, starterNextAt: Map, starterLookedAt: Map, starterLooks: Map, starterFailures: Map, complain: Function, backoff: object}}
 */
function createRunnerState({ log }) {
  return {
    // Channels that have had activity, by the id of the channel or thread the messages were in (the
    // "watched" id). Only allowlisted channels ever get an entry, so this is bounded by the allowlists
    // (and the threads under them, which are forgotten when idle). An entry holds:
    //   guildId      the server
    //   governedId   the channel the allowlist and the caps are about: the watched channel itself, or a
    //                thread's parent. The caps and the schedule must always use this id and never the
    //                watched one, or a thread would get caps of its own.
    //   firstAt      when the unseen activity began; newestAt: its latest message
    //   dirty        there is activity he has not looked at. onMessage sets it; a look clears it as it
    //                begins (so a message that arrives during the look sets it again); a look that fails
    //                before the model has answered sets it again, so the same messages are tried once more
    //   seenThrough  the newest message id he has already considered, so that no message is acted on
    //                twice. It advances once the model has answered (before its answer is acted on, so a
    //                failure part-way never repeats a reaction). It does not advance when the read or the
    //                model call fails, so those messages are judged next time.
    channels: new Map(),
    blockedUntil: new Map(),   // watched id -> until when Discord has told him to keep away
    starterNextAt: new Map(),  // channel id -> the earliest time he may consider opening a conversation there again
    // Both of these are bounded by the allowlists: a number for each channel ever listed, and for each server a list that is cut to the last 24 hours whenever it is added to.
    starterLookedAt: new Map(),   // channel id -> when he last looked at it for a starter: the channels of a server take turns, longest wait first
    starterLooks: new Map(),   // server id -> when he asked the model about a starter in the last 24 hours (a budget)
    starterFailures: new Map(),   // channel id -> how many starters in a row he failed to post there; a post that went out starts the count over
    complain: createComplainer({ log }),   // a warning, but the same one (by key) only once an hour
    backoff: createBackoff(),
  };
}

module.exports = { createRunnerState };
