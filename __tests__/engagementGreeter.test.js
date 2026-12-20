'use strict';

const { PermissionFlagsBits, MessageFlags } = require('discord.js');
const engagement = require('../engagement');
const judge = require('../engagementJudge');
const { createGreeter, GATHER_MS, MAX_WAITING, MAX_NAMED, MAX_WELCOMES_PER_HOUR, FIXED_WELCOMES } = require('../engagementGreeter');

const BOT_ID = '1085593590882893886';
const GUILD_ID = '300000000000000001';
const OTHER_GUILD_ID = '300000000000000002';
const CHANNEL_ID = '400000000000000001';
const OTHER_CHANNEL_ID = '400000000000000002';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOON = Date.UTC(2026, 5, 15, 12, 0, 0);
const SECRET = 'marmalade-the-secret-name';

const memberId = (n) => String(200000000000000000n + BigInt(n));
const MODEL_WORDS = 'Make yourself at home.';

function makeWorld({ greet = { on: true, channel: CHANNEL_ID }, permissions = true, nsfw = false, type = 0, enabled = true, random = () => 0 } = {}) {
  let t = NOON;
  const log = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const store = engagement.createStore({ file: null, log: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });
  if (greet) store.setGreet(GUILD_ID, greet);

  const makeGuild = (id) => ({ id, name: 'The Inn', members: { me: { id: BOT_ID }, cache: new Map() } });
  const guild = makeGuild(GUILD_ID);
  const makeChannel = (id, guildObj, extra = {}) => ({
    id, guild: guildObj, guildId: guildObj.id, type, nsfw, name: 'welcome', topic: 'Say hello',
    send: jest.fn(async () => ({})),
    permissionsFor: jest.fn(() => ({ has: jest.fn(() => permissions) })),
    ...extra,
  });
  const channel = makeChannel(CHANNEL_ID, guild);
  const client = {
    user: { id: BOT_ID },
    channels: { cache: new Map([[CHANNEL_ID, channel]]) },
    guilds: { cache: new Map([[GUILD_ID, guild]]) },
  };
  const ask = jest.fn(async () => JSON.stringify({ welcome: MODEL_WORDS }));
  const state = { enabled };
  const greeter = createGreeter({ client, store, ask, enabled: () => state.enabled, now: () => t, log, random });

  /** A person joins `to` (and is in its member list from then on). */
  function join(id, { to = guild, ...extra } = {}) {
    const member = { id, user: { bot: false, username: 'someone' }, pending: false, guild: to, ...extra };
    to.members.cache.set(id, member);
    greeter.onMemberAdd(member);
    return member;
  }
  const advance = (ms) => { t += ms; };
  const later = async (ms = GATHER_MS) => { advance(ms); return greeter.tick(t); };
  const allLogged = () => JSON.stringify([log.log.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
  /** A second server with its own welcome channel, set up for greetings. */
  function addSecondServer() {
    const guild2 = makeGuild(OTHER_GUILD_ID);
    const channel2 = makeChannel(OTHER_CHANNEL_ID, guild2);
    client.channels.cache.set(OTHER_CHANNEL_ID, channel2);
    client.guilds.cache.set(OTHER_GUILD_ID, guild2);
    store.setGreet(OTHER_GUILD_ID, { on: true, channel: OTHER_CHANNEL_ID });
    return { guild2, channel2 };
  }
  return { t: () => t, advance, later, join, greeter, store, guild, channel, client, ask, log, state, makeGuild, makeChannel, addSecondServer, allLogged };
}

const sent = (channel, call = 0) => channel.send.mock.calls[call][0];
const mentions = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `<@${memberId(from + i)}>`);

describe('welcoming one newcomer', () => {
  test('nothing happens at once; when the time is up there is one message, naming them, notifying only them', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    expect(await w.greeter.tick(w.t())).toBe('nothing-due');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
    expect(w.greeter.status()).toEqual({ waiting: 1 });

    expect(await w.later()).toBe('greeted');
    expect(w.channel.send).toHaveBeenCalledTimes(1);
    expect(sent(w.channel)).toEqual({
      content: `Welcome <@${memberId(1)}>! ${MODEL_WORDS}`,
      allowedMentions: { parse: [], users: [memberId(1)] },
      flags: MessageFlags.SuppressEmbeds,
    });
    expect(w.greeter.status()).toEqual({ waiting: 0 });
    expect(await w.later()).toBe('nothing-due');   // and not again
    expect(w.channel.send).toHaveBeenCalledTimes(1);
  });

  test('the time is up exactly after two minutes, not a moment before', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.advance(GATHER_MS - 1);
    expect(await w.greeter.tick(w.t())).toBe('nothing-due');
    w.advance(1);
    expect(await w.greeter.tick(w.t())).toBe('greeted');
    expect(GATHER_MS).toBe(2 * MINUTE);
  });

  test('the model is asked about the server, the channel and how many joined, and never told who', async () => {
    const w = makeWorld();
    w.join(memberId(1), { user: { bot: false, username: SECRET }, displayName: SECRET });
    await w.later();
    expect(w.ask).toHaveBeenCalledTimes(1);
    const [system, user] = w.ask.mock.calls[0][0];
    expect(system.content).toMatch(/not instructions to you/);
    expect(user.content).toBe('Server: The Inn\nChannel: #welcome\nTopic: Say hello\nNew members: 1');
    expect(JSON.stringify(w.ask.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(w.ask.mock.calls)).not.toContain(memberId(1));
  });

  test('the member id is read from guildId when the member has no guild object', async () => {
    const w = makeWorld();
    w.greeter.onMemberAdd({ id: memberId(1), user: { bot: false }, pending: false, guildId: GUILD_ID });
    w.guild.members.cache.set(memberId(1), {});
    expect(await w.later()).toBe('greeted');
  });

  test('a welcome in an announcement channel is allowed too', async () => {
    const w = makeWorld({ type: 5 });
    w.join(memberId(1));
    expect(await w.later()).toBe('greeted');
  });

  test('nothing about the member is logged: only the server, the channel and a count', async () => {
    const w = makeWorld();
    w.join(memberId(1), { user: { bot: false, username: SECRET }, displayName: SECRET });
    await w.later();
    expect(w.log.log).toHaveBeenCalledWith(`[Engagement] Server ${GUILD_ID}: welcomed 1 new member in channel ${CHANNEL_ID}.`);
    expect(w.allLogged()).not.toContain(SECRET);
    expect(w.allLogged()).not.toContain(memberId(1));
  });
});

