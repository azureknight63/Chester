/**
 * engagementChannel.js
 *
 * What the runner can tell about a Discord message, thread or channel by looking at it: whether a
 * message is for Chester, whether a person wrote it, whether a thread is off limits, which of some
 * messages is the newest, when a snowflake id was made, when a channel last had anything said in
 * it, whether it is a place to strike up a chat. Plain functions of what they are given: no state,
 * no clock, no network, and no settings (those are the runner's).
 */

'use strict';

const { ChannelType } = require('discord.js');

const DISCORD_EPOCH = 1420070400000n;                  // a snowflake id holds the time it was made, counted from here
const SNOWFLAKE_SHAPE = /^\d{5,25}$/;                  // an id that BigInt can read (a malformed one must not throw)

/** Chester as a member of the guild (a user object when that is not cached). */
const selfOf = (guild, client) => guild?.members?.me ?? client.user;

/**
 * Whether a message is for Chester (or for everyone), and so not his to react to unprompted. When
 * it cannot be told, it counts as addressed to him: he stays out of it.
 */
function isAddressed(message, client) {
  const me = selfOf(message.guild, client);
  if (!me || typeof message.mentions?.has !== 'function') return true;
  const content = typeof message.content === 'string' ? message.content : '';
  return message.mentions.has(me) || content.includes('@everyone') || content.includes('@here');
}

/** A message a person wrote: it has an author who is not a bot, and it is not a webhook post or a system message. */
const isPerson = (message) => Boolean(message?.author) && !message.author.bot && !message.webhookId && !message.system;

/** Threads he stays out of: private ones (the administrator listed the parent, not those), and locked or archived ones. */
function offLimitsThread(channel) {
  if (channel?.isThread?.() !== true) return false;
  return channel.type === ChannelType.PrivateThread || channel.locked === true || channel.archived === true;
}

const isNewer = (id, than) => BigInt(id) > BigInt(than);

/** When a snowflake id was made (epoch milliseconds). */
const snowflakeTime = (id) => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);

/** The newest of some messages, by id (ids are snowflakes: later ones are bigger); null if there are none. */
const newestMessage = (messages) => messages.reduce((best, m) => (best === null || isNewer(m.id, best.id) ? m : best), null);
const newestId = (messages) => newestMessage(messages)?.id ?? null;

/** A text channel of this server that he can read: not a thread, forum or announcement channel, which are no place to strike up a chat. */
const isStarterChannel = (channel, guildId) => channel?.type === ChannelType.GuildText
  && String(channel.guildId) === String(guildId)
  && typeof channel.messages?.fetch === 'function';

/**
 * When a channel last had anything said in it, from the id of its last message (or when it was
 * made, if it has none), or later if one of its threads is newer: a message in a thread does not
 * count as the parent's last message. Null if unknown.
 */
function lastActivityAt(channel) {
  let latest = null;
  if (SNOWFLAKE_SHAPE.test(String(channel.lastMessageId ?? ''))) latest = snowflakeTime(channel.lastMessageId);
  else if (Number.isFinite(channel.createdTimestamp)) latest = channel.createdTimestamp;
  if (latest === null) return null;
  for (const thread of channel.threads?.cache?.values?.() ?? []) {
    if (SNOWFLAKE_SHAPE.test(String(thread.lastMessageId ?? ''))) latest = Math.max(latest, snowflakeTime(thread.lastMessageId));
  }
  return latest;
}

module.exports = {
  selfOf,
  isAddressed,
  isPerson,
  offLimitsThread,
  isNewer,
  snowflakeTime,
  newestMessage,
  newestId,
  isStarterChannel,
  lastActivityAt,
};
