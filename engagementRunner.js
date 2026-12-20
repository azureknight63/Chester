/**
 * engagementRunner.js
 *
 * Chester joining in on his own: reacting to messages with an emoji and replying when he has
 * something to add. The rules (what a level allows, which channels, quiet hours, the caps) are in
 * engagementPolicy.js; what he asks the model, and how its answer is read, is in
 * engagementJudge.js. This is the part that touches Discord and keeps time.
 *
 * How it works, and what it deliberately does not do:
 *
 *   - A message only *marks* its channel as having had activity (ids and times, in memory). Nothing
 *     about its content is kept, logged or sent anywhere then. A message is dropped at once if it
 *     is not in an allowlisted channel, if its author is a bot or has opted out with /quiet, or if
 *     it is addressed to Chester (those are answered by the mention handler in chester.js).
 *   - A timer looks at the marked channels, one at a time. For a channel whose chatting has died
 *     down and which is due under its level's schedule, it reads the last dozen messages (one REST
 *     call), makes ONE model call and acts on the answer: a few emoji reactions, and perhaps one
 *     reply (a Discord reply to that message, which notifies nobody).
 *   - Mentions come first. Unprompted work uses Groq and Cerebras only, never OpenRouter and never
 *     a model that is resting; it waits while any mention is being answered; there is never more
 *     than one such call in flight; and after any failed call it pauses, for longer each time.
 *   - Because there is only ever one look at a time, "check the caps, then act, then count" cannot
 *     be raced by another look. The checks are repeated after the model has answered, since
 *     settings, quiet hours and opt-outs can change while it thinks.
 *
 * A restart forgets which messages he has already looked at, and the caps (see engagementPolicy.js).
 * He will not react twice to the same message, and a message older than MAX_TARGET_AGE_MS is never
 * answered, so the damage a restart can do is bounded.
 */

'use strict';

const { PermissionFlagsBits: Permission } = require('discord.js');
const engagement = require('./engagement');
const policy = require('./engagementPolicy');
const judge = require('./engagementJudge');
const chatContext = require('./chatContext');

/** Optional work uses only these, so it can never take OpenRouter's daily quota from people who mention him. */
const PROACTIVE_PROVIDERS = Object.freeze(['groq', 'cerebras']);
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
const COMPLAINT_GAP_MS = 60 * 60_000;         // the same complaint is logged at most this often
const MAX_COMPLAINTS_KEPT = 500;

// Discord's refusals that mean "not here, not now" rather than "that one message is gone".
const CHANNEL_REFUSED = new Set([
  50001,    // Missing Access
  50013,    // Missing Permissions
  50083,    // Thread is archived
  160002,   // Cannot reply without permission to read message history
]);
const MESSAGE_GONE = 10008;   // Unknown Message: deleted since it was read; nothing wrong with the channel

// ---------------------------------------------------------------------------
// Mentions have priority
// ---------------------------------------------------------------------------

/**
 * Counts the mention replies in progress. chester.js wraps each one in begin()/end(); unprompted
 * work does not start while the count is above zero.
 */
