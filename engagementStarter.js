/**
 * engagementStarter.js
 *
 * The parts of opening a conversation in a channel that has gone quiet (the "start" behaviour of
 * the policy), apart from the look itself, which is in engagementRunner.js: which listed channel
 * is to be considered next (the one he has looked at least recently, so the channels of a server
 * take turns), the sayings shown to the model, how many such looks a server has had today, and
 * posting the saying and question the model chose, after checking everything again.
 *
 * Of the runner's memory (engagementRunnerState.js, which says who else writes what) this part
 * writes starterLooks, and, after a post that failed, starterNextAt (when the channel may be tried
 * again) and starterFailures (the run of failed posts that wait is worked out from: see
 * retryAfterFailedPost).
 */

'use strict';

const { MessageFlags } = require('discord.js');
const policy = require('./engagementPolicy');
const judge = require('./engagementJudge');
const { isStarterChannel, lastActivityAt } = require('./engagementChannel');
const { STARTER_SHORTLIST, STARTER_RETRY_MS, DAY_MS } = require('./engagementLimits');

/** The library's quote file (`require` keeps it after the first read). */
const loadLibrary = () => require('./quote_library.json');

/** `count` different usable sayings from `library`, chosen at random (`random` returns a number from 0 up to 1). */
function pickQuotes(library, count, random) {
  const pool = (Array.isArray(library) ? library : []).filter(judge.usableQuote);
  const chosen = Math.min(count, pool.length);
  // A partial shuffle: each of the first `chosen` places is filled by swapping in a random entry from the rest.
  for (let i = 0; i < chosen; i++) {
    const r = random();
    const fraction = r >= 0 ? r : 0;   // not a number, or negative: the first entry
    const j = Math.min(pool.length - 1, i + Math.floor(fraction * (pool.length - i)));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, chosen);
}

/**
 * The retry ladder: how long a channel waits before another starter is tried there, after its
 * starter failed to post `failures` times in a row (the failed posts since the last one that went
 * out, so long as they follow one another: see failedPostsInARow). The first wait is
 * STARTER_RETRY_MS, each further failure doubles it, and it never goes beyond `ceilingMs`, the
 * starter silence (the wait after a look that chose to say nothing). A failed post is not a choice
 * of his, so it is not held back as long as one; but each try costs a model call, so it does not go
 * on at the same pace either. A number that is not a finite one (a wait of NaN would switch the
 * pause off) gives the first wait.
 */
function retryAfterFailedPost(failures, ceilingMs) {
  if (!Number.isFinite(failures) || !Number.isFinite(ceilingMs)) return STARTER_RETRY_MS;
  return Math.min(STARTER_RETRY_MS * 2 ** (failures - 1), ceilingMs);
}

/**
 * How many starters in a row have failed to post in a channel, going by the run kept for it (an
 * entry of starterFailures: the count, and when the latest failed), as of time t; 0 when there is
 * no run or it is over. A run is over once its latest failure is older than the starter silence,
 * the longest wait the ladder sets: a failure after that is a first one again (a quiet day, or a
 * long stay in quiet hours, has broken the "in a row"). A try that comes on schedule is a little
 * late (a turn of the timer, a model call), so STARTER_RETRY_MS is allowed on top; without it a
 * channel waiting at the ceiling would start the ladder over at every try.
 */
const failedPostsInARow = (run, t, silenceMs) => (run && t - run.at <= silenceMs + STARTER_RETRY_MS ? run.count : 0);

/** Whether a channel is known to have been silent for at least `silenceMs` at time `t`. */
function silentEnough(channel, silenceMs, t) {
  const last = lastActivityAt(channel);
  return last !== null && t - last >= silenceMs;
}

/**
 * @param {RunnerContext} ctx   what this part uses of it: client, store, governor, quotes, random, now, log and state
 * @param {object}   handlers
 * @param {Function} handlers.mayStartIn    engagementAccess.js: whether he may open a conversation in a channel now
 * @param {Function} handlers.actionFailed  engagementOutcomes.js: what a failed Discord action means for the look
 * @returns {{nextStarter: Function, noteStarterLook: Function, shortlist: Function, postStarter: Function}}
 */
