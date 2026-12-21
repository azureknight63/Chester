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
 *     still going through the server's membership screening, not held back by AutoMod or a timeout,
 *     not welcomed in the last day, and that the server has greetings on. Joins are gathered for
 *     GATHER_MS and then welcomed together in ONE message (a member who passes screening a little
 *     later is welcomed then).
 *   - The message is "Welcome <names>!" followed by a sentence or two. The code writes the first
 *     part; the model, when it may be asked, writes only the second, and is never told who joined
 *     (so a name someone chose cannot steer it). When it may not be asked (a mention is being
 *     handled, it is resting after a failure, or no fast model is ready) or its answer is unusable,
 *     one of the fixed lines below is used instead: a newcomer is welcomed either way.
 *   - Nobody is pinged who has not just joined: the only mentions are those of the newcomers, at
 *     most MAX_NAMED of them; the rest are counted ("and 5 more").
 *   - The welcome goes only to the channel the administrator chose, if it is an ordinary
 *     (not age-restricted) text or announcement channel of that server where he can speak.
 *   - Limits: at most MAX_WAITING newcomers are kept waiting per server (the rest are only
 *     counted), and at most MAX_WELCOMES_PER_HOUR welcome messages are attempted per server, a
 *     failed attempt included. Newcomers who arrive while that limit is reached wait, and are
 *     welcomed together when it lifts.
 *   - What is remembered about a member is their id and the time of their welcome, in memory and
 *     for a day, so that leaving and rejoining does not earn another welcome. Nothing about a
 *     member is logged.
 *   - Everything is checked again after the model has answered, because settings, opt-outs and
 *     membership change while joins are gathered and while the model thinks.
 *
 * Whatever a turn of the greeter did is reported as one word (see `tick`).
 */

'use strict';

const { PermissionFlagsBits: Permission, ChannelType, GuildMemberFlags, MessageFlags } = require('discord.js');
const engagement = require('./engagement');
const judge = require('./engagementJudge');
const { firstLine, createComplainer, HOUR_MS } = require('./engagementLog');

const GATHER_MS = 2 * 60_000;           // joins are gathered this long, then welcomed together
const MAX_WAITING = 50;                 // newcomers kept waiting per server
const MAX_NAMED = 8;                    // newcomers mentioned in one welcome
const MAX_WELCOMES_PER_HOUR = 10;       // welcome messages attempted per server
const REMEMBER_WELCOMED_MS = 24 * HOUR_MS;   // someone welcomed this recently is not welcomed again
const WELCOME_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

/** Members whose name or profile AutoMod has quarantined: not people to name in a message everyone sees. */
const QUARANTINE_FLAGS = [
  GuildMemberFlags.AutomodQuarantinedUsernameOrGuildNickname,
  GuildMemberFlags.AutomodQuarantinedBio,
  GuildMemberFlags.AutoModQuarantinedGuildTag,
].filter((flag) => flag !== undefined);   // a flag that a later discord.js drops would make `any()` throw on `undefined`

/** Used when the model may not be asked, or did not give a usable answer. They name nobody. */
const FIXED_WELCOMES = Object.freeze([
  'There are no strangers here, only friends who have not yet been introduced.',
  'Come in, pull up a chair, and make the place your own; the kettle is always on.',
  'It is a pleasure to see a new face, and we shall try to be worth the trouble of your company.',
  'Be at home, and be as odd as you like; this is exactly the right place for it.',
  'We are glad you came. Take a seat, and do join in whenever you are ready.',
  'A small community is a very large thing, and we are glad to have you in ours.',
]);

/**
 * What a turn of the greeter did (null: nothing was due):
 *   'greeted'          a welcome was posted
 *   'send-failed'      Discord refused the post, or it failed
 *   'not-enabled'      greetings were switched off, or lost their channel, while the newcomers waited
 *   'channel-unusable' the welcome channel is gone, age-restricted, of another server, or he cannot speak in it
 *   'nobody-left'      everyone waiting has left, opted out, or been welcomed already
 * @typedef {'greeted'|'send-failed'|'not-enabled'|'channel-unusable'|'nobody-left'} GreeterResult
 */

/**
 * The newcomers of one server who are waiting to be welcomed.
 * @typedef {object} Waiting
 * @property {Set<string>} ids     their ids, at most MAX_WAITING of them
 * @property {number}      overflow  how many more joined after that (counted, never named)
 * @property {number}      firstAt   when the first of them joined
 */

/** Whether AutoMod has quarantined the member, or a moderator has timed them out. */
const heldBack = (member) => member?.flags?.any?.(QUARANTINE_FLAGS) === true || member?.isCommunicationDisabled?.() === true;

/**
 * An ordinary channel of this server where a welcome may go: text or announcement, not age-restricted.
 * (Not the rule for conversation-starters, which are for text channels only.)
 */
