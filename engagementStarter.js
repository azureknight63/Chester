/**
 * engagementStarter.js
 *
 * The parts of opening a conversation in a channel that has gone quiet (the "start" behaviour of
 * the policy), apart from the look itself, which is in engagementRunner.js: which listed channel
 * is to be considered next (the one he has looked at least recently, so the channels of a server
 * take turns), the sayings shown to the model, how many such looks a server has had today, and
 * posting the saying and question the model chose, after checking everything again.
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
 * How long a channel waits before another starter is tried there, after its starter failed to post
 * `failures` times in a row: ten minutes, twice as long after each further failure, and never
 * longer than `ceilingMs`, the pause a look that chose silence has. A failed post is not a choice of
 * his, so it is not held back as long as one; but each try costs a model call, so it does not go on
 * at the same pace either.
 */
const retryAfterFailedPost = (failures, ceilingMs) => Math.min(STARTER_RETRY_MS * 2 ** (failures - 1), ceilingMs);

/**
 * @param {object}   ctx
 * @param {object}   ctx.client     discord.js Client
 * @param {object}   ctx.store      engagement.js store (settings and opt-outs)
 * @param {object}   ctx.governor   engagementPolicy.js Governor (the caps)
 * @param {string[]} [ctx.quotes]   the sayings to choose from (null: quote_library.json)
 * @param {Function} ctx.random     () => a number from 0 up to 1
 * @param {Function} ctx.now        () => epoch milliseconds
 * @param {object}   ctx.log        console-like: log
 * @param {object}   ctx.state      the runner's memory (engagementRunnerState.js): shared, not copied
 * @param {object}   handlers
 * @param {Function} handlers.mayStartIn    engagementAccess.js: whether he may open a conversation in a channel now
 * @param {Function} handlers.actionFailed  engagementOutcomes.js: what a failed Discord action means for the look
 * @returns {{nextStarter: Function, noteStarterLook: Function, shortlist: Function, postStarter: Function}}
 */
function createStarters(ctx, { mayStartIn, actionFailed }) {
  const { client, store, governor, quotes, random, now, log } = ctx;
  const { blockedUntil, starterNextAt, starterLookedAt, starterLooks, starterFailures } = ctx.state;

  /** How many times in the last 24 hours he has asked the model about a starter in this server. */
  const looksToday = (guildId, t) => (starterLooks.get(String(guildId)) ?? []).filter((at) => t - at < DAY_MS).length;

  function noteStarterLook(guildId, t) {
    const id = String(guildId);
    starterLooks.set(id, [...(starterLooks.get(id) ?? []).filter((at) => t - at < DAY_MS), t]);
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
        const last = lastActivityAt(channel);
        if (last === null || t - last < starterSilenceMs) continue;
        if (!mayStartIn(channel, guild.id, t)) continue;
        const lookedAt = starterLookedAt.get(watchedId) ?? 0;
        if (best === null || lookedAt < best.lookedAt) best = { guildId: String(guild.id), watchedId, channel, silenceMs: starterSilenceMs, lookedAt };
      }
    }
    return best;
  }

  /** Posts the saying and question the model chose, after checking everything again: the channel may have woken up, or settings changed, while it thought. */
  async function postStarter({ guildId, watchedId, channel, silenceMs, saying, rawQuestion, book, botId }) {
    const later = now();
    const last = lastActivityAt(channel);
    if (last === null || later - last < silenceMs || !mayStartIn(channel, guildId, later)) return 'said-nothing';
    const question = judge.cleanQuestion(rawQuestion, { names: book.names, botId });
    if (!question) return 'said-nothing';
    try {
      await channel.send({
        content: judge.formatStarter(saying, question),
        allowedMentions: { parse: [] },
        flags: MessageFlags.SuppressEmbeds,
      });
    } catch (err) {
      const failedAt = now();
      actionFailed(watchedId, err, failedAt);   // said once an hour, and a refusal also leaves the channel alone for an hour
      const failures = (starterFailures.get(watchedId) ?? 0) + 1;
      starterFailures.set(watchedId, failures);
      starterNextAt.set(watchedId, failedAt + retryAfterFailedPost(failures, silenceMs));   // sooner than the pause this look began with
      return 'post-failed';   // not counted against the caps: nothing was posted
    }
    starterFailures.delete(watchedId);   // the post went out: the next failure is a first one again, and the long pause set when this look began holds
    governor.record('start', { guildId, channelId: watchedId }, now());   // outside the try: the post happened, and a count that fails must not read as a failed post
    log.log(`[Engagement] Channel ${watchedId}: a conversation-starter.`);
    return 'started';
  }

  return { nextStarter, noteStarterLook, shortlist, postStarter };
}

module.exports = { createStarters, pickQuotes, loadLibrary, retryAfterFailedPost };
