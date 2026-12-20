'use strict';

const { ChannelType, MessageFlags, PermissionFlagsBits } = require('discord.js');
const engagement = require('../engagement');
const policy = require('../engagementPolicy');
const engage = require('../commands/engage');
const quiet = require('../commands/quiet');

const G = '111111111111111111';
const C1 = '333333333333333333';
const C2 = '444444444444444444';
const C3 = '999999999999999999';
const T1 = '777777777777777777';
const SYS = '121212121212121212';
const USER = '555555555555555555';

const textChannel = (id, over = {}) => ({ id, type: ChannelType.GuildText, nsfw: false, isThread: () => false, ...over });
const threadIn = (parent) => ({ id: T1, type: ChannelType.PublicThread, isThread: () => true, parent });

/** A fake /engage invocation. `options` are keyed by option name. */
function invoke({ sub, group = null, options = {}, perms = true, inGuild = true, channel = textChannel(C1), channels = {}, systemChannelId = null } = {}) {
  const replies = [];
  const cache = new Map(Object.entries(channels));
  const interaction = {
    guildId: G,
    inGuild: () => inGuild,
    memberPermissions: { has: (flag) => perms && flag === PermissionFlagsBits.ManageGuild },
    channel,
    guild: { systemChannelId, channels: { cache } },
    user: { id: USER },
    options: {
      getSubcommandGroup: () => group,
      getSubcommand: () => sub,
      getString: (n) => options[n] ?? null,
      getInteger: (n) => options[n] ?? null,
      getBoolean: (n) => options[n] ?? null,
      getChannel: (n) => options[n] ?? null,
    },
    reply: jest.fn(async (r) => { replies.push(r); }),
  };
  return { interaction, replies, run: async () => { await engage.execute(interaction); return replies[0]; } };
}

let store;

beforeEach(() => {
  process.env.ENGAGEMENT_FILE = 'off';
  delete process.env.ENGAGEMENT;
  engagement._resetShared();
  policy._resetGovernor();
  store = engagement.getStore();
  jest.spyOn(console, 'error').mockImplementation(() => { });
});

