/**
 * memoryNotice.js
 *
 * The privacy notice for people who join a server where memory is on: what it says, who is sent it
 * and when, and the button that stops the reminders.
 *
 *   - It is a direct message, because Discord lets a bot send a message that only one person can see
 *     as the answer to something they did (a command, a button), never out of the blue. So the people
 *     who are not reached are those whose messages are closed to bots (and people already in the
 *     server when memory was switched on: they are told by `/memory enable`'s admin, not by him).
 *   - Who: a member who joins (or passes the server's membership screening) while the operator's
 *     switch and the server's own are both on, who is not a bot and has not opted out with `/quiet`;
 *     once, and then again every REMIND_DAYS days unless they pressed the button. The time of each is
 *     recorded in the server's memory file (memoryStore.js), which also keeps it private, deletes it
 *     with the person (`/forgetme`, `/quiet`) and with the server.
 *   - A member who is seen passing the screening without knowing what came before (the bot restarted, so
 *     discord.js had no record of them being held back) is told only if they have no record yet, are not a
 *     bot, and joined at most RECENT_JOIN_DAYS days ago: a long-standing member who gets a role or a new
 *     nickname is never told, and one whose join time is not known is not told either. That goes through
 *     the same queue and the same checks as every other notice (`queueIfDue`), not a copy of them.
 *   - How fast: one notice every SEND_GAP_MS at most, from one queue, whatever the number of joins:
 *     Discord treats a burst of direct messages from a bot as spam. A queue that is full drops the
 *     newest (and says so in the log); reminders are looked for every REMIND_CHECK_MS, a few at a time.
 *   - A notice that was tried counts as sent, whether or not it arrived (closed messages are the usual
 *     reason), so nobody is tried over and over: this process remembers each attempt, so that it holds
 *     even when the record of it could not be saved. An attempt that fails before a message could be tried
 *     at all (the member could not be looked up) is not counted, and is tried again at the next look.
 *   - A member who has left by the time their turn comes is not sent anything. A reminder that cannot be
 *     sent (a server Chester is no longer in, say) is left alone for a day rather than looked at every time,
 *     and reminders are only looked for in servers Chester is in, so they cannot crowd out the rest.
 *   - Nothing about the person is logged: not their name or id, only counts and server ids.
 *   - The button works whatever the switches say, so nobody is locked out of stopping reminders.
 */

'use strict';

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const engagement = require('./engagement');
const memoryStore = require('./memoryStore');
const { firstLine, createComplainer } = require('./engagementLog');

const { TTL_DAYS, REMIND_DAYS, REMIND_MS } = memoryStore;

const STOP_ID = 'memory-notice:stop';
const STOP_LABEL = 'Don\'t remind me again';
const SEND_GAP_MS = 5_000;               // one notice at most this often, in all servers together
const REMIND_CHECK_MS = 30 * 60_000;     // how often reminders that are due are looked for
const REMIND_BATCH = 20;                 // how many are taken from them at a time (the rest at the next look)
const MAX_QUEUE = 200;                   // how many notices may wait; more are dropped
const MAX_NAME_CHARS = 50;               // the longest server name shown in a notice
const MAX_MESSAGE_CHARS = 2000;          // Discord's limit for a message
const MAX_ATTEMPTS_KEPT = 5000;          // how many attempts this process remembers (the oldest are forgotten first)
const SKIP_MS = 24 * 60 * 60_000;        // how long a reminder that could not be sent is left alone
// How recently someone must have joined to be told when they are seen without knowing what came before (after a restart, discord.js
// does not remember who was held back by the screening). Members are held back until they accept the rules, and a newcomer is
// assumed to do that within a few days: three days covers a weekend away from the server and a restart or two. It is kept short
// because it is also how far back a member who was already in the server when memory was switched on can be mistaken for a
// newcomer (see the README): "a few days at most". This is a judgement, not something Discord says.
const RECENT_JOIN_DAYS = 3;
const RECENT_JOIN_MS = RECENT_JOIN_DAYS * 24 * 60 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;        // how far ahead of this machine's clock a join time may be, before it is not believed
const SKIPPED_OUTCOMES = new Set(['no-server', 'not-needed', 'unavailable']);   // what makes a reminder wait: nothing changes by looking again soon
const DM_CLOSED = 50007;                 // Discord: "Cannot send messages to this user"
const UNKNOWN_MEMBER = 10007;            // Discord: "Unknown Member" (they have left)

