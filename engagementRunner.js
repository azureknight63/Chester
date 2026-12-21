/**
 * engagementRunner.js
 *
 * Chester joining in on his own: reacting to messages with an emoji, replying when he has
 * something to add, and opening a conversation in a channel that has gone quiet; and, through the
 * greeter (engagementGreeter.js, which engagementWelcome.js makes and this file runs a turn of the
 * timer at a time), welcoming new members. The rules (what a level allows, which channels, quiet
 * hours, the caps) are in engagementPolicy.js; what he asks the model, and how its answer is read,
 * is in engagementJudge.js. What touches Discord is in the files below (reading, posting, the
 * permissions); this file keeps the order of things, and the time.
 *
 * The work is split over several files. Each is made by createRunner from the runner's context (the
 * options it was given, and the runner's one memory, which engagementRunnerState.js creates and the
 * parts read and write in place, never copying), plus by name the few functions of other parts that
 * it needs; what each uses of the context is in its own doc, and which parts write and read each of
 * the maps of the memory is in engagementRunnerState.js:
 *   engagementChannel.js   what can be told about a message or channel by looking at it
 *   engagementLimits.js    the numbers and codes: timings, ages, which of Discord's refusals mean what
 *   engagementBackoff.js   the pause after failed model calls
 *   engagementTraffic.js   the count of mentions being handled
 *   engagementRunnerState.js  what the runner remembers between looks, and the shape of the context
 *   engagementAccess.js    what he may do in a channel right now (policy and permissions)
 *   engagementWatch.js     noticing activity, forgetting, and which channel is due
 *   engagementReader.js    reading a channel as the model will be shown it
 *   engagementAct.js       carrying out the model's answer: reactions and a reply
 *   engagementOutcomes.js  what a refused action, a failed call or an answer changes
 *   engagementStarter.js   choosing a silent channel and its sayings, and posting a starter
 *   engagementWelcome.js   how the greeter asks the model
 * What stays in this file is the order of things: the two kinds of look and a turn of the timer, with
 * the words that say how each ended. It also exports the numbers and the mention counter the tests
 * and chester.js use, from the files that own them.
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
 *     fails is not counted, and ends the look with its own word, 'post-failed', which tells it from
 *     a look where he chose to say nothing ('said-nothing'). It is complained about in the log, at
 *     most once an hour for the same channel (and, when Discord refused it, the same code), and a
 *     refusal of the channel (a missing permission, say) also leaves the channel alone for an hour.
 *     A message that was merely deleted, whose author has blocked him, or that will not take another
 *     reaction is skipped without a word in the log, but still counts as a failed post in the word
 *     the look ends with. Nothing is counted against the caps (the limit of one starter in
 *     starterEveryMs, engagementPolicy.js, among them) until Discord has accepted a post.
 *   - A reaction or a reply that failed is not tried again: the channel's pause began with the look,
 *     and its messages count as seen. A starter that failed to post is tried again, sooner than after
 *     a look that chose to say nothing, on the retry ladder (retryAfterFailedPost, in
 *     engagementStarter.js). Each try is a model call, so it also counts against the server's looks
 *     for the day.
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

const engagement = require('./engagement');
const policy = require('./engagementPolicy');
const judge = require('./engagementJudge');
const { firstLine } = require('./engagementLog');
const { createTraffic, mentionTraffic } = require('./engagementTraffic');
const { BACKOFF_START_MS, BACKOFF_MAX_MS } = require('./engagementBackoff');
const { createRunnerState } = require('./engagementRunnerState');
const { createAccess } = require('./engagementAccess');
const { createWatcher } = require('./engagementWatch');
const { createOutcomes, isChannelRefusal } = require('./engagementOutcomes');
const { createReader } = require('./engagementReader');
const { createActor } = require('./engagementAct');
const { createStarters } = require('./engagementStarter');
const { createWelcome } = require('./engagementWelcome');
const {
  PROACTIVE_PROVIDERS, LLM_OPTIONS, TICK_MS, SETTLE_MS, SETTLE_LIMIT_MS, FETCH_LIMIT, MAX_TARGET_AGE_MS, IDLE_FORGET_MS, BLOCKED_MS,
  STARTER_CONTEXT_MAX_AGE_MS, STARTER_RETRY_MS,
} = require('./engagementLimits');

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
  // What every part is made from: the options above, and the runner's one memory (engagementRunnerState.js),
  // which is created here, once, and shared: the parts read and write those very maps, never a copy.
  /** @type {RunnerContext} */
  const ctx = { client, store, governor, llm, quotes, random, enabled, now, log, traffic, onLlmCall, state: createRunnerState({ log }) };
  const { channels, starterNextAt, starterLookedAt, backoff, complain } = ctx.state;

  // Each part is made from that context and, by name, the functions of earlier parts that it needs.
  const { allowedNow, abilities, mayStartIn } = createAccess(ctx);
  const { actionFailed, modelFailed, modelAnswered, complainUnreadable } = createOutcomes(ctx);
  const watcher = createWatcher(ctx, { abilities });
  const { readChannel } = createReader(ctx);
  const { act } = createActor(ctx, { allowedNow, actionFailed });
  const starters = createStarters(ctx, { mayStartIn, actionFailed });
  const greeter = createWelcome(ctx, { modelFailed, modelAnswered });
  let busy = false;
  let timer = null;

  // -- looking at one channel ---------------------------------------------------

  /**
   * One look at one channel: read, ask the model once, act. It is given what watcher.nextDue()
   * chose (its entry is a WatchedChannel) and resolves to one of the words tick() lists.
   */
  async function evaluate({ watchedId, channel, entry, can }, t) {
    // The pause comes first: whatever happens next, this channel is not looked at again before it has passed.
    governor.markEvaluated({ channelId: entry.governedId }, t);
    entry.dirty = false;

    let reading;
    try {
      reading = await readChannel(channel, entry.seenThrough, t);
    } catch (err) {
      if (!isChannelRefusal(err)) entry.dirty = true;   // trouble that may pass: try these messages again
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
      return 'acted';   // even if part of what he tried failed (that is in the log, unless Discord skipped it without a word): what went out is counted
    }
    return done.failed > 0 ? 'post-failed' : 'said-nothing';   // he tried, and Discord would not have it (the log may have no line for it: see act); or nothing was tried
  }

  // -- opening a conversation ---------------------------------------------------

  /** One look at a silent channel: read what was said before, show the model a few sayings, post one if it fits. */
  async function evaluateStarter({ guildId, watchedId, channel, silenceMs }, t) {
    starterNextAt.set(watchedId, t + silenceMs);   // not considered again for as long again, unless a failure below says otherwise
    starterLookedAt.set(watchedId, t);

    let reading;
    try {
      reading = await readChannel(channel, null, t);
    } catch (err) {
      if (!isChannelRefusal(err)) starterNextAt.set(watchedId, t + STARTER_RETRY_MS);
      actionFailed(watchedId, err, now());
      return 'read-failed';
    }
    if (reading.newestAuthorId && reading.newestAuthorId === reading.botId) return 'unanswered';   // he spoke last, and nobody has answered: not twice in a row
    const context = reading.rows.filter((row) => t - row.message.createdTimestamp < STARTER_CONTEXT_MAX_AGE_MS);
    if (context.length === 0 && !judge.hasTopic(channel.topic)) return 'nothing-to-go-on';   // no purpose and no recent talk to connect a saying to

    const sayings = starters.shortlist();
    if (sayings.length === 0) return 'no-quotes';
    if (traffic.active() > 0) {   // someone mentioned him while he was reading: they come first
      starterNextAt.delete(watchedId);
      return 'mention';
    }
    if (!mayStartIn(channel, guildId, now())) return 'not-allowed';   // changed while it was read: nothing is sent to the model

    starters.noteStarterLook(guildId, now());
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
    return starters.postStarter({
      guildId, watchedId, channel, silenceMs,
      saying: sayings[verdict.pick.index - 1],
      rawQuestion: verdict.pick.question,
      book: reading.book,
      botId: reading.botId,
    });
  }

  // -- the timer ----------------------------------------------------------------

  /**
   * One turn of the timer: welcome newcomers whose time is up; else look at the channel that has
   * waited longest, if any is ready and nothing stands in the way; if none, at a silent channel
   * that may get a starter. Never overlaps with itself. Resolves to a short word for what happened
   * (the timer ignores it; the tests read it). The words for a look that reached the point of posting:
   *   'acted'        a reaction or a reply went out (even if another part of the same look failed)
   *   'started'      a conversation-starter went out
   *   'post-failed'  he tried to post a reaction, a reply or a starter, and Discord refused or failed every one he tried,
   *                  so nothing went out. (That includes a message that was deleted, or whose author has blocked him,
   *                  though the log then says nothing.) The greeter's own 'send-failed' is a refused welcome.
   *   'said-nothing' nothing was attempted: the model chose to say nothing, or what it wrote was not fit to post,
   *                  or something changed since it was asked (the settings, quiet hours, an opt-out; for a starter,
   *                  the channel woke up or he lost the permission), so that what it chose was left unposted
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
      watcher.forgetStale(t);
      if (!llm.isAvailable({ providers: PROACTIVE_PROVIDERS })) {
        complain('no-model', '[Engagement] No Groq or Cerebras model is ready (no key, or all of them resting), so no unprompted activity for now.', t);
        return 'no-model';
      }
      const next = watcher.nextDue(t);
      if (next) return await evaluate(next, t);
      const starter = starters.nextStarter(t);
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
    onMessage: watcher.onMessage,
    onChannelDeleted: watcher.onChannelDeleted,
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
