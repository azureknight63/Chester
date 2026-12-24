'use strict';

const { PermissionFlagsBits, MessageFlags, ChannelType, GuildMemberFlags, GuildMemberFlagsBitField, DiscordAPIError } = require('discord.js');
const engagement = require('../engagement');
const judge = require('../engagementJudge');
const { createGreeter, QUARANTINE_FLAGS, GATHER_MS, MAX_WAITING, MAX_NAMED, MAX_WELCOMES_PER_HOUR, REMEMBER_WELCOMED_MS, FIXED_WELCOMES } = require('../engagementGreeter');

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
const modelAnswer = (welcome = MODEL_WORDS) => JSON.stringify({ welcome });
/** What discord.js throws when Discord refuses a post: an API error with the HTTP status Discord answered with. */
const refusal = (status = 403) => new DiscordAPIError({ message: 'Missing Permissions', code: 50013 }, 50013, status, 'POST', 'https://discord.com/api/v10/channels/1/messages', {});

function makeWorld({ greet = { on: true, channel: CHANNEL_ID }, permissions = true, nsfw = false, type = ChannelType.GuildText, enabled = true, random = () => 0 } = {}) {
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
  const ask = jest.fn(async () => modelAnswer());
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
  /** Welcomes `count` members, one at a time, and returns what each turn said. */
  async function welcomeOneByOne(count, firstId = 1) {
    const results = [];
    for (let n = firstId; n < firstId + count; n++) {
      join(memberId(n));
      results.push(await later());
    }
    return results;
  }
  return { t: () => t, advance, later, join, welcomeOneByOne, greeter, store, guild, channel, client, ask, log, state, makeGuild, makeChannel, addSecondServer, allLogged };
}

const sent = (channel, call = 0) => channel.send.mock.calls[call][0];
const mentions = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `<@${memberId(from + i)}>`);
const bits = (flag) => new GuildMemberFlagsBitField(flag);

describe('welcoming one newcomer', () => {
  test('nothing happens at once; when the time is up there is one message, naming them, notifying only them', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    expect(await w.greeter.tick(w.t())).toBeNull();
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
    expect(w.greeter.status()).toEqual({ servers: 1 });

    expect(await w.later()).toBe('greeted');
    expect(w.channel.send).toHaveBeenCalledTimes(1);
    expect(sent(w.channel)).toEqual({
      content: `Welcome <@${memberId(1)}>! ${MODEL_WORDS}`,
      allowedMentions: { parse: [], users: [memberId(1)] },
      flags: MessageFlags.SuppressEmbeds,
    });
    expect(w.greeter.status()).toEqual({ servers: 0 });
    expect(await w.later()).toBeNull();   // and not again
    expect(w.channel.send).toHaveBeenCalledTimes(1);
  });

  test('the time is up exactly after two minutes, not a moment before', async () => {
    expect(GATHER_MS).toBe(2 * MINUTE);
    const w = makeWorld();
    w.join(memberId(1));
    w.advance(GATHER_MS - 1);
    expect(await w.greeter.tick(w.t())).toBeNull();
    w.advance(1);
    expect(await w.greeter.tick(w.t())).toBe('greeted');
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

  test('the server of a member is taken from its guildId when it has no guild object', async () => {
    const w = makeWorld();
    w.greeter.onMemberAdd({ id: memberId(1), user: { bot: false }, pending: false, guildId: GUILD_ID });
    w.guild.members.cache.set(memberId(1), {});
    expect(await w.later()).toBe('greeted');
  });

  test('a welcome in an announcement channel is allowed too', async () => {
    const w = makeWorld({ type: ChannelType.GuildAnnouncement });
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
    expect(await w.greeter.tick(w.t())).toBeNull();   // the time counts from the first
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
    expect(w.greeter.status()).toEqual({ servers: 1 });
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome ${mentions(1, 8).join(', ')} and 492 more! ${MODEL_WORDS}`);
    expect(w.ask.mock.calls[0][0][1].content).toContain('New members: 99');   // the model is told "a lot", never more than this
    expect(w.log.log).toHaveBeenCalledWith(expect.stringContaining('welcomed 500 new members'));
  });

  test('the ones only counted are counted even if they have left: they cannot be told from the rest', async () => {
    const w = makeWorld();
    for (let n = 1; n <= 60; n++) w.join(memberId(n));
    w.guild.members.cache.delete(memberId(MAX_WAITING + 1));
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome ${mentions(1, 8).join(', ')} and 52 more! ${MODEL_WORDS}`);
  });

  test('when fifty are waiting, one of them joining again is not counted as one more', async () => {
    const w = makeWorld();
    for (let n = 1; n <= MAX_WAITING; n++) w.join(memberId(n));
    w.join(memberId(1));
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome ${mentions(1, 8).join(', ')} and 42 more! ${MODEL_WORDS}`);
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
  const FLAGS_THAT_QUARANTINE = Object.entries(GuildMemberFlags).filter(([name, value]) => typeof value === 'number' && /quarantine/i.test(name));

  test.each([
    ['a bot', (w) => w.join(memberId(1), { user: { bot: true } })],
    ['someone still going through membership screening', (w) => w.join(memberId(1), { pending: true })],
    ['someone who opted out with /quiet', (w) => { w.store.toggleOptOut(memberId(1)); w.join(memberId(1)); }],
    ['someone a moderator has timed out', (w) => w.join(memberId(1), { isCommunicationDisabled: () => true })],
    ['a member with no id', (w) => w.greeter.onMemberAdd({ user: { bot: false }, guild: { id: GUILD_ID } })],
    ['nothing at all', (w) => w.greeter.onMemberAdd(undefined)],
    ['a member of no server', (w) => w.greeter.onMemberAdd({ id: memberId(1), user: { bot: false }, guild: { id: '' } })],
  ])('%s', async (_name, someoneJoins) => {
    const w = makeWorld();
    someoneJoins(w);
    expect(w.greeter.status()).toEqual({ servers: 0 });
    expect(await w.later(HOUR)).toBeNull();
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
  });

  test('the flags that mean AutoMod has quarantined a member are those Discord names so (and there are some)', () => {
    expect(FLAGS_THAT_QUARANTINE.length).toBeGreaterThanOrEqual(3);
  });

  test.each(FLAGS_THAT_QUARANTINE)('a member with the flag %s is not named', (_name, flag) => {
    const w = makeWorld();
    w.join(memberId(1), { flags: bits(flag) });
    expect(w.greeter.status()).toEqual({ servers: 0 });
  });

  test('other member flags do not hold anyone back', async () => {
    const w = makeWorld();
    w.join(memberId(1), { flags: bits(GuildMemberFlags.DidRejoin | GuildMemberFlags.CompletedOnboarding) });
    expect(await w.later()).toBe('greeted');
  });

  test.each([
    ['greetings off', { greet: { on: false, channel: CHANNEL_ID } }],
    ['no welcome channel chosen', { greet: { on: true } }],
    ['a server that never set greetings up', { greet: null }],
    ['the operator\'s switch off', { enabled: false }],
  ])('nobody is noted while there are %s', async (_name, options) => {
    const w = makeWorld(options);
    w.join(memberId(1));
    expect(w.greeter.status()).toEqual({ servers: 0 });
    expect(await w.later(HOUR)).toBeNull();
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
  });

  describe('someone who was held back by membership screening', () => {
    const member = (w, pending) => ({ id: memberId(1), user: { bot: false }, pending, guild: w.guild });

    test.each([
      ['not pending before or after', false, false],
      ['pending before and after', true, true],
      ['unknown before, not pending after', undefined, false],
      ['not pending before, pending after', false, true],
    ])('is not noted for a change from %s', (_name, before, after) => {
      const w = makeWorld();
      w.greeter.onMemberUpdate(member(w, before), member(w, after));
      expect(w.greeter.status()).toEqual({ servers: 0 });
    });

    test.each([['nothing before', false], ['nothing after', true]])('is not noted for %s', (_name, hasBefore) => {
      const w = makeWorld();
      w.greeter.onMemberUpdate(hasBefore ? member(w, true) : null, hasBefore ? null : member(w, false));
      expect(w.greeter.status()).toEqual({ servers: 0 });
    });

    test('is welcomed when they pass it, and only then', async () => {
      const w = makeWorld();
      w.guild.members.cache.set(memberId(1), {});
      w.greeter.onMemberUpdate(member(w, true), member(w, false));
      expect(w.greeter.status()).toEqual({ servers: 1 });
      expect(await w.later()).toBe('greeted');
    });
  });
});

describe('the AutoMod flags that hold a member back', () => {
  test('are the ones this version of discord.js knows, every one of them a real flag (an undefined one would make the check throw)', () => {
    expect(QUARANTINE_FLAGS.length).toBeGreaterThan(0);
    expect(QUARANTINE_FLAGS.every((flag) => Number.isInteger(flag) && flag > 0)).toBe(true);
    expect(() => bits(GuildMemberFlags.AutomodQuarantinedBio).any(QUARANTINE_FLAGS)).not.toThrow();
    const known = Object.keys(GuildMemberFlags).filter((name) => /^auto ?mod.*quarantined/i.test(name));
    expect(known.length).toBeGreaterThan(0);
    for (const name of known) expect(QUARANTINE_FLAGS).toContain(GuildMemberFlags[name]);   // the list is not missing one the library has
  });
});

describe('members AutoMod or a moderator has since held back', () => {
  test.each([
    ['quarantined', { flags: bits(GuildMemberFlags.AutomodQuarantinedBio) }],
    ['timed out', { isCommunicationDisabled: () => true }],
  ])('someone who is %s by the time of the welcome is not named, and if that is all of them there is no welcome', async (_name, change) => {
    const w = makeWorld();
    const first = w.join(memberId(1));
    w.join(memberId(2));
    Object.assign(first, change);
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(2)}>! ${MODEL_WORDS}`);

    const alone = makeWorld();
    Object.assign(alone.join(memberId(1)), change);
    expect(await alone.later()).toBe('nobody-left');
    expect(alone.channel.send).not.toHaveBeenCalled();
    expect(alone.ask).not.toHaveBeenCalled();
  });
});

