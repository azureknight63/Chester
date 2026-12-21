/**
 * engagementJoins.js
 *
 * When a member counts as having just joined, for the two things that greet newcomers: the greeter
 * (engagementGreeter.js) and the memory notice (memoryNotice.js). Both have the same gap after a restart:
 * discord.js does not remember who was being held back by the server's membership screening, so a member
 * first seen then is judged by Discord's time for when they joined. Kept on the engagement side so that
 * the memory files may use it without engagement ever requiring a memory file.
 */

'use strict';

// How recently someone must have joined to be told when they are seen without knowing what came before (after a restart, discord.js
// does not remember who was held back by the screening). Members are held back until they accept the rules, and a newcomer is
// assumed to do that within a few days: three days covers a weekend away from the server and a restart or two. It is kept short
// because it is also how far back a member who was already in the server when memory was switched on can be mistaken for a
// newcomer (see the README): "a few days at most". This is a judgement, not something Discord says.
const RECENT_JOIN_DAYS = 3;
const RECENT_JOIN_MS = RECENT_JOIN_DAYS * 24 * 60 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;        // how far ahead of this machine's clock a join time may be, before it is not believed

/**
 * Whether Discord's time for when a member joined says they are new at `t`: at most RECENT_JOIN_MS ago. Nothing else is asked of
 * the clock, so a member whose join time is not known (a partial member has none) is not new, and nor is one whose time is further
 * ahead than a clock could be out.
 */
function joinedRecently(member, t) {
  const joined = member?.joinedTimestamp;
  if (!Number.isFinite(joined)) return false;
  const age = t - joined;
  return age >= -CLOCK_SKEW_MS && age <= RECENT_JOIN_MS;
}

module.exports = { RECENT_JOIN_DAYS, RECENT_JOIN_MS, CLOCK_SKEW_MS, joinedRecently };
