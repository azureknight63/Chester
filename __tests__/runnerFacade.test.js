'use strict';

// engagementRunner.js is the one module the rest of the bot (chester.js, the tests) imports for unprompted
// engagement: createRunner, the mention counter and the numbers the tests lean on. Its work is split over several
// files, so what must not change is the door itself: the names it exports, what each is, the keys of the object
// createRunner hands back, and the one counter (mentionTraffic) that chester.js and every default runner share.
// The lists below were written down from the file before it was split.

const engagement = require('../engagement');
const policy = require('../engagementPolicy');
const runnerModule = require('../engagementRunner');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// What engagementRunner.js exported before it was split, and what each export is.
const EXPORTS = Object.freeze({
  PROACTIVE_PROVIDERS: 'object',
  LLM_OPTIONS: 'object',
  TICK_MS: 'number',
  SETTLE_MS: 'number',
  SETTLE_LIMIT_MS: 'number',
  FETCH_LIMIT: 'number',
  MAX_TARGET_AGE_MS: 'number',
  IDLE_FORGET_MS: 'number',
  BACKOFF_START_MS: 'number',
  BACKOFF_MAX_MS: 'number',
  BLOCKED_MS: 'number',
  createTraffic: 'function',
  mentionTraffic: 'object',
  createRunner: 'function',
});

// The numbers as they were, so that a constant that moved to another file cannot come out different.
const NUMBERS = Object.freeze({
  TICK_MS: 30_000,
  SETTLE_MS: 20_000,
  SETTLE_LIMIT_MS: 2 * MINUTE,
  FETCH_LIMIT: 12,
  MAX_TARGET_AGE_MS: 45 * MINUTE,
  IDLE_FORGET_MS: 24 * HOUR,
  BACKOFF_START_MS: 5 * MINUTE,
  BACKOFF_MAX_MS: HOUR,
  BLOCKED_MS: HOUR,
});

// The keys of the object createRunner returns, and what each is.
const RUNNER_KEYS = Object.freeze({
  onMessage: 'function',
  onChannelDeleted: 'function',
  onMemberAdd: 'function',
  onMemberUpdate: 'function',
  tick: 'function',
  start: 'function',
  stop: 'function',
  status: 'function',
});

const STATUS_KEYS = ['newcomerServers', 'paused', 'starterPauses', 'waiting', 'watching'];

const GUILD_ID = '300000000000000001';
const BOT_ID = '1085593590882893886';

/** A runner on fakes: no Discord, no model, no settings file. */
function makeRunner(extra = {}) {
  const log = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const store = engagement.createStore({ file: null, log: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });
  const guild = { id: GUILD_ID, members: { me: { id: BOT_ID }, cache: new Map(), fetch: jest.fn() } };
  const client = { user: { id: BOT_ID, bot: true }, channels: { cache: new Map() }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
  const llm = { chat: jest.fn(async () => ({ text: '{}', model: 'groq:test' })), isAvailable: jest.fn(() => true) };
  const runner = runnerModule.createRunner({
    client, store, governor: new policy.Governor(), llm, quotes: [], random: () => 0, enabled: () => true, now: () => Date.UTC(2026, 5, 15, 12, 0, 0), log, ...extra,
  });
  return { runner, llm, log, store, client };
}

describe('what engagementRunner exports', () => {
  test('is exactly the set of names it exported before it was split, no more and no fewer', () => {
    expect(Object.keys(runnerModule).sort()).toEqual(Object.keys(EXPORTS).sort());
  });

  test.each(Object.entries(EXPORTS))('%s is still a %s', (name, kind) => {
    expect(typeof runnerModule[name]).toBe(kind);
    expect(runnerModule[name]).not.toBeNull();
  });

  test.each(Object.entries(NUMBERS))('%s is still %d', (name, value) => {
    expect(runnerModule[name]).toBe(value);
  });

  test('the providers that unprompted work may use are still the frozen pair, and the model options still name that very list', () => {
    expect(runnerModule.PROACTIVE_PROVIDERS).toEqual(['groq', 'cerebras']);
    expect(Object.isFrozen(runnerModule.PROACTIVE_PROVIDERS)).toBe(true);
    expect(Object.isFrozen(runnerModule.LLM_OPTIONS)).toBe(true);
    expect(runnerModule.LLM_OPTIONS).toEqual({ providers: ['groq', 'cerebras'], skipResting: true, max_tokens: 1024, temperature: 0.7 });
    expect(runnerModule.LLM_OPTIONS.providers).toBe(runnerModule.PROACTIVE_PROVIDERS);
  });

  test('the timings still make sense together', () => {
    expect(runnerModule.SETTLE_MS).toBeLessThan(runnerModule.SETTLE_LIMIT_MS);
    expect(runnerModule.BACKOFF_START_MS).toBeLessThanOrEqual(runnerModule.BACKOFF_MAX_MS);
    expect(runnerModule.TICK_MS).toBeLessThan(runnerModule.SETTLE_LIMIT_MS);
  });
});

describe('the mention counter', () => {
  test('createTraffic still returns a counter with begin() and active(), and nothing else', () => {
    const traffic = runnerModule.createTraffic();
    expect(Object.keys(traffic).sort()).toEqual(['active', 'begin']);
    expect(traffic.active()).toBe(0);
    const end = traffic.begin();
    expect(typeof end).toBe('function');
    expect(traffic.active()).toBe(1);
    end();
    end();   // twice counts once
    expect(traffic.active()).toBe(0);
  });

  test('each call of createTraffic is a counter of its own', () => {
    const a = runnerModule.createTraffic();
    const b = runnerModule.createTraffic();
    const end = a.begin();
    expect(a.active()).toBe(1);
    expect(b.active()).toBe(0);
    end();
  });

  test('mentionTraffic is a counter of the same shape', () => {
    expect(Object.keys(runnerModule.mentionTraffic).sort()).toEqual(['active', 'begin']);
    expect(runnerModule.mentionTraffic.active()).toBe(0);
  });

  test('a runner built without a counter of its own is held back by mentionTraffic, the one chester.js uses', async () => {
    const { runner, llm } = makeRunner();
    const end = runnerModule.mentionTraffic.begin();
    try {
      expect(await runner.tick()).toBe('mention');
    } finally {
      end();
    }
    expect(runnerModule.mentionTraffic.active()).toBe(0);
    expect(await runner.tick()).toBe('nothing-due');
    expect(llm.chat).not.toHaveBeenCalled();
  });

  test('a runner given a counter of its own looks at that one, and not at mentionTraffic', async () => {
    const traffic = runnerModule.createTraffic();
    const { runner } = makeRunner({ traffic });
    const other = runnerModule.mentionTraffic.begin();
    try {
      expect(await runner.tick()).toBe('nothing-due');
      const end = traffic.begin();
      expect(await runner.tick()).toBe('mention');
      end();
    } finally {
      other();
    }
  });
});

describe('what createRunner returns', () => {
  test('is an object with exactly the keys it had before the split, each of the kind it was', () => {
    const { runner } = makeRunner();
    expect(Object.keys(runner).sort()).toEqual(Object.keys(RUNNER_KEYS).sort());
    for (const [name, kind] of Object.entries(RUNNER_KEYS)) expect(typeof runner[name]).toBe(kind);
  });

  test('status() still reports the five numbers and flags it did, all at rest for a runner that has seen nothing', () => {
    const { runner } = makeRunner();
    const status = runner.status();
    expect(Object.keys(status).sort()).toEqual(STATUS_KEYS);
    expect(status).toEqual({ watching: 0, waiting: 0, paused: false, starterPauses: 0, newcomerServers: 0 });
  });

  test('each runner has its own state: what one sees, the next does not', () => {
    const a = makeRunner();
    const b = makeRunner();
    expect(a.runner).not.toBe(b.runner);
    a.runner.onChannelDeleted({ id: '400000000000000001' });
    expect(b.runner.status()).toEqual({ watching: 0, waiting: 0, paused: false, starterPauses: 0, newcomerServers: 0 });
  });

  test('the timer can be started and stopped without a turn being run', () => {
    jest.useFakeTimers();
    try {
      const { runner, llm } = makeRunner();
      runner.start();
      runner.start();   // a second start changes nothing
      runner.stop();
      jest.advanceTimersByTime(runnerModule.TICK_MS * 3);
      expect(llm.chat).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a runner that is switched off does nothing, and says so', async () => {
    const { runner } = makeRunner({ enabled: () => false });
    expect(await runner.tick()).toBe('disabled');
  });
});

// ---------------------------------------------------------------------------
// What the facade re-exports, and the pieces behind it
// ---------------------------------------------------------------------------

const { ChannelType } = require('discord.js');
const limits = require('../engagementLimits');
const trafficModule = require('../engagementTraffic');
const backoffModule = require('../engagementBackoff');
const channelModule = require('../engagementChannel');
const { createRunnerState, newChannelEntry } = require('../engagementRunnerState');
const { createOutcomes, isChannelRefusal } = require('../engagementOutcomes');
const { createWatcher } = require('../engagementWatch');
const { createStarters, pickQuotes, retryAfterFailedPost } = require('../engagementStarter');
const chatContext = require('../chatContext');
const { createReader } = require('../engagementReader');
const { createAccess } = require('../engagementAccess');

const DISCORD_EPOCH = 1420070400000n;
/** The id Discord would give a message made at this time (ids hold their own time). */
const snowflakeAt = (ms) => String((BigInt(ms) - DISCORD_EPOCH) << 22n);
const NOON = Date.UTC(2026, 5, 15, 12, 0, 0);
const quiet = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });

