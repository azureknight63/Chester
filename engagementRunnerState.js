/**
 * engagementRunnerState.js
 *
 * What a runner remembers between looks, and the shape of the context its parts are made with.
 * createRunner makes one of these (createRunnerState) and hands that same object to every part as
 * `state` in the context; the parts read and write the very same maps and none keeps a copy, so
 * no one part owns a map: the comment on each says which parts write it and which read it. All of
 * it is in memory: a restart forgets it (see the top of engagementRunner.js for what that costs).
 */

'use strict';

const policy = require('./engagementPolicy');
const { createComplainer } = require('./engagementLog');
const { createBackoff } = require('./engagementBackoff');

/**
 * What the runner keeps of a channel (or thread) that has had activity: an entry of `channels`.
 * @typedef {object} WatchedChannel
 * @property {string}      guildId      the server
 * @property {string}      governedId   the channel the allowlist and the caps are about: the watched channel itself, or a
 *                                      thread's parent. The caps and the schedule must always use this id and never the
 *                                      watched one, or a thread would get caps of its own.
 * @property {number}      firstAt      when the unseen activity began (the channel that has waited longest is looked at first)
 * @property {number}      burstAt      when the current run of chatting, without a pause, began
 * @property {number}      newestAt     when its latest message came
 * @property {boolean}     dirty        there is activity he has not looked at. onMessage sets it; a look clears it as it
 *                                      begins (so a message that arrives during the look sets it again); a look that fails
 *                                      before the model has answered sets it again, so the same messages are tried once more
 *                                      (except a read that Discord refused)
 * @property {string|null} seenThrough  the newest message id he has already considered, so that no message is acted on
 *                                      twice. It advances once the model has answered (before its answer is acted on, so a
 *                                      failure part-way never repeats a reaction). It does not advance when the read or the
 *                                      model call fails, so those messages are judged next time.
 */

/**
 * What createRunner hands to each part it makes (a part uses some of these, and says which): the options
 * it was given, and the runner's one memory.
 * @typedef {object} RunnerContext
 * @property {object}   client      discord.js Client
 * @property {object}   store       engagement.js store (settings and opt-outs)
 * @property {object}   governor    engagementPolicy.js Governor (the caps)
 * @property {object}   llm         llm.js (chat, isAvailable)
 * @property {string[]} [quotes]    the sayings conversation-starters are chosen from (null: quote_library.json)
 * @property {Function} random      () => a number from 0 up to 1
 * @property {Function} enabled     () => boolean: the ENGAGEMENT gate
 * @property {Function} now         () => epoch milliseconds
 * @property {object}   log         console-like: log, warn, error
 * @property {object}   traffic     the mention counter (see engagementTraffic.js)
 * @property {Function} onLlmCall   (success: boolean, model?: string) => void, for the usage statistics
 * @property {RunnerState} state    the runner's memory, below: shared, never copied
 */

/**
 * The entry for a channel that has just had its first activity: not yet marked as having anything
 * unseen (onMessage does that), and nothing considered yet.
 * @param {{id: string, isThread: boolean, parentId: string|null}} info   what policy.channelInfo() says of the channel the message was in
 * @param {string} guildId
 * @param {number} t   now
 * @returns {WatchedChannel}
 */
function newChannelEntry(info, guildId, t) {
  return { guildId: String(guildId), governedId: policy.governedChannelId(info), firstAt: t, burstAt: t, newestAt: t, dirty: false, seenThrough: null };
}

/**
 * @typedef {object} RunnerState
 * @property {Map<string, WatchedChannel>} channels
 * @property {Map<string, number>} blockedUntil
 * @property {Map<string, number>} starterNextAt
 * @property {Map<string, number>} starterLookedAt
 * @property {Map<string, number[]>} starterLooks
 * @property {Map<string, {count: number, at: number}>} starterFailures
 * @property {Function} complain
 * @property {{failed: Function, succeeded: Function, pausedAt: Function}} backoff
 */

/**
 * @param {object} options
 * @param {object} options.log   console-like: warn (for the complaints)
 * @returns {RunnerState}
 */
function createRunnerState({ log }) {
  return {
    // Channels that have had activity (a WatchedChannel each), by the id of the channel or thread the
    // messages were in (the "watched" id). Only allowlisted channels ever get an entry, so this is
    // bounded by the allowlists (and the threads under them, which are forgotten when idle).
    //   written: engagementWatch.js (onMessage adds one and marks it; forgetStale, nextDue and
    //            onChannelDeleted take them away; nextDue also marks one whose messages are all too old as seen),
    //            engagementRunner.js (a look clears the mark as it begins, sets it again when the same
    //            messages must be tried again, and advances seenThrough)
    //   read:    engagementWatch.js, engagementRunner.js (the look, and status), and the entry's server and
    //            governed channel by engagementAccess.js and engagementAct.js
    channels: new Map(),
    //   watched id -> until when Discord has told him to keep away
    //   written: engagementOutcomes.js (a refusal); engagementWatch.js (forgetStale drops it when it is up, onChannelDeleted)
    //   read:    engagementWatch.js (nextDue), engagementStarter.js (nextStarter)
    blockedUntil: new Map(),
    //   channel id -> the earliest time he may consider opening a conversation there again. Not a
    //   record of failures: every look at a silent channel sets it (to the starter silence, or sooner
    //   after a failure). It is the one thing here with several writers, so they are all listed:
    //   written: engagementRunner.js (evaluateStarter: the starter silence as a look begins; the
    //            retry wait after a failed read or model call; cleared when a mention interrupts the look),
    //            engagementStarter.js (postStarter: the retry ladder after a failed post),
    //            engagementWatch.js (forgetStale drops it when it is up, onChannelDeleted)
    //   read:    engagementStarter.js (nextStarter), engagementRunner.js (status)
    starterNextAt: new Map(),
    // The next three hold one small entry for each channel (or server) ever listed, so they are bounded by the
    // allowlists; forgetStale does not prune them. A starterLookedAt entry is a number that stays; a starterFailures
    // entry goes when a post goes out or the channel is deleted; a starterLooks list is cut to the last 24 hours
    // whenever it is added to.
    //   channel id -> when he last looked at it for a starter: the channels of a server take turns, longest wait first
    //   written: engagementRunner.js (evaluateStarter)   read: engagementStarter.js (nextStarter)
    starterLookedAt: new Map(),
    //   server id -> when he asked the model about a starter in the last 24 hours (a budget)
    //   written: engagementStarter.js (noteStarterLook)   read: engagementStarter.js (nextStarter)
    starterLooks: new Map(),
    //   channel id -> the run of starters he failed to post there: how many since the last one that went
    //   out, and when the latest failed. A run whose latest failure is older than a starter silence (and
    //   a little grace for a try that is late) is over, so a failure after a quiet day is a first one
    //   again; forgetStale cannot do that for it (starterNextAt, which would show the run, expires
    //   first). A post that went out starts the count over.
    //   written: engagementStarter.js (postStarter), engagementWatch.js (onChannelDeleted)   read: engagementStarter.js (postStarter)
    starterFailures: new Map(),
    complain: createComplainer({ log }),   // a warning, but the same one (by key) only once an hour. Used by: engagementRunner.js, engagementOutcomes.js
    backoff: createBackoff(),   // the pause after failed model calls. Written and read by: engagementOutcomes.js. Also read by: engagementRunner.js (status)
  };
}

module.exports = { createRunnerState, newChannelEntry };