afterEach(() => {
  delete process.env.ENGAGEMENT_FILE;
  delete process.env.ENGAGEMENT;
  engagement._resetShared();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('/engage: definition', () => {
  const json = engage.data.toJSON();

  test('is a Manage Server command that only exists inside servers', () => {
    expect(json.name).toBe('engage');
    expect(json.default_member_permissions).toBe(String(PermissionFlagsBits.ManageGuild));
    expect(json.contexts).toEqual([0]);
  });

  test('offers level, channel add/remove, greet, hours and status', () => {
    const names = json.options.map((o) => `${o.type === 2 ? 'group' : 'sub'}:${o.name}`);
    expect(names).toEqual(['sub:level', 'group:channel', 'sub:greet', 'sub:hours', 'sub:status']);
    const group = json.options.find((o) => o.name === 'channel');
    expect(group.options.map((o) => o.name)).toEqual(['add', 'remove']);
  });

  test('the level choices are exactly the levels, off first', () => {
    const level = json.options.find((o) => o.name === 'level').options[0];
    expect(level.required).toBe(true);
    expect(level.choices.map((c) => c.value)).toEqual(engagement.LEVELS);
    expect(level.choices[0].value).toBe('off');
  });

  test('channel options only offer regular text channels', () => {
    const add = json.options.find((o) => o.name === 'channel').options[0];
    expect(add.options[0].channel_types).toEqual([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
  });

  test('hours takes whole hours from 0 to 23', () => {
    const hours = json.options.find((o) => o.name === 'hours');
    for (const name of ['start', 'end']) {
      const opt = hours.options.find((o) => o.name === name);
      expect([opt.min_value, opt.max_value]).toEqual([0, 23]);
    }
  });
});

describe('/engage: who may use it', () => {
  test('someone without Manage Server is refused and nothing changes', async () => {
    const { run } = invoke({ sub: 'level', options: { level: 'lively' }, perms: false });
    const reply = await run();
    expect(reply.content).toMatch(/Manage Server/);
    expect(store.getGuild(G).level).toBe('off');
  });

  test('outside a server it does nothing', async () => {
    const { run } = invoke({ sub: 'status', inGuild: false });
    expect((await run()).content).toMatch(/only inside a server/);
  });

  test('every reply is private to the admin and cannot ping anyone', async () => {
    const calls = [
      { sub: 'status' },
      { sub: 'level', options: { level: 'quiet' } },
      { sub: 'hours' },
      { sub: 'level', options: { level: 'quiet' }, perms: false },
    ];
    for (const call of calls) {
      const reply = await invoke(call).run();
      expect(reply.flags).toBe(MessageFlags.Ephemeral);
      expect(reply.allowedMentions).toEqual({ parse: [] });
    }
  });
});

describe('/engage level', () => {
  test('sets and confirms the level', async () => {
    const reply = await invoke({ sub: 'level', options: { level: 'friendly' } }).run();
    expect(store.getGuild(G).level).toBe('friendly');
    expect(reply.content).toMatch(/Level is now \*\*friendly\*\*/);
    expect(reply.content).toContain(policy.LEVEL_BLURB.friendly);
  });

  test('warns when the bot as a whole is switched off', async () => {
    const off = await invoke({ sub: 'level', options: { level: 'quiet' } }).run();
    expect(off.content).toMatch(/switched off for this bot as a whole/);
    process.env.ENGAGEMENT = 'on';
    const on = await invoke({ sub: 'level', options: { level: 'quiet' } }).run();
    expect(on.content).not.toMatch(/switched off for this bot as a whole/);
  });

  test('warns when no channel is on the list yet, but not once one is, nor at level off', async () => {
    expect((await invoke({ sub: 'level', options: { level: 'quiet' } }).run()).content).toMatch(/No channels are on the list/);
    store.addChannel(G, C1);
    expect((await invoke({ sub: 'level', options: { level: 'quiet' } }).run()).content).not.toMatch(/No channels are on the list/);
    store.removeChannel(G, C1);
    expect((await invoke({ sub: 'level', options: { level: 'off' } }).run()).content).not.toMatch(/No channels are on the list/);
  });

  test('is honest about behaviours that this version does not have yet', async () => {
    const text = (await invoke({ sub: 'level', options: { level: 'lively' } }).run()).content;
    const missing = ['react', 'chime', 'start'].filter((b) => !engagement.AVAILABLE[b]);
    if (missing.length) expect(text).toMatch(/Not available in this version yet/);
    else expect(text).not.toMatch(/Not available in this version yet/);
  });
});

describe('/engage channel', () => {
  test('add uses the channel the command was run in by default', async () => {
    const reply = await invoke({ group: 'channel', sub: 'add', channel: textChannel(C1) }).run();
    expect(store.getGuild(G).channels).toEqual([C1]);
    expect(reply.content).toContain(`<#${C1}>`);
    expect(reply.content).toMatch(/Added/);
  });

  test('add takes an explicit channel instead', async () => {
    await invoke({ group: 'channel', sub: 'add', options: { channel: textChannel(C2) }, channel: textChannel(C1) }).run();
    expect(store.getGuild(G).channels).toEqual([C2]);
  });

  test('run inside a thread, add means the thread\'s parent channel', async () => {
    await invoke({ group: 'channel', sub: 'add', channel: threadIn(textChannel(C2)) }).run();
    expect(store.getGuild(G).channels).toEqual([C2]);
  });

  test('adding twice says it was already there', async () => {
    await invoke({ group: 'channel', sub: 'add' }).run();
    const reply = await invoke({ group: 'channel', sub: 'add' }).run();
    expect(reply.content).toMatch(/Already on the list/);
    expect(store.getGuild(G).channels).toEqual([C1]);
  });

  test('an age-restricted channel is refused', async () => {
    const reply = await invoke({ group: 'channel', sub: 'add', channel: textChannel(C1, { nsfw: true }) }).run();
    expect(reply.content).toMatch(/age-restricted/);
    expect(store.getGuild(G).channels).toEqual([]);
  });

  test('a voice channel (or anything else that is not text) is refused', async () => {
    const reply = await invoke({ group: 'channel', sub: 'add', channel: textChannel(C1, { type: ChannelType.GuildVoice }) }).run();
    expect(reply.content).toMatch(/regular text channels/);
    expect(store.getGuild(G).channels).toEqual([]);
  });

  test('a full list says so', async () => {
    for (let i = 0; i < engagement.MAX_CHANNELS; i++) store.addChannel(G, String(1000000000000000 + i));
    const reply = await invoke({ group: 'channel', sub: 'add' }).run();
    expect(reply.content).toMatch(/list is full/);
  });

  test('remove takes a channel off, and says so when it was not there', async () => {
    store.addChannel(G, C1);
    expect((await invoke({ group: 'channel', sub: 'remove' }).run()).content).toMatch(/Removed/);
    expect(store.getGuild(G).channels).toEqual([]);
    expect((await invoke({ group: 'channel', sub: 'remove' }).run()).content).toMatch(/It was not on the list/);
  });

  test('a channel that has since become age-restricted can still be removed', async () => {
    store.addChannel(G, C1);
    await invoke({ group: 'channel', sub: 'remove', channel: textChannel(C1, { nsfw: true }) }).run();
    expect(store.getGuild(G).channels).toEqual([]);
  });
});

describe('/engage greet', () => {
  test('on, with a channel', async () => {
    const reply = await invoke({ sub: 'greet', options: { enabled: true, channel: textChannel(C2) } }).run();
    expect(store.getGuild(G).greet).toEqual({ on: true, channel: C2 });
    expect(reply.content).toContain(`<#${C2}>`);
  });

  test('on, without a channel, falls back to the one already chosen, then the system channel', async () => {
    const sys = textChannel(SYS);
    await invoke({ sub: 'greet', options: { enabled: true }, systemChannelId: SYS, channels: { [SYS]: sys } }).run();
    expect(store.getGuild(G).greet).toEqual({ on: true, channel: SYS });

    store.setGreet(G, { channel: C2 });
    const second = textChannel(C2);
    await invoke({ sub: 'greet', options: { enabled: true }, systemChannelId: SYS, channels: { [SYS]: sys, [C2]: second } }).run();
    expect(store.getGuild(G).greet.channel).toBe(C2);
  });

  test('on, with nowhere to greet, asks for a channel', async () => {
    const reply = await invoke({ sub: 'greet', options: { enabled: true } }).run();
    expect(reply.content).toMatch(/Pick a channel/);
    expect(store.getGuild(G).greet.on).toBe(false);
  });

  test('an age-restricted welcome channel is refused', async () => {
    const reply = await invoke({ sub: 'greet', options: { enabled: true, channel: textChannel(C2, { nsfw: true }) } }).run();
    expect(reply.content).toMatch(/age-restricted/);
    expect(store.getGuild(G).greet.on).toBe(false);
  });

  test('off', async () => {
    store.setGreet(G, { on: true, channel: C2 });
    const reply = await invoke({ sub: 'greet', options: { enabled: false } }).run();
    expect(store.getGuild(G).greet.on).toBe(false);
    expect(reply.content).toMatch(/will not greet/);
  });
});

describe('/engage hours', () => {
  test('with no options, shows the current quiet hours and changes nothing', async () => {
    const reply = await invoke({ sub: 'hours' }).run();
    expect(reply.content).toContain('22:00-08:00 UTC');
    expect(store.getGuild(G).hours).toEqual(engagement.DEFAULT_HOURS);
  });

  test('sets time zone and hours', async () => {
    const reply = await invoke({ sub: 'hours', options: { timezone: ' Europe/London ', start: 23, end: 7 } }).run();
    expect(store.getGuild(G).hours).toEqual({ tz: 'Europe/London', start: 23, end: 7 });
    expect(reply.content).toContain('23:00-07:00 Europe/London');
  });

  test('changes only what was given', async () => {
    await invoke({ sub: 'hours', options: { end: 6 } }).run();
    expect(store.getGuild(G).hours).toEqual({ tz: 'UTC', start: 22, end: 6 });
  });

  test('start equal to end switches quiet hours off, and says so', async () => {
    const reply = await invoke({ sub: 'hours', options: { start: 0, end: 0 } }).run();
    expect(reply.content).toMatch(/no quiet hours/);
  });

  test('a time zone that does not exist gets a helpful reply and changes nothing', async () => {
    const reply = await invoke({ sub: 'hours', options: { timezone: 'Mars/Olympus' } }).run();
    expect(reply.content).toMatch(/Unknown time zone "Mars\/Olympus"/);
    expect(store.getGuild(G).hours).toEqual(engagement.DEFAULT_HOURS);
  });
});

describe('/engage status', () => {
  test('shows a fresh server as off with nothing configured', async () => {
    const text = (await invoke({ sub: 'status' }).run()).content;
    expect(text).toContain('Level: **off**');
    expect(text).toContain('Channels: none');
    expect(text).toContain('Greetings: off');
    expect(text).toContain('Quiet hours: 22:00-08:00 UTC');
    expect(text).toContain('Last 24 hours: 0 reactions, 0 replies, 0 conversation-starters');
  });

  test('shows what is configured, with channel links', async () => {
    store.setLevel(G, 'lively');
    store.addChannel(G, C1);
    store.addChannel(G, C2);
    store.setGreet(G, { on: true, channel: C3 });
    const text = (await invoke({ sub: 'status' }).run()).content;
    expect(text).toContain('Level: **lively**');
    expect(text).toContain(`Channels: <#${C1}>, <#${C2}>`);
    expect(text).toContain(`Greetings: on, in <#${C3}>`);
  });

  test('says when it is quiet hours right now', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-20T23:30:00Z'));
    expect((await invoke({ sub: 'status' }).run()).content).toContain('(quiet right now)');
    jest.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    expect((await invoke({ sub: 'status' }).run()).content).not.toContain('(quiet right now)');
  });

  test('shows what he has done in the last 24 hours in this server only', async () => {
    const governor = policy.getGovernor();
    governor.record('react', { guildId: G, channelId: C1 });
    governor.record('react', { guildId: G, channelId: C1 });
    governor.record('chime', { guildId: G, channelId: C1 });
    governor.record('chime', { guildId: '888888888888888888', channelId: C1 });
    expect((await invoke({ sub: 'status' }).run()).content).toContain('2 reactions, 1 replies, 0 conversation-starters');
  });
});

describe('/engage: when things go wrong', () => {
  test('a save failure gives a plain message with no path or system detail, and is logged', async () => {
    store.setLevel = () => {
      const err = new Error('Could not save the engagement settings: EACCES: permission denied, open \'/srv/chester/engagement.json.tmp\'');
      err.code = 'ENGAGEMENT_SAVE';
      throw err;
    };
    const reply = await invoke({ sub: 'level', options: { level: 'quiet' } }).run();
    expect(reply.content).toMatch(/could not save that/);
    expect(reply.content).not.toMatch(/EACCES|\/srv/);
    expect(console.error).toHaveBeenCalledWith('[Engagement] /engage failed:', expect.stringContaining('EACCES'));
  });

  test('an unknown subcommand is answered, not ignored', async () => {
    const reply = await invoke({ sub: 'nonsense' }).run();
    expect(reply.content).toMatch(/do not know/);
  });
});

describe('/quiet', () => {
  const run = async () => {
    const replies = [];
    await quiet.execute({ user: { id: USER }, reply: jest.fn(async (r) => { replies.push(r); }) });
    return replies[0];
  };

  test('is a plain command anyone can use', () => {
    const json = quiet.data.toJSON();
    expect(json.name).toBe('quiet');
    expect(json.default_member_permissions ?? null).toBeNull();
  });

  test('opts the member out, privately, and says exactly what that means', async () => {
    const reply = await run();
    expect(store.isOptedOut(USER)).toBe(true);
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(reply.content).toMatch(/every server/);
    expect(reply.content).toMatch(/unless you mention him/);
    expect(reply.content).toMatch(/not be sent to an AI model/);
    expect(reply.content).toMatch(/\/quiet/);
  });

  test('running it again opts back in', async () => {
    await run();
    const reply = await run();
    expect(store.isOptedOut(USER)).toBe(false);
    expect(reply.content).toMatch(/Welcome back/);
  });

  test('if it cannot be saved, says so rather than claiming success', async () => {
    store.toggleOptOut = () => { throw new Error('disk full'); };
    const reply = await run();
    expect(reply.content).toMatch(/nothing was changed/);
    expect(reply.content).not.toMatch(/Understood/);
  });
});