describe('the facade re-exports the pieces, it does not copy them', () => {
  test('the mention counters are the very ones the traffic module makes', () => {
    expect(runnerModule.createTraffic).toBe(trafficModule.createTraffic);
    expect(runnerModule.mentionTraffic).toBe(trafficModule.mentionTraffic);
  });

  test('the pause lengths are the ones the backoff module uses', () => {
    expect(runnerModule.BACKOFF_START_MS).toBe(backoffModule.BACKOFF_START_MS);
    expect(runnerModule.BACKOFF_MAX_MS).toBe(backoffModule.BACKOFF_MAX_MS);
  });

  test.each(['PROACTIVE_PROVIDERS', 'LLM_OPTIONS', 'TICK_MS', 'SETTLE_MS', 'SETTLE_LIMIT_MS', 'FETCH_LIMIT', 'MAX_TARGET_AGE_MS', 'IDLE_FORGET_MS', 'BLOCKED_MS'])(
    '%s is the value the limits module holds',
    (name) => {
      expect(limits[name]).toBeDefined();
      expect(runnerModule[name]).toBe(limits[name]);
    },
  );

  test('everything the facade exports is named in its own doc, and nothing the pieces keep to themselves leaked out', () => {
    for (const name of ['STARTER_SHORTLIST', 'STARTER_CONTEXT_MAX_AGE_MS', 'STARTER_RETRY_MS', 'DAY_MS', 'CHANNEL_REFUSED', 'MESSAGE_SKIPPED', 'createBackoff', 'createRunnerState', 'pickQuotes']) {
      expect(runnerModule).not.toHaveProperty(name);
    }
  });
});

describe('what each piece of the runner exports', () => {
  // The names as the files stood before the findings of the code scrub were applied, with what that added (marked) and without
  // what it dropped (marked): a refactor of the pieces changes none of the rest.
  const EXPORTED = {
    engagementOutcomes: ['createOutcomes', 'isChannelRefusal' /* added */],
    engagementStarter: ['createStarters', 'pickQuotes', 'retryAfterFailedPost' /* loadLibrary: dropped, nothing used it */],
    engagementLimits: [
      'BLOCKED_MS', 'CHANNEL_REFUSED', 'DAY_MS', 'FETCH_LIMIT', 'HOUR_MS' /* added */, 'IDLE_FORGET_MS', 'LLM_OPTIONS', 'MAX_TARGET_AGE_MS', 'MESSAGE_SKIPPED',
      'MINUTE_MS' /* added */, 'PROACTIVE_PROVIDERS', 'SETTLE_LIMIT_MS', 'SETTLE_MS', 'STARTER_CONTEXT_MAX_AGE_MS', 'STARTER_RETRY_MS', 'STARTER_SHORTLIST', 'TICK_MS',
    ],
    engagementChannel: ['canSpeakIn' /* added */, 'isAddressed', 'mentionsEveryone' /* added */, 'isNewer', 'isPerson', 'isStarterChannel', 'lastActivityAt', 'newestId', 'newestMessage', 'offLimitsThread', 'selfOf', 'snowflakeTime'],
    engagementRunnerState: ['createRunnerState', 'newChannelEntry' /* added */],
    engagementWatch: ['createWatcher'],
    engagementAct: ['createActor'],
    engagementReader: ['createReader'],
    engagementAccess: ['createAccess'],
    engagementBackoff: ['BACKOFF_MAX_MS', 'BACKOFF_START_MS', 'createBackoff'],
    engagementWelcome: ['createWelcome'],
    engagementTraffic: ['createTraffic', 'mentionTraffic'],
  };

  test.each(Object.entries(EXPORTED))('%s exports exactly these names, no more and no fewer', (file, names) => {
    expect(Object.keys(require(`../${file}`)).sort()).toEqual([...names].sort());
  });

  test('a minute, an hour and a day are what they say, and the timings written in them are the numbers they were', () => {
    expect([limits.MINUTE_MS, limits.HOUR_MS, limits.DAY_MS]).toEqual([60_000, 3_600_000, 86_400_000]);
    expect(limits.SETTLE_LIMIT_MS).toBe(120_000);
    expect(limits.MAX_TARGET_AGE_MS).toBe(2_700_000);
    expect(limits.IDLE_FORGET_MS).toBe(86_400_000);
    expect(limits.BLOCKED_MS).toBe(3_600_000);
    expect(limits.STARTER_CONTEXT_MAX_AGE_MS).toBe(604_800_000);
    expect(limits.STARTER_RETRY_MS).toBe(600_000);
    expect(backoffModule.BACKOFF_START_MS).toBe(300_000);
    expect(backoffModule.BACKOFF_MAX_MS).toBe(3_600_000);
  });
});