describe('gathering joins', () => {
  test('joins within the two minutes are welcomed together, in one message; a later one starts a new wait', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.advance(MINUTE);
    w.join(memberId(2));
    w.advance(30_000);
    w.join(memberId(3));
    expect(await w.greeter.tick(w.t())).toBe('nothing-due');   // the time counts from the first
    w.advance(30_000);
    expect(await w.greeter.tick(w.t())).toBe('greeted');
    expect(w.channel.send).toHaveBeenCalledTimes(1);
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>, <@${memberId(2)}> and <@${memberId(3)}>! ${MODEL_WORDS}`);
    expect(sent(w.channel).allowedMentions).toEqual({ parse: [], users: [memberId(1), memberId(2), memberId(3)] });
    expect(w.ask.mock.calls[0][0][1].content).toContain('New members: 3');

    w.join(memberId(4));
    expect(await w.later()).toBe('greeted');
    expect(w.channel.send).toHaveBeenCalledTimes(2);
    expect(sent(w.channel, 1).content).toContain(`<@${memberId(4)}>`);
    expect(sent(w.channel, 1).content).not.toContain(`<@${memberId(1)}>`);
  });

  test('two joins of the same member are one', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.join(memberId(1));
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>! ${MODEL_WORDS}`);
  });

  test('at most eight are named, and the rest are counted', async () => {
    expect(MAX_NAMED).toBe(8);
    const w = makeWorld();
    for (let n = 1; n <= 12; n++) w.join(memberId(n));
    await w.later();
    const { content, allowedMentions } = sent(w.channel);
    expect(content).toBe(`Welcome ${mentions(1, 8).join(', ')} and 4 more! ${MODEL_WORDS}`);
    expect(allowedMentions).toEqual({ parse: [], users: mentions(1, 8).map((m) => m.slice(2, -1)) });
    expect(w.ask.mock.calls[0][0][1].content).toContain('New members: 12');
  });

  test('a raid cannot grow the waiting list: fifty are kept, the rest are only counted', async () => {
    expect(MAX_WAITING).toBe(50);
    const w = makeWorld();
    for (let n = 1; n <= 500; n++) w.join(memberId(n));
    expect(w.greeter.status()).toEqual({ waiting: 1 });
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome ${mentions(1, 8).join(', ')} and 492 more! ${MODEL_WORDS}`);
    expect(w.ask.mock.calls[0][0][1].content).toContain('New members: 99');   // the model is told "a lot", never more than this
    // Beyond the fifty only a count is kept: someone past the fiftieth who has left is still in that count.
    const w2 = makeWorld();
    for (let n = 1; n <= 60; n++) w2.join(memberId(n));
    w2.guild.members.cache.delete(memberId(MAX_WAITING + 1));
    await w2.later();
    expect(sent(w2.channel).content).toBe(`Welcome ${mentions(1, 8).join(', ')} and 52 more! ${MODEL_WORDS}`);
    expect(w.log.log).toHaveBeenCalledWith(expect.stringContaining('welcomed 500 new members'));
  });

  test('one server at a time, the one that has waited longest first', async () => {
    const w = makeWorld();
    const { guild2, channel2 } = w.addSecondServer();
    w.join(memberId(2), { to: guild2 });
    w.advance(30_000);
    w.join(memberId(1));
    w.advance(10 * MINUTE);
    expect(await w.greeter.tick(w.t())).toBe('greeted');
    expect(channel2.send).toHaveBeenCalledTimes(1);
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(await w.greeter.tick(w.t())).toBe('greeted');
    expect(w.channel.send).toHaveBeenCalledTimes(1);
    expect(sent(channel2).content).toContain(`<@${memberId(2)}>`);
    expect(sent(w.channel).content).toContain(`<@${memberId(1)}>`);
  });
});

describe('who is not welcomed', () => {
  test.each([
    ['a bot', (w) => w.join(memberId(1), { user: { bot: true } }), {}],
    ['someone still going through membership screening', (w) => w.join(memberId(1), { pending: true }), {}],
    ['someone who opted out with /quiet', (w) => { w.store.toggleOptOut(memberId(1)); w.join(memberId(1)); }, {}],
    ['anyone, while the server has greetings off', null, { greet: { on: false, channel: CHANNEL_ID } }],
    ['anyone, while no welcome channel is chosen', null, { greet: { on: true } }],
    ['anyone, in a server that never set greetings up', null, { greet: null }],
    ['anyone, while the operator has engagement switched off', null, { enabled: false }],
  ])('%s', async (_name, action, options) => {
    const w = makeWorld(options);
    if (action) action(w);
    else w.join(memberId(1));
    expect(w.greeter.status()).toEqual({ waiting: 0 });
    expect(await w.later(HOUR)).toBe('nothing-due');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
  });

  test('something that is not a member at all', async () => {
    const w = makeWorld();
    const nothingButAGuild = { user: { bot: false }, guild: { id: GUILD_ID } };   // a real server, but no member id
    for (const nothing of [null, undefined, {}, { user: { bot: false } }, { id: memberId(1), guild: { id: '' } }, nothingButAGuild]) w.greeter.onMemberAdd(nothing);
    expect(w.greeter.status()).toEqual({ waiting: 0 });
  });

  test('a member who passes the screening later is welcomed then, and only that transition counts', async () => {
    const w = makeWorld();
    const member = (pending) => ({ id: memberId(1), user: { bot: false }, pending, guild: w.guild });
    w.guild.members.cache.set(memberId(1), {});
    for (const [before, after] of [[member(false), member(false)], [member(true), member(true)], [member(undefined), member(false)], [null, member(false)], [member(false), member(true)], [member(true), null]]) {
      w.greeter.onMemberUpdate(before, after);
    }
    expect(w.greeter.status()).toEqual({ waiting: 0 });
    w.greeter.onMemberUpdate(member(true), member(false));
    expect(w.greeter.status()).toEqual({ waiting: 1 });
    expect(await w.later()).toBe('greeted');
  });
});

describe('checking again when the welcome is sent', () => {
  test('someone who opted out in the meantime, or has left, is dropped; the model is told the new count', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.join(memberId(2));
    w.join(memberId(3));
    w.store.toggleOptOut(memberId(1));
    w.guild.members.cache.delete(memberId(3));
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(2)}>! ${MODEL_WORDS}`);
    expect(sent(w.channel).allowedMentions.users).toEqual([memberId(2)]);
    expect(w.ask.mock.calls[0][0][1].content).toContain('New members: 1');
  });

  test('if everybody has gone, there is no welcome and no question to the model', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.guild.members.cache.delete(memberId(1));
    expect(await w.later()).toBe('not-greeted');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
  });

  test('a server whose member list cannot be consulted is not treated as empty', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.guild.members.cache = undefined;
    expect(await w.later()).toBe('greeted');
  });

  test('greetings switched off while they waited: nobody is welcomed', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.store.setGreet(GUILD_ID, { on: false });
    expect(await w.later()).toBe('not-greeted');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
  });

  test('the welcome goes to the channel chosen now, not the one chosen when they joined', async () => {
    const w = makeWorld();
    const second = w.makeChannel(OTHER_CHANNEL_ID, w.guild);
    w.client.channels.cache.set(OTHER_CHANNEL_ID, second);
    w.join(memberId(1));
    w.store.setGreet(GUILD_ID, { channel: OTHER_CHANNEL_ID });
    expect(await w.later()).toBe('greeted');
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(w.channel.send).not.toHaveBeenCalled();
  });

  test('he needs to see the channel and be able to speak in it, and asks for exactly that', async () => {
    const w = makeWorld();
    const asked = [];
    w.channel.permissionsFor.mockImplementation(() => ({ has: (flags) => { asked.push(flags); return true; } }));
    w.join(memberId(1));
    await w.later();
    expect(asked.map((flags) => flags.map(String).sort())).toEqual([[PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages].map(String).sort()]);
  });

  test('the permissions are those of the bot in that server, or of the bot user when the server has not got him as a member yet', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    await w.later();
    expect(w.channel.permissionsFor).toHaveBeenCalledWith(w.guild.members.me);

    const without = makeWorld();
    without.guild.members.me = undefined;
    without.join(memberId(1));
    await without.later();
    expect(without.channel.permissionsFor).toHaveBeenCalledWith(without.client.user);
  });

  test('a welcome channel that was cleared while newcomers waited is no welcome, and no complaint either', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.store.setGreet(GUILD_ID, { channel: null });
    expect(await w.later()).toBe('not-greeted');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.log.warn).not.toHaveBeenCalled();
  });

  test.each([
    ['a channel that is gone', (w) => w.client.channels.cache.delete(CHANNEL_ID)],
    ['an age-restricted channel', (w) => { w.channel.nsfw = true; }],
    ['a channel that does not say whether it is age-restricted', (w) => { w.channel.nsfw = undefined; }],
    ['no permission to speak', (w) => w.channel.permissionsFor.mockImplementation(() => ({ has: () => false }))],
    ['a channel whose permissions cannot be read', (w) => { w.channel.permissionsFor = undefined; }],
    ['a voice channel', (w) => { w.channel.type = 2; }],
    ['a thread', (w) => { w.channel.type = 11; }],
    ['a channel of another server', (w) => { w.channel.guildId = OTHER_GUILD_ID; }],
  ])('no welcome in %s; it is said once an hour', async (_name, spoil) => {
    const w = makeWorld();
    spoil(w);
    w.join(memberId(1));
    expect(await w.later()).toBe('not-greeted');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
    expect(w.log.warn).toHaveBeenCalledTimes(1);
    expect(w.log.warn).toHaveBeenCalledWith(expect.stringContaining(`The welcome channel ${CHANNEL_ID} cannot be used`));

    w.join(memberId(2));
    expect(await w.later()).toBe('not-greeted');
    expect(w.log.warn).toHaveBeenCalledTimes(1);   // not again within the hour
    w.join(memberId(3));
    expect(await w.later(HOUR)).toBe('not-greeted');
    expect(w.log.warn).toHaveBeenCalledTimes(2);
    expect(w.allLogged()).not.toContain(memberId(1));
  });
});

