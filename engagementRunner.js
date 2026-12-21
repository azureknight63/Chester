/**
 * engagementRunner.js
 *
 * Chester joining in on his own: reacting to messages with an emoji, replying when he has
 * something to add, and opening a conversation in a channel that has gone quiet; and, through the
 * greeter (engagementGreeter.js, which this file runs and gives its access to the model),
 * welcoming new members. The rules (what a level allows, which channels, quiet hours, the caps) are in
 * engagementPolicy.js; what he asks the model, and how its answer is read, is in
 * engagementJudge.js. This is the part that touches Discord and keeps time.
 *
 * Words used below: a "look" is one pass over one channel (read it, ask the model once, act on
 * the answer). A "reply" in the prose is what the policy calls the "chime" behaviour. A "saying" is
 * one entry of quote_library.json, and a "starter" is what the policy calls the "start" behaviour:
 * a saying with a question after it.
 *
 * How it works, and what it deliberately does not do:
 *
 *   - A message only *marks* its channel as having had activity (ids and times, in memory). Nothing
 *     about its content is kept, logged or sent anywhere then. A message is dropped at once if it
 *     is not in an allowlisted channel, if its author is a bot or has opted out with /quiet, or if
 *     it is addressed to Chester (those are answered by the mention handler in chester.js).
 *   - A timer looks at the marked channels, one at a time. For a channel whose chatting has died
 *     down (or has gone on for two minutes) and which is due under its level's schedule, it reads
 *     the last dozen messages (one REST call), makes ONE model call and acts on the answer: a few
 *     emoji reactions, and perhaps one reply (a Discord reply to that message, which notifies
 *     nobody).
 *   - Mentions come first. Unprompted work uses Groq and Cerebras only, never OpenRouter and never
 *     a model that is resting. It does not start while a mention is being handled (chester.js
 *     counts a mention from the moment it is noticed until its reply is sent), and it looks again
 *     just before calling the model; a call already in flight is not interrupted, so a mention
 *     that arrives then can overlap it. There is never more than one such call in flight, and
 *     after any failed call it pauses, for longer each time.
 *   - Because there is only ever one look at a time, "check the caps, then act, then count" cannot
 *     be raced by another look. The checks are repeated after the model has answered, since
 *     settings, quiet hours and opt-outs can change while it thinks.
 *   - Only what Discord accepted is counted against the caps. A post that Discord refuses or that
 *     fails is not counted, is complained about in the log (once an hour for the same channel and
 *     code; a message that was merely deleted, or that will not take a reaction, is skipped
 *     silently), and ends the look with its own word, 'post-failed', which tells it from a look
 *     where he chose to say nothing ('said-nothing'). It is not tried again: the channel's pause
 *     began with the look, and its messages count as seen (a starter waits as long as after any other look).
 *   - Private threads, and threads that are locked or archived, are left alone: an administrator
 *     who listed a channel did not mean its private conversations.
 *   - At the "lively" level a listed channel that has been silent for hours may get a
 *     conversation-starter: one of Chesterton's sayings from the quote library, word for word, set
 *     off as a quotation, with a short question after it. The model is shown a dozen sayings at
 *     random with the channel's name and topic and what was said there before it went quiet, and
 *     may pick one only if it clearly connects to them (the usual answer is no). Such a look comes
 *     after any waiting messages, and has the same limits, caps, quiet hours and priority. A
 *     channel counts as active when anything was said in it or in one of its threads, he never
 *     speaks twice in a row (a channel whose last message is his own is left alone), the channels
 *     of a server take turns, and a server gets only a few such looks a day.
 *   - Welcoming new members is separate (see engagementGreeter.js): it does not depend on the
 *     level or on quiet hours, runs before everything above in each turn of the timer, and never
 *     waits for the model: when the model may not be asked (a mention is being handled, a pause
 *     after a failure, no fast model ready) a fixed welcome is used.
 *
 * A restart forgets which messages he has already looked at, and the caps (see engagementPolicy.js).
 * He will not react twice to the same message, nor reply twice to one he has already replied to
 * (both are read back from Discord), and a message older than MAX_TARGET_AGE_MS is never answered,
 * so the damage a restart can do is bounded. A starter he posted is the channel's last message, so
 * a restart does not make him post another.
 */

'use strict';

