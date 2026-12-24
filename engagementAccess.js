/**
 * engagementAccess.js
 *
 * What he may do in a channel right now: what the policy says, going by the settings as they are
 * at the moment of asking (they are never cached, because an administrator can change them while a
 * look is under way), and what Discord has given him the permissions for. Nothing is written.
 */

'use strict';

const { PermissionFlagsBits: Permission } = require('discord.js');
const policy = require('./engagementPolicy');
const { selfOf, offLimitsThread } = require('./engagementChannel');

/** What he needs to read a channel: every behaviour asks for this. */
const READING = Object.freeze([Permission.ViewChannel, Permission.ReadMessageHistory]);

/**
 * @param {RunnerContext} ctx   what this part uses of it: client, store, governor and enabled
 * @returns {{allowedNow: Function, abilities: Function, mayStartIn: Function}}
 */
function createAccess({ client, store, governor, enabled }) {
  /** What Discord has given him in this channel (undefined when that cannot be told: nothing is then allowed). */
  const permissionsIn = (channel) => channel.permissionsFor?.(selfOf(channel.guild, client));

  /** Whether the policy lets him do something here at time t, going by the settings as they are right now. */
  function allowedNow(behaviour, channel, guildId, t) {
    if (offLimitsThread(channel)) return false;
    return policy.decide({
      enabled: enabled(),
      guild: store.getGuild(guildId),
      guildId,
      channel: policy.channelInfo(channel),
      behaviour,
      governor,
      date: new Date(t),
    }).ok;
  }

  /** What he may do in a channel right now: the policy, and what Discord has given him the permissions for. */
  function abilities(channel, entry, t) {
    const permissions = permissionsIn(channel);
    const has = (...flags) => permissions?.has(flags) === true;
    const writing = policy.channelInfo(channel).isThread ? Permission.SendMessagesInThreads : Permission.SendMessages;
    return {
      react: allowedNow('react', channel, entry.guildId, t) && has(...READING, Permission.AddReactions),
      chime: allowedNow('chime', channel, entry.guildId, t) && has(...READING, writing),
    };
  }

  /** Whether he may open a conversation in this channel now, as far as policy and permissions go. */
  function mayStartIn(channel, guildId, t) {
    if (!allowedNow('start', channel, guildId, t)) return false;
    return permissionsIn(channel)?.has([...READING, Permission.SendMessages]) === true;
  }

  return { allowedNow, abilities, mayStartIn };
}

module.exports = { createAccess };