describe('welcoming the same person twice', () => {
  test('someone who leaves and rejoins within a day is not welcomed again, and a day later is', async () => {
    expect(REMEMBER_WELCOMED_MS).toBe(24 * HOUR);
    const w = makeWorld();
    w.join(memberId(1));
    await w.later();
    const welcomedAt = w.t();

    w.advance(MINUTE);
    w.join(memberId(1));
    expect(w.greeter.status()).toEqual({ servers: 0 });

    w.advance(welcomedAt + REMEMBER_WELCOMED_MS - 1 - w.t());
    w.join(memberId(1));
    expect(w.greeter.status()).toEqual({ servers: 0 });

    w.advance(1);
    w.join(memberId(1));
    expect(w.greeter.status()).toEqual({ servers: 1 });
    expect(await w.later()).toBe('greeted');
  });

  test('it is per server, and covers everyone who was present at the welcome, named or only counted', async () => {
    const w = makeWorld();
    for (let n = 1; n <= 12; n++) w.join(memberId(n));
    await w.later();
    w.join(memberId(3));    // named in that welcome
    expect(w.greeter.status()).toEqual({ servers: 0 });
    w.join(memberId(9));    // only counted in it ("and 4 more"): recorded all the same
    expect(w.greeter.status()).toEqual({ servers: 0 });

    const { guild2 } = w.addSecondServer();
    w.join(memberId(3), { to: guild2 });   // welcomed in the other server, not in this one
    expect(w.greeter.status()).toEqual({ servers: 1 });
  });

  test('only those past the fifty who are held cannot be remembered: they are counted and never kept', async () => {
    const w = makeWorld();
    for (let n = 1; n <= MAX_WAITING + 10; n++) w.join(memberId(n));
    await w.later();
    w.join(memberId(MAX_WAITING));        // the last of those who were held: remembered
    expect(w.greeter.status()).toEqual({ servers: 0 });
    w.join(memberId(MAX_WAITING + 1));    // only counted, never held: nothing is known of them
    expect(w.greeter.status()).toEqual({ servers: 1 });
  });

  test('someone who rejoins while their welcome is being written is not welcomed a second time', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.ask.mockImplementationOnce(async () => {
      w.join(memberId(1));
      return modelAnswer();
    });
    expect(await w.later()).toBe('greeted');
    expect(await w.later()).toBe('nobody-left');
    expect(w.channel.send).toHaveBeenCalledTimes(1);
  });
});