const { PermissionFlagsBits: Permission, ChannelType, MessageFlags } = require('discord.js');
const engagement = require('./engagement');
const policy = require('./engagementPolicy');
const judge = require('./engagementJudge');
const { createGreeter } = require('./engagementGreeter');
const { firstLine, createComplainer } = require('./engagementLog');
const chatContext = require('./chatContext');

/** Optional work uses only these, so it can never take OpenRouter's daily quota from people who mention him. */
const PROACTIVE_PROVIDERS = Object.freeze(['groq', 'cerebras']);
// max_tokens leaves room for a model that thinks before it answers (the answer itself is a few dozen
// tokens); a lower temperature than a chat reply, so the answer stays in the JSON shape asked for.
const LLM_OPTIONS = Object.freeze({ providers: PROACTIVE_PROVIDERS, skipResting: true, max_tokens: 1024, temperature: 0.7 });

const TICK_MS = 30_000;                       // how often the timer looks at the marked channels
const SETTLE_MS = 20_000;                     // a channel is looked at once its chatting has paused this long...
const SETTLE_LIMIT_MS = 2 * 60_000;           // ...or has gone on for this long
const FETCH_LIMIT = 12;                       // messages read from a channel per look
const MAX_TARGET_AGE_MS = 45 * 60_000;        // older messages are context at most: he does not react to last night
const IDLE_FORGET_MS = 24 * 60 * 60_000;      // a channel with no activity for this long is forgotten
const BACKOFF_START_MS = 5 * 60_000;          // pause after a failed model call, doubling up to...
const BACKOFF_MAX_MS = 60 * 60_000;
const BLOCKED_MS = 60 * 60_000;               // a channel where Discord refused him is left alone for this long

const STARTER_SHORTLIST = 12;                          // sayings shown to the model per look
const STARTER_CONTEXT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;   // only talk from the last week counts as "what they were talking about"
const STARTER_RETRY_MS = 10 * 60_000;                  // after a starter look that failed for a passing reason, before that channel is tried again
const DAY_MS = 24 * 60 * 60_000;
const DISCORD_EPOCH = 1420070400000n;                  // a snowflake id holds the time it was made, counted from here
const SNOWFLAKE_SHAPE = /^\d{5,25}$/;                  // an id that BigInt can read (a malformed one must not throw)

// Discord's refusals that mean "not here, not now": the channel is left alone for BLOCKED_MS.
const CHANNEL_REFUSED = new Set([
  50001,    // Missing Access
  50013,    // Missing Permissions
  50083,    // Thread is archived
  160002,   // Cannot reply without permission to read message history
  160005,   // Thread is locked
  10003,    // Unknown Channel
]);
// Refusals about one message only: nothing is wrong with the channel, so the look carries on.
const MESSAGE_SKIPPED = new Set([
  10008,    // Unknown Message: deleted since it was read
  90001,    // Reaction blocked: that message's author has blocked him
  30010,    // The message already has the most distinct reactions Discord allows
]);

// ---------------------------------------------------------------------------
// Mentions have priority
// ---------------------------------------------------------------------------

/**
 * Counts the mentions being handled. chester.js calls begin() when it notices a mention and the
 * function it returns when the reply has been sent; unprompted work does not start while the count
 * is above zero.
 */
function createTraffic() {
  let active = 0;
  return {
    /** @returns {() => void} call it when the mention has been dealt with (calling it twice counts once) */
    begin() {
      active += 1;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        active -= 1;
      };
    },
    active: () => active,
  };
}

const mentionTraffic = createTraffic();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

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

/** The newest of some messages, by id (ids are snowflakes: later ones are bigger); null if there are none. */
const newestMessage = (messages) => messages.reduce((best, m) => (best === null || isNewer(m.id, best.id) ? m : best), null);
const newestId = (messages) => newestMessage(messages)?.id ?? null;

/** A text channel of this server that he can read: not a thread, forum or announcement channel, which are no place to strike up a chat. */
const isStarterChannel = (channel, guildId) => channel?.type === ChannelType.GuildText
  && String(channel.guildId) === String(guildId)
  && typeof channel.messages?.fetch === 'function';