function createTraffic() {
  let active = 0;
  return {
    /** @returns {() => void} call it when the reply is done (calling it twice counts once) */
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

/**
 * Whether a message is for Chester (or for everyone), and so not his to react to unprompted. When
 * it cannot be told, it counts as addressed to him: he stays out of it.
 */
function isAddressed(message, client) {
  const me = message.guild?.members?.me ?? client.user;
  if (!me || typeof message.mentions?.has !== 'function') return true;
  const content = typeof message.content === 'string' ? message.content : '';
  return message.mentions.has(me) || content.includes('@everyone') || content.includes('@here');
}

const isNewer = (id, than) => BigInt(id) > BigInt(than);

const firstLine = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 200);

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

/**
 * @param {object}   options
 * @param {object}   options.client                discord.js Client
 * @param {object}   [options.store]               engagement.js store (settings and opt-outs)
 * @param {object}   [options.governor]            engagementPolicy.js Governor (the caps)
 * @param {object}   [options.llm]                 llm.js (chat, isAvailable)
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
  enabled = engagement.isEnabled,
  now = Date.now,
  log = console,
  traffic = mentionTraffic,
  onLlmCall = () => {},
} = {}) {
  // Channels that have had activity, by channel id. Only allowlisted channels ever get an entry, so
  // this is bounded by the allowlists (and the threads under them, which are forgotten when idle).
  //   governedId   the channel the allowlist and the caps are about (a thread counts as its parent)
  //   firstAt      when the unseen activity began; newestAt: its latest message
  //   dirty        there is activity he has not looked at
  //   seenThrough  the newest message id he has already considered (never reacted or replied to again)
  const channels = new Map();
  const blockedUntil = new Map();
  const complaints = new Map();
  let busy = false;
  let pausedUntil = 0;
  let backoffMs = 0;
  let timer = null;

  /** Logs a warning, but the same one (by key) only once an hour. */
  function complain(key, message, t) {
    if (t - (complaints.get(key) ?? -Infinity) < COMPLAINT_GAP_MS) return;
    if (complaints.size >= MAX_COMPLAINTS_KEPT) complaints.clear();
    complaints.set(key, t);
    log.warn(message);
  }

  // -- 1. noticing activity ---------------------------------------------------

  /** A message arrived. Cheap, and it remembers nothing about what was said. */
  function onMessage(message) {
    try {
      if (!enabled() || !message.guildId || message.author?.bot || message.webhookId || message.system) return;
      if (isAddressed(message, client)) return;
      const guild = store.getGuild(message.guildId);
      if (!policy.levelAllows(guild.level, 'react')) return;   // every level that does anything includes reacting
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

  /** A channel or thread was deleted: stop watching it, and take a deleted channel off its server's list. */
  function onChannelDeleted(channel) {
    const id = String(channel?.id ?? '');
    channels.delete(id);
    blockedUntil.delete(id);
    if (!channel?.guildId || !id) return;
    try {
      store.removeChannel(channel.guildId, id);   // a thread is not on any list: that changes nothing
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
  }

  /** What he may do in a channel right now: the policy, and what Discord has given him the permissions for. */
  function abilities(channel, entry, guild, t) {
    const info = policy.channelInfo(channel);
    const allowed = (behaviour) => policy.decide({
      enabled: enabled(), guild, guildId: entry.guildId, channel: info, behaviour, governor, date: new Date(t),
    }).ok;
    const permissions = channel.permissionsFor?.(channel.guild?.members?.me ?? client.user);
    const has = (...flags) => permissions?.has(flags) === true;
    const reading = [Permission.ViewChannel, Permission.ReadMessageHistory];
    return {
      react: allowed('react') && has(...reading, Permission.AddReactions),
      chime: allowed('chime') && has(...reading, info.isThread ? Permission.SendMessagesInThreads : Permission.SendMessages),
    };
  }

  /** The channel that has waited longest and is ready to be looked at, or null. */
  function nextDue(t) {
    const waiting = [...channels.entries()].filter(([, e]) => e.dirty).sort(([, a], [, b]) => a.firstAt - b.firstAt);
    for (const [channelId, entry] of waiting) {
      const chatting = t - entry.newestAt < SETTLE_MS && t - entry.firstAt < SETTLE_LIMIT_MS;
      if (chatting || (blockedUntil.get(channelId) ?? 0) > t) continue;
      if (t - entry.newestAt > MAX_TARGET_AGE_MS) {
        entry.dirty = false;   // everything there is too old to answer
        continue;
      }
      const channel = client.channels.cache.get(channelId);
      if (!channel) {
        channels.delete(channelId);
        continue;
      }
      const guild = store.getGuild(entry.guildId);
      if (!governor.evaluationDue({ channelId: entry.governedId, level: guild.level }, t)) continue;
      const can = abilities(channel, entry, guild, t);
      if (can.react || can.chime) return { channelId, channel, entry, can };
    }
    return null;
  }

  // -- 3. looking at one channel ----------------------------------------------

  /** Handles a refusal from Discord. Returns true when nothing more should be tried in this look. */
  function refused(channelId, err, t) {
    const code = Number(err?.code);
    if (code === MESSAGE_GONE) return false;
    if (CHANNEL_REFUSED.has(code)) {
      blockedUntil.set(channelId, t + BLOCKED_MS);
      complain(`refused:${channelId}:${code}`, `[Engagement] Discord refused an action in channel ${channelId} (code ${code}); leaving it alone for an hour.`, t);
      return true;
    }
    complain(`failed:${channelId}`, `[Engagement] An action in channel ${channelId} failed: ${firstLine(err)}`, t);
    return true;
  }

  /** A model call failed: say so, and stay quiet for longer each time in a row. */
  function modelFailed(err, entry, t) {
    onLlmCall(false);
    backoffMs = Math.min(backoffMs ? backoffMs * 2 : BACKOFF_START_MS, BACKOFF_MAX_MS);
    pausedUntil = t + backoffMs;
    entry.dirty = true;   // judge the same messages when he is back, if they are still fresh enough
    log.warn(`[Engagement] The model call failed, so no unprompted activity for ${Math.round(backoffMs / 60_000)} min: ${firstLine(err)}`);
    return 'model-failed';
  }

  /** The recent messages as the model will see them: people only, nobody opted out, nothing addressed to him. */
  async function readChannel(channel, entry, t) {
    const fetched = await channel.messages.fetch({ limit: FETCH_LIMIT });
    const sorted = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    const book = chatContext.newNameBook({ canFetch: false });
    const botId = client.user?.id;
    const rows = [];
    for (const message of sorted) {
      if (!message.author || message.author.bot || message.webhookId || message.system) continue;
      if (isAddressed(message, client) || store.isOptedOut(message.author.id)) continue;
      const text = await chatContext.readableText(message, botId, book);
      if (!text) continue;   // attachments, embeds or stickers with no text
      const name = await chatContext.displayNameOf(message.guild, message.author, message.member, book, { canFetch: false });
      const unseen = entry.seenThrough === null || isNewer(message.id, entry.seenThrough);
      const mine = message.reactions?.cache?.some?.((reaction) => reaction.me) === true;
      rows.push({ message, name, text, fresh: unseen && !mine && t - message.createdTimestamp < MAX_TARGET_AGE_MS });
    }
    return { rows, book, botId, newestId: sorted.at(-1)?.id ?? null };
  }

  /** Carries out the model's answer, checking everything again first. Returns what was done. */
  async function act(channelId, channel, entry, fresh, judgement, { book, botId }) {
    const where = { guildId: entry.guildId, channelId: entry.governedId };
    const mayNow = (behaviour) => policy.decide({
      enabled: enabled(),
      guild: store.getGuild(entry.guildId),
      guildId: entry.guildId,
      channel: policy.channelInfo(channel),
      behaviour,
      governor,
      date: new Date(now()),
    }).ok;
    const done = { reactions: 0, replied: false };

    for (const { index, emoji } of judgement.reactions) {
      if (!mayNow('react')) break;
      const { message } = fresh[index - 1];
      if (store.isOptedOut(message.author.id)) continue;
      try {
        await message.react(emoji);
        governor.record('react', where, now());
        done.reactions += 1;
      } catch (err) {
        if (refused(channelId, err, now())) break;
      }
    }

    if (judgement.reply) {
      const { message, name } = fresh[judgement.reply.index - 1];
      const text = judge.cleanReply(judgement.reply.text, { names: book.names, botId, callerName: name });
      if (text && !store.isOptedOut(message.author.id) && mayNow('chime')) {
        try {
          // A reply to that message that notifies nobody, and that is not posted at all if the message is gone.
          await message.reply({ content: text, allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: true });
          governor.record('chime', where, now());
          done.replied = true;
        } catch (err) {
          refused(channelId, err, now());
        }
      }
    }
    return done;
  }

  /** One look at one channel: read, ask the model once, act. */
  async function evaluate({ channelId, channel, entry, can }, t) {
    // The pause comes first: whatever happens next, this channel is not looked at again before it has passed.
    governor.markEvaluated({ channelId: entry.governedId }, t);
    entry.dirty = false;

    let reading;
    try {
      reading = await readChannel(channel, entry, t);
    } catch (err) {
      refused(channelId, err, t);
      return 'read-failed';
    }
    const fresh = reading.rows.filter((row) => row.fresh);
    if (fresh.length === 0) {
      entry.seenThrough = reading.newestId ?? entry.seenThrough;
      return 'nothing-new';
    }

    const prompt = judge.buildPrompt({
      channelName: channel.name,
      topic: channel.topic ?? channel.parent?.topic,
      context: reading.rows.filter((row) => !row.fresh),
      fresh,
      canReact: can.react,
      canReply: can.chime,
    });
    let result;
    try {
      result = await llm.chat(prompt, { ...LLM_OPTIONS });
    } catch (err) {
      return modelFailed(err, entry, t);
    }
    onLlmCall(true, result.model);
    backoffMs = 0;
    entry.seenThrough = reading.newestId ?? entry.seenThrough;

    const judgement = judge.parseJudgement(result.text, { count: fresh.length, canReact: can.react, canReply: can.chime });
    if (!judgement.readable) {
      complain(`unreadable:${channelId}`, `[Engagement] The model's answer for channel ${channelId} could not be read; doing nothing.`, t);
      return 'unreadable';
    }
    const done = await act(channelId, channel, entry, fresh, judgement, reading);
    if (done.reactions || done.replied) {
      log.log(`[Engagement] Channel ${channelId}: ${policy.plural(done.reactions, 'reaction')}${done.replied ? ' and a reply' : ''}.`);
      return 'acted';
    }
    return 'said-nothing';
  }

  // -- 4. the timer -----------------------------------------------------------

  /**
   * One turn of the timer: look at the channel that has waited longest, if any is ready and nothing
   * stands in the way. Never overlaps with itself. Resolves to a short word for what happened.
   */
  async function tick() {
    if (!enabled()) return 'disabled';
    if (busy) return 'busy';
    busy = true;
    try {
      if (traffic.active() > 0) return 'mention';
      const t = now();
      if (t < pausedUntil) return 'paused';
      forgetStale(t);
      if (!llm.isAvailable({ providers: PROACTIVE_PROVIDERS })) return 'no-model';
      const next = nextDue(t);
      return next ? await evaluate(next, t) : 'nothing-due';
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err) => log.error('[Engagement] A look at a channel failed:', firstLine(err)));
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
    tick,
    start,
    stop,
    /** For tests and diagnostics: how many channels are being watched, and whether unprompted work is paused. */
    status: () => ({ watching: channels.size, waiting: [...channels.values()].filter((e) => e.dirty).length, paused: now() < pausedUntil }),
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
  BACKOFF_START_MS,
  BACKOFF_MAX_MS,
  BLOCKED_MS,
  createTraffic,
  mentionTraffic,
  createRunner,
};