describe('whether a message is for everyone', () => {
  test.each([
    ['Discord marked it as one', { mentions: { everyone: true }, content: 'look' }, true],
    ['it says @everyone without the permission to ping', { mentions: { everyone: false }, content: 'hey @everyone' }, true],
    ['it says @here', { mentions: {}, content: '@here now' }, true],
    ['it is an ordinary message', { mentions: { everyone: false }, content: 'everyone is here' }, false],
    ['it has no text and no mentions', {}, false],
  ])('%s', (_name, message, expected) => {
    expect(channelModule.mentionsEveryone(message)).toBe(expected);
  });
});

describe('asking the model, on the runner\'s behalf', () => {
  function outcomes({ chat = jest.fn(async () => ({ text: 'ok', model: 'groq:test' })), available = true, active = 0 } = {}) {
    const state = createRunnerState({ log: quiet() });
    const llm = { chat, isAvailable: jest.fn(() => available) };
    const onLlmCall = jest.fn();
    const made = createOutcomes({ llm, traffic: { active: () => active }, now: () => NOON, log: quiet(), onLlmCall, state });
    return { ...made, llm, onLlmCall, state };
  }

  test('a call is made on the terms of unprompted work, and its answer counted and handed back', async () => {
    const { askModel, llm, onLlmCall } = outcomes();
    expect(await askModel(['a prompt'])).toEqual({ text: 'ok', model: 'groq:test' });
    expect(llm.chat).toHaveBeenCalledWith(['a prompt'], { providers: ['groq', 'cerebras'], skipResting: true, max_tokens: 1024, temperature: 0.7 });
    expect(onLlmCall).toHaveBeenCalledWith(true, 'groq:test');
  });

  test('a call that fails gives null, is counted, and begins the pause', async () => {
    const { askModel, modelBlocked, onLlmCall } = outcomes({ chat: jest.fn(async () => { throw new Error('down'); }) });
    expect(await askModel(['a prompt'])).toBeNull();
    expect(onLlmCall).toHaveBeenCalledWith(false);
    expect(modelBlocked(NOON)).toBe('paused');
  });

  test.each([
    [{}, null],
    [{ active: 1 }, 'mention'],
    [{ available: false }, 'no-model'],
    [{ active: 1, available: false }, 'mention'],
  ])('what stands in the way: %p gives %p', (options, expected) => {
    expect(outcomes(options).modelBlocked(NOON)).toBe(expected);
  });
});

describe('what is said when Discord refuses a channel', () => {
  test('says how long it is left alone, from the length it really is', () => {
    const state = createRunnerState({ log: quiet() });
    const complain = jest.fn();
    state.complain = complain;
    const { actionFailed } = createOutcomes({ now: () => NOON, log: quiet(), onLlmCall: jest.fn(), state });
    actionFailed('400000000000000001', { code: 50013 }, NOON);
    expect(complain).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('leaving it alone for 60 min.'), NOON);
  });
});

describe('whether an error from Discord is a refusal of the channel', () => {
  test.each([...limits.CHANNEL_REFUSED])('code %i is, whether it comes as a number or as text', (code) => {
    expect(isChannelRefusal({ code })).toBe(true);
    expect(isChannelRefusal({ code: String(code) })).toBe(true);
    expect(isChannelRefusal(Object.assign(new Error('Discord says no'), { code }))).toBe(true);
  });

  test.each([...limits.MESSAGE_SKIPPED])('code %i, which is about one message only, is not', (code) => {
    expect(isChannelRefusal({ code })).toBe(false);
  });

  test('a failure of some other kind, or something that is no error at all, is not', () => {
    for (const err of [new Error('socket hang up'), { code: 50035 }, { code: 'ECONNRESET' }, { code: NaN }, {}, null, undefined, 'Missing Permissions', 50013]) {
      expect(isChannelRefusal(err)).toBe(false);
    }
  });

  test('is the one answer actionFailed goes by: a refusal blocks the channel, and nothing else does', () => {
    const state = createRunnerState({ log: quiet() });
    const { actionFailed } = createOutcomes({ now: () => NOON, log: quiet(), onLlmCall: jest.fn(), state });
    for (const code of [...limits.CHANNEL_REFUSED, ...limits.MESSAGE_SKIPPED, 50035, undefined]) {
      state.blockedUntil.clear();
      actionFailed('400000000000000001', { code }, NOON);
      expect(state.blockedUntil.has('400000000000000001')).toBe(isChannelRefusal({ code }));
    }
  });
});

describe('the pause after failed model calls', () => {
  test('is five minutes, doubles with every failure in a row up to an hour, and starts over after an answer', () => {
    const backoff = backoffModule.createBackoff();
    expect(backoff.pausedAt(NOON)).toBe(false);
    const lengths = [];
    for (let i = 0; i < 6; i++) lengths.push(backoff.failed(NOON));
    expect(lengths).toEqual([5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 40 * MINUTE, HOUR, HOUR]);
    expect(backoff.pausedAt(NOON + HOUR - 1)).toBe(true);
    expect(backoff.pausedAt(NOON + HOUR)).toBe(false);
    backoff.succeeded();
    expect(backoff.failed(NOON)).toBe(5 * MINUTE);
  });

  test('each pause is counted from the failure it follows', () => {
    const backoff = backoffModule.createBackoff();
    backoff.failed(NOON);
    expect(backoff.pausedAt(NOON + 5 * MINUTE - 1)).toBe(true);
    expect(backoff.pausedAt(NOON + 5 * MINUTE)).toBe(false);
    backoff.failed(NOON + 10 * MINUTE);   // the second: ten minutes from now
    expect(backoff.pausedAt(NOON + 10 * MINUTE + 10 * MINUTE - 1)).toBe(true);
    expect(backoff.pausedAt(NOON + 10 * MINUTE + 10 * MINUTE)).toBe(false);
  });
});