/** How long unprompted work stays quiet after failed model calls: 5 minutes, doubling each time up to an hour. */
function createBackoff() {
  let stepMs = 0;
  let until = 0;
  return {
    /** A call failed at time t. Returns the length of the pause that now begins. */
    failed(t) {
      stepMs = Math.min(stepMs ? stepMs * 2 : BACKOFF_START_MS, BACKOFF_MAX_MS);
      until = t + stepMs;
      return stepMs;
    },
    succeeded() {
      stepMs = 0;
    },
    pausedAt: (t) => t < until,
  };
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/**
 * @param {object}   options
 * @param {object}   options.client                discord.js Client
 * @param {object}   [options.store]               engagement.js store (settings and opt-outs)
 * @param {object}   [options.governor]            engagementPolicy.js Governor (the caps)
 * @param {object}   [options.llm]                 llm.js (chat, isAvailable); the real one unless a test passes a fake
 * @param {string[]} [options.quotes]              the sayings conversation-starters are chosen from (quote_library.json by default)
 * @param {Function} [options.random]              () => a number from 0 up to 1 (Math.random by default)
 * @param {Function} [options.enabled]             () => boolean: the ENGAGEMENT gate
 * @param {Function} [options.now]                 () => epoch milliseconds
 * @param {object}   [options.log]                 console-like: log, warn, error
 * @param {object}   [options.traffic]             the mention counter (see createTraffic)
 * @param {Function} [options.onLlmCall]           (success: boolean, model?: string) => void, for the usage statistics
 */
function createRunner({
  client,
  store = engagement.getStore(),
  governor = policy.getGovernor(),
  llm = require('./llm'),
  quotes = null,
  random = Math.random,
  enabled = engagement.isEnabled,
  now = Date.now,
  log = console,
  traffic = mentionTraffic,
  onLlmCall = () => {},
} = {}) {
  // Channels that have had activity, by the id of the channel or thread the messages were in (the
  // "watched" id). Only allowlisted channels ever get an entry, so this is bounded by the allowlists
  // (and the threads under them, which are forgotten when idle). An entry holds:
  //   guildId      the server
  //   governedId   the channel the allowlist and the caps are about: the watched channel itself, or a
  //                thread's parent. The caps and the schedule must always use this id and never the
  //                watched one, or a thread would get caps of its own.
  //   firstAt      when the unseen activity began; newestAt: its latest message
  //   dirty        there is activity he has not looked at. onMessage sets it; a look clears it as it
  //                begins (so a message that arrives during the look sets it again); a look that fails
  //                before the model has answered sets it again, so the same messages are tried once more
  //   seenThrough  the newest message id he has already considered, so that no message is acted on
  //                twice. It advances once the model has answered (before its answer is acted on, so a
  //                failure part-way never repeats a reaction). It does not advance when the read or the
  //                model call fails, so those messages are judged next time.
  const channels = new Map();
  const blockedUntil = new Map();   // watched id -> until when Discord has told him to keep away
  const starterNextAt = new Map();  // channel id -> the earliest time he may consider opening a conversation there again
  // Both of these are bounded by the allowlists: a number for each channel ever listed, and for each server a list that is cut to the last 24 hours whenever it is added to.
  const starterLookedAt = new Map();   // channel id -> when he last looked at it for a starter: the channels of a server take turns, longest wait first
  const starterLooks = new Map();   // server id -> when he asked the model about a starter in the last 24 hours (a budget)
  const complain = createComplainer({ log });   // a warning, but the same one (by key) only once an hour
  const backoff = createBackoff();
  let busy = false;
  let timer = null;

  // -- 1. noticing activity ---------------------------------------------------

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
        entry = { guildId: String(message.guildId), governedId: policy.governedChannelId(info), firstAt: t, newestAt: t, dirty: false, seenThrough: null };
        channels.set(info.id, entry);
      }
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
    if (!channel?.guildId || !id) return;
    try {
      store.removeChannel(channel.guildId, id);   // a thread is not on any list: that changes nothing
      // Greetings stay on, as the admin left them, but they have no channel until one is chosen (/engage status says so).
      if (store.getGuild(channel.guildId).greet.channel === id) store.setGreet(channel.guildId, { channel: null });
    } catch (err) {
      log.warn('[Engagement] Could not take a deleted channel off the list:', firstLine(err));
    }
  }

  // -- 2. deciding what to look at --------------------------------------------

  /** Forgets channels that are idle or no longer on their server's list, and old refusals. */
  function forgetStale(t) {
    for (const [id, entry] of channels) {
      const listed = store.getGuild(entry.guildId).channels.includes(entry.governedId);
      if (!listed || (!entry.dirty && t - entry.newestAt > IDLE_FORGET_MS)) channels.delete(id);
    }
    for (const [id, until] of blockedUntil) {
      if (until <= t) blockedUntil.delete(id);
    }
    for (const [id, until] of starterNextAt) {
      if (until <= t) starterNextAt.delete(id);
    }
  }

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

  /** The channel that has waited longest and is ready to be looked at, or null. */
  function nextDue(t) {
    const waiting = [...channels.entries()].filter(([, e]) => e.dirty).sort(([, a], [, b]) => a.firstAt - b.firstAt);
    for (const [watchedId, entry] of waiting) {
      const chatting = t - entry.newestAt < SETTLE_MS && t - entry.firstAt < SETTLE_LIMIT_MS;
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
      if (can.react || can.chime) return { watchedId, channel, entry, can };
    }
    return null;
  }

  // -- 3. looking at one channel ----------------------------------------------

  /**
   * Deals with a Discord action that failed. Returns true when nothing more should be tried in this
   * look: a message that is gone (or will not take a reaction) is skipped and the look carries on; a
   * refusal means "not in this channel for a while"; anything else is logged, at most once an hour.
   */
  function actionFailed(watchedId, err, t) {
    const code = Number(err?.code);
    if (MESSAGE_SKIPPED.has(code)) return false;
    if (CHANNEL_REFUSED.has(code)) {
      blockedUntil.set(watchedId, t + BLOCKED_MS);
      complain(`refused:${watchedId}:${code}`, `[Engagement] Discord refused an action in channel ${watchedId} (code ${code}); leaving it alone for an hour.`, t);
      return true;
    }
    complain(`failed:${watchedId}`, `[Engagement] An action in channel ${watchedId} failed: ${firstLine(err)}`, t);
    return true;
  }

  /** A model call failed: say so, and stay quiet for longer each time in a row. */
  function modelFailed(err) {
    onLlmCall(false);
    const pauseMs = backoff.failed(now());   // from the failure, not from when the look began
    log.warn(`[Engagement] The model call failed, so no unprompted activity for ${Math.round(pauseMs / 60_000)} min: ${firstLine(err)}`);
    return 'model-failed';
  }

  /** The model answered (whatever the answer says): count it, and end any pause. */
  function modelAnswered(result) {
    onLlmCall(true, result.model);
    backoff.succeeded();
  }

  /** The model's answer for a channel was not in the shape asked for: say so, once an hour. */
  function complainUnreadable(watchedId, t) {
    complain(`unreadable:${watchedId}`, `[Engagement] The model's answer for channel ${watchedId} could not be read; doing nothing.`, t);
  }

  /**
   * The recent messages as the model will see them: people only, nobody opted out, nothing addressed
   * to him. `fresh` marks the ones he may respond to: not seen before, not already reacted to or
   * replied to by him, and not too old. `seenThrough` is the newest message id already considered
   * (null: none, as when looking for a starter, which does not use `fresh`). `newestAuthorId` is
   * who wrote the newest message of all, whether or not it is shown.
   */
  async function readChannel(channel, seenThrough, t) {
    const fetched = await channel.messages.fetch({ limit: FETCH_LIMIT });
    const sorted = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    const book = chatContext.newNameBook({ canFetch: false });   // names already known, and no REST calls for the rest
    const botId = client.user?.id;
    // What he has already replied to (a restart forgets his own record; Discord keeps the replies).
    const answered = new Set(sorted
      .filter((m) => botId && m.author?.id === botId && m.reference?.messageId)
      .map((m) => String(m.reference.messageId)));
    const rows = [];
    for (const message of sorted) {
      if (!isPerson(message) || isAddressed(message, client) || store.isOptedOut(message.author.id)) continue;
      // Somebody who opted out is not named to the model either, even when someone else mentions them.
      const text = await chatContext.readableText(message, botId, book, { hide: (id) => store.isOptedOut(id) });
      if (!text) continue;   // attachments, embeds or stickers with no text
      const name = await chatContext.displayNameOf(message.guild, message.author, message.member, book);
      const unseen = seenThrough === null || isNewer(message.id, seenThrough);
      const handled = answered.has(String(message.id)) || message.reactions?.cache?.some?.((reaction) => reaction.me) === true;
      rows.push({ message, name, text, fresh: unseen && !handled && t - message.createdTimestamp < MAX_TARGET_AGE_MS });
    }
    return { rows, book, botId, newestId: newestId(sorted), newestAuthorId: newestMessage(sorted)?.author?.id };
  }

  /**
   * Carries out the model's answer, checking everything again first. Returns what was done:
   * how many reactions went out, whether the reply did, and how many of the things he tried
   * Discord refused or failed (`failed`: a reaction or reply that was never attempted is not one).
   * Each is counted against the caps only once Discord has accepted it, and outside the try, so that a
   * count that fails does not read as a failed post.
   * `fresh` is what the model was shown as the numbered messages, so its numbers (checked against
   * fresh.length by parseJudgement) always point at one of them.
   */
  async function act({ watchedId, channel, entry, fresh, judgement, book, botId }) {
    const where = { guildId: entry.guildId, channelId: entry.governedId };
    const mayNow = (behaviour) => allowedNow(behaviour, channel, entry.guildId, now());
    const done = { reactions: 0, replied: false, failed: 0 };
    let stopped = false;

    for (const { index, emoji } of judgement.reactions) {
      if (!mayNow('react')) break;
      const { message } = fresh[index - 1];
      if (store.isOptedOut(message.author.id)) continue;
      try {
        await message.react(emoji);
      } catch (err) {
        done.failed += 1;
        if (actionFailed(watchedId, err, now())) {
          stopped = true;
          break;
        }
        continue;
      }
      governor.record('react', where, now());
      done.reactions += 1;
    }

    if (judgement.reply && !stopped) {
      const { message, name } = fresh[judgement.reply.index - 1];
      const text = judge.cleanReply(judgement.reply.text, { names: book.names, botId, callerName: name });
      if (text && !store.isOptedOut(message.author.id) && mayNow('chime')) {
        try {
          // A reply to that message that notifies nobody, with no link preview, and that is not
          // posted at all if the message is gone.
          await message.reply({
            content: text,
            allowedMentions: { parse: [], repliedUser: false },
            flags: MessageFlags.SuppressEmbeds,
            failIfNotExists: true,
          });
        } catch (err) {
          done.failed += 1;
          actionFailed(watchedId, err, now());
          return done;
        }
        governor.record('chime', where, now());
        done.replied = true;
      }
    }
    return done;
  }

  /** One look at one channel: read, ask the model once, act. */
  async function evaluate({ watchedId, channel, entry, can }, t) {
    // The pause comes first: whatever happens next, this channel is not looked at again before it has passed.
    governor.markEvaluated({ channelId: entry.governedId }, t);
    entry.dirty = false;

    let reading;
    try {
      reading = await readChannel(channel, entry.seenThrough, t);
    } catch (err) {
      if (!CHANNEL_REFUSED.has(Number(err?.code))) entry.dirty = true;   // trouble that may pass: try these messages again
      actionFailed(watchedId, err, now());
      return 'read-failed';
    }
    const fresh = reading.rows.filter((row) => row.fresh);
    if (fresh.length === 0) return 'nothing-new';   // nothing there that he has not dealt with, or that is not too old
    if (traffic.active() > 0) {   // someone mentioned him while he was reading: they come first
      entry.dirty = true;
      return 'mention';
    }
    // Reading took time. What an admin changed meanwhile (the level, the channel list, quiet hours) is as true of
    // what is sent to the model as of what is posted afterwards, so it is looked at again before anything is sent.
    const nowCan = abilities(channel, entry, now());
    if (!nowCan.react && !nowCan.chime) return 'not-allowed';

    const prompt = judge.buildPrompt({
      channelName: channel.name,
      topic: channel.topic ?? channel.parent?.topic,
      context: reading.rows.filter((row) => !row.fresh),
      fresh,
      canReact: nowCan.react,
      canReply: nowCan.chime,
    });
    let result;
    try {
      result = await llm.chat(prompt, { ...LLM_OPTIONS });
    } catch (err) {
      entry.dirty = true;   // judge the same messages when he is back, if they are still fresh enough
      return modelFailed(err);
    }
    modelAnswered(result);
    entry.seenThrough = reading.newestId ?? entry.seenThrough;

    const judgement = judge.parseJudgement(result.text, { count: fresh.length, canReact: nowCan.react, canReply: nowCan.chime });
    if (!judgement.readable) {
      complainUnreadable(watchedId, t);
      return 'unreadable';
    }
    const done = await act({ watchedId, channel, entry, fresh, judgement, book: reading.book, botId: reading.botId });
    if (done.reactions || done.replied) {
      log.log(`[Engagement] Channel ${watchedId}: ${policy.plural(done.reactions, 'reaction')}${done.replied ? ' and a reply' : ''}.`);
      return 'acted';   // even if part of what he tried failed: that part is in the log, and what went out is counted
    }
    return done.failed > 0 ? 'post-failed' : 'said-nothing';   // he tried, and Discord would not have it; or he had nothing to post
  }

  // -- 4. opening a conversation ----------------------------------------------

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

  /** How many times in the last 24 hours he has asked the model about a starter in this server. */
  const looksToday = (guildId, t) => (starterLooks.get(String(guildId)) ?? []).filter((at) => t - at < DAY_MS).length;

  function noteStarterLook(guildId, t) {
    const id = String(guildId);
    starterLooks.set(id, [...(starterLooks.get(id) ?? []).filter((at) => t - at < DAY_MS), t]);
  }

  /** Whether he may open a conversation in this channel now, as far as policy and permissions go. */
  function mayStartIn(channel, guildId, t) {
    if (!allowedNow('start', channel, guildId, t)) return false;
    const permissions = channel.permissionsFor?.(selfOf(channel.guild, client));
    return permissions?.has([Permission.ViewChannel, Permission.ReadMessageHistory, Permission.SendMessages]) === true;
  }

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

  /** One look at a silent channel: read what was said before, show the model a few sayings, post one if it fits. */
  async function evaluateStarter({ guildId, watchedId, channel, silenceMs }, t) {
    starterNextAt.set(watchedId, t + silenceMs);   // not considered again for as long again, unless a failure below says otherwise
    starterLookedAt.set(watchedId, t);

    let reading;
    try {
      reading = await readChannel(channel, null, t);
    } catch (err) {
      if (!CHANNEL_REFUSED.has(Number(err?.code))) starterNextAt.set(watchedId, t + STARTER_RETRY_MS);
      actionFailed(watchedId, err, now());
      return 'read-failed';
    }
    if (reading.newestAuthorId && reading.newestAuthorId === reading.botId) return 'unanswered';   // he spoke last, and nobody has answered: not twice in a row
    const context = reading.rows.filter((row) => t - row.message.createdTimestamp < STARTER_CONTEXT_MAX_AGE_MS);
    if (context.length === 0 && !judge.hasTopic(channel.topic)) return 'nothing-to-go-on';   // no purpose and no recent talk to connect a saying to

    const sayings = pickQuotes(quotes ?? loadLibrary(), STARTER_SHORTLIST, random);
    if (sayings.length === 0) return 'no-quotes';
    if (traffic.active() > 0) {   // someone mentioned him while he was reading: they come first
      starterNextAt.delete(watchedId);
      return 'mention';
    }
    if (!mayStartIn(channel, guildId, now())) return 'not-allowed';   // changed while it was read: nothing is sent to the model

    noteStarterLook(guildId, now());
    let result;
    try {
      result = await llm.chat(judge.buildStarterPrompt({ channelName: channel.name, topic: channel.topic, context, quotes: sayings }), { ...LLM_OPTIONS });
    } catch (err) {
      // The pause after a failure holds everything back; this channel then waits behind the others rather than ahead of them.
      starterNextAt.set(watchedId, now() + STARTER_RETRY_MS);
      return modelFailed(err);
    }
    modelAnswered(result);

    const verdict = judge.parseStarter(result.text, { count: sayings.length });
    if (!verdict.readable) {
      complainUnreadable(watchedId, t);
      return 'unreadable';
    }
    if (!verdict.pick) return 'said-nothing';
    return postStarter({
      guildId, watchedId, channel, silenceMs,
      saying: sayings[verdict.pick.index - 1],
      rawQuestion: verdict.pick.question,
      book: reading.book,
      botId: reading.botId,
    });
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
      actionFailed(watchedId, err, now());
      return 'post-failed';   // not counted, and not tried again before starterNextAt (set when this look began)
    }
    governor.record('start', { guildId, channelId: watchedId }, now());   // outside the try: the post happened, and a count that fails must not read as a failed post
    log.log(`[Engagement] Channel ${watchedId}: a conversation-starter.`);
    return 'started';
  }

  // -- 5. welcoming new members -------------------------------------------------

  /**
   * What the greeter asks the model through: the words for a welcome, as the model's text. Null
   * (so a fixed welcome is used) whenever unprompted work must not call the model: a mention is
   * being handled, a pause after a failure is running, or no Groq or Cerebras model is ready.
   */
  async function askForWelcome(messages) {
    if (traffic.active() > 0 || backoff.pausedAt(now()) || !llm.isAvailable({ providers: PROACTIVE_PROVIDERS })) return null;
    let result;
    try {
      result = await llm.chat(messages, { ...LLM_OPTIONS });
    } catch (err) {
      modelFailed(err);
      return null;
    }
    modelAnswered(result);   // outside the try: a failure to count an answer is not a failure of the model
    return result.text;
  }

  const greeter = createGreeter({ client, store, ask: askForWelcome, enabled, now, log, random });

  // -- 6. the timer -----------------------------------------------------------

  /**
   * One turn of the timer: welcome newcomers whose time is up; else look at the channel that has
   * waited longest, if any is ready and nothing stands in the way; if none, at a silent channel
   * that may get a starter. Never overlaps with itself. Resolves to a short word for what happened
   * (the timer ignores it; the tests read it). The words for a look that reached the point of posting:
   *   'acted'        a reaction or a reply went out (even if another part of the same look failed)
   *   'started'      a conversation-starter went out
   *   'post-failed'  he meant to post a reaction, a reply or a starter, and Discord refused or failed every one he tried,
   *                  so nothing went out. (The greeter's own 'send-failed' is a refused welcome.)
   *   'said-nothing' nothing was attempted: the model chose to say nothing, or what it wrote was not fit to post
   *
   * @returns {Promise<'disabled'|'busy'|'greeted'|'send-failed'|'not-enabled'|'channel-unusable'|'nobody-left'|'mention'|'paused'|'no-model'|'nothing-due'|'read-failed'|'nothing-new'|'not-allowed'|'unanswered'|'nothing-to-go-on'|'no-quotes'|'model-failed'|'unreadable'|'acted'|'started'|'post-failed'|'said-nothing'>}
   */
  async function tick() {
    if (!enabled()) return 'disabled';
    if (busy) return 'busy';
    busy = true;
    try {
      const t = now();
      // A welcome does not wait for anything below: newcomers are welcomed even while a mention is being handled or the model is resting.
      // Whatever the greeter did, a refusal included, was this turn's work.
      const welcomed = await greeter.tick(t);
      if (welcomed) return welcomed;
      if (traffic.active() > 0) return 'mention';
      if (backoff.pausedAt(t)) return 'paused';
      forgetStale(t);
      if (!llm.isAvailable({ providers: PROACTIVE_PROVIDERS })) {
        complain('no-model', '[Engagement] No Groq or Cerebras model is ready (no key, or all of them resting), so no unprompted activity for now.', t);
        return 'no-model';
      }
      const next = nextDue(t);
      if (next) return await evaluate(next, t);
      const starter = nextStarter(t);
      return starter ? await evaluateStarter(starter, t) : 'nothing-due';
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err) => log.error('[Engagement] A turn of the timer failed:', firstLine(err)));
    }, TICK_MS);
    timer.unref?.();
  }

  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return {
    onMessage,
    onChannelDeleted,
    onMemberAdd: greeter.onMemberAdd,
    onMemberUpdate: greeter.onMemberUpdate,
    tick,
    start,
    stop,
    /** For the tests: how many channels are being watched, how many have unseen activity, whether unprompted work is paused, how many channels are being given time before another conversation-starter, and how many servers have newcomers waiting. */
    status: () => ({
      watching: channels.size,
      waiting: [...channels.values()].filter((e) => e.dirty).length,
      paused: backoff.pausedAt(now()),
      starterPauses: starterNextAt.size,
      newcomerServers: greeter.status().servers,
    }),
  };
}

module.exports = {
  PROACTIVE_PROVIDERS,
  LLM_OPTIONS,
  TICK_MS,
  SETTLE_MS,
  SETTLE_LIMIT_MS,
  FETCH_LIMIT,
  MAX_TARGET_AGE_MS,
  IDLE_FORGET_MS,
  BACKOFF_START_MS,
  BACKOFF_MAX_MS,
  BLOCKED_MS,
  createTraffic,
  mentionTraffic,
  createRunner,
};
