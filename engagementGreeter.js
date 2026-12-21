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
 *   - What is remembered about a member is their id and the time of their welcome (written down
 *     just before it is posted, and taken back if the post fails), so that leaving and rejoining within a day does not earn another
 *     welcome. When the settings are kept on disk this record is too, beside them
 *     (engagement.welcomed.json), for KEEP_WELCOMED_MS (a little over three days) and at most
 *     MAX_WELCOMED_KEPT of them, so that it outlasts a restart (see the late path below). Nothing
 *     about a member is logged.
 *   - After a restart discord.js has no record of who was still in the membership screening, so a
 *     member who passes it then is reported without anything known of before (as "available", or
 *     an update from a partial member). Such a member is welcomed (through onMemberAdd, so every
 *     rule above applies) only if they joined recently (the privacy notice's window and join-time
 *     check, engagementJoins.joinedRecently), joined after the record of welcomes began to be kept
 *     (`since`: an earlier run, or an older version, may have welcomed them without writing it
 *     down), and are not in that record. While the record is not on disk, or cannot be read or
 *     written, there is no late path at all: a missed welcome is better than a second one.
 *   - Everything is checked again after the model has answered, because settings, opt-outs and
 *     membership change while joins are gathered and while the model thinks.
 *
 * Whatever a turn of the greeter did is reported as one word (see `tick`).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { PermissionFlagsBits: Permission, ChannelType, GuildMemberFlags, MessageFlags } = require('discord.js');
const engagement = require('./engagement');
const { RECENT_JOIN_MS, CLOCK_SKEW_MS, joinedRecently } = require('./engagementJoins');
const judge = require('./engagementJudge');
const { firstLine, createComplainer, HOUR_MS } = require('./engagementLog');

const GATHER_MS = 2 * 60_000;           // joins are gathered this long, then welcomed together
const MAX_WAITING = 50;                 // newcomers kept waiting per server
const MAX_NAMED = 8;                    // newcomers mentioned in one welcome
const MAX_WELCOMES_PER_HOUR = 10;       // welcome messages attempted per server
const REMEMBER_WELCOMED_MS = 24 * HOUR_MS;   // someone welcomed this recently is not welcomed again
const WELCOME_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
// How long a welcome is remembered: long enough to stop a second one for a rejoin, and for anyone a late
// path could still find (they joined at most RECENT_JOIN_MS ago, so they were welcomed since then).
const KEEP_WELCOMED_MS = Math.max(REMEMBER_WELCOMED_MS, RECENT_JOIN_MS + CLOCK_SKEW_MS);
// How many welcomes are remembered at most (the cap is about 80 an hour per server). When the oldest has to
// go, `since` moves up to its time, so that nobody whose welcome was forgotten can be welcomed again.
const MAX_WELCOMED_KEPT = 20_000;
const WELCOMED_FILE_VERSION = 1;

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

/** Where the record of welcomes is kept: beside the settings file (engagement.json -> engagement.welcomed.json), or nowhere. */
function welcomedFileFor(settingsFile) {
  if (!settingsFile) return null;
  const { dir, name } = path.parse(settingsFile);
  return path.join(dir, `${name}.welcomed.json`);
}

/**
 * The record of who was welcomed when, kept in memory and, given a file, on disk. Read on first use.
 * `since` is when it began to be kept on disk: anyone who joined before that may have been welcomed without
 * it being written down. A file that cannot be understood is started afresh (with `since` now, so nothing
 * it held can lead to a second welcome); one that cannot be read, or written, turns the late path off.
 */