describe('what can be told about a message or a channel by looking at it', () => {
  const { selfOf, isAddressed, isPerson, offLimitsThread, snowflakeTime, newestMessage, newestId, isStarterChannel, lastActivityAt } = channelModule;
  const me = { id: BOT_ID };
  const client = { user: me };
  const mentions = (...people) => ({ has: (who) => people.includes(who) });

  test('a snowflake id gives back the time it was made at', () => {
    for (const ms of [NOON, NOON - 3 * HOUR, Date.UTC(2020, 0, 1)]) expect(snowflakeTime(snowflakeAt(ms))).toBe(ms);
  });

  test('the newest message is the one with the biggest id, compared as numbers and not as text', () => {
    const messages = [{ id: '900000000000000000' }, { id: '1000000000000000000' }, { id: '950000000000000000' }];
    expect(newestMessage(messages)).toBe(messages[1]);
    expect(newestId(messages)).toBe('1000000000000000000');
    expect(newestMessage([])).toBeNull();
    expect(newestId([])).toBeNull();
  });

  test('he is himself as a member of the server when that is cached, and as the client user when it is not', () => {
    const member = { id: BOT_ID, displayName: 'Chester' };
    expect(selfOf({ members: { me: member } }, client)).toBe(member);
    expect(selfOf({ members: {} }, client)).toBe(me);
    expect(selfOf(null, client)).toBe(me);
  });

  test('a message is addressed to him when it mentions him, everyone or here, and when that cannot be told', () => {
    const message = (content, has) => ({ guild: null, content, mentions: has });
    expect(isAddressed(message('hello', mentions()), client)).toBe(false);
    expect(isAddressed(message('hello', mentions(me)), client)).toBe(true);
    expect(isAddressed(message('hello @everyone', mentions()), client)).toBe(true);
    expect(isAddressed(message('hello @here', mentions()), client)).toBe(true);
    expect(isAddressed(message('hello', undefined), client)).toBe(true);
    expect(isAddressed(message(undefined, mentions()), client)).toBe(false);
    expect(isAddressed(message('hello', mentions()), { user: null })).toBe(true);
  });

  test('a person is somebody who is not a bot, and not a webhook or a system message', () => {
    expect(isPerson({ author: { bot: false } })).toBe(true);
    expect(isPerson({ author: { bot: true } })).toBe(false);
    expect(isPerson({ author: { bot: false }, webhookId: '1' })).toBe(false);
    expect(isPerson({ author: { bot: false }, system: true })).toBe(false);
    expect(isPerson({})).toBe(false);
    expect(isPerson(null)).toBe(false);
  });

  test('threads that are private, locked or archived are off limits, and nothing else is', () => {
    const thread = (extra) => ({ isThread: () => true, type: ChannelType.PublicThread, locked: false, archived: false, ...extra });
    expect(offLimitsThread(thread({}))).toBe(false);
    expect(offLimitsThread(thread({ type: ChannelType.PrivateThread }))).toBe(true);
    expect(offLimitsThread(thread({ locked: true }))).toBe(true);
    expect(offLimitsThread(thread({ archived: true }))).toBe(true);
    expect(offLimitsThread({ isThread: () => false, type: ChannelType.PrivateThread, locked: true })).toBe(false);
    expect(offLimitsThread(undefined)).toBe(false);
  });

  test('a place to strike up a chat is an ordinary text channel of this server that he can read', () => {
    const channel = (extra) => ({ type: ChannelType.GuildText, guildId: GUILD_ID, messages: { fetch: () => {} }, ...extra });
    expect(isStarterChannel(channel({}), GUILD_ID)).toBe(true);
    expect(isStarterChannel(channel({ type: ChannelType.GuildAnnouncement }), GUILD_ID)).toBe(false);
    expect(isStarterChannel(channel({ type: ChannelType.PublicThread }), GUILD_ID)).toBe(false);
    expect(isStarterChannel(channel({ guildId: '300000000000000002' }), GUILD_ID)).toBe(false);
    expect(isStarterChannel(channel({ messages: undefined }), GUILD_ID)).toBe(false);
    expect(isStarterChannel(undefined, GUILD_ID)).toBe(false);
  });

  test('a channel was last active at its last message, or when it was made, or at its newest thread', () => {
    const thread = (lastMessageId) => ({ lastMessageId });
    const channel = (extra) => ({ lastMessageId: snowflakeAt(NOON - 5 * HOUR), threads: { cache: new Map() }, ...extra });
    expect(lastActivityAt(channel({}))).toBe(NOON - 5 * HOUR);
    expect(lastActivityAt(channel({ lastMessageId: null, createdTimestamp: NOON - 9 * HOUR }))).toBe(NOON - 9 * HOUR);
    expect(lastActivityAt(channel({ lastMessageId: 'not an id', createdTimestamp: NOON - 9 * HOUR }))).toBe(NOON - 9 * HOUR);
    expect(lastActivityAt(channel({ lastMessageId: null }))).toBeNull();
    const withThreads = channel({ threads: { cache: new Map([['a', thread(snowflakeAt(NOON - HOUR))], ['b', thread(snowflakeAt(NOON - 8 * HOUR))], ['c', thread('junk')]]) } });
    expect(lastActivityAt(withThreads)).toBe(NOON - HOUR);
    expect(lastActivityAt(channel({ threads: undefined }))).toBe(NOON - 5 * HOUR);
  });
});

describe('the sayings a starter look is shown', () => {
  const saying = (i) => `## \u201cSaying number ${i}.\u201d\n\u2013 Source ${i}`;
  const library = Array.from({ length: 30 }, (_, i) => saying(i + 1));

  test('are the first ones when the dice come up zero, and no more than asked for', () => {
    expect(pickQuotes(library, 12, () => 0)).toEqual(library.slice(0, 12));
    expect(pickQuotes(library, 100, () => 0)).toHaveLength(30);
    expect(pickQuotes(library, 0, () => 0)).toEqual([]);
  });

  test('are different ones, whatever the dice say, and the dice are only looked at once for each', () => {
    const random = jest.fn(() => 0.999);
    const picked = pickQuotes(library, 12, random);
    expect(new Set(picked).size).toBe(12);
    expect(random).toHaveBeenCalledTimes(12);
    for (const one of picked) expect(library).toContain(one);
  });

  test('a die that is not a number, or is negative, picks the first of what is left', () => {
    expect(pickQuotes(library, 3, () => NaN)).toEqual(library.slice(0, 3));
    expect(pickQuotes(library, 3, () => -1)).toEqual(library.slice(0, 3));
  });

  test('leave out what is not a usable saying, and a library that is not a list gives none', () => {
    expect(pickQuotes([saying(1), '', 42, null, saying(2)], 12, () => 0)).toEqual([saying(1), saying(2)]);
    expect(pickQuotes(null, 12, () => 0)).toEqual([]);
    expect(pickQuotes({ not: 'a list' }, 12, () => 0)).toEqual([]);
  });

  test('do not reorder the library that was handed in', () => {
    const copy = [...library];
    pickQuotes(library, 12, () => 0.7);
    expect(library).toEqual(copy);
  });
});