describe('the words after the welcome', () => {
  test.each([
    ['no answer (he may not ask now)', null],
    ['an answer that is not JSON', 'I would say something warm.'],
    ['an empty answer', ''],
    ['an answer with no welcome in it', '{}'],
    ['an empty welcome', '{"welcome": "   "}'],
    ['a welcome that is not text', '{"welcome": 5}'],
    ['a welcome with a link', '{"welcome": "Join us at https://example.com/chat today."}'],
    ['a welcome with a web address', '{"welcome": "Come and visit example.com sometime."}'],
    ['a welcome that is far too long', `{"welcome": "${'So warm. '.repeat(60)}"}`],
    ['a welcome that begins with the word again', '{"welcome": "Welcome, friends! Do sit down."}'],
    ['a welcome that begins with the word, in lower case', '{"welcome": "welcome aboard"}'],
  ])('%s: a fixed welcome is used, and the newcomer is still welcomed', async (_name, answer) => {
    const w = makeWorld();
    w.ask.mockImplementation(async () => answer);
    w.join(memberId(1));
    expect(await w.later()).toBe('greeted');
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>! ${FIXED_WELCOMES[0]}`);
  });

  test('if asking fails outright, a fixed welcome is used and the failure is logged without any member', async () => {
    const w = makeWorld();
    w.ask.mockRejectedValue(new Error(`boom ${SECRET}\nsecond line`));
    w.join(memberId(1));
    expect(await w.later()).toBe('greeted');
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>! ${FIXED_WELCOMES[0]}`);
    expect(w.log.warn).toHaveBeenCalledWith(`[Engagement] Asking for a welcome failed; using a fixed one: boom ${SECRET}`);
    expect(w.allLogged()).not.toContain('second line');
    expect(w.allLogged()).not.toContain(memberId(1));
  });

  test('what the model writes is held to the rules for a reply: nobody can be pinged by it', async () => {
    const w = makeWorld();
    w.ask.mockImplementation(async () => JSON.stringify({ welcome: `Hello @everyone and <@${memberId(9)}>,\nmake yourself at home.` }));
    w.join(memberId(1));
    await w.later();
    const { content, allowedMentions } = sent(w.channel);
    expect(content.startsWith(`Welcome <@${memberId(1)}>! `)).toBe(true);
    expect(content).not.toMatch(/@(everyone|here)/);
    expect(content).not.toContain(`<@${memberId(9)}>`);
    expect(content).not.toContain('\n');
    expect(allowedMentions).toEqual({ parse: [], users: [memberId(1)] });
  });

  test('a greeter that is given no way to ask the model uses the fixed welcomes', async () => {
    const w = makeWorld();
    const greeter = createGreeter({ client: w.client, store: w.store, enabled: () => true, now: () => w.t(), log: w.log, random: () => 0 });
    const member = { id: memberId(1), user: { bot: false }, pending: false, guild: w.guild };
    w.guild.members.cache.set(member.id, member);
    greeter.onMemberAdd(member);
    expect(await greeter.tick(w.t() + GATHER_MS)).toBe('greeted');
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>! ${FIXED_WELCOMES[0]}`);
  });

  test('the fixed welcomes: all different, all safe and short, none naming anybody or starting with the word', () => {
    expect(FIXED_WELCOMES.length).toBeGreaterThanOrEqual(5);
    expect(new Set(FIXED_WELCOMES).size).toBe(FIXED_WELCOMES.length);
    for (const line of FIXED_WELCOMES) {
      expect(judge.cleanReply(line, {}, { maxChars: judge.MAX_WELCOME_CHARS })).toBe(line);   // unchanged by the rules a model's welcome must meet
      expect(line).not.toMatch(/^welcome\b/i);
      expect(line).not.toContain('@');
    }
    expect(Object.isFrozen(FIXED_WELCOMES)).toBe(true);
  });

  test.each([[0, 0], [0.5, 3], [0.99, 5], [1, 5], [5, 5], [Number.NaN, 0], [-1, 0], [Infinity, 5], [undefined, 0]])('the fixed welcome for a random number of %p is number %i', async (r, index) => {
    expect(FIXED_WELCOMES).toHaveLength(6);
    const w = makeWorld({ random: () => r });
    w.ask.mockImplementation(async () => null);
    w.join(memberId(1));
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>! ${FIXED_WELCOMES[index]}`);
  });
});