describe('checking again after the model has answered', () => {
  const duringTheWait = (w, change) => w.ask.mockImplementationOnce(async () => { change(); return modelAnswer(); });

  test('someone who opted out, or left, while the words were written is not named; the model had been told the earlier count', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.join(memberId(2));
    w.join(memberId(3));
    duringTheWait(w, () => { w.store.toggleOptOut(memberId(1)); w.guild.members.cache.delete(memberId(3)); });
    expect(await w.later()).toBe('greeted');
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(2)}>! ${MODEL_WORDS}`);
    expect(sent(w.channel).allowedMentions.users).toEqual([memberId(2)]);
    expect(w.ask.mock.calls[0][0][1].content).toContain('New members: 3');
  });

  test('if everybody has gone by then, nothing is posted', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    duringTheWait(w, () => w.store.toggleOptOut(memberId(1)));
    expect(await w.later()).toBe('nobody-left');
    expect(w.channel.send).not.toHaveBeenCalled();
  });

  test('greetings switched off while the words were written: nothing is posted', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    duringTheWait(w, () => w.store.setGreet(GUILD_ID, { on: false }));
    expect(await w.later()).toBe('not-enabled');
    expect(w.channel.send).not.toHaveBeenCalled();
  });

  test('the channel made age-restricted while the words were written: nothing is posted', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    duringTheWait(w, () => { w.channel.nsfw = true; });
    expect(await w.later()).toBe('channel-unusable');
    expect(w.channel.send).not.toHaveBeenCalled();
  });

  test('the welcome goes to the channel chosen by then', async () => {
    const w = makeWorld();
    const second = w.makeChannel(OTHER_CHANNEL_ID, w.guild);
    w.client.channels.cache.set(OTHER_CHANNEL_ID, second);
    w.join(memberId(1));
    duringTheWait(w, () => w.store.setGreet(GUILD_ID, { channel: OTHER_CHANNEL_ID }));
    expect(await w.later()).toBe('greeted');
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(w.channel.send).not.toHaveBeenCalled();
  });
});

describe('checking again when the welcome is due', () => {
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
    expect(await w.later()).toBe('nobody-left');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
  });

  test('when everyone who could be named has gone, the ones only counted are not welcomed alone', async () => {
    const w = makeWorld();
    for (let n = 1; n <= 60; n++) w.join(memberId(n));
    for (let n = 1; n <= MAX_WAITING; n++) w.guild.members.cache.delete(memberId(n));
    expect(await w.later()).toBe('nobody-left');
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
    expect(await w.later()).toBe('not-enabled');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
  });

  test('a welcome channel that was cleared while newcomers waited is no welcome, and no complaint either', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.store.setGreet(GUILD_ID, { channel: null });
    expect(await w.later()).toBe('not-enabled');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.log.warn).not.toHaveBeenCalled();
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

  test('he needs to see the channel and be able to speak in it, and asks for exactly that, before the model is asked and again after', async () => {
    const w = makeWorld();
    const asked = [];
    w.channel.permissionsFor.mockImplementation(() => ({ has: (flags) => { asked.push(flags); return true; } }));
    w.join(memberId(1));
    await w.later();
    const sorted = (flags) => flags.map(String).sort();
    const wanted = sorted([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]);
    expect(asked.map(sorted)).toEqual([wanted, wanted]);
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

  test.each([
    ['a channel that is gone', (w) => w.client.channels.cache.delete(CHANNEL_ID)],
    ['an age-restricted channel', (w) => { w.channel.nsfw = true; }],
    ['a channel that does not say whether it is age-restricted', (w) => { w.channel.nsfw = undefined; }],
    ['no permission to speak', (w) => w.channel.permissionsFor.mockImplementation(() => ({ has: () => false }))],
    ['a channel whose permissions cannot be read', (w) => { w.channel.permissionsFor = undefined; }],
    ['a voice channel', (w) => { w.channel.type = ChannelType.GuildVoice; }],
    ['a thread', (w) => { w.channel.type = ChannelType.PublicThread; }],
    ['a channel of another server', (w) => { w.channel.guildId = OTHER_GUILD_ID; }],
    ['a bot that a moderator has timed out', (w) => { w.guild.members.me.isCommunicationDisabled = () => true; }],
  ])('no welcome in %s; it is said once an hour', async (_name, spoil) => {
    const w = makeWorld();
    spoil(w);
    w.join(memberId(1));
    expect(await w.later()).toBe('channel-unusable');
    expect(w.channel.send).not.toHaveBeenCalled();
    expect(w.ask).not.toHaveBeenCalled();
    expect(w.log.warn).toHaveBeenCalledTimes(1);
    expect(w.log.warn).toHaveBeenCalledWith(expect.stringContaining(`The welcome channel ${CHANNEL_ID} cannot be used`));

    w.join(memberId(2));
    expect(await w.later()).toBe('channel-unusable');
    expect(w.log.warn).toHaveBeenCalledTimes(1);   // not again within the hour
    w.join(memberId(3));
    expect(await w.later(HOUR)).toBe('channel-unusable');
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
    ['a welcome that begins with the word in bold', '{"welcome": "**Welcome**, friends! Do sit down."}'],
  ])('%s: a fixed welcome is used, and the newcomer is still welcomed', async (_name, answer) => {
    const w = makeWorld();
    w.ask.mockImplementation(async () => answer);
    w.join(memberId(1));
    expect(await w.later()).toBe('greeted');
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>! ${FIXED_WELCOMES[0]}`);
  });

  test('an answer that cannot be used is said once an hour, and a missing answer is not complained about', async () => {
    const w = makeWorld();
    w.ask.mockImplementation(async () => 'no idea');
    await w.welcomeOneByOne(2);
    expect(w.log.warn).toHaveBeenCalledTimes(1);
    expect(w.log.warn).toHaveBeenCalledWith('[Engagement] The welcome the model wrote could not be used; using a fixed one.');
    w.advance(HOUR);
    await w.welcomeOneByOne(1, 3);
    expect(w.log.warn).toHaveBeenCalledTimes(2);

    const quiet = makeWorld();
    quiet.ask.mockImplementation(async () => null);
    await quiet.welcomeOneByOne(2);
    expect(quiet.log.warn).not.toHaveBeenCalled();
  });

  test('if asking fails outright, a fixed welcome is used and the failure is logged, once an hour, without any member', async () => {
    const w = makeWorld();
    w.ask.mockRejectedValue(new Error(`boom ${SECRET}\nsecond line`));
    w.join(memberId(1));
    expect(await w.later()).toBe('greeted');
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>! ${FIXED_WELCOMES[0]}`);
    expect(w.log.warn).toHaveBeenCalledWith(`[Engagement] Asking for a welcome failed; using a fixed one: boom ${SECRET}`);
    expect(w.allLogged()).not.toContain('second line');
    expect(w.allLogged()).not.toContain(memberId(1));

    await w.welcomeOneByOne(1, 2);
    expect(w.log.warn).toHaveBeenCalledTimes(1);
    w.advance(HOUR);
    await w.welcomeOneByOne(1, 3);
    expect(w.log.warn).toHaveBeenCalledTimes(2);
  });

  test('what the model writes is held to the rules for a reply: nobody can be pinged by it', async () => {
    const w = makeWorld();
    w.ask.mockImplementation(async () => modelAnswer(`Hello @everyone and <@${memberId(9)}>,\nmake yourself at home.`));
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

  test('there are six fixed welcomes (the table below depends on it)', () => {
    expect(FIXED_WELCOMES).toHaveLength(6);
  });

  test.each([[0, 0], [0.5, 3], [0.99, 5], [1, 5], [5, 5], [Number.NaN, 0], [-1, 0], [Infinity, 5], [undefined, 0]])('the fixed welcome for a random number of %p is number %i', async (roll, index) => {
    const w = makeWorld({ random: () => roll });
    w.ask.mockImplementation(async () => null);
    w.join(memberId(1));
    await w.later();
    expect(sent(w.channel).content).toBe(`Welcome <@${memberId(1)}>! ${FIXED_WELCOMES[index]}`);
  });
});

describe('limits', () => {
  test('at most ten welcome attempts an hour in a server; the others wait, and are welcomed together when the first has aged an hour', async () => {
    expect(MAX_WELCOMES_PER_HOUR).toBe(10);
    const w = makeWorld();
    const firstAttemptAt = NOON + GATHER_MS;
    expect(await w.welcomeOneByOne(MAX_WELCOMES_PER_HOUR)).toEqual(Array(MAX_WELCOMES_PER_HOUR).fill('greeted'));

    w.join(memberId(11));
    w.join(memberId(12));
    expect(await w.later()).toBeNull();
    expect(w.channel.send).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR);
    expect(w.greeter.status()).toEqual({ servers: 1 });   // still waiting: not dropped

    w.advance(firstAttemptAt + HOUR - 1 - w.t());
    expect(await w.greeter.tick(w.t())).toBeNull();       // a moment short of the hour
    w.advance(1);
    expect(await w.greeter.tick(w.t())).toBe('greeted');
    expect(w.channel.send).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR + 1);
    expect(sent(w.channel, MAX_WELCOMES_PER_HOUR).content).toBe(`Welcome <@${memberId(11)}> and <@${memberId(12)}>! ${MODEL_WORDS}`);
  });

  test('the limit is per server, and a server that has used it does not hold up another', async () => {
    const w = makeWorld();
    const { guild2, channel2 } = w.addSecondServer();
    await w.welcomeOneByOne(MAX_WELCOMES_PER_HOUR);
    expect(w.channel.send).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR);
    w.join(memberId(11));            // this server has used its welcomes
    w.join(memberId(50), { to: guild2 });
    expect(await w.later()).toBe('greeted');
    expect(channel2.send).toHaveBeenCalledTimes(1);
    expect(w.channel.send).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR);
  });

  test('a welcome that could not be sent counts as an attempt: a channel that refuses is not tried, and the model not asked, more than ten times an hour', async () => {
    const w = makeWorld();
    w.channel.send.mockRejectedValue(Object.assign(new Error(`Missing Permissions ${SECRET}\nmore-detail`), { code: 50013 }));
    expect(await w.welcomeOneByOne(MAX_WELCOMES_PER_HOUR)).toEqual(Array(MAX_WELCOMES_PER_HOUR).fill('send-failed'));
    expect(w.ask).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR);
    expect(w.log.warn).toHaveBeenCalledTimes(1);
    expect(w.log.warn).toHaveBeenCalledWith(`[Engagement] The welcome in channel ${CHANNEL_ID} could not be sent: Missing Permissions ${SECRET}`);
    expect(w.allLogged()).not.toContain('more-detail');
    expect(w.allLogged()).not.toContain(memberId(1));

    w.join(memberId(20));
    expect(await w.later()).toBeNull();
    expect(w.ask).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR);

    w.channel.send.mockResolvedValue({});
    expect(await w.later(HOUR)).toBe('greeted');   // the hour is over, and the newcomer who waited is welcomed
  });

  test('a failed welcome does not remember anyone as welcomed', async () => {
    const w = makeWorld();
    w.channel.send.mockRejectedValueOnce(refusal());
    w.join(memberId(1));
    expect(await w.later()).toBe('send-failed');
    w.join(memberId(1));
    expect(w.greeter.status()).toEqual({ servers: 1 });
  });

  test.each([
    ['a network error', () => new Error('fetch failed')],
    ['a timeout', () => Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })],
    ['an abort', () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })],
    ['an error that only carries a 4xx status', () => Object.assign(new Error('Missing Permissions'), { status: 403 })],
    ['Discord failing on its side (500)', () => refusal(500)],
    ['a status below the 4xx (399)', () => refusal(399)],
  ])('a welcome that failed with %s may have been posted: nobody is forgotten, since a second welcome is the worse outcome', async (_name, error) => {
    const w = makeWorld();
    w.channel.send.mockRejectedValueOnce(error());
    w.join(memberId(1));
    expect(await w.later()).toBe('send-failed');
    w.join(memberId(1));
    expect(w.greeter.status()).toEqual({ servers: 0 });
  });

  test.each([[400], [403], [404], [429], [499]])('a refusal from Discord (HTTP %i) is not a welcome: everyone present, named or only counted, is forgotten', async (status) => {
    const w = makeWorld();
    w.channel.send.mockRejectedValueOnce(refusal(status));
    for (let n = 1; n <= 12; n++) w.join(memberId(n));
    expect(await w.later()).toBe('send-failed');
    w.join(memberId(1));    // named
    w.join(memberId(12));   // only counted
    expect(w.greeter.status()).toEqual({ servers: 1 });
    expect(await w.later()).toBe('greeted');
    expect(sent(w.channel).content).toContain(`<@${memberId(1)}>`);
  });

  test('the model is not asked, and nothing is counted, when the welcome could not be given anyway', async () => {
    const w = makeWorld({ permissions: false });
    for (let n = 1; n <= 2 * MAX_WELCOMES_PER_HOUR; n++) {
      w.join(memberId(n));
      await w.later();
    }
    expect(w.ask).not.toHaveBeenCalled();
    w.channel.permissionsFor.mockImplementation(() => ({ has: () => true }));
    w.join(memberId(99));
    expect(await w.later()).toBe('greeted');   // so mending the permissions takes effect at once
  });

  test('with the operator\'s gate off nothing is sent, even for joins noted before it went off', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.state.enabled = false;
    expect(await w.later(HOUR)).toBeNull();
    expect(w.channel.send).not.toHaveBeenCalled();
  });
});

describe('when something goes wrong in a listener', () => {
  test('a join that cannot be noted is logged without the member, and does not throw', () => {
    const w = makeWorld();
    jest.spyOn(w.store, 'getGuild').mockImplementation(() => { throw new Error('store is broken\nsecond line'); });
    expect(() => w.join(memberId(1), { user: { bot: false, username: SECRET } })).not.toThrow();
    expect(w.log.error).toHaveBeenCalledWith('[Engagement] Could not take note of a new member:', 'store is broken');
    expect(w.allLogged()).not.toContain(SECRET);
    expect(w.allLogged()).not.toContain(memberId(1));
    expect(w.greeter.status()).toEqual({ servers: 0 });
  });

  test('so is a member whose screening has just ended', () => {
    const w = makeWorld();
    jest.spyOn(w.store, 'isOptedOut').mockImplementation(() => { throw new Error('opt-outs unreadable'); });
    expect(() => w.greeter.onMemberUpdate({ pending: true }, { id: memberId(1), user: { bot: false }, pending: false, guild: w.guild })).not.toThrow();
    expect(w.log.error).toHaveBeenCalledWith('[Engagement] Could not take note of a new member:', 'opt-outs unreadable');
  });
});

describe('a member who passes the screening after a restart (the late path)', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { RECENT_JOIN_MS, CLOCK_SKEW_MS } = require('../engagementJoins');
  const { KEEP_WELCOMED_MS } = require('../engagementGreeter');
  const { welcomedFileFor } = require('../engagementWelcomed');
  const DAY = 24 * HOUR;
  // A member counts as joined after the record began only once the clock margin has gone by: time enough for one to have.
  const SETTLED = CLOCK_SKEW_MS + MINUTE;
  let dir;

  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-welcomed-')); });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /**
   * The world of makeWorld, with a greeter that keeps its record of welcomes in `file` (a "restart" is a new
   * greeter on the same file). `start` is when that greeter first looks at the record.
   */
  function lateWorld({ file = path.join(dir, 'engagement.welcomed.json'), maxWelcomed } = {}) {
    const w = makeWorld();
    const start = () => createGreeter({
      client: w.client, store: w.store, ask: w.ask, enabled: () => true, now: () => w.t(), log: w.log, random: () => 0,
      welcomedFile: file, ...(maxWelcomed ? { maxWelcomed } : {}),
    });
    let greeter = start();
    greeter.welcomedStatus();   // the record is begun (read, or started) now
    /** A member already in the server, who joined `joinedAgo` ms ago and has passed the screening. */
    const member = (n, { joinedAgo = HOUR, ...extra } = {}) => {
      const m = { id: memberId(n), user: { bot: false }, pending: false, guild: w.guild, joinedTimestamp: w.t() - joinedAgo, ...extra };
      w.guild.members.cache.set(m.id, m);
      return m;
    };
    const tick = async (ms = GATHER_MS) => { w.advance(ms); return greeter.tick(w.t()); };
    return {
      ...w, file, member, tick,
      greeter: () => greeter,
      restart: () => { greeter = start(); return greeter; },
      /** The three ways discord.js reports a member it knows nothing of before. */
      seeLate: (m) => {
        greeter.onMemberUpdate(null, m);                                          // chester.js: "available"
        greeter.onMemberUpdate({ pending: null, joinedTimestamp: null, partial: true }, m);
        greeter.onMemberUpdate(undefined, m);
      },
    };
  }

  test('the default record lives beside the settings file, and nowhere when the settings are kept in memory only', () => {
    expect(welcomedFileFor(path.join('data', 'engagement.json'))).toBe(path.join('data', 'engagement.welcomed.json'));
    expect(welcomedFileFor(null)).toBeNull();
    const w = makeWorld();   // its store keeps nothing on disk
    expect(w.greeter.welcomedStatus()).toEqual(expect.objectContaining({ trouble: true }));
  });

  test('a member who joined after the record began, and passes the screening after a restart, is welcomed once', async () => {
    const w = lateWorld();
    w.advance(10 * MINUTE);
    const alex = w.member(1, { joinedAgo: 5 * MINUTE });   // joined after the record began
    w.restart();
    w.seeLate(alex);
    expect(await w.tick()).toBe('greeted');
    expect(sent(w.channel).content).toContain(`<@${alex.id}>`);
    expect(w.channel.send).toHaveBeenCalledTimes(1);
  });

  test('a storm of role and nickname changes, before and after the welcome, does not welcome them again', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    const alex = w.member(1, { joinedAgo: 0 });
    for (let i = 0; i < 10; i++) w.seeLate(alex);
    expect(await w.tick()).toBe('greeted');
    for (let i = 0; i < 10; i++) { w.seeLate(alex); w.advance(HOUR); }
    expect(await w.tick()).toBeNull();
    expect(w.channel.send).toHaveBeenCalledTimes(1);
  });

  test('welcomed before a restart, seen late after it (a role given within the window): not welcomed a second time', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    const alex = w.member(1, { joinedAgo: 0 });
    w.greeter().onMemberAdd(alex);
    expect(await w.tick()).toBe('greeted');
    w.advance(2 * DAY);                      // past the day of the in-memory rule, inside the late window
    expect(2 * DAY).toBeLessThan(RECENT_JOIN_MS);
    w.restart();
    w.seeLate(alex);
    expect(await w.tick()).toBeNull();
    expect(w.channel.send).toHaveBeenCalledTimes(1);
  });

  test('a member who joined before the record began (an earlier run, or an older version, may have welcomed them) is not', async () => {
    const w = lateWorld();
    const old = w.member(1, { joinedAgo: MINUTE });   // joined a minute before this record was begun
    w.restart();
    w.seeLate(old);
    expect(await w.tick()).toBeNull();
    expect(w.channel.send).not.toHaveBeenCalled();
  });

  test('a long-standing member, and one whose join time is not known, are never welcomed late', async () => {
    const w = lateWorld();
    w.advance(RECENT_JOIN_MS + DAY);
    const veteran = w.member(1, { joinedAgo: RECENT_JOIN_MS + HOUR });   // joined after the record began, but too long ago
    const unknown = w.member(2, { joinedTimestamp: null });
    const nan = w.member(3, { joinedTimestamp: Number.NaN });
    w.restart();
    for (const m of [veteran, unknown, nan]) w.seeLate(m);
    expect(await w.tick()).toBeNull();
    expect(w.channel.send).not.toHaveBeenCalled();
  });

  test('a member quarantined by AutoMod, or timed out, is held back on the late path as on any other', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    const quarantined = w.member(1, { joinedAgo: 0, flags: bits(QUARANTINE_FLAGS[0]) });
    const timedOut = w.member(2, { joinedAgo: 0, isCommunicationDisabled: () => true });
    const bot = w.member(3, { joinedAgo: 0, user: { bot: true } });
    w.seeLate(quarantined);
    w.seeLate(timedOut);
    w.seeLate(bot);
    expect(await w.tick()).toBeNull();
    const fine = w.member(4, { joinedAgo: 0 });
    w.seeLate(fine);
    expect(await w.tick()).toBe('greeted');
    expect(sent(w.channel).allowedMentions.users).toEqual([fine.id]);
  });

  test('someone who opted out, or a server with greetings off, gets nothing on the late path either', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    const quiet = w.member(1, { joinedAgo: 0 });
    w.store.toggleOptOut(quiet.id);
    w.seeLate(quiet);
    expect(await w.tick()).toBeNull();
    w.store.setGreet(GUILD_ID, { on: false });
    w.seeLate(w.member(2, { joinedAgo: 0 }));
    expect(await w.tick()).toBeNull();
    expect(w.channel.send).not.toHaveBeenCalled();
  });

  test('the late path is held to the per-server limit of welcomes an hour, like every other', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    for (let n = 1; n <= MAX_WELCOMES_PER_HOUR + 1; n++) {
      w.seeLate(w.member(n, { joinedAgo: 0 }));
      await w.tick();
    }
    expect(w.channel.send).toHaveBeenCalledTimes(MAX_WELCOMES_PER_HOUR);
  });

  test('still waiting (pending), or an ordinary change of a member known before: no late path', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    const pending = w.member(1, { joinedAgo: 0, pending: true });
    w.seeLate(pending);
    const known = w.member(2, { joinedAgo: 0 });
    w.greeter().onMemberUpdate({ pending: false }, known);
    expect(await w.tick()).toBeNull();
  });

  test('with no record on disk there is no late path at all (a missed welcome is better than a second one)', async () => {
    const w = lateWorld({ file: null });
    w.advance(SETTLED);
    w.seeLate(w.member(1, { joinedAgo: 0 }));
    expect(await w.tick()).toBeNull();
    // the ordinary path is not affected
    w.greeter().onMemberUpdate({ pending: true }, w.member(2, { joinedAgo: 0 }));
    expect(await w.tick()).toBe('greeted');
  });

  test('a record that cannot be read turns the late path off; one that cannot be understood is begun afresh', async () => {
    const kept = path.join(dir, 'kept.json');
    const record = JSON.stringify({ version: 1, since: NOON - HOUR, welcomed: { [`${GUILD_ID}:${memberId(1)}`]: NOON - MINUTE } });
    fs.writeFileSync(kept, record);
    const realRead = fs.readFileSync;
    jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
      if (file === kept) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return realRead(file, ...rest);
    });
    const unreadable = lateWorld({ file: kept });   // it is there, but cannot be read
    jest.restoreAllMocks();
    unreadable.advance(MINUTE);
    unreadable.seeLate(unreadable.member(2, { joinedAgo: 0 }));
    expect(await unreadable.tick()).toBeNull();
    expect(unreadable.greeter().welcomedStatus().trouble).toBe(true);
    expect(fs.readFileSync(kept, 'utf8')).toBe(record);   // not started afresh over it

    const file = path.join(dir, 'damaged.json');
    fs.writeFileSync(file, '{"since": 1, "welcomed": {"300000000000000001:2000');
    const damaged = lateWorld({ file });
    expect(damaged.greeter().welcomedStatus()).toEqual({ since: damaged.t(), kept: 0, trouble: false });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).since).toBe(damaged.t());   // written down at once
    const before = damaged.member(1, { joinedAgo: MINUTE });   // could have been in the damaged record
    damaged.seeLate(before);
    expect(await damaged.tick()).toBeNull();
  });

  test('a record that cannot be saved turns the late path off, without stopping welcomes', async () => {
    const file = path.join(dir, 'no-such-folder', 'engagement.welcomed.json');
    const w = lateWorld({ file });
    expect(w.greeter().welcomedStatus().trouble).toBe(true);   // the first save, of `since`, failed
    w.advance(SETTLED);
    w.seeLate(w.member(1, { joinedAgo: 0 }));
    expect(await w.tick()).toBeNull();
    w.greeter().onMemberAdd(w.member(2, { joinedAgo: 0 }));
    expect(await w.tick()).toBe('greeted');
    expect(w.allLogged()).not.toContain(memberId(2));
  });

  test('a welcome is written down before it is posted, and taken back if Discord refuses the post', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    const alex = w.member(1, { joinedAgo: 0 });
    let onDisk = null;
    w.channel.send.mockImplementationOnce(async () => { onDisk = JSON.parse(fs.readFileSync(w.file, 'utf8')); throw refusal(); });
    w.seeLate(alex);
    expect(await w.tick()).toBe('send-failed');
    expect(Object.keys(onDisk.welcomed)).toEqual([`${GUILD_ID}:${alex.id}`]);
    expect(JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed).toEqual({});
    w.seeLate(alex);   // not welcomed, so not a second welcome: tried again
    expect(await w.tick()).toBe('greeted');
  });

  test('old welcomes are forgotten after KEEP_WELCOMED_MS, and when the cap is passed `since` moves up, so nobody forgotten is welcomed again', async () => {
    const w = lateWorld({ maxWelcomed: 2 });
    w.advance(SETTLED);
    const first = w.member(1, { joinedAgo: 0 });
    w.seeLate(first);
    await w.tick();
    w.advance(HOUR);
    for (const n of [2, 3]) { w.seeLate(w.member(n, { joinedAgo: 0 })); await w.tick(); w.advance(HOUR); }
    const { since, kept } = w.greeter().welcomedStatus();
    expect(kept).toBe(2);
    expect(since).toBeGreaterThan(first.joinedTimestamp);   // the first was forgotten: their join is now before `since`
    w.restart();
    w.seeLate(first);
    expect(await w.tick()).toBeNull();
    expect(w.channel.send).toHaveBeenCalledTimes(3);

    w.advance(KEEP_WELCOMED_MS);
    w.restart();
    expect(w.greeter().welcomedStatus().kept).toBe(0);
  });

  test('in a long run, welcomes older than KEEP_WELCOMED_MS are let go as new ones are written', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    w.seeLate(w.member(1, { joinedAgo: 0 }));
    await w.tick();
    expect(w.greeter().welcomedStatus().kept).toBe(1);
    w.advance(KEEP_WELCOMED_MS);
    w.seeLate(w.member(2, { joinedAgo: 0 }));
    await w.tick();
    expect(w.greeter().welcomedStatus().kept).toBe(1);
    expect(Object.keys(JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed)).toEqual([`${GUILD_ID}:${memberId(2)}`]);
  });

  test('nothing about a member is logged on the late path', async () => {
    const w = lateWorld();
    w.advance(SETTLED);
    const alex = w.member(1, { joinedAgo: 0 });
    w.seeLate(alex);
    await w.tick();
    expect(w.allLogged()).not.toContain(alex.id);
  });

  describe('everyone present is recorded', () => {
    test('a welcome for more people than are named, then a restart: a change of role for one who was only counted does not welcome them again', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      const people = Array.from({ length: MAX_NAMED + 4 }, (_, i) => w.member(i + 1, { joinedAgo: 0 }));
      for (const m of people) w.greeter().onMemberAdd(m);
      expect(await w.tick()).toBe('greeted');
      expect(sent(w.channel).content).toContain('and 4 more');
      expect(Object.keys(JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed)).toHaveLength(people.length);

      w.restart();
      w.seeLate(people.at(-1));   // only counted in that welcome
      w.seeLate(people[MAX_NAMED]);
      w.seeLate(people[0]);       // named in it
      expect(await w.tick()).toBeNull();
      expect(w.channel.send).toHaveBeenCalledTimes(1);
    });

    test('the ones past the waiting list are only counted, so the record cannot hold them (and says nothing of them)', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      for (let n = 1; n <= MAX_WAITING + 5; n++) w.greeter().onMemberAdd(w.member(n, { joinedAgo: 0 }));
      expect(await w.tick()).toBe('greeted');
      expect(w.greeter().welcomedStatus().kept).toBe(MAX_WAITING);
      expect(Object.keys(JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed)).toHaveLength(MAX_WAITING);
    });

    test('a post Discord refused takes back everyone, and the file is as it was', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      for (let n = 1; n <= MAX_NAMED + 4; n++) w.greeter().onMemberAdd(w.member(n, { joinedAgo: 0 }));
      w.channel.send.mockRejectedValueOnce(refusal());
      expect(await w.tick()).toBe('send-failed');
      expect(JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed).toEqual({});
      expect(w.greeter().welcomedStatus().kept).toBe(0);
    });

    test('a failure that may have posted it keeps everyone, in memory and on disk: the late path does not welcome them either', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      const alex = w.member(1, { joinedAgo: 0 });
      w.greeter().onMemberAdd(alex);
      w.channel.send.mockRejectedValueOnce(Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }));
      expect(await w.tick()).toBe('send-failed');
      expect(Object.keys(JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed)).toEqual([`${GUILD_ID}:${alex.id}`]);
      w.restart();
      w.seeLate(alex);
      expect(await w.tick()).toBeNull();
      expect(w.channel.send).toHaveBeenCalledTimes(1);
    });

    test('a refused post for a member who rejoined gives them back the welcome they had before, which the late path still relies on', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      const alex = w.member(1, { joinedAgo: 0 });
      w.greeter().onMemberAdd(alex);
      expect(await w.tick()).toBe('greeted');
      const first = JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed[`${GUILD_ID}:${alex.id}`];

      w.advance(DAY + HOUR);                    // past the day a rejoin counts for, inside the days the record keeps
      w.greeter().onMemberAdd(alex);            // they rejoin: waiting again
      w.channel.send.mockRejectedValueOnce(refusal());
      expect(await w.tick()).toBe('send-failed');
      expect(JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed).toEqual({ [`${GUILD_ID}:${alex.id}`]: first });

      w.restart();
      w.seeLate(alex);
      expect(await w.tick()).toBeNull();        // still known to have been welcomed
      expect(w.channel.send).toHaveBeenCalledTimes(2);
    });
  });

  describe('what the record does when it cannot be trusted', () => {
    const ebusy = () => Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });

    test('a record that cannot be read is left exactly as it is: not written over by a welcome either', async () => {
      const kept = path.join(dir, 'kept.json');
      const record = JSON.stringify({ version: 1, since: NOON - HOUR, welcomed: { [`${GUILD_ID}:${memberId(7)}`]: NOON - MINUTE } });
      fs.writeFileSync(kept, record);
      const realRead = fs.readFileSync;
      jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
        if (file === kept) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return realRead(file, ...rest);
      });
      const w = lateWorld({ file: kept });
      jest.restoreAllMocks();
      w.advance(SETTLED);
      w.greeter().onMemberAdd(w.member(1, { joinedAgo: 0 }));
      expect(await w.tick()).toBe('greeted');   // welcomes go on, and are remembered in memory
      w.greeter().onMemberAdd(w.member(1, { joinedAgo: 0 }));
      expect(w.greeter().status()).toEqual({ servers: 0 });
      expect(fs.readFileSync(kept, 'utf8')).toBe(record);
      expect(fs.existsSync(`${kept}.tmp`)).toBe(false);
      expect(w.log.error).toHaveBeenCalledTimes(1);
      expect(w.log.error).toHaveBeenCalledWith(expect.stringContaining('could not be read'), 'EACCES: permission denied');
    });

    test('a write that fails removes the record, so a restart begins afresh and the member it did not hold is not welcomed again', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      const alex = w.member(1, { joinedAgo: 0 });
      jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw ebusy(); });
      w.greeter().onMemberAdd(alex);
      expect(await w.tick()).toBe('greeted');   // the welcome goes out all the same
      jest.restoreAllMocks();
      expect(w.greeter().welcomedStatus().trouble).toBe(true);
      expect(fs.existsSync(w.file)).toBe(false);
      expect(w.log.error).toHaveBeenCalledWith(expect.stringContaining('could not be saved'), 'EBUSY: resource busy');

      w.restart();
      expect(w.greeter().welcomedStatus()).toEqual({ since: w.t(), kept: 0, trouble: false });
      w.seeLate(alex);                          // joined before the restart, and the record that knew of the welcome is gone
      expect(await w.tick()).toBeNull();
      expect(w.channel.send).toHaveBeenCalledTimes(1);
    });

    test('the next write that succeeds clears it: the whole record is written again, with its old `since`, and the late path opens', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      const { since } = w.greeter().welcomedStatus();
      const alex = w.member(1, { joinedAgo: 0 });
      jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw ebusy(); });
      w.greeter().onMemberAdd(alex);
      await w.tick();
      jest.restoreAllMocks();
      expect(w.greeter().welcomedStatus().trouble).toBe(true);
      w.seeLate(w.member(2, { joinedAgo: 0 }));
      expect(await w.tick()).toBeNull();        // while it is not saved there is no late path

      const bo = w.member(3, { joinedAgo: 0 });
      w.greeter().onMemberAdd(bo);
      expect(await w.tick()).toBe('greeted');   // this write succeeds
      expect(w.greeter().welcomedStatus()).toEqual({ since, kept: 2, trouble: false });
      const onDisk = JSON.parse(fs.readFileSync(w.file, 'utf8'));
      expect(onDisk.since).toBe(since);
      expect(Object.keys(onDisk.welcomed)).toEqual([`${GUILD_ID}:${alex.id}`, `${GUILD_ID}:${bo.id}`]);   // the one whose write failed is in it
      expect(w.log.error).toHaveBeenCalledTimes(1);

      w.seeLate(w.member(4, { joinedAgo: 0 }));
      expect(await w.tick()).toBe('greeted');
    });

    test('a failure that goes on does not fill the log: it is said when it begins', async () => {
      const w = lateWorld({ file: path.join(dir, 'no-such-folder', 'engagement.welcomed.json') });
      expect(w.log.error).toHaveBeenCalledTimes(1);
      w.advance(SETTLED);
      for (const n of [1, 2, 3]) w.greeter().onMemberAdd(w.member(n, { joinedAgo: 0 }));
      await w.tick();
      expect(w.log.error).toHaveBeenCalledTimes(1);
    });

    test('with no file there is nothing to outlast a restart, and forgetting the oldest at the cap does not make one: no late path', async () => {
      const w = lateWorld({ file: null, maxWelcomed: 1 });
      w.advance(SETTLED);
      for (const n of [1, 2, 3]) { w.greeter().onMemberAdd(w.member(n, { joinedAgo: 0 })); await w.tick(); }
      expect(w.greeter().welcomedStatus()).toEqual(expect.objectContaining({ kept: 1, trouble: true }));
      w.seeLate(w.member(4, { joinedAgo: 0 }));
      expect(await w.tick()).toBeNull();
      expect(w.channel.send).toHaveBeenCalledTimes(3);
    });
  });

  describe('where the record begins and lives', () => {
    const quietLog = () => ({ warn: jest.fn(), error: jest.fn(), log: jest.fn() });
    const storeAt = (file) => engagement.createStore({ file, log: quietLog() });

    test('it begins when the greeter is made, not when it is first asked something: `since` is the time of the start', () => {
      const w = makeWorld();
      const settings = path.join(dir, 'settings.json');
      createGreeter({ client: w.client, store: storeAt(settings), enabled: () => true, now: () => w.t(), log: w.log });
      const file = path.join(dir, 'settings.welcomed.json');
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, since: NOON, welcomed: {} });
    });

    test('it lives beside the store\'s own settings file, wherever that is, whatever ENGAGEMENT_FILE says', () => {
      const w = makeWorld();
      const elsewhere = path.join(dir, 'a', 'b');
      fs.mkdirSync(elsewhere, { recursive: true });
      const settings = path.join(elsewhere, 'mine.json');
      const greeter = createGreeter({ client: w.client, store: storeAt(settings), enabled: () => true, now: () => w.t(), log: w.log });
      expect(greeter.welcomedStatus()).toEqual({ since: NOON, kept: 0, trouble: false });
      expect(fs.readdirSync(elsewhere).sort()).toEqual(['mine.welcomed.json']);
      expect(fs.readdirSync(dir)).toEqual(['a']);
    });

    test('a store that keeps its settings in memory only gives no record at all: no file, no late path', () => {
      const w = makeWorld();
      const greeter = createGreeter({ client: w.client, store: storeAt(null), enabled: () => true, now: () => w.t(), log: w.log });
      expect(greeter.welcomedStatus()).toEqual({ since: null, kept: 0, trouble: true });
      expect(fs.readdirSync(dir)).toEqual([]);
    });

    test('a store that cannot say where it keeps them (it has no health) gives none either', () => {
      const w = makeWorld();
      const stub = { getGuild: w.store.getGuild, isOptedOut: w.store.isOptedOut };
      const greeter = createGreeter({ client: w.client, store: stub, enabled: () => true, now: () => w.t(), log: w.log });
      expect(greeter.welcomedStatus().trouble).toBe(true);
    });

    test('a file named by the caller is used as it is, and null means none', () => {
      const w = makeWorld();
      const named = path.join(dir, 'chosen.json');
      createGreeter({ client: w.client, store: storeAt(path.join(dir, 'settings.json')), enabled: () => true, now: () => w.t(), log: w.log, welcomedFile: named });
      expect(fs.readdirSync(dir)).toEqual(['chosen.json']);
      const none = createGreeter({ client: w.client, store: storeAt(path.join(dir, 'other.json')), enabled: () => true, now: () => w.t(), log: w.log, welcomedFile: null });
      expect(none.welcomedStatus().trouble).toBe(true);
      expect(fs.readdirSync(dir)).toEqual(['chosen.json']);
    });

    test('a member who joined within the clock margin of the record beginning is not welcomed late, one at the margin is', async () => {
      const w = lateWorld();
      const { since } = w.greeter().welcomedStatus();
      w.advance(SETTLED);
      const inside = w.member(1, { joinedTimestamp: since + CLOCK_SKEW_MS - 1 });
      const edge = w.member(2, { joinedTimestamp: since + CLOCK_SKEW_MS });
      w.seeLate(inside);
      expect(await w.tick()).toBeNull();
      w.seeLate(edge);
      expect(await w.tick()).toBe('greeted');
      expect(sent(w.channel).allowedMentions.users).toEqual([edge.id]);
    });
  });

  describe('what is on disk', () => {
    const keys = (file) => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).welcomed);

    test('welcomes that have expired are taken off the disk within the hour, with no new welcome to rewrite the file', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      const alex = w.member(1, { joinedAgo: 0 });
      w.greeter().onMemberAdd(alex);
      await w.tick();
      expect(keys(w.file)).toEqual([`${GUILD_ID}:${alex.id}`]);
      await w.tick(KEEP_WELCOMED_MS - 1);        // not yet expired
      expect(keys(w.file)).toHaveLength(1);
      await w.tick(HOUR);                        // expired, and an hour since the last look
      expect(keys(w.file)).toEqual([]);
      expect(w.greeter().welcomedStatus().kept).toBe(0);
    });

    test('the record is looked through once an hour, and written only when something has expired', async () => {
      const w = lateWorld();
      w.advance(SETTLED);
      const alex = w.member(1, { joinedAgo: 0 });
      w.greeter().onMemberAdd(alex);
      await w.tick();
      const welcomedAt = JSON.parse(fs.readFileSync(w.file, 'utf8')).welcomed[`${GUILD_ID}:${alex.id}`];
      const write = jest.spyOn(engagement, 'writeFileAtomically');
      const look = (t) => { w.advance(t - w.t()); return w.greeter().tick(w.t()); };

      await look(welcomedAt + KEEP_WELCOMED_MS - 1);       // a look: nothing has expired, so nothing is written
      expect(write).not.toHaveBeenCalled();
      await look(welcomedAt + KEEP_WELCOMED_MS + 1);       // it has expired now, but the record was looked through a moment ago
      expect(write).not.toHaveBeenCalled();
      expect(keys(w.file)).toHaveLength(1);
      await look(welcomedAt + KEEP_WELCOMED_MS + 1 + HOUR);   // an hour after that look
      expect(write).toHaveBeenCalledTimes(1);
      expect(keys(w.file)).toEqual([]);
    });
  });
});

describe('a waiting newcomer who leaves and comes back into the screening', () => {
  test('is not welcomed while still in it, and is welcomed on passing it', async () => {
    const w = makeWorld();
    w.join(memberId(1));
    w.guild.members.cache.set(memberId(1), { id: memberId(1), pending: true, guild: w.guild });   // left and rejoined
    expect(await w.later()).toBe('nobody-left');
    expect(w.channel.send).not.toHaveBeenCalled();
    w.join(memberId(1));
    expect(await w.later()).toBe('greeted');
  });
});

describe('the record of welcomes while engagement is switched off', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { sweepWelcomedWhileOff, KEEP_WELCOMED_MS } = require('../engagementGreeter');

  let folder;
  let stop;
  beforeEach(() => {
    jest.useFakeTimers({ now: NOON });
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-welcomed-off-'));
    stop = () => {};
  });
  afterEach(() => {
    stop();
    jest.useRealTimers();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  const quietLog = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });

  test('loses what has expired at once, and what expires later within the hour, until it is stopped', () => {
    const file = path.join(folder, 'engagement.welcomed.json');
    const kept = () => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).welcomed);
    const key = (n) => `${GUILD_ID}:${memberId(n)}`;
    fs.writeFileSync(file, JSON.stringify({ version: 1, since: NOON - 10 * 24 * HOUR, welcomed: {
      [key(1)]: NOON - KEEP_WELCOMED_MS - MINUTE,
      [key(2)]: NOON - KEEP_WELCOMED_MS + 30 * MINUTE,
      [key(3)]: NOON,
    } }));
    stop = sweepWelcomedWhileOff({ file, log: quietLog() });
    expect(kept()).toEqual([key(2), key(3)]);
    jest.advanceTimersByTime(HOUR);
    expect(kept()).toEqual([key(3)]);
    stop();
    jest.advanceTimersByTime(KEEP_WELCOMED_MS + HOUR);
    expect(kept()).toEqual([key(3)]);
  });

  test('is not begun where there is none, or where settings are not kept on disk', () => {
    const file = path.join(folder, 'engagement.welcomed.json');
    stop = sweepWelcomedWhileOff({ file, log: quietLog() });
    jest.advanceTimersByTime(HOUR);
    sweepWelcomedWhileOff({ file: null, log: quietLog() })();
    expect(fs.readdirSync(folder)).toEqual([]);
  });
});
