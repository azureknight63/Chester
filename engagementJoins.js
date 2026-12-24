/**
 * engagementJoins.js
 *
 * When a member counts as having just joined, for the two things that greet newcomers: the greeter
 * (engagementGreeter.js) and the memory notice (memoryNotice.js). Both have the same gap after a restart:
 * discord.js does not remember who was being held back by the server's membership screening, so a member
 * first seen then is judged by Discord's time for when they joined. Kept on the engagement side so that
 * the memory files may use it without engagement ever requiring a memory file.
 *
 * The rules they share are here, once: how recent is recent (joinedRecently), what a change of a member
 * says about the screening (screeningChange), and which server a member belongs to (guildIdOf).
 */

'use strict';

const { MINUTE_MS, DAY_MS } = require('./engagementLimits');

// How recently someone must have joined to be greeted when they are seen without knowing what came before (after a restart,
// discord.js does not remember who was held back by the screening). Members are held back until they accept the rules, and a
// newcomer is assumed to do that within a few days: three days covers a weekend away from the server and a restart or two.
// It is kept short because it is how far back a mistake can reach, for both greetings:
//   - the memory notice: a member who was already in the server when memory was switched on can be mistaken for a newcomer
//     (see the README) and sent the notice;
//   - the greeter: a member who joined in that time and was not welcomed then (greetings were off, say) is welcomed on their
//     next change of role or nickname after a restart, provided the record of welcomes on disk is sound and began before
//     they joined (coversJoin, engagementWelcomed.js).
// "A few days at most". This is a judgement, not something Discord says.
const RECENT_JOIN_DAYS = 3;
const RECENT_JOIN_MS = RECENT_JOIN_DAYS * DAY_MS;
const CLOCK_SKEW_MS = 5 * MINUTE_MS;     // how far ahead of this machine's clock a join time may be, before it is not believed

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

/**
 * What a change of a member says about the membership screening. Discord reports every role and nickname change of every
 * member the same way, so the answer is `null` for nearly all of them, and comes from two property reads.
 *   - 'passed'   they were held back and are not now: they have just joined in, the normal case.
 *   - 'unknown'  nothing is known of them before (`before` is null, or a partial member whose `pending` is null: after a
 *                restart, and chester.js passes null for a member that only just became available), so they may have passed the
 *                screening while the bot was away, or be anyone at all: only a member who joined recently counts.
 *   - null       still held back, or an ordinary change of a member who was not.
 * @returns {'passed'|'unknown'|null}
 */
function screeningChange(before, after) {
  if (after?.pending !== false) return null;
  if (before?.pending === true) return 'passed';
  return before?.pending === false ? null : 'unknown';
}

/** The id of the server a member belongs to, as text ('' when it cannot be told). */
const guildIdOf = (member) => String(member?.guild?.id ?? member?.guildId ?? '');

module.exports = { RECENT_JOIN_DAYS, RECENT_JOIN_MS, CLOCK_SKEW_MS, joinedRecently, screeningChange, guildIdOf };