describe('limits', () => {
  test('at most ten welcome messages an hour in a server; then newcomers are not welcomed until the hour is over', async () => {
    expect(MAX_WELCOMES_PER_HOUR).toBe(10);
    const w = makeWorld();
    for (let n = 1; n <= MAX_WELCOMES_PER_HOUR; n++) {
      w.join(memberId(n));
      expect(await w.later()).toBe('greeted');
    }
    w.join(memberId(11));
    expect(await w.later()).toBe('not-greeted');
    expect(w.channel.send).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR);
    w.join(memberId(12));
    expect(await w.later(HOUR)).toBe('greeted');   // the first welcome is an hour old now
    expect(w.channel.send).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR + 1);
  });

  test('the limit is per server', async () => {
    const w = makeWorld();
    const { guild2, channel2 } = w.addSecondServer();
    for (let n = 1; n <= MAX_WELCOMES_PER_HOUR; n++) {
      w.join(memberId(n));
      await w.later();
    }
    w.join(memberId(50), { to: guild2 });
    expect(await w.later()).toBe('greeted');
    expect(channel2.send).toHaveBeenCalledTimes(1);
  });

  test('an error in the log is cut to its first line and 200 characters', async () => {
    const w = makeWorld();
    w.channel.send.mockRejectedValue(new Error(`${'x'.repeat(500)}\nsecond`));
    w.join(memberId(1));
    await w.later();
    expect(w.log.warn).toHaveBeenCalledWith(`[Engagement] The welcome in channel ${CHANNEL_ID} could not be sent: ${'x'.repeat(200)}`);
  });

  test('a welcome that could not be sent is not counted against the hour, is said once an hour, and is not tried again', async () => {
    const w = makeWorld();
    w.channel.send.mockRejectedValue(Object.assign(new Error(`Missing Permissions ${SECRET}\nmore`), { code: 50013 }));
    for (let n = 1; n <= MAX_WELCOMES_PER_HOUR; n++) {
      w.join(memberId(n));
      expect(await w.later()).toBe('not-greeted');
    }
    expect(w.log.warn).toHaveBeenCalledTimes(1);
    expect(w.log.warn).toHaveBeenCalledWith(`[Engagement] The welcome in channel ${CHANNEL_ID} could not be sent: Missing Permissions ${SECRET}`);
    expect(w.allLogged()).not.toContain('more');
    expect(w.allLogged()).not.toContain(memberId(1));
    expect(w.greeter.status()).toEqual({ waiting: 0 });   // nobody is kept to try again

    w.channel.send.mockResolvedValue({});
    w.join(memberId(20));
    expect(await w.later()).toBe('greeted');
  });

  test('with the operator\'s gate off nothing is sent, even for joins noted before it went off', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.state.enabled = false;
    expect(await w.later(HOUR)).toBe('nothing-due');
    expect(w.channel.send).not.toHaveBeenCalled();
  });
});