/**
 * What an admin is told when they turn memory on (and, in short, by `/memory status`): that members are sent
 * the notice, who is not reached, and how members can opt out. Said here, beside the notice, so the two
 * cannot drift apart.
 */
const ADMIN_NOTE = `Every member who joins from now on is sent a private message (a direct message) that explains this and offers \`/mymemory\`, \`/forgetme\` and \`/quiet\`, and again every ${REMIND_DAYS} days unless they press its "${STOP_LABEL}" button. `
  + 'People whose messages are closed to bots do not get it, and nor do the people who are already in the server, so tell them yourself. '
  + 'Members can opt out at any time: `/quiet` (he remembers nothing about them, and never reacts to, replies to or welcomes them on his own), `/forgetme` (deletes everything he holds from them) and `/mymemory` (to see what he holds and delete it piece by piece).';
const ADMIN_STATUS_NOTE = `New members are sent a private message about this, and a reminder every ${REMIND_DAYS} days.`;

const STOPPED_TEXT = 'Done. I will not remind you about this again. The commands above keep working whenever you want them.';
// Said instead when there is no record of them to mark: `/forgetme` deletes it, and a stop that is not recorded would be a promise nothing keeps.
const NOTHING_TO_STOP_TEXT = 'I do not hold a reminder for you in any server (`/forgetme` deletes them), so there is nothing to stop. '
  + 'If you join a server where my memory is on, I will send this notice again, once; `/quiet` is what stops that for good.';
// Said instead to someone who ran `/quiet`: that deletes their records too, and it already keeps every notice from them. Pointing them at
// `/quiet` here would be wrong, since running it again turns the opt-out off.
const NOTHING_TO_STOP_OPTED_OUT_TEXT = 'I hold no reminder for you, and since you ran `/quiet` I send you no notice, so there is nothing to stop. Running `/quiet` again would undo that.';
const NOT_STOPPED_TEXT = 'I could not save that just now. Please press the button again in a little while.';

/**
 * Whether Discord's time for when a member joined says they are new at `t`: at most RECENT_JOIN_MS ago. Nothing else is asked of
 * the clock, so a member whose join time is not known (a partial member has none) is not new, and nor is one whose time is further
 * ahead than a clock could be out. Shared with the greeter (engagementGreeter.js), which has the same gap after a restart.
 */
function joinedRecently(member, t) {
  const joined = member?.joinedTimestamp;
  if (!Number.isFinite(joined)) return false;
  const age = t - joined;
  return age >= -CLOCK_SKEW_MS && age <= RECENT_JOIN_MS;
}

/** Control and formatting characters (line breaks, zero-width and direction marks) are not shown in a name. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * A server's name made safe to put in a notice: one line, cut short, and inside a code span, where
 * Discord does not turn a link, a ping or formatting into anything (a backtick in the name could end
 * the span, so it becomes an apostrophe). A name with nothing left in it is "this server".
 */
