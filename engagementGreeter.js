/**
 * engagementGreeter.js
 *
 * Chester welcoming new members. It has its own switch per server (`/engage greet`, with a welcome
 * channel) and does not depend on the level: a server can have greetings and nothing else. It does
 * not follow quiet hours (a welcome is not "chatting") and is not held to the daily caps, but it is
 * limited so that a raid cannot turn it into a flood.
 *
 * How it works, and what it deliberately does not do:
 *
 *   - A join only *marks* its server: the member's id (nothing else about them) is put on a short
 *     waiting list, after checking that it is a person, not someone who opted out with /quiet, not
 *     still going through the server's membership screening, and that the server has greetings on.
 *     Joins are gathered for GATHER_MS and then welcomed together in ONE message (a member who
 *     passes screening a little later is welcomed then).
 *   - The message is "Welcome <names>!" followed by a sentence or two. The code writes the first
 *     part; the model, when it may be asked, writes only the second, and is never told who joined
 *     (so a name someone chose cannot steer it). When it may not be asked (a mention is being
 *     handled, it is resting after a failure, or no fast model is ready) or its answer is unusable,
 *     one of the fixed lines below is used instead: a newcomer is welcomed either way.
 *   - Nobody is pinged who has not just joined: the only mentions are those of the newcomers, at
 *     most MAX_NAMED of them, the rest are counted ("and 5 more").
 *   - The welcome goes only to the channel the administrator chose, if it is an ordinary
 *     (not age-restricted) text or announcement channel of that server where he can speak.
 *   - Limits: at most MAX_WAITING newcomers wait per server, and at most MAX_WELCOMES_PER_HOUR
 *     welcome messages per server; beyond that newcomers are not welcomed. Nothing is remembered
 *     about a member after their welcome, and nothing about them is logged.
 *   - Everything is checked again when the welcome is sent, because settings, opt-outs and
 *     membership change while joins are gathered.
 */

'use strict';

const { PermissionFlagsBits: Permission, ChannelType, MessageFlags } = require('discord.js');
const engagement = require('./engagement');
const judge = require('./engagementJudge');

const GATHER_MS = 2 * 60_000;           // joins are gathered this long, then welcomed together
const MAX_WAITING = 50;                 // newcomers kept waiting per server
const MAX_NAMED = 8;                    // newcomers mentioned in one welcome
const MAX_WELCOMES_PER_HOUR = 10;       // welcome messages per server
const HOUR_MS = 60 * 60_000;
const COMPLAINT_GAP_MS = HOUR_MS;       // the same complaint is logged at most this often
const WELCOME_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

/** Used when the model may not be asked, or did not give a usable answer. They name nobody. */
const FIXED_WELCOMES = Object.freeze([
  'There are no strangers here, only friends who have not yet been introduced.',
  'Come in, pull up a chair, and make the place your own; the kettle is always on.',
  'It is a pleasure to see a new face, and we shall try to be worth the trouble of your company.',
  'Be at home, and be as odd as you like; this is exactly the right place for it.',
  'We are glad you came. Take a seat, and do join in whenever you are ready.',
  'A small community is a very large thing, and we are glad to have you in ours.',
]);

const firstLine = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 200);