function createWelcomedRecord({ file, now, log, maxKept = MAX_WELCOMED_KEPT }) {
  const at = new Map();   // "<server id>:<member id>" -> when welcomed, oldest first
  let since = null;
  let loaded = false;
  let trouble = !file;    // no file: nothing outlasts a restart, so there is no late path

  const keyOf = (guildId, id) => `${guildId}:${id}`;

  function save() {
    if (!file) return;
    const tmp = `${file}.tmp`;
    try {
      engagement.writeDurably(tmp, JSON.stringify({ version: WELCOMED_FILE_VERSION, since, welcomed: Object.fromEntries(at) }));
      fs.renameSync(tmp, file);
    } catch (err) {
      engagement.removeQuietly(tmp);
      if (!trouble) log.error('[Engagement] The record of welcomes could not be saved, so members seen after a restart are not welcomed until it can be:', firstLine(err));
      trouble = true;
    }
  }

  function load() {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    const t = now();
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err?.code !== 'ENOENT' && !(err instanceof SyntaxError)) {
        log.error('[Engagement] The record of welcomes could not be read, so members seen after a restart are not welcomed:', firstLine(err));
        trouble = true;
        return;
      }
      if (err instanceof SyntaxError) log.error('[Engagement] The record of welcomes could not be understood; it is started afresh.');
      saved = null;
    }
    const usable = saved && Number.isFinite(saved.since) && saved.since <= t + CLOCK_SKEW_MS && saved.welcomed && typeof saved.welcomed === 'object';
    since = usable ? saved.since : t;
    if (usable) {
      const entries = Object.entries(saved.welcomed).filter(([key, when]) => /^\d+:\d+$/.test(key) && Number.isFinite(when) && t - when < KEEP_WELCOMED_MS);
      for (const [key, when] of entries.sort((a, b) => a[1] - b[1])) at.set(key, when);
    }
    if (!usable) save();   // so that `since` is fixed from now on
  }

  function prune(t) {
    for (const [key, when] of at) {
      if (t - when < KEEP_WELCOMED_MS) break;   // oldest first: the rest are younger
      at.delete(key);
    }
    while (at.size > maxKept) {
      const [key, when] = at.entries().next().value;
      at.delete(key);
      since = Math.max(since ?? when, when);
    }
  }

  return {
    /** Whether they were welcomed less than `ms` before `t`. */
    within(guildId, id, t, ms) {
      load();
      const when = at.get(keyOf(guildId, id));
      return when !== undefined && t - when < ms;
    },
    /** Notes that they are being welcomed now, and writes it down. */
    add(guildId, ids, t) {
      load();
      for (const id of ids) {
        at.delete(keyOf(guildId, id));   // so that it counts as the newest
        at.set(keyOf(guildId, id), t);
      }
      prune(t);
      save();
    },
    /** Takes back what `add` noted, for a welcome that was not posted after all. */
    forget(guildId, ids, whenAdded) {
      load();
      let changed = false;
      for (const id of ids) {
        if (at.get(keyOf(guildId, id)) !== whenAdded) continue;
        at.delete(keyOf(guildId, id));
        changed = true;
      }
      if (changed) save();
    },
    /** Whether a member seen after a restart may be welcomed: the record is on disk and sound, and they joined after it began. */
    coversJoin(joinedAt) {
      load();
      return !trouble && Number.isFinite(since) && joinedAt >= since;
    },
    /** For the tests. */
    status() {
      load();
      return { since, kept: at.size, trouble };
    },
  };
}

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
 * @param {string|null} [options.welcomedFile]  where the record of welcomes is kept; by default beside the settings
 *        file when the store keeps them on disk, else nowhere (and then there is no late path)
 * @param {number} [options.maxWelcomed]  how many welcomes to remember (the tests make it small)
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
  welcomedFile = store.health?.().persistent ? welcomedFileFor(engagement.defaultFile()) : null,
  maxWelcomed = MAX_WELCOMED_KEPT,
} = {}) {
  /** @type {Map<string, Waiting>} server id -> its newcomers */
  const waiting = new Map();
  const attemptedAt = new Map();   // server id -> when each of its welcome attempts of the last hour was made
  const complain = createComplainer({ log });
  const welcomed = createWelcomedRecord({ file: welcomedFile, now, log, maxKept: maxWelcomed });

  const attemptsInLastHour = (guildId, t) => (attemptedAt.get(guildId) ?? []).filter((at) => t - at < HOUR_MS);
  const noteAttempt = (guildId, t) => attemptedAt.set(guildId, [...attemptsInLastHour(guildId, t), t]);
  const wasWelcomedRecently = (guildId, id, t) => welcomed.within(guildId, id, t, REMEMBER_WELCOMED_MS);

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
   * A member seen without anything known of before (see the header): welcomed through onMemberAdd only if
   * they joined recently, after the record of welcomes began, and are not in it.
   */
  function onLateMember(member) {
    try {
      if (!enabled() || !member?.id) return;
      const t = now();
      if (!joinedRecently(member, t) || !welcomed.coversJoin(member.joinedTimestamp)) return;
      const guildId = String(member.guild?.id ?? member.guildId ?? '');
      if (welcomed.within(guildId, String(member.id), t, KEEP_WELCOMED_MS)) return;
      onMemberAdd(member);
    } catch (err) {
      log.error('[Engagement] Could not take note of a member seen after a restart:', firstLine(err));
    }
  }

  /**
   * A member changed. Discord reports every role and nickname change here, so the cheap test comes first.
   *   - Not past the screening now: nothing to do.
   *   - Held back before: they have just passed it, so they join in now (the normal case).
   *   - Not held back before: an ordinary change.
   *   - Not known before (`before` is null, or a partial member whose `pending` is null: after a restart, and
   *     chester.js passes null for a member that only just became available): the late path.
   */
  function onMemberUpdate(before, after) {
    if (after?.pending !== false) return;
    if (before?.pending === true) onMemberAdd(after);
    else if (before?.pending !== false) onLateMember(after);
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
    // Written down before it is posted: if the bot stops in between, a second welcome is the worse outcome.
    // A post that fails is not a welcome, so it is taken back.
    const notedAt = now();
    welcomed.add(guildId, named, notedAt);
    try {
      await last.channel.send({
        content: `Welcome ${listOf(named, last.total - named.length)}! ${words}`,
        allowedMentions: { parse: [], users: named },
        flags: MessageFlags.SuppressEmbeds,
      });
    } catch (err) {
      complain(`send:${guildId}`, `[Engagement] The welcome in channel ${last.channel.id} could not be sent: ${firstLine(err)}`, now());
      welcomed.forget(guildId, named, notedAt);
      return 'send-failed';
    }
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
    /** For the tests: the record of welcomes. */
    welcomedStatus: () => welcomed.status(),
  };
}

module.exports = {
  QUARANTINE_FLAGS,
  GATHER_MS,
  MAX_WAITING,
  MAX_NAMED,
  MAX_WELCOMES_PER_HOUR,
  REMEMBER_WELCOMED_MS,
  KEEP_WELCOMED_MS,
  MAX_WELCOMED_KEPT,
  FIXED_WELCOMES,
  welcomedFileFor,
  createGreeter,
};