const isWelcomeChannel = (channel, guildId) =>
  Boolean(channel) && String(channel.guildId) === guildId && WELCOME_CHANNEL_TYPES.includes(channel.type) && channel.nsfw === false;

/**
 * "<@1>", "<@1> and <@2>", "<@1>, <@2> and 3 more".
 * @param {string[]} ids      the newcomers who are named; may be empty only if `unnamed` is not
 * @param {number}   unnamed  how many more there are
 */
function listOf(ids, unnamed) {
  const parts = ids.map((id) => `<@${id}>`);
  if (unnamed > 0) parts.push(`${unnamed} more`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
}

/**
 * @param {object}   options
 * @param {object}   options.client      discord.js Client
 * @param {object}   [options.store]     engagement.js store (settings and opt-outs)
 * @param {Function} [options.ask]       async (messages) => the model's answer as text, or null when it must not or could not be asked
 * @param {Function} [options.enabled]   () => boolean: the ENGAGEMENT gate
 * @param {Function} [options.now]       () => epoch milliseconds
 * @param {object}   [options.log]       console-like: log, warn, error
 * @param {Function} [options.random]    () => a number from 0 up to 1 (Math.random by default)
 * @returns {{onMemberAdd: Function, onMemberUpdate: Function, tick: Function, status: Function}}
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
  /** @type {Map<string, Waiting>} server id -> its newcomers */
  const waiting = new Map();
  const attemptedAt = new Map();   // server id -> when each of its welcome attempts of the last hour was made
  // server id -> (member id -> when welcomed), cut to the last day whenever it is added to. That is at most
  // MAX_NAMED ids for each of MAX_WELCOMES_PER_HOUR welcomes an hour, so it stays small.
  const welcomedAt = new Map();
  const complain = createComplainer({ log });

  const attemptsInLastHour = (guildId, t) => (attemptedAt.get(guildId) ?? []).filter((at) => t - at < HOUR_MS);
  const noteAttempt = (guildId, t) => attemptedAt.set(guildId, [...attemptsInLastHour(guildId, t), t]);
  const wasWelcomedRecently = (guildId, id, t) => {
    const at = welcomedAt.get(guildId)?.get(id);
    return at !== undefined && t - at < REMEMBER_WELCOMED_MS;
  };
  function rememberWelcomed(guildId, ids, t) {
    const kept = [...(welcomedAt.get(guildId) ?? [])].filter(([, at]) => t - at < REMEMBER_WELCOMED_MS);
    welcomedAt.set(guildId, new Map([...kept, ...ids.map((id) => [id, t])]));
  }

  /** A member joined, or finished the server's membership screening. Marks the server; does nothing else. */
  function onMemberAdd(member) {
    try {
      if (!enabled() || !member?.id || member.user?.bot || member.pending || heldBack(member)) return;
      const guildId = String(member.guild?.id ?? member.guildId ?? '');
      const id = String(member.id);
      const { greet } = store.getGuild(guildId);   // an unknown or empty id has the defaults: greetings off
      if (!greet.on || !greet.channel || store.isOptedOut(id) || wasWelcomedRecently(guildId, id, now())) return;
      const entry = waiting.get(guildId) ?? { ids: new Set(), overflow: 0, firstAt: now() };
      if (entry.ids.has(id)) return;
      if (entry.ids.size < MAX_WAITING) entry.ids.add(id);
      else entry.overflow += 1;
      waiting.set(guildId, entry);
    } catch (err) {
      log.error('[Engagement] Could not take note of a new member:', firstLine(err));
    }
  }

  /**
   * Someone who was held back by membership screening has passed it: that is when they join in.
   * discord.js only reports this for a member it had cached while they were pending, so someone
   * who passes screening after a restart, before ever being seen again, is not welcomed.
   */
  function onMemberUpdate(before, after) {
    if (before?.pending === true && after?.pending === false) onMemberAdd(after);
  }

  /** The welcome channel, if he may use it: an ordinary channel of this server where he can speak. */
  function welcomeChannel(guildId, channelId) {
    const channel = client.channels?.cache?.get(channelId);
    if (!isWelcomeChannel(channel, guildId)) return null;
    const me = channel.guild?.members?.me ?? client.user;
    if (me?.isCommunicationDisabled?.()) return null;   // a timed-out bot cannot post, though the channel's permissions say he can
    const canSpeak = channel.permissionsFor?.(me)?.has([Permission.ViewChannel, Permission.SendMessages]) === true;
    return canSpeak ? channel : null;
  }

  /**
   * Whether a newcomer may be welcomed now: not opted out, not welcomed already, still in the
   * server, and not held back. When the server's member list cannot say whether they are there, they are assumed to be.
   */
  function stillWelcome(guild, guildId, id, t) {
    if (store.isOptedOut(id) || wasWelcomedRecently(guildId, id, t)) return false;
    const members = guild?.members?.cache;
    return members?.has?.(id) !== false && !heldBack(members?.get?.(id));
  }

  /**
   * Settings, channel and newcomers as they are right now: what a welcome needs, or the result
   * that says why there is none.
   * @returns {{result: GreeterResult} | {channel: object, guild: object, present: string[], total: number}}
   */
  function prepare(guildId, entry, t) {
    const { greet } = store.getGuild(guildId);
    if (!greet.on || !greet.channel) return { result: 'not-enabled' };
    const channel = welcomeChannel(guildId, greet.channel);
    if (!channel) {
      complain(`channel:${guildId}`, `[Engagement] The welcome channel ${greet.channel} cannot be used (gone, age-restricted, or no permission to speak); not welcoming anyone.`, t);
      return { result: 'channel-unusable' };
    }
    const guild = channel.guild ?? client.guilds?.cache?.get(guildId);
    const present = [...entry.ids].filter((id) => stillWelcome(guild, guildId, id, t));
    // The ones only counted cannot be checked, so they are not welcomed when nobody who can be named is left.
    if (present.length === 0) return { result: 'nobody-left' };
    return { channel, guild, present, total: present.length + entry.overflow };
  }

  const fixedWelcome = () => {
    const roll = random();
    const index = roll >= 0 ? Math.floor(roll * FIXED_WELCOMES.length) : 0;   // NaN and negative: the first
    return FIXED_WELCOMES[Math.min(index, FIXED_WELCOMES.length - 1)];
  };

  /** The words after "Welcome <names>!": the model's if it may be asked and answers well, else a fixed line. */
  async function welcomeWords(guild, channel, count) {
    let answer = null;
    let words = null;
    try {
      answer = await ask(judge.buildGreetingPrompt({ guildName: guild?.name, channelName: channel.name, topic: channel.topic, count }));
      words = answer ? judge.parseGreeting(answer) : null;
    } catch (err) {
      complain('ask-failed', `[Engagement] Asking for a welcome failed; using a fixed one: ${firstLine(err)}`, now());
    }
    if (answer && !words) complain('unusable-welcome', '[Engagement] The welcome the model wrote could not be used; using a fixed one.', now());
    return words ?? fixedWelcome();
  }

  /** Welcomes the newcomers gathered for one server. Whatever happens, they are not tried again. */
  async function welcome(guildId, entry, t) {
    const first = prepare(guildId, entry, t);
    if (first.result) return first.result;
    noteAttempt(guildId, t);   // counted whatever comes of it, so a channel that refuses us is not tried (and the model asked) every two minutes

    const words = await welcomeWords(first.guild, first.channel, first.total);

    // The model can take a long while: settings, opt-outs and membership may have changed meanwhile.
    const last = prepare(guildId, entry, now());
    if (last.result) return last.result;
    const named = last.present.slice(0, MAX_NAMED);
    try {
      await last.channel.send({
        content: `Welcome ${listOf(named, last.total - named.length)}! ${words}`,
        allowedMentions: { parse: [], users: named },
        flags: MessageFlags.SuppressEmbeds,
      });
    } catch (err) {
      complain(`send:${guildId}`, `[Engagement] The welcome in channel ${last.channel.id} could not be sent: ${firstLine(err)}`, now());
      return 'send-failed';
    }
    rememberWelcomed(guildId, named, now());
    log.log(`[Engagement] Server ${guildId}: welcomed ${last.total} new member${last.total === 1 ? '' : 's'} in channel ${last.channel.id}.`);
    return 'greeted';
  }

  /**
   * One turn: welcome the server whose newcomers have waited longest, if their time is up and it
   * has not used its welcomes for the hour (then they wait, and are welcomed together later).
   * @returns {Promise<GreeterResult|null>} null when nothing was due
   */
  async function tick(t) {
    if (!enabled()) return null;
    let due = null;
    for (const [guildId, entry] of waiting) {
      if (t - entry.firstAt < GATHER_MS || attemptsInLastHour(guildId, t).length >= MAX_WELCOMES_PER_HOUR) continue;
      if (due === null || entry.firstAt < due.entry.firstAt) due = { guildId, entry };
    }
    if (!due) return null;
    waiting.delete(due.guildId);
    return welcome(due.guildId, due.entry, t);
  }

  return {
    onMemberAdd,
    onMemberUpdate,
    tick,
    /** For the tests: how many servers have newcomers waiting. */
    status: () => ({ servers: waiting.size }),
  };
}

module.exports = {
  QUARANTINE_FLAGS,
  GATHER_MS,
  MAX_WAITING,
  MAX_NAMED,
  MAX_WELCOMES_PER_HOUR,
  REMEMBER_WELCOMED_MS,
  FIXED_WELCOMES,
  createGreeter,
};