describe('the pieces of the runner share the one memory they are handed', () => {
  const MEMORY = ['backoff', 'blockedUntil', 'channels', 'complain', 'starterFailures', 'starterLookedAt', 'starterLooks', 'starterNextAt'];
  const MAPS = ['blockedUntil', 'channels', 'starterFailures', 'starterLookedAt', 'starterLooks', 'starterNextAt'];

  test('every runner is made its own memory, with all that the pieces use', () => {
    const a = createRunnerState({ log: quiet() });
    const b = createRunnerState({ log: quiet() });
    expect(Object.keys(a).sort()).toEqual(MEMORY);
    for (const name of MAPS) {
      expect(a[name]).toBeInstanceOf(Map);
      expect(a[name].size).toBe(0);
      expect(a[name]).not.toBe(b[name]);
    }
    expect(typeof a.complain).toBe('function');
    expect(a.backoff).not.toBe(b.backoff);
  });

  test('a refusal from Discord is written to the memory it was handed, and a message that is gone is not one', () => {
    const state = createRunnerState({ log: quiet() });
    const log = quiet();
    const { actionFailed } = createOutcomes({ now: () => NOON, log, onLlmCall: jest.fn(), state });
    expect(actionFailed('400000000000000001', { code: 10008 }, NOON)).toBe(false);   // Unknown Message: carry on
    expect(state.blockedUntil.size).toBe(0);
    expect(actionFailed('400000000000000001', { code: 50013 }, NOON)).toBe(true);    // Missing Permissions: leave the channel alone
    expect(state.blockedUntil.get('400000000000000001')).toBe(NOON + limits.BLOCKED_MS);
    expect(actionFailed('400000000000000002', new Error('boom'), NOON)).toBe(true);  // anything else: stop, and complain
    expect(state.blockedUntil.has('400000000000000002')).toBe(false);
  });

  test('a failed model call begins the pause the whole runner looks at, and an answer ends the run of failures', () => {
    const state = createRunnerState({ log: quiet() });
    const log = quiet();
    const onLlmCall = jest.fn();
    const { modelFailed, modelAnswered } = createOutcomes({ now: () => NOON, log, onLlmCall, state });
    expect(modelFailed(new Error('down'))).toBe('model-failed');
    expect(state.backoff.pausedAt(NOON)).toBe(true);
    expect(onLlmCall).toHaveBeenLastCalledWith(false);
    expect(log.warn).toHaveBeenCalledTimes(1);
    modelAnswered({ model: 'groq:x' });
    expect(onLlmCall).toHaveBeenLastCalledWith(true, 'groq:x');
    modelFailed(new Error('down again'));
    expect(state.backoff.pausedAt(NOON + 5 * MINUTE - 1)).toBe(true);
    expect(state.backoff.pausedAt(NOON + 5 * MINUTE)).toBe(false);   // five minutes again, not ten: the answer in between started it over
  });

  describe('the entry for a channel that has had its first activity', () => {
    const channelInfo = { id: '400000000000000001', isThread: false, parentId: null };

    test('is for the server and the channel it is governed by, with the times of that first activity and nothing considered yet', () => {
      expect(newChannelEntry(channelInfo, GUILD_ID, NOON)).toEqual({ guildId: GUILD_ID, governedId: '400000000000000001', firstAt: NOON, burstAt: NOON, newestAt: NOON, dirty: false, seenThrough: null });
    });

    test('is governed by the parent when the activity was in a thread, and holds the server id as text', () => {
      const entry = newChannelEntry({ id: '400000000000000009', isThread: true, parentId: '400000000000000001' }, 12345, NOON);
      expect(entry.governedId).toBe('400000000000000001');
      expect(entry.guildId).toBe('12345');
    });

    test('is what the watcher adds when a message comes, marked as having activity he has not looked at', () => {
      const state = createRunnerState({ log: quiet() });
      const store = engagement.createStore({ file: null, log: quiet() });
      store.setLevel(GUILD_ID, 'friendly');
      store.addChannel(GUILD_ID, channelInfo.id);
      const channel = { id: channelInfo.id, guildId: GUILD_ID, nsfw: false, parentId: null, isThread: () => false };
      const message = { guildId: GUILD_ID, guild: null, channel, author: { id: '200000000000000001', bot: false }, content: 'hello', system: false, webhookId: null, mentions: { has: () => false } };
      const watcher = createWatcher({ client: { user: { id: BOT_ID } }, store, governor: new policy.Governor(), enabled: () => true, now: () => NOON, log: quiet(), state }, { abilities: jest.fn() });
      watcher.onMessage(message);
      expect([...state.channels.keys()]).toEqual([channelInfo.id]);
      expect(state.channels.get(channelInfo.id)).toEqual({ ...newChannelEntry(channelInfo, GUILD_ID, NOON), dirty: true });
    });
  });

  test('what the watcher forgets, it forgets from the memory it was handed', () => {
    const state = createRunnerState({ log: quiet() });
    const store = engagement.createStore({ file: null, log: quiet() });
    store.addChannel(GUILD_ID, '400000000000000001');
    const entry = newChannelEntry({ id: '400000000000000001', isThread: false, parentId: null }, GUILD_ID, NOON);
    state.channels.set('400000000000000001', entry);
    state.channels.set('400000000000000002', { ...entry, governedId: '400000000000000002' });   // no longer listed
    state.blockedUntil.set('400000000000000003', NOON - 1);
    state.blockedUntil.set('400000000000000004', NOON + 1);
    state.starterNextAt.set('400000000000000005', NOON - 1);
    state.starterNextAt.set('400000000000000006', NOON + 1);
    state.starterFailures.set('400000000000000006', { count: 2, at: NOON });
    const watcher = createWatcher({ client: { channels: { cache: new Map() } }, store, governor: new policy.Governor(), enabled: () => true, now: () => NOON, log: quiet(), state }, { abilities: jest.fn() });

    watcher.forgetStale(NOON);
    expect([...state.channels.keys()]).toEqual(['400000000000000001']);
    expect([...state.blockedUntil.keys()]).toEqual(['400000000000000004']);
    expect([...state.starterNextAt.keys()]).toEqual(['400000000000000006']);

    watcher.onChannelDeleted({ id: '400000000000000001', guildId: GUILD_ID });
    expect(state.channels.size).toBe(0);
    expect(store.getGuild(GUILD_ID).channels).toEqual([]);   // and it came off the server's list
    watcher.onChannelDeleted({ id: '400000000000000006' });
    expect(state.starterNextAt.size).toBe(0);
    expect(state.starterFailures.size).toBe(0);   // a channel that is gone takes its run of failed starters with it
  });

  test('the starter pauses the watcher forgets do not take the run of failed starters with them: it is still needed when the next try fails', () => {
    const state = createRunnerState({ log: quiet() });
    const store = engagement.createStore({ file: null, log: quiet() });
    const watcher = createWatcher({ client: { channels: { cache: new Map() } }, store, governor: new policy.Governor(), enabled: () => true, now: () => NOON, log: quiet(), state }, { abilities: jest.fn() });
    const run = { count: 3, at: NOON - 20 * MINUTE };
    state.starterNextAt.set('400000000000000005', NOON - 1);   // the wait that run set is up
    state.starterFailures.set('400000000000000005', run);
    watcher.forgetStale(NOON);
    expect(state.starterNextAt.has('400000000000000005')).toBe(false);
    expect(state.starterFailures.get('400000000000000005')).toEqual(run);
  });

  describe('a starter that fails to post', () => {
    const silenceMs = policy.rulesFor('lively').starterSilenceMs;
    const saying = (i) => `## \u201cSaying number ${i}.\u201d\n\u2013 Source ${i}`;

    test('waits ten minutes after the first failure, twice as long after each further one, and never longer than the pause after any other look', () => {
      const waits = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((failures) => retryAfterFailedPost(failures, silenceMs));
      expect(waits.slice(0, 6)).toEqual([10, 20, 40, 80, 160, 320].map((minutes) => minutes * MINUTE));
      expect(waits.slice(6)).toEqual([silenceMs, silenceMs, silenceMs, silenceMs]);
      expect(retryAfterFailedPost(1, silenceMs)).toBe(limits.STARTER_RETRY_MS);
      expect(retryAfterFailedPost(1000, silenceMs)).toBe(silenceMs);
      expect(retryAfterFailedPost(1, 5 * MINUTE)).toBe(5 * MINUTE);
    });

    test('a count or a ceiling that is not a finite number gives the first wait, and never a wait that is not a number (which would switch the pause off)', () => {
      for (const failures of [NaN, undefined, null, Infinity, 'two']) expect(retryAfterFailedPost(failures, silenceMs)).toBe(limits.STARTER_RETRY_MS);
      for (const ceiling of [NaN, undefined, null, Infinity]) expect(retryAfterFailedPost(3, ceiling)).toBe(limits.STARTER_RETRY_MS);
    });

    test('writes its wait and its run of failures to the memory it was handed, and a post that goes out ends the run', async () => {
      const state = createRunnerState({ log: quiet() });
      const governor = { record: jest.fn() };
      const channel = { send: jest.fn(async () => { throw new Error('socket hang up'); }), lastMessageId: snowflakeAt(NOON - 7 * HOUR) };
      const ctx = { client: {}, store: {}, governor, quotes: null, random: () => 0, now: () => NOON, log: quiet(), state };
      const { postStarter } = createStarters(ctx, { mayStartIn: () => true, actionFailed: jest.fn(() => true) });
      const look = { guildId: GUILD_ID, watchedId: '400000000000000001', channel, silenceMs, saying: saying(1), rawQuestion: 'Which of these appeals to you?', book: chatContext.newNameBook({ canFetch: false }), botId: BOT_ID };

      expect(await postStarter(look)).toBe('post-failed');
      expect(state.starterFailures.get(look.watchedId)).toEqual({ count: 1, at: NOON });
      expect(state.starterNextAt.get(look.watchedId)).toBe(NOON + 10 * MINUTE);
      expect(await postStarter(look)).toBe('post-failed');
      expect(state.starterFailures.get(look.watchedId)).toEqual({ count: 2, at: NOON });
      expect(state.starterNextAt.get(look.watchedId)).toBe(NOON + 20 * MINUTE);
      expect(governor.record).not.toHaveBeenCalled();   // nothing was posted, so nothing is counted

      channel.send = jest.fn(async () => ({}));
      expect(await postStarter(look)).toBe('started');
      expect(state.starterFailures.has(look.watchedId)).toBe(false);
      expect(governor.record).toHaveBeenCalledTimes(1);
      expect(governor.record).toHaveBeenCalledWith('start', { guildId: GUILD_ID, channelId: look.watchedId }, NOON);
    });

    test('each channel has a run of failures of its own: one that keeps failing does not slow another one down', async () => {
      const state = createRunnerState({ log: quiet() });
      const channel = { send: jest.fn(async () => { throw new Error('socket hang up'); }), lastMessageId: snowflakeAt(NOON - 7 * HOUR) };
      const ctx = { client: {}, store: {}, governor: { record: jest.fn() }, quotes: null, random: () => 0, now: () => NOON, log: quiet(), state };
      const { postStarter } = createStarters(ctx, { mayStartIn: () => true, actionFailed: jest.fn(() => true) });
      const look = (watchedId) => ({ guildId: GUILD_ID, watchedId, channel, silenceMs, saying: saying(1), rawQuestion: 'Which of these appeals to you?', book: chatContext.newNameBook({ canFetch: false }), botId: BOT_ID });
      await postStarter(look('400000000000000001'));
      await postStarter(look('400000000000000001'));
      await postStarter(look('400000000000000001'));
      await postStarter(look('400000000000000002'));
      expect(state.starterNextAt.get('400000000000000001')).toBe(NOON + 40 * MINUTE);
      expect(state.starterNextAt.get('400000000000000002')).toBe(NOON + 10 * MINUTE);
    });

    test('is not retried by a look that did not try to post: the channel waking up, or a question not fit to post, change nothing', async () => {
      const state = createRunnerState({ log: quiet() });
      const channel = { send: jest.fn(), lastMessageId: snowflakeAt(NOON - 5 * MINUTE) };   // somebody spoke since
      const ctx = { client: {}, store: {}, governor: { record: jest.fn() }, quotes: null, random: () => 0, now: () => NOON, log: quiet(), state };
      const { postStarter } = createStarters(ctx, { mayStartIn: () => true, actionFailed: jest.fn() });
      const look = { guildId: GUILD_ID, watchedId: '400000000000000001', channel, silenceMs, saying: saying(1), rawQuestion: 'Which of these appeals to you?', book: chatContext.newNameBook({ canFetch: false }), botId: BOT_ID };
      expect(await postStarter(look)).toBe('said-nothing');
      expect(channel.send).not.toHaveBeenCalled();
      expect(state.starterFailures.size).toBe(0);
      expect(state.starterNextAt.size).toBe(0);
    });
  });

  describe('the run of starters that failed to post in a channel', () => {
    const silenceMs = policy.rulesFor('lively').starterSilenceMs;
    const WATCHED_ID = '400000000000000001';
    const saying = (i) => `## \u201cSaying number ${i}.\u201d\n\u2013 Source ${i}`;
    const GRACE_MS = limits.STARTER_RETRY_MS;   // a try that comes on schedule is a little late: that much is forgiven

    /** A silent channel whose post fails (the failure takes three seconds), on a clock the test moves. */
    function failingChannel() {
      const state = createRunnerState({ log: quiet() });
      let t = NOON;
      const channel = { send: jest.fn(async () => { t += 3_000; throw new Error('socket hang up'); }), lastMessageId: snowflakeAt(NOON - 7 * HOUR) };
      const ctx = { client: {}, store: {}, governor: { record: jest.fn() }, quotes: null, random: () => 0, now: () => t, log: quiet(), state };
      const { postStarter } = createStarters(ctx, { mayStartIn: () => true, actionFailed: jest.fn(() => true) });
      const look = { guildId: GUILD_ID, watchedId: WATCHED_ID, channel, silenceMs, saying: saying(1), rawQuestion: 'Which of these appeals to you?', book: chatContext.newNameBook({ canFetch: false }), botId: BOT_ID };
      return {
        state,
        channel,
        post: () => postStarter(look),
        advance: (ms) => { t += ms; },
        now: () => t,
        /** The next post goes out. */
        mend: () => { channel.send = jest.fn(async () => ({})); },
      };
    }
    const failedAgain = async (c) => { expect(await c.post()).toBe('post-failed'); };

    test('is kept with the time of its latest failure, and the wait after it is counted from that failure, not from when the post began', async () => {
      const c = failingChannel();
      await failedAgain(c);
      const failedAt = c.now();
      expect(failedAt).toBe(NOON + 3_000);
      expect(c.state.starterFailures.get(WATCHED_ID)).toEqual({ count: 1, at: failedAt });
      expect(c.state.starterNextAt.get(WATCHED_ID)).toBe(failedAt + limits.STARTER_RETRY_MS);
    });

    test('goes on while the failures follow one another: each one is the next step of the ladder', async () => {
      const c = failingChannel();
      await failedAgain(c);
      c.advance(limits.STARTER_RETRY_MS);
      await failedAgain(c);
      expect(c.state.starterFailures.get(WATCHED_ID)).toEqual({ count: 2, at: c.now() });
      expect(c.state.starterNextAt.get(WATCHED_ID)).toBe(c.now() + 2 * limits.STARTER_RETRY_MS);
      c.advance(2 * limits.STARTER_RETRY_MS);
      await failedAgain(c);
      expect(c.state.starterFailures.get(WATCHED_ID).count).toBe(3);
      expect(c.state.starterNextAt.get(WATCHED_ID)).toBe(c.now() + 4 * limits.STARTER_RETRY_MS);
    });

    test('is over once its latest failure is older than the starter silence (and the grace for a try that is a little late): the next failure is a first one', async () => {
      const c = failingChannel();
      await failedAgain(c);
      c.advance(limits.STARTER_RETRY_MS);
      await failedAgain(c);
      c.advance(limits.DAY_MS);   // nothing tried for a day
      await failedAgain(c);
      expect(c.state.starterFailures.get(WATCHED_ID)).toEqual({ count: 1, at: c.now() });
      expect(c.state.starterNextAt.get(WATCHED_ID)).toBe(c.now() + limits.STARTER_RETRY_MS);
    });

    test.each([
      ['exactly the silence and the grace old: still one run', 0, 2],
      ['a millisecond older: over', 1, 1],
    ])('a failure whose predecessor is %s', async (_what, extraMs, count) => {
      const c = failingChannel();
      await failedAgain(c);
      const first = c.now();
      c.advance(silenceMs + GRACE_MS + extraMs - 3_000);   // so that this failure, which takes three seconds, comes exactly that long after the first
      await failedAgain(c);
      expect(c.now() - first).toBe(silenceMs + GRACE_MS + extraMs);
      expect(c.state.starterFailures.get(WATCHED_ID).count).toBe(count);
    });

    test('is not over at the longest wait the ladder sets, however late the try is by a turn of the timer: the waits stay at the ceiling', async () => {
      const c = failingChannel();
      for (let i = 0; i < 12; i++) {   // far past the steps of the ladder
        await failedAgain(c);
        const wait = c.state.starterNextAt.get(WATCHED_ID) - c.now();
        c.advance(wait + 30_000);   // a turn of the timer (30 seconds) late
      }
      await failedAgain(c);
      expect(c.state.starterFailures.get(WATCHED_ID).count).toBe(13);
      expect(c.state.starterNextAt.get(WATCHED_ID) - c.now()).toBe(silenceMs);
    });

    test('is ended by a post that goes out, so that the next failure, soon after, is a first one', async () => {
      const c = failingChannel();
      await failedAgain(c);
      c.advance(limits.STARTER_RETRY_MS);
      await failedAgain(c);
      c.mend();
      c.advance(2 * limits.STARTER_RETRY_MS);
      expect(await c.post()).toBe('started');
      expect(c.state.starterFailures.has(WATCHED_ID)).toBe(false);
      c.channel.send = jest.fn(async () => { throw new Error('socket hang up'); });
      c.advance(limits.STARTER_RETRY_MS);   // a failure straight after: well within the age at which a run is over
      await failedAgain(c);
      expect(c.state.starterFailures.get(WATCHED_ID)).toEqual({ count: 1, at: c.now() });
      expect(c.state.starterNextAt.get(WATCHED_ID)).toBe(c.now() + limits.STARTER_RETRY_MS);
    });
  });

  test('the starter looks a server has had are written to the memory it was handed, and counted for 24 hours', () => {
    const state = createRunnerState({ log: quiet() });
    const made = (quotes) => createStarters({ client: {}, store: {}, governor: {}, quotes, random: () => 0, now: () => NOON, log: quiet(), state }, { mayStartIn: jest.fn(), actionFailed: jest.fn() });
    const { noteStarterLook } = made(null);
    noteStarterLook(GUILD_ID, NOON - 25 * HOUR);
    noteStarterLook(GUILD_ID, NOON - HOUR);
    noteStarterLook(GUILD_ID, NOON);
    expect(state.starterLooks.get(GUILD_ID)).toEqual([NOON - HOUR, NOON]);   // the one from yesterday was dropped as the next was added
  });

  test('the sayings are the list the runner was given, or else the whole quote library, a dozen of them', () => {
    const state = createRunnerState({ log: quiet() });
    const made = (quotes) => createStarters({ client: {}, store: {}, governor: {}, quotes, random: () => 0, now: () => NOON, log: quiet(), state }, { mayStartIn: jest.fn(), actionFailed: jest.fn() });
    expect(made(['One saying only.']).shortlist()).toEqual(['One saying only.']);
    expect(made([]).shortlist()).toEqual([]);
    const library = require('../quote_library.json');
    expect(made(null).shortlist()).toEqual(library.slice(0, 12));
  });
});