function createStarters(ctx, { mayStartIn, actionFailed }) {
  const { client, store, governor, quotes, random, now, log } = ctx;
  const { blockedUntil, starterNextAt, starterLookedAt, starterLooks, starterFailures } = ctx.state;

  /** The times in the last 24 hours that he asked the model about a starter in this server. */
  const recentLooks = (guildId, t) => (starterLooks.get(String(guildId)) ?? []).filter((at) => t - at < DAY_MS);

  /** How many times in the last 24 hours he has asked the model about a starter in this server. */
  const looksToday = (guildId, t) => recentLooks(guildId, t).length;

  function noteStarterLook(guildId, t) {
    starterLooks.set(String(guildId), [...recentLooks(guildId, t), t]);
  }

  /** A dozen usable sayings at random, from the list given to the runner or else the quote library. */
  const shortlist = () => pickQuotes(quotes ?? loadLibrary(), STARTER_SHORTLIST, random);

  /**
   * A listed channel that has been silent long enough for him to open a conversation in, and where
   * he may; or null. Of the channels that qualify, the one he has looked at least recently, so that
   * a channel that keeps failing, or the first on a long list, cannot use up every turn.
   */
  function nextStarter(t) {
    let best = null;
    for (const guild of client.guilds?.cache?.values?.() ?? []) {
      const settings = store.getGuild(guild.id);
      if (!policy.levelAllows(settings.level, 'start')) continue;   // nothing below is looked up for servers at other levels
      const { starterSilenceMs, starterLooksPerDay } = policy.rulesFor(settings.level);
      if (looksToday(guild.id, t) >= starterLooksPerDay) continue;
      for (const watchedId of settings.channels) {
        if ((blockedUntil.get(watchedId) ?? 0) > t || (starterNextAt.get(watchedId) ?? 0) > t) continue;
        const channel = client.channels.cache.get(watchedId);
        if (!isStarterChannel(channel, guild.id)) continue;
        if (!silentEnough(channel, starterSilenceMs, t)) continue;
        if (!mayStartIn(channel, guild.id, t)) continue;
        const lookedAt = starterLookedAt.get(watchedId) ?? 0;
        if (best === null || lookedAt < best.lookedAt) best = { guildId: String(guild.id), watchedId, channel, silenceMs: starterSilenceMs, lookedAt };
      }
    }
    return best;
  }

  /**
   * Posts the saying and question the model chose, after checking everything again: the channel may
   * have woken up, or settings changed, while it thought. Resolves to
   *   'started'      it went out, and is counted against the caps
   *   'post-failed'  Discord refused it or it failed: nothing is counted, and starterNextAt and
   *                  starterFailures say when the retry ladder tries this channel again
   *   'said-nothing' it was not attempted: the channel woke up, he may not post there any more, someone the
   *                  model was shown has since opted out, or the question was not fit to post
   * (A post that Discord delivered but whose call threw all the same, a timeout say, is not counted.)
   *
   * @returns {Promise<'started'|'post-failed'|'said-nothing'>}
   * @throws whatever governor.record throws (it is strict: see the Governor in engagementPolicy.js). The
   *         count is deliberately outside the try, so that a count that fails does not read as a failed
   *         post, and the error is not swallowed: it leaves postStarter and the look, and the timer logs it.
   */
  async function postStarter({ guildId, watchedId, channel, silenceMs, saying, rawQuestion, book, botId }) {
    const later = now();
    if (!silentEnough(channel, silenceMs, later) || !mayStartIn(channel, guildId, later)) return 'said-nothing';
    // Someone whose words or name the model was shown may have run /quiet while it thought: what it wrote may come from them.
    if ([...book.names.keys()].some((id) => store.isOptedOut(id))) return 'said-nothing';
    const question = judge.cleanQuestion(rawQuestion, { names: book.names, botId });
    if (!question) return 'said-nothing';
    // The only way out of this catch is the return, which skips the count below the try: a failed post is never counted.
    try {
      await channel.send({
        content: judge.formatStarter(saying, question),
        allowedMentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds,
      });
    } catch (err) {
      const failedAt = now();
      actionFailed(watchedId, err, failedAt);   // complained about at most once an hour, and a refusal also leaves the channel alone for an hour
      const failures = failedPostsInARow(starterFailures.get(watchedId), failedAt, silenceMs) + 1;
      starterFailures.set(watchedId, { count: failures, at: failedAt });
      starterNextAt.set(watchedId, failedAt + retryAfterFailedPost(failures, silenceMs));   // no later than silenceMs from this failure, and sooner until the ladder reaches that
      return 'post-failed';   // not counted against the caps: nothing was posted
    }
    starterFailures.delete(watchedId);   // the post went out: the next failure is a first one again, and the long pause set when this look began holds
    governor.record('start', { guildId, channelId: watchedId }, now());   // outside the try: the post happened, and a count that fails must not read as a failed post
    log.log(`[Engagement] Channel ${watchedId}: a conversation-starter.`);
    return 'started';
  }

  return { nextStarter, noteStarterLook, shortlist, postStarter };
}

module.exports = { createStarters, pickQuotes, retryAfterFailedPost };
