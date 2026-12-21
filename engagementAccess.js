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

/**
 * @param {object}   ctx
 * @param {object}   ctx.client     discord.js Client
 * @param {object}   ctx.store      engagement.js store (settings and opt-outs)
 * @param {object}   ctx.governor   engagementPolicy.js Governor (the caps)
 * @param {Function} ctx.enabled    () => boolean: the ENGAGEMENT gate
 * @returns {{allowedNow: Function, abilities: Function, mayStartIn: Function}}
 */
function createAccess({ client, store, governor, enabled }) {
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
    const permissions = channel.permissionsFor?.(selfOf(channel.guild, client));
    const has = (...flags) => permissions?.has(flags) === true;
    const reading = [Permission.ViewChannel, Permission.ReadMessageHistory];
    const writing = policy.channelInfo(channel).isThread ? Permission.SendMessagesInThreads : Permission.SendMessages;
    return {
      react: allowedNow('react', channel, entry.guildId, t) && has(...reading, Permission.AddReactions),
      chime: allowedNow('chime', channel, entry.guildId, t) && has(...reading, writing),
    };
  }

  /** Whether he may open a conversation in this channel now, as far as policy and permissions go. */
  function mayStartIn(channel, guildId, t) {
    if (!allowedNow('start', channel, guildId, t)) return false;
    const permissions = channel.permissionsFor?.(selfOf(channel.guild, client));
    return permissions?.has([Permission.ViewChannel, Permission.ReadMessageHistory, Permission.SendMessages]) === true;
  }

  return { allowedNow, abilities, mayStartIn };
}

module.exports = { createAccess };