describe('what the pieces do that no look of the runner shows by itself', () => {
  const CHANNEL_ID = '400000000000000001';
  const saying = (i) => `## \u201cSaying number ${i}.\u201d\n\u2013 Source ${i}`;

  test('the channel is read in the order it was said, whatever order Discord hands the messages over in', async () => {
    const message = (id, ageMs) => ({ id, createdTimestamp: NOON - ageMs, author: { id: '200000000000000001', bot: false }, content: `message ${id}`, guild: null, mentions: { has: () => false } });
    const old = message('500000000000000001', 3 * MINUTE);
    const middle = message('500000000000000002', 2 * MINUTE);
    const newest = message('500000000000000003', MINUTE);
    const channel = { messages: { fetch: jest.fn(async () => new Map([[newest.id, newest], [old.id, old], [middle.id, middle]])) } };
    const store = engagement.createStore({ file: null, log: quiet() });
    const { readChannel } = createReader({ client: { user: { id: BOT_ID } }, store });
    const reading = await readChannel(channel, null, NOON);
    expect(channel.messages.fetch).toHaveBeenCalledWith({ limit: runnerModule.FETCH_LIMIT });
    expect(reading.rows.map((row) => row.message.id)).toEqual([old.id, middle.id, newest.id]);
    expect(reading.rows.every((row) => row.fresh)).toBe(true);
    expect(reading.newestId).toBe(newest.id);
  });

  test('the policy is asked with the gate as it is right now: when it has been closed, nothing is allowed', () => {
    const store = engagement.createStore({ file: null, log: quiet() });
    store.setLevel(GUILD_ID, 'friendly');
    store.addChannel(GUILD_ID, CHANNEL_ID);
    const channel = { id: CHANNEL_ID, guildId: GUILD_ID, nsfw: false, parentId: null, isThread: () => false };
    let open = true;
    const { allowedNow } = createAccess({ client: { user: { id: BOT_ID } }, store, governor: new policy.Governor(), enabled: () => open });
    expect(allowedNow('react', channel, GUILD_ID, NOON)).toBe(true);
    open = false;
    expect(allowedNow('react', channel, GUILD_ID, NOON)).toBe(false);
  });

  describe('a turn of the timer that is in the middle of a look at a silent channel', () => {
    /** A server at the lively level with one channel that has been silent for seven hours. */
    function silentWorld() {
      const log = quiet();
      const store = engagement.createStore({ file: null, log: quiet() });
      store.setLevel(GUILD_ID, 'lively');
      store.addChannel(GUILD_ID, CHANNEL_ID);
      const guild = { id: GUILD_ID, members: { me: { id: BOT_ID }, cache: new Map(), fetch: jest.fn() } };
      const channel = {
        id: CHANNEL_ID, guild, guildId: GUILD_ID, name: 'general', topic: 'Books and tea', nsfw: false, parentId: null, type: ChannelType.GuildText,
        isThread: () => false,
        lastMessageId: snowflakeAt(NOON - 7 * HOUR),
        send: jest.fn(async () => ({})),
        permissionsFor: jest.fn(() => ({ has: jest.fn(() => true) })),
        messages: { fetch: jest.fn(async () => new Map()) },
      };
      const client = { user: { id: BOT_ID, bot: true }, channels: { cache: new Map([[CHANNEL_ID, channel]]) }, guilds: { cache: new Map([[GUILD_ID, guild]]) } };
      const governor = new policy.Governor();
      const llm = { chat: jest.fn(), isAvailable: jest.fn(() => true) };
      const quotes = [saying(1), saying(2), saying(3)];
      const runner = runnerModule.createRunner({ client, store, governor, llm, quotes, random: () => 0, enabled: () => true, now: () => NOON, log, traffic: runnerModule.createTraffic() });
      return { runner, llm, channel, governor, log };
    }
    const answer = (value) => ({ text: JSON.stringify(value), model: 'groq:test', provider: 'groq' });
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    test('is a world in which a silent channel gets its saying and question, counted against the server', async () => {
      const w = silentWorld();
      w.llm.chat.mockResolvedValue(answer({ quote: 2, question: 'Which of these appeals to you?' }));
      expect(await w.runner.tick()).toBe('started');
      expect(w.channel.send).toHaveBeenCalledTimes(1);
      expect(w.channel.send.mock.calls[0][0].content).toBe(`> \u201cSaying number 2.\u201d\n> \u2013 Source 2\n\nWhich of these appeals to you?`);
      expect(w.governor.usage(GUILD_ID, NOON)).toEqual({ react: 0, chime: 0, start: 1 });
    });

    test('is not overlapped by another turn: it says "busy" until the look is over, and not a moment before', async () => {
      const w = silentWorld();
      let release;
      w.llm.chat.mockImplementation(() => new Promise((resolve) => { release = () => resolve(answer({ quote: null })); }));
      const first = w.runner.tick();
      await flush();
      expect(w.llm.chat).toHaveBeenCalledTimes(1);   // the first one is waiting for the model
      expect(await w.runner.tick()).toBe('busy');
      expect(await w.runner.tick()).toBe('busy');
      release();
      expect(await first).toBe('said-nothing');
      expect(w.llm.chat).toHaveBeenCalledTimes(1);
      expect(await w.runner.tick()).toBe('nothing-due');   // not busy any more, and that channel has had its look
    });

    test('is also over for the next turn once the model has failed', async () => {
      const w = silentWorld();
      w.llm.chat.mockRejectedValue(new Error('down'));
      expect(await w.runner.tick()).toBe('model-failed');
      expect(await w.runner.tick()).toBe('paused');   // and not 'busy'
    });
  });
});
