/**
 * engagementLimits.js
 *
 * The numbers and codes the runner works by, in one place: how often the timer looks, how long a
 * channel's chatting must have paused before it is looked at, how old a message may be, how long a
 * refusal is remembered, how many sayings a starter look shows the model; which providers
 * unprompted work may use; and which of Discord's refusals mean what. Nothing here does anything,
 * and nothing here reads the clock. (The pause after a failed model call is with the pause itself,
 * in engagementBackoff.js; how long a starter that failed to post waits before the next try is
 * with the starters, in engagementStarter.js.)
 */

'use strict';

// The time units, shared: the other modules that count in minutes, hours or days take them from here.
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Optional work uses only these, so it can never take OpenRouter's daily quota from people who mention him. */
const PROACTIVE_PROVIDERS = Object.freeze(['groq', 'cerebras']);
// max_tokens leaves room for a model that thinks before it answers (the answer itself is a few dozen
// tokens); a lower temperature than a chat reply, so the answer stays in the JSON shape asked for.
const LLM_OPTIONS = Object.freeze({ providers: PROACTIVE_PROVIDERS, skipResting: true, max_tokens: 1024, temperature: 0.7 });

const TICK_MS = 30_000;                       // how often the timer looks at the marked channels
const SETTLE_MS = 20_000;                     // a channel is looked at once its chatting has paused this long...
const SETTLE_LIMIT_MS = 2 * MINUTE_MS;        // ...or has gone on for this long
const FETCH_LIMIT = 12;                       // messages read from a channel per look
const MAX_TARGET_AGE_MS = 45 * MINUTE_MS;     // older messages are context at most: he does not react to last night
const IDLE_FORGET_MS = DAY_MS;                // a channel with no activity for this long is forgotten
const BLOCKED_MS = HOUR_MS;                   // a channel where Discord refused him is left alone for this long

const STARTER_SHORTLIST = 12;                          // sayings shown to the model per look
const STARTER_CONTEXT_MAX_AGE_MS = 7 * DAY_MS;         // only talk from the last week counts as "what they were talking about"
// How long a channel waits before a starter is tried there again after a starter look failed for a passing reason.
// After a failed read or a failed model call this is the whole wait; after a failed post it is the first step of the
// retry ladder, which doubles from here (retryAfterFailedPost, engagementStarter.js). A look that chose to say
// nothing waits longer: the level's starter silence.
const STARTER_RETRY_MS = 10 * MINUTE_MS;

// Discord's refusals that mean "not here, not now": the channel is left alone for BLOCKED_MS.
const CHANNEL_REFUSED = new Set([
  50001,    // Missing Access
  50013,    // Missing Permissions
  50083,    // Thread is archived
  160002,   // Cannot reply without permission to read message history
  160005,   // Thread is locked
  10003,    // Unknown Channel
]);
// Refusals about one message only: nothing is wrong with the channel, so the look carries on.
const MESSAGE_SKIPPED = new Set([
  10008,    // Unknown Message: deleted since it was read
  90001,    // Reaction blocked: that message's author has blocked him
  30010,    // The message already has the most distinct reactions Discord allows
]);

module.exports = {
  MINUTE_MS,
  HOUR_MS,
  DAY_MS,
  PROACTIVE_PROVIDERS,
  LLM_OPTIONS,
  TICK_MS,
  SETTLE_MS,
  SETTLE_LIMIT_MS,
  FETCH_LIMIT,
  MAX_TARGET_AGE_MS,
  IDLE_FORGET_MS,
  BLOCKED_MS,
  STARTER_SHORTLIST,
  STARTER_CONTEXT_MAX_AGE_MS,
  STARTER_RETRY_MS,
  CHANNEL_REFUSED,
  MESSAGE_SKIPPED,
};