function serverLabel(name) {
  const clean = String(name ?? '').replace(HIDDEN, ' ').replace(/`/g, '\'').replace(/\s+/g, ' ').trim();
  if (!clean) return 'this server';
  const letters = [...clean];
  const shown = letters.length > MAX_NAME_CHARS ? `${letters.slice(0, MAX_NAME_CHARS - 1).join('').trimEnd()}…` : clean;
  return `\`${shown}\``;
}

/**
 * What the notice says. `reminder` is the second and later times. `stopped`: they have already asked, in another
 * server, not to be reminded, so it does not promise reminders.
 * @param {{ serverName?: string, reminder?: boolean, stopped?: boolean }} [options]
 */
function noticeText({ serverName, reminder = false, stopped = false } = {}) {
  const where = serverLabel(serverName);
  return [
    reminder ? `**A reminder about memory in ${where}.**` : `**Welcome to ${where}!** A short note about privacy, from Chester.`,
    '',
    `The admins have switched on my memory here. I may keep the following, for ${TTL_DAYS} days at most and for this server only (what I keep is never shared with another server):`,
    '- notes about the server;',
    '- facts that members ask me to remember;',
    '- short summaries of conversations I take part in, including any that you are in.',
    '',
    'Admins can read the notes and summaries, and can delete everything I hold for the server. Your own facts are for your eyes only, though an admin can clear them all at once.',
    '',
    '**It is up to you.** Type these in any channel of the server (only you will see the answers):',
    '- `/mymemory list` shows what I hold about you, and `/mymemory forget` deletes one thing.',
    '- `/forgetme` deletes everything I hold from you, in every server.',
    '- `/quiet` means I remember nothing about you, and never react to, reply to or welcome you on my own, anywhere (I still answer when you mention me). Run it again to undo it.',
    '',
    stopped
      ? 'You asked me, in another server, not to remind you about this, so I will not.'
      : reminder
        ? `I remind you every ${REMIND_DAYS} days. The button below stops these reminders; the commands above keep working.`
        : `I will remind you of this every ${REMIND_DAYS} days. The button below stops the reminders.`,
  ].join('\n');
}

/** The message to send: the text and the button (unless they have stopped the reminders already), mentioning nobody and with no link preview. */
function noticePayload(options) {
  const button = new ButtonBuilder().setCustomId(STOP_ID).setLabel(STOP_LABEL).setStyle(ButtonStyle.Secondary);
  return {
    content: noticeText(options),
    components: options?.stopped ? [] : [new ActionRowBuilder().addComponents(button)],
    allowedMentions: { parse: [] },
    flags: MessageFlags.SuppressEmbeds,
  };
}

/** Whether an interaction is a press of the button on a notice. */
const isStopButton = (interaction) => interaction?.isButton?.() === true && interaction.customId === STOP_ID;

/**
 * The person pressed "Don't remind me again": stop their reminders everywhere, and take the button off
 * the message (keeping what it said). If that could not be saved they are told, and the button stays.
 * Works whatever the switches say.
 */
async function handleStopButton(interaction, {
  memory = memoryStore.getMemory(),
  isOptedOut = (userId) => engagement.getStore().isOptedOut(userId),
  log = console,
} = {}) {
  let done = false;
  let nothingHeld = false;
  let optedOut = false;
  try {
    const result = memory.stopReminders(interaction.user.id);
    done = result.failed === 0 && !result.listFailed;
    nothingHeld = done && !(result.held > 0);
    optedOut = nothingHeld && isOptedOut(interaction.user.id) === true;
  } catch (err) {
    log.error('[Memory] Could not stop a member\'s reminders:', firstLine(err));
  }
  if (!done) return interaction.reply({ content: NOT_STOPPED_TEXT });
  let said = STOPPED_TEXT;
  if (nothingHeld) said = optedOut ? NOTHING_TO_STOP_OPTED_OUT_TEXT : NOTHING_TO_STOP_TEXT;
  const kept = `${interaction.message?.content ?? ''}\n\n${said}`;
  return interaction.update({ content: kept.length <= MAX_MESSAGE_CHARS ? kept : said, components: [] });
}

/**
 * Sends the notices. Nothing happens until `onMemberAdd` / `onMemberUpdate` are called for joins, `start`
 * is called for the timers, or `tick` and `remindDue` are called by hand (the tests do).
 *
 * @param {object}   options
 * @param {object}   options.client        discord.js Client
 * @param {object}   [options.memory]      the memory store
 * @param {Function} [options.isOptedOut]  (userId) => boolean; an unreadable list counts as everyone
 * @param {Function} [options.enabled]     () => boolean: the operator's switch (MEMORY)
 * @param {Function} [options.now]         () => epoch milliseconds
 * @param {object}   [options.log]         console-like: warn, error
 * @param {number}   [options.maxAttempts] how many attempts to remember (the tests make it small)
 */
function createNotifier({
  client,
  memory = memoryStore.getMemory(),
  isOptedOut = (userId) => engagement.getStore().isOptedOut(userId),
  enabled = memoryStore.isEnabled,
  now = Date.now,
  log = console,
  maxAttempts = MAX_ATTEMPTS_KEPT,
} = {}) {
  const queue = [];            // { guildId, userId, member } in the order they will be sent
  const queued = new Set();    // `${guildId}:${userId}` of what is in the queue
  const attempted = new Map(); // `${guildId}:${userId}` -> when a notice was last tried, in this process (the record of it may not have been saved)
  const skipUntil = new Map(); // `${guildId}:${userId}` -> until when a reminder that could not be sent is left alone
  const complain = createComplainer({ log });
  let sending = false;

  const keyOf = ({ guildId, userId }) => `${guildId}:${userId}`;

  /** @returns {boolean} whether it was added (not when it is there already, or the queue is full) */
  function enqueue(item) {
    if (queued.has(keyOf(item))) return false;
    if (queue.length >= MAX_QUEUE) {
      complain('queue-full', `[Memory] ${MAX_QUEUE} privacy notices are waiting to be sent; more are being dropped until some have gone.`, now());
      return false;
    }
    queue.push(item);
    queued.add(keyOf(item));
    return true;
  }

  const recentlyTried = (guildId, userId) => {
    const at = attempted.get(keyOf({ guildId, userId }));
    return at !== undefined && now() - at < REMIND_MS;
  };

  /** Whether this member is due a notice now: never told, or told long enough ago and not asked to stop. null if the server's file cannot be read. */
  function dueFor(guildId, userId) {
    if (recentlyTried(guildId, userId)) return false;   // tried already, whether or not that could be written down
    const told = memory.noticeFor(guildId, userId);
    if (!told.ok) return null;
    if (told.notice === null) return { reminder: false };
    return memoryStore.isReminderDue(told.notice, now()) ? { reminder: true } : false;
  }

  /** Whether notices are wanted for this member now: both switches are on and they have not opted out. */
  const wanted = (guildId, userId) => enabled() && memory.isOn(guildId) && !isOptedOut(userId);

  // (whether they joined recently: joinedRecently, beside the constants, which the greeter uses too)

  /**
   * Queues a member's notice if one is due. The one way in for every kind of member (a join, a pass of the screening, a member seen
   * late), so they are all held to the same rules, here and again in `deliver`.
   * `seenLate`: they were seen without knowing what came before, so they must also have joined recently and have no record at all
   * (a reminder is for someone who rejoins, and for `remindDue`, not for whoever Discord reports a change of role for).
   */
  function queueIfDue(member, { seenLate = false } = {}) {
    try {
      if (!enabled() || !member?.id || member.user?.bot || member.pending) return;
      if (seenLate && !joinedRecently(member, now())) return;
      const guildId = String(member.guild?.id ?? member.guildId ?? '');
      const userId = String(member.id);
      if (!memory.isOn(guildId) || isOptedOut(userId)) return;
      const due = dueFor(guildId, userId);
      if (!due || (seenLate && due.reminder)) return;
      enqueue({ guildId, userId, member });
    } catch (err) {
      log.error('[Memory] Could not take note of a new member:', firstLine(err));
    }
  }

  /** A member joined, or passed the server's membership screening: queue their notice if one is due. */
  function onMemberAdd(member) {
    queueIfDue(member);
  }

  /**
   * A member changed. Discord reports every role and nickname change of every member here, so the test that rules most of them out
   * comes first and costs a property read, and nothing is logged for the ones that are passed over.
   *   - Not past the screening now: nothing to do.
   *   - Held back before: they have just passed it, so they are a newcomer (the normal case).
   *   - Not held back before: an ordinary change.
   *   - Not known before (`before` is null, or a partial member whose `pending` is null: after a restart discord.js has no record of
   *     the member, and chester.js passes null for a member that only just became available): they may have passed the screening
   *     while the bot was away, or be anyone at all, so only a member who joined recently and has no record is told.
   */
  function onMemberUpdate(before, after) {
    if (after?.pending !== false) return;
    if (before?.pending === true) onMemberAdd(after);
    else if (before?.pending !== false) queueIfDue(after, { seenLate: true });
  }

  /** Queues the reminders that are due (a few at a time, the longest overdue first). @returns {number} how many were queued */
  function remindDue() {
    if (!enabled()) return 0;
    let added = 0;
    try {
      for (const [key, until] of skipUntil) if (until <= now()) skipUntil.delete(key);
      // Only those that could be sent now: a reminder for a server Chester has left, or one waiting out a day, would
      // otherwise be the longest overdue for ever and take every place in the batch.
      const include = (guildId, userId) => Boolean(client.guilds?.cache?.get(guildId))
        && !skipUntil.has(keyOf({ guildId, userId }))
        && !recentlyTried(guildId, userId);
      for (const { guildId, userId } of memory.dueNotices({ limit: REMIND_BATCH, include })) {
        if (enqueue({ guildId, userId, member: null })) added += 1;
      }
    } catch (err) {
      log.error('[Memory] Could not look for reminders that are due:', firstLine(err));
    }
    return added;
  }

  /** The member to send to: the one who joined, else one this process knows, else one asked for. Null if they have left. */
  async function memberFor(guild, { userId, member }) {
    const cache = guild.members?.cache;
    // The member who joined waited in the queue: if they have left since, they are not sent a notice for a server they are not in.
    if (member) return cache && !cache.has(userId) ? null : member;
    const known = cache?.get(userId);
    if (known) return known;
    try {
      return await guild.members.fetch(userId);
    } catch (err) {
      if (err?.code === UNKNOWN_MEMBER) return null;
      throw err;
    }
  }

  /** Sends one notice, after checking again that it is still wanted: a lot can change while one waits in the queue. */
  async function deliver(item) {
    const { guildId, userId } = item;
    if (!wanted(guildId, userId)) return 'not-needed';
    const due = dueFor(guildId, userId);
    if (due === null) return 'unavailable';
    if (due === false) return 'not-needed';
    const guild = client.guilds?.cache?.get(guildId);
    if (!guild) return 'no-server';

    let member;
    try {
      member = await memberFor(guild, item);
    } catch (err) {
      complain(`lookup:${guildId}`, `[Memory] Server ${guildId}: a member could not be looked up to send them the privacy notice (${firstLine(err)}).`, now());
      return 'failed';
    }
    if (member === null) {
      memory.removeNotice(guildId, userId);   // they have left: nothing to remind
      return 'gone';
    }
    if (member.user?.bot || member.pending) return 'not-needed';
    if (!wanted(guildId, userId)) return 'not-needed';   // they may have opted out, or an admin switched memory off, while they were looked up

    let outcome = 'sent';
    // Asked in another server not to be reminded: the first notice here is still sent, without the promise or the button.
    const stopped = !due.reminder && memory.hasStoppedReminders(userId);
    try {
      await member.send(noticePayload({ serverName: guild.name, reminder: due.reminder, stopped }));
    } catch (err) {
      if (err?.code !== DM_CLOSED) {
        complain(`send:${guildId}`, `[Memory] Server ${guildId}: a privacy notice could not be sent (${firstLine(err)}).`, now());
      }
      outcome = err?.code === DM_CLOSED ? 'closed' : 'failed';
    }
    // Tried counts as told, however it went: a person whose messages are closed is not tried again until the next reminder is due.
    // The process remembers it too, so that a record that cannot be saved does not mean another notice at the next look.
    attempted.delete(keyOf(item));   // so that a key tried again counts as the newest, not as the place it first had in the map
    attempted.set(keyOf(item), now());
    while (attempted.size > maxAttempts) attempted.delete(attempted.keys().next().value);
    if (isOptedOut(userId)) return outcome;   // they opted out while it was being sent: no record of them is made
    if (!memory.noteNotice(guildId, userId).ok) {
      complain(`note:${guildId}`, `[Memory] Server ${guildId}: could not note that a privacy notice was sent; that member may be sent another.`, now());
    }
    return outcome;
  }

  /**
   * Sends the notice at the front of the queue, if there is one and none is being sent.
   * @returns {Promise<string|null>} what became of it ('sent', 'closed', 'failed', 'gone', 'not-needed', 'no-server', 'unavailable'), 'busy', or null when nothing was waiting
   */
  async function tick() {
    if (sending) return 'busy';
    const item = queue.shift();
    if (!item) return null;
    queued.delete(keyOf(item));
    sending = true;
    try {
      const outcome = await deliver(item);
      if (SKIPPED_OUTCOMES.has(outcome)) skipUntil.set(keyOf(item), now() + SKIP_MS);
      return outcome;
    } catch (err) {
      log.error('[Memory] Sending a privacy notice failed:', firstLine(err));
      return 'failed';
    } finally {
      sending = false;
    }
  }

  /** Starts the timers (they never keep the process alive). @returns {{stop: Function}} */
  function start() {
    const sendTimer = setInterval(() => { tick(); }, SEND_GAP_MS);
    const lookTimer = setInterval(remindDue, REMIND_CHECK_MS);
    sendTimer.unref?.();
    lookTimer.unref?.();
    remindDue();
    return { stop: () => { clearInterval(sendTimer); clearInterval(lookTimer); } };
  }

  return { onMemberAdd, onMemberUpdate, remindDue, tick, start, status: () => ({ waiting: queue.length }) };
}

module.exports = {
  STOP_ID,
  STOP_LABEL,
  RECENT_JOIN_DAYS,
  RECENT_JOIN_MS,
  CLOCK_SKEW_MS,
  SEND_GAP_MS,
  REMIND_CHECK_MS,
  REMIND_BATCH,
  MAX_QUEUE,
  MAX_NAME_CHARS,
  MAX_MESSAGE_CHARS,
  ADMIN_NOTE,
  ADMIN_STATUS_NOTE,
  STOPPED_TEXT,
  NOTHING_TO_STOP_TEXT,
  NOTHING_TO_STOP_OPTED_OUT_TEXT,
  NOT_STOPPED_TEXT,
  joinedRecently,
  serverLabel,
  noticeText,
  noticePayload,
  isStopButton,
  handleStopButton,
  createNotifier,
};
