/**
 * engagementWatch.js
 *
 * Which channels have something to look at, and which is next: the part of the runner that notices
 * activity (a message only marks its channel; nothing about its content is kept), forgets channels
 * that are idle, deleted or no longer listed, and picks the channel that has waited longest and is
 * ready. It does not read a channel and never calls the model; the looks themselves are in
 * engagementRunner.js. The channels, and what an entry of them holds (a WatchedChannel), are in
 * engagementRunnerState.js, which also says which parts write and read each of the runner's maps.
 */

'use strict';

const policy = require('./engagementPolicy');
const { firstLine } = require('./engagementLog');
const { isAddressed, isPerson, offLimitsThread } = require('./engagementChannel');
const { newChannelEntry } = require('./engagementRunnerState');
const { SETTLE_MS, SETTLE_LIMIT_MS, MAX_TARGET_AGE_MS, IDLE_FORGET_MS } = require('./engagementLimits');

/**
 * @param {RunnerContext} ctx   what this part uses of it: client, store, governor, enabled, now, log and state (the channels, the refusals,
 *                                     the starter pauses, and the runs of failed starters, which a deleted channel takes with it)
 * @param {object}   access             engagementAccess.js: what he may do in a channel now
 * @param {Function} access.abilities
 * @returns {{onMessage: Function, onChannelDeleted: Function, forgetStale: Function, nextDue: Function}}
 */
function createWatcher(ctx, { abilities }) {
  const { client, store, governor, enabled, now, log } = ctx;
  const { channels, blockedUntil, starterNextAt, starterFailures } = ctx.state;

  // -- noticing activity ------------------------------------------------------

  /** A message arrived. Cheap, and it remembers nothing about what was said. */
  function onMessage(message) {
    try {
      if (!enabled() || !message.guildId || !isPerson(message)) return;
      if (isAddressed(message, client)) return;
      const guild = store.getGuild(message.guildId);
      if (!policy.levelAllows(guild.level, 'react')) return;   // every level that does anything includes reacting
      if (offLimitsThread(message.channel)) return;
      const info = policy.channelInfo(message.channel);
      if (policy.channelVerdict(guild, info) !== null) return;
      if (store.isOptedOut(message.author.id)) return;

      const t = now();
      let entry = channels.get(info.id);
      if (!entry) {
        entry = newChannelEntry(info, message.guildId, t);
        channels.set(info.id, entry);
      }
      // A burst is chatting with no pause of SETTLE_MS in it: only the current one counts against SETTLE_LIMIT_MS.
      if (!entry.dirty || t - entry.newestAt >= SETTLE_MS) entry.burstAt = t;
      if (!entry.dirty) {
        entry.dirty = true;
        entry.firstAt = t;
      }
      entry.newestAt = t;
    } catch (err) {
      log.error('[Engagement] Could not take note of a message:', firstLine(err));
    }
  }

  /** A channel or thread was deleted: stop watching it, take a deleted channel off its server's list, and forget it as the welcome channel. */
  function onChannelDeleted(channel) {
    const id = String(channel?.id ?? '');
    channels.delete(id);
    blockedUntil.delete(id);
    starterNextAt.delete(id);
    starterFailures.delete(id);
    if (!channel?.guildId || !id) return;
    try {
      store.removeChannel(channel.guildId, id);   // a thread is not on any list: that changes nothing
      // Greetings stay on, as the admin left them, but they have no channel until one is chosen (/engage status says so).
      if (store.getGuild(channel.guildId).greet.channel === id) store.setGreet(channel.guildId, { channel: null });
    } catch (err) {
      log.warn('[Engagement] Could not take a deleted channel off the list:', firstLine(err));
    }
  }

  // -- deciding what to look at -----------------------------------------------

  /**
   * Forgets channels that are idle or no longer on their server's list, and refusals and starter
   * pauses that are up. It leaves the runs of failed starters (starterFailures) alone, on purpose: a
   * run is needed when the next try fails, which is after the pause it set has ended and been forgotten
   * here, so forgetting the run with the pause would stop the waits from ever growing.
   */
  function forgetStale(t) {
    for (const [id, entry] of channels) {
      const listed = store.getGuild(entry.guildId).channels.includes(entry.governedId);
      if (!listed || (!entry.dirty && t - entry.newestAt > IDLE_FORGET_MS)) channels.delete(id);
    }
    dropExpired(blockedUntil, t);
    dropExpired(starterNextAt, t);
  }

  /** Takes out of a map of `id -> until when` what is up at time `t`. */
  function dropExpired(map, t) {
    for (const [id, until] of map) {
      if (until <= t) map.delete(id);
    }
  }

  /**
   * The channel that has waited longest and is ready to be looked at, or null: its watched id, the
   * discord.js channel and its entry. It also tidies as it goes: a channel that is no longer cached is
   * forgotten, and one whose messages are all too old to answer is marked as looked at.
   * @returns {{watchedId: string, channel: object, entry: WatchedChannel}|null}
   */
  function nextDue(t) {
    const waiting = [...channels.entries()].filter(([, e]) => e.dirty).sort(([, a], [, b]) => a.firstAt - b.firstAt);
    for (const [watchedId, entry] of waiting) {
      const chatting = t - entry.newestAt < SETTLE_MS && t - entry.burstAt < SETTLE_LIMIT_MS;
      if (chatting || (blockedUntil.get(watchedId) ?? 0) > t) continue;
      if (t - entry.newestAt > MAX_TARGET_AGE_MS) {
        entry.dirty = false;   // everything there is too old to answer
        continue;
      }
      const channel = client.channels.cache.get(watchedId);
      if (!channel) {
        channels.delete(watchedId);
        continue;
      }
      const level = store.getGuild(entry.guildId).level;
      if (!governor.evaluationDue({ channelId: entry.governedId, level }, t)) continue;
      const can = abilities(channel, entry, t);
      if (can.react || can.chime) return { watchedId, channel, entry };
    }
    return null;
  }

  return { onMessage, onChannelDeleted, forgetStale, nextDue };
}

module.exports = { createWatcher };