/** "<@1>", "<@1> and <@2>", "<@1>, <@2> and 3 more". */
function listOf(ids, more) {
  const parts = ids.map((id) => `<@${id}>`);
  if (more > 0) parts.push(`${more} more`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
}

/**
 * @param {object}   options
 * @param {object}   options.client      discord.js Client
 * @param {object}   [options.store]     engagement.js store (settings and opt-outs)
 * @param {Function} [options.ask]       async (messages) => the model's answer as text, or null when it must not or could not be asked
 * @param {Function} [options.enabled]   () => boolean: the ENGAGEMENT gate
 * @param {Function} [options.now]       () => epoch milliseconds
 * @param {object}   [options.log]       console-like: log, warn
 * @param {Function} [options.random]    () => a number from 0 up to 1 (Math.random by default)
 */
function createGreeter({
  client,
  store = engagement.getStore(),
  ask = async () => null,
  enabled = engagement.isEnabled,
  now = Date.now,
  log = console,
  random = Math.random,
} = {}) {
  // server id -> { ids: Set of member ids waiting, more: how many beyond MAX_WAITING, since: when the first one joined }
  const waiting = new Map();
  const welcomedAt = new Map();    // server id -> when each of its recent welcome messages was posted (the last hour)
  const complaints = new Map();    // what has been complained about, and when

  const complain = (key, message, t) => {
    if (t - (complaints.get(key) ?? -Infinity) < COMPLAINT_GAP_MS) return;
    complaints.set(key, t);
    log.warn(message);
  };

  /** A member joined, or finished the server's membership screening. Marks the server; does nothing else. */
  function onMemberAdd(member) {
    if (!enabled() || !member?.id || member.user?.bot || member.pending) return;
    const guildId = String(member.guild?.id ?? member.guildId ?? '');
    const { greet } = store.getGuild(guildId);   // an unknown or empty id has the defaults: greetings off
    if (!greet.on || !greet.channel || store.isOptedOut(member.id)) return;
    const entry = waiting.get(guildId) ?? { ids: new Set(), more: 0, since: now() };
    if (entry.ids.size < MAX_WAITING) entry.ids.add(String(member.id));
    else entry.more += 1;
    waiting.set(guildId, entry);
  }

  /** Someone who was held back by membership screening has passed it: that is when they join in. */
  function onMemberUpdate(before, after) {
    if (before?.pending === true && after?.pending === false) onMemberAdd(after);
  }

  /** The welcome channel, if it is one he may use: an ordinary text or announcement channel of this server, not age-restricted, where he can speak. */
  function welcomeChannel(guildId, channelId) {
    const channel = client.channels?.cache?.get(channelId);
    if (!channel || String(channel.guildId) !== guildId || !WELCOME_CHANNEL_TYPES.includes(channel.type) || channel.nsfw !== false) return null;
    const me = channel.guild?.members?.me ?? client.user;
    const allowed = channel.permissionsFor?.(me)?.has([Permission.ViewChannel, Permission.SendMessages]) === true;
    return allowed ? channel : null;
  }

  /** The words after "Welcome <names>!": the model's if it may be asked and answers well, else a fixed line. */
  async function welcomeWords(guild, channel, count) {
    let words = null;
    try {
      const answer = await ask(judge.buildGreetingPrompt({ guildName: guild?.name, channelName: channel.name, topic: channel.topic, count }));
      words = answer ? judge.parseGreeting(answer) : null;
    } catch (err) {
      log.warn(`[Engagement] Asking for a welcome failed; using a fixed one: ${firstLine(err)}`);
    }
    if (words) return words;
    const r = random();
    return FIXED_WELCOMES[Math.min(FIXED_WELCOMES.length - 1, Math.floor(r >= 0 ? r * FIXED_WELCOMES.length : 0))];
  }

  /** Welcomes the newcomers gathered for one server. Whatever happens, they are not tried again. */
  async function welcome(guildId, entry, t) {
    const { greet } = store.getGuild(guildId);
    if (!greet.on || !greet.channel) return 'not-greeted';
    const channel = welcomeChannel(guildId, greet.channel);
    if (!channel) {
      complain(`channel:${guildId}`, `[Engagement] The welcome channel ${greet.channel} cannot be used (gone, age-restricted, or no permission to speak); not welcoming anyone.`, t);
      return 'not-greeted';
    }
    const recent = (welcomedAt.get(guildId) ?? []).filter((at) => t - at < HOUR_MS);
    if (recent.length >= MAX_WELCOMES_PER_HOUR) return 'not-greeted';

    const guild = channel.guild ?? client.guilds?.cache?.get(guildId);
    const present = [...entry.ids].filter((id) => !store.isOptedOut(id) && guild?.members?.cache?.has?.(id) !== false);   // not opted out since, and not already gone
    const total = present.length + entry.more;
    if (total === 0) return 'not-greeted';
    const named = present.slice(0, MAX_NAMED);

    const words = await welcomeWords(guild, channel, total);
    try {
      await channel.send({
        content: `Welcome ${listOf(named, total - named.length)}! ${words}`,
        allowedMentions: { parse: [], users: named },
        flags: MessageFlags.SuppressEmbeds,
      });
    } catch (err) {
      complain(`send:${guildId}`, `[Engagement] The welcome in channel ${greet.channel} could not be sent: ${firstLine(err)}`, now());
      return 'not-greeted';
    }
    welcomedAt.set(guildId, [...recent, now()]);
    log.log(`[Engagement] Server ${guildId}: welcomed ${total} new member${total === 1 ? '' : 's'} in channel ${greet.channel}.`);
    return 'greeted';
  }

  /**
   * One turn: welcome the server whose newcomers have waited longest, if their time is up.
   * @returns {Promise<'nothing-due'|'greeted'|'not-greeted'>}
   */
  async function tick(t) {
    if (!enabled()) return 'nothing-due';
    let due = null;
    for (const [guildId, entry] of waiting) {
      if (t - entry.since >= GATHER_MS && (due === null || entry.since < due.entry.since)) due = { guildId, entry };
    }
    if (!due) return 'nothing-due';
    waiting.delete(due.guildId);
    return welcome(due.guildId, due.entry, t);
  }

  return {
    onMemberAdd,
    onMemberUpdate,
    tick,
    /** For the tests: how many servers have newcomers waiting. */
    status: () => ({ waiting: waiting.size }),
  };
}

module.exports = {
  GATHER_MS,
  MAX_WAITING,
  MAX_NAMED,
  MAX_WELCOMES_PER_HOUR,
  FIXED_WELCOMES,
  createGreeter,
};
