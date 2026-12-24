'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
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

const everyoneCanView = () => ({ has: () => true });
const textChannel = (id, over = {}) => ({
  id, type: ChannelType.GuildText, nsfw: false, isThread: () => false, permissionsFor: everyoneCanView, ...over,
});
const threadIn = (parent) => ({ id: T1, type: ChannelType.PublicThread, isThread: () => true, parent });

/** A fake /engage invocation. `options` are keyed by option name. */
function invoke({ sub, group = null, options = {}, perms = true, inGuild = true, channel = textChannel(C1), channels = {}, systemChannelId = null, replyFails = false } = {}) {
  const replies = [];
  const cache = new Map(Object.entries(channels));
  const interaction = {
    guildId: G,
    inCachedGuild: () => inGuild,
    member: { id: USER },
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
    reply: jest.fn(async (r) => { replies.push(r); if (replyFails) throw new Error('Unknown interaction'); }),
  };
  return {
    interaction, replies,
    run: async () => { await engage.execute(interaction); return replies[0]; },
  };
}

let store;

beforeEach(() => {
  process.env.ENGAGEMENT_FILE = 'off';
  delete process.env.ENGAGEMENT;
  engagement._resetShared();
  policy._resetGovernor();
  store = engagement.getStore();
  jest.spyOn(console, 'error').mockImplementation(() => { });
  jest.spyOn(console, 'warn').mockImplementation(() => { });   // /quiet run twice asks, with buttons, and these replies come back with no message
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

  test('the time zone option is length-limited, so nobody can send a book as a time zone', () => {
    const hours = json.options.find((o) => o.name === 'hours');
    const tz = hours.options.find((o) => o.name === 'timezone');
    expect(tz.max_length).toBe(64);
    // the longest real zone names are well inside the limit
    const longest = Math.max(...Intl.supportedValuesOf('timeZone').map((z) => z.length));
    expect(longest).toBeGreaterThan(10);
    expect(longest).toBeLessThanOrEqual(tz.max_length);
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

  test('switching the level to off does not warn that the level is off: the admin just said so', async () => {
    store.setLevel(G, 'quiet');
    store.addChannel(G, C1);
    const reply = await invoke({ sub: 'level', options: { level: 'off' } }).run();
    expect(reply.content).toMatch(/Level is now \*\*off\*\*/);
    expect(reply.content).not.toMatch(/level is off/);
    expect((await invoke({ sub: 'status' }).run()).content).toMatch(/level is off/);        // but status still says so
    expect((await invoke({ group: 'channel', sub: 'add', channel: textChannel(C2) }).run()).content).toMatch(/level is off/);
  });

  test('warns when no channel is on the list yet, but not once one is, nor at level off', async () => {
    expect((await invoke({ sub: 'level', options: { level: 'quiet' } }).run()).content).toMatch(/No channels are on the list/);
    store.addChannel(G, C1);
    expect((await invoke({ sub: 'level', options: { level: 'quiet' } }).run()).content).not.toMatch(/No channels are on the list/);
    store.removeChannel(G, C1);
    expect((await invoke({ sub: 'level', options: { level: 'off' } }).run()).content).not.toMatch(/No channels are on the list/);
  });

  test('tells the admin that members can opt out with /quiet, whenever something is switched on, and not when everything is off', async () => {
    const optOut = /Any member can opt out of all of this, in every server, with `\/quiet`/;
    expect((await invoke({ sub: 'status' }).run()).content).not.toMatch(optOut);              // nothing is on yet
    const on = await invoke({ sub: 'level', options: { level: 'quiet' } }).run();
    expect(on.content).toMatch(optOut);
    expect((await invoke({ sub: 'status' }).run()).content).toMatch(optOut);
    expect((await invoke({ group: 'channel', sub: 'add', channel: textChannel(C2) }).run()).content).toMatch(optOut);
    const off = await invoke({ sub: 'level', options: { level: 'off' } }).run();
    expect(off.content).not.toMatch(optOut);
    store.setGreet(G, { on: true, channel: C3 });                                              // greetings alone count
    expect((await invoke({ sub: 'status' }).run()).content).toMatch(optOut);
    expect(require('../commands/quiet').data.name).toBe('quiet');                              // and the command it names exists
  });

  test('says nothing about missing behaviours when this build has them all', async () => {
    expect(Object.values(engagement.AVAILABLE).every(Boolean)).toBe(true);
    const text = (await invoke({ sub: 'level', options: { level: 'lively' } }).run()).content;
    expect(text).not.toMatch(/Not available in this version yet/);
  });

  test('is honest about behaviours that this build does not have (a behaviour switched off in the build table)', async () => {
    jest.replaceProperty(engagement, 'AVAILABLE', { react: true, chime: true, start: false, greet: false });
    const text = (await invoke({ sub: 'level', options: { level: 'lively' } }).run()).content;
    expect(text).toMatch(/Not available in this version yet: conversation-starters\./);
    store.setGreet(G, { on: true, channel: C3 });
    expect((await invoke({ sub: 'status' }).run()).content).toMatch(/Not available in this version yet: conversation-starters, greetings\./);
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

  test('a channel the admin cannot see themselves is refused', async () => {
    const hidden = textChannel(C1, { permissionsFor: () => ({ has: (flag) => flag !== PermissionFlagsBits.ViewChannel }) });
    const reply = await invoke({ group: 'channel', sub: 'add', channel: hidden }).run();
    expect(reply.content).toMatch(/cannot see that channel/);
    expect(store.getGuild(G).channels).toEqual([]);
    const visible = textChannel(C1, { permissionsFor: () => ({ has: () => true }) });
    await invoke({ group: 'channel', sub: 'add', channel: visible }).run();
    expect(store.getGuild(G).channels).toEqual([C1]);
  });

  test.each([
    ['has no way to tell what the admin may see', { permissionsFor: undefined }],
    ['cannot say what the admin may see', { permissionsFor: () => null }],
    ['says nothing definite about viewing', { permissionsFor: () => ({ has: () => undefined }) }],
  ])('a channel that %s is refused, not assumed visible', async (_what, over) => {
    const reply = await invoke({ group: 'channel', sub: 'add', channel: textChannel(C1, over) }).run();
    expect(reply.content).toMatch(/cannot see that channel/);
    expect(store.getGuild(G).channels).toEqual([]);
  });

  test('a channel that does not say whether it is age-restricted is refused as age-restricted', async () => {
    const reply = await invoke({ group: 'channel', sub: 'add', channel: textChannel(C1, { nsfw: undefined }) }).run();
    expect(reply.content).toMatch(/age-restricted/);
    expect(store.getGuild(G).channels).toEqual([]);
  });

  test('adding a channel while the level is off reminds the admin that he stays silent', async () => {
    const reply = await invoke({ group: 'channel', sub: 'add' }).run();
    expect(reply.content).toMatch(/level is off/);
    store.setLevel(G, 'quiet');
    expect((await invoke({ group: 'channel', sub: 'add' }).run()).content).not.toMatch(/level is off/);
  });

  test('removing the last channel while the level is on warns that nothing is listed', async () => {
    store.setLevel(G, 'quiet');
    store.addChannel(G, C1);
    const reply = await invoke({ group: 'channel', sub: 'remove' }).run();
    expect(reply.content).toMatch(/Removed/);
    expect(reply.content).toMatch(/No channels are on the list/);
  });

  test('an unknown channel subcommand is not taken for "remove"', async () => {
    store.addChannel(G, C1);
    const reply = await invoke({ group: 'channel', sub: 'purge' }).run();
    expect(reply.content).toMatch(/do not know/);
    expect(store.getGuild(G).channels).toEqual([C1]);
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

  test('a stored welcome channel that has been deleted is skipped, not trusted', async () => {
    const sys = textChannel(SYS);
    store.setGreet(G, { channel: C2 });                         // C2 is no longer in the server's channel cache
    await invoke({ sub: 'greet', options: { enabled: true }, systemChannelId: SYS, channels: { [SYS]: sys } }).run();
    expect(store.getGuild(G).greet).toEqual({ on: true, channel: SYS });
  });

  test('a stored channel that has been deleted, and no system channel, asks for one', async () => {
    store.setGreet(G, { channel: C2 });
    const reply = await invoke({ sub: 'greet', options: { enabled: true } }).run();
    expect(reply.content).toMatch(/Pick a channel/);
    expect(store.getGuild(G).greet.on).toBe(false);
  });

  test('on, with nowhere to greet, asks for a channel', async () => {
    const reply = await invoke({ sub: 'greet', options: { enabled: true } }).run();
    expect(reply.content).toMatch(/Pick a channel/);
    expect(store.getGuild(G).greet.on).toBe(false);
  });

  test('when the channel was not named, the refusal says which one was tried', async () => {
    store.setGreet(G, { channel: C2 });
    const reply = await invoke({ sub: 'greet', options: { enabled: true }, channels: { [C2]: textChannel(C2, { nsfw: true }) } }).run();
    expect(reply.content).toContain(`<#${C2}>`);
    expect(reply.content).toMatch(/age-restricted/);
    expect(reply.content).toMatch(/Pick another/);
    expect(store.getGuild(G).greet.on).toBe(false);
  });

  test('when the channel was named, the refusal is just the reason', async () => {
    const reply = await invoke({ sub: 'greet', options: { enabled: true, channel: textChannel(C2, { nsfw: true }) } }).run();
    expect(reply.content).not.toMatch(/Pick another/);
  });

  describe('a welcome channel where he himself could not post', () => {
    const everyoneButHim = (allowed) => (who) => ({ has: () => who?.id === 'bot' ? allowed : true });
    const botIn = (channel, me = { id: 'bot' }) => {
      const run = invoke({ sub: 'greet', options: { enabled: true, channel } });
      run.interaction.guild.members = { me };
      return run;
    };

    test('is refused, naming what he needs, and nothing is saved', async () => {
      const reply = await botIn(textChannel(C2, { permissionsFor: everyoneButHim(false) })).run();
      expect(reply.content).toMatch(/I need View Channel and Send Messages/);
      expect(store.getGuild(G).greet.on).toBe(false);
    });

    test('is accepted when he can', async () => {
      await botIn(textChannel(C2, { permissionsFor: everyoneButHim(true) })).run();
      expect(store.getGuild(G).greet).toEqual({ on: true, channel: C2 });
    });

    test('asks about both permissions, for himself', async () => {
      const asked = [];
      const channel = textChannel(C2, { permissionsFor: (who) => ({ has: (flags) => { asked.push([who?.id, flags]); return true; } }) });
      await botIn(channel).run();
      const forHim = asked.filter(([who]) => who === 'bot').map(([, flags]) => flags.map(String).sort());
      expect(forHim).toEqual([[PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages].map(String).sort()]);
    });

    test('is judged by the bot user when the server has not got him as a member yet', async () => {
      const run = botIn(textChannel(C2, { permissionsFor: (who) => ({ has: () => [USER, 'bot-user'].includes(who?.id) }) }), null);
      run.interaction.client = { user: { id: 'bot-user' } };
      const reply = await run.run();
      expect(reply.content).toMatch(/Done\./);
    });

    test.each([
      ['has no way to tell', { permissionsFor: undefined }],
      ['cannot say', { permissionsFor: () => null }],
      ['says nothing definite', { permissionsFor: () => ({ has: () => undefined }) }],
    ])('a channel that %s is refused, not assumed fine', async (_what, over) => {
      const reply = await invoke({ sub: 'greet', options: { enabled: true, channel: textChannel(C2, { permissionsFor: undefined, ...over }) } }).run();
      expect(reply.content).toMatch(/cannot see that channel|I need View Channel and Send Messages/);
      expect(store.getGuild(G).greet.on).toBe(false);
    });

    test.each([
      ['has no way to tell what he may do', { permissionsFor: (who) => (who?.id === USER ? { has: () => true } : undefined) }],
      ['cannot say what he may do', { permissionsFor: (who) => (who?.id === USER ? { has: () => true } : null) }],
      ['says nothing definite about what he may do', { permissionsFor: (who) => ({ has: () => (who?.id === USER ? true : undefined) }) }],
    ])('a channel that %s is refused, not assumed fine', async (_what, over) => {
      const reply = await botIn(textChannel(C2, over)).run();
      expect(reply.content).toMatch(/I need View Channel and Send Messages/);
      expect(store.getGuild(G).greet.on).toBe(false);
    });

    test('is refused while a moderator has him timed out, though the channel\'s permissions say he can, and says why', async () => {
      const reply = await botIn(textChannel(C2), { id: 'bot', isCommunicationDisabled: () => true }).run();
      expect(reply.content).toMatch(/timed me out/);
      expect(reply.content).not.toMatch(/Done\./);
      expect(store.getGuild(G).greet.on).toBe(false);
    });

    test('with no channel named, the one tried is named in the refusal', async () => {
      store.setGreet(G, { channel: C2 });
      const run = invoke({ sub: 'greet', options: { enabled: true }, channels: { [C2]: textChannel(C2, { permissionsFor: everyoneButHim(false) }) } });
      run.interaction.guild.members = { me: { id: 'bot' } };
      const reply = await run.run();
      expect(reply.content).toContain(`<#${C2}>`);
      expect(reply.content).toMatch(/I need View Channel and Send Messages/);
      expect(reply.content).toMatch(/Pick another/);
    });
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

  test.each([
    ['europe/london', 'Europe/London'],
    ['  AMERICA/new_york ', 'America/New_York'],
    ['utc', 'UTC'],
    ['Asia/Kolkata', 'Asia/Kolkata'],
  ])('a time zone typed as %p is stored as it is spelt in the list, %p (as /daily stores it)', async (typed, stored) => {
    const reply = await invoke({ sub: 'hours', options: { timezone: typed, start: 23, end: 7 } }).run();
    expect(store.getGuild(G).hours.tz).toBe(stored);
    expect(reply.content).toContain(`23:00-07:00 ${stored}`);
    expect(require('../timeZones').canonicalZone(typed)).toBe(stored);        // the one the other command uses
  });

  test('a name that is not a zone is handed to the store as it was typed (trimmed), which refuses it in its own words', async () => {
    const setHours = jest.spyOn(store, 'setHours');
    const reply = await invoke({ sub: 'hours', options: { timezone: '  Mars/Olympus ' } }).run();
    expect(setHours).toHaveBeenCalledWith(G, { tz: 'Mars/Olympus', start: undefined, end: undefined });
    expect(reply.content).toMatch(/Unknown time zone "Mars\/Olympus"/);
    expect(store.getGuild(G).hours).toEqual(engagement.DEFAULT_HOURS);
  });

  test('with no time zone given, the store is told to leave it', async () => {
    const setHours = jest.spyOn(store, 'setHours');
    await invoke({ sub: 'hours', options: { start: 1 } }).run();
    expect(setHours).toHaveBeenCalledWith(G, { tz: undefined, start: 1, end: undefined });
  });

  test('every answer carries the same heads-ups as the other subcommands', async () => {
    expect((await invoke({ sub: 'hours' }).run()).content).toMatch(/switched off for this bot as a whole/);
    expect((await invoke({ sub: 'hours', options: { end: 6 } }).run()).content).toMatch(/switched off for this bot as a whole/);
    jest.spyOn(store, 'health').mockReturnValue({ problem: 'could not read the file', recoveredFrom: null, persistent: true });
    process.env.ENGAGEMENT = 'on';
    expect((await invoke({ sub: 'hours' }).run()).content).toMatch(/trouble with my saved settings/);
    expect((await invoke({ sub: 'hours' }).run()).content).not.toMatch(/as a whole/);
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
    expect(text).toContain('Last 24 hours: 0 reactions, 0 replies, 0 conversation-starters (counted since he last started up)');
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
    expect((await invoke({ sub: 'status' }).run()).content).toContain('2 reactions, 1 reply, 0 conversation-starters');
  });
});

describe('/engage: replies always fit in a Discord message', () => {
  const longInputError = (message) => Object.assign(new Error(message), { code: engagement.ERROR_CODES.INPUT });

  test('a full channel list plus every heads-up still fits, and the list says how many it left out', async () => {
    const ids = Array.from({ length: engagement.MAX_CHANNELS }, (_, i) => String(10 ** 15 + i));   // (a bigger number would lose digits)
    for (const id of ids) store.addChannel(G, id);
    expect(new Set(store.getGuild(G).channels).size).toBe(engagement.MAX_CHANNELS);   // the list really is full
    store.setLevel(G, 'lively');
    store.setGreet(G, { on: true, channel: C3 });
    jest.replaceProperty(engagement, 'AVAILABLE', { react: true, chime: true, start: false, greet: false });   // so that this heads-up is there too
    jest.spyOn(store, 'health').mockReturnValue({ problem: 'could not read the file', recoveredFrom: '/x/engagement.json.corrupt-1', persistent: true });
    const text = (await invoke({ sub: 'status' }).run()).content;
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toContain(`<#${ids[0]}>`);
    expect(text).not.toContain(`<#${ids[engagement.MAX_CHANNELS - 1]}>`);
    expect(text).toContain(`and ${engagement.MAX_CHANNELS - 25} more`);
    for (const note of [/as a whole/, /trouble with my saved settings/, /had to be reset/, /Not available/]) expect(text).toMatch(note);   // none dropped
  });

  test('a list within the limit is shown in full, with no "more"', async () => {
    store.addChannel(G, C1);
    store.addChannel(G, C2);
    const text = (await invoke({ sub: 'status' }).run()).content;
    expect(text).toContain(`Channels: <#${C1}>, <#${C2}>\n`);
    expect(text).not.toMatch(/ more/);
  });

  test('anything longer is cut at a line break, never mid-line', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(90)}`);
    store.setLevel = () => { throw longInputError(lines.join('\n')); };
    const text = (await invoke({ sub: 'level', options: { level: 'quiet' } }).run()).content;
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text.endsWith('\n…')).toBe(true);
    const kept = text.slice(0, -2).split('\n');
    expect(kept.every((line, i) => line === lines[i])).toBe(true);        // whole lines only, in order
  });

  test('a single enormous line is cut hard rather than dropped', async () => {
    store.setLevel = () => { throw longInputError('y'.repeat(5000)); };
    const text = (await invoke({ sub: 'level', options: { level: 'quiet' } }).run()).content;
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text.startsWith('yyyy')).toBe(true);
    expect(text.endsWith('\n…')).toBe(true);
  });

  test('a reply that fits is sent as it is', async () => {
    store.setLevel = () => { throw longInputError('short and sweet'); };
    expect((await invoke({ sub: 'level', options: { level: 'quiet' } }).run()).content).toBe('short and sweet');
  });
});

describe('/engage status: trouble with the saved settings', () => {
  test('a healthy store adds no warning', async () => {
    const text = (await invoke({ sub: 'status' }).run()).content;
    expect(text).not.toMatch(/trouble with my saved settings|had to be reset/);
  });

  test('a store that keeps nothing on disk says so, because every setting and opt-out is lost on restart', async () => {
    // the test setup runs with ENGAGEMENT_FILE=off
    const text = (await invoke({ sub: 'status' }).run()).content;
    expect(text).toMatch(/switched off saving to disk/);
    expect(text).toMatch(/forgotten whenever I restart/);
  });

  test('a store that saves to disk does not', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-engage-cmd-'));
    try {
      process.env.ENGAGEMENT_FILE = path.join(dir, 'engagement.json');
      engagement._resetShared();
      store = engagement.getStore();
      expect((await invoke({ sub: 'status' }).run()).content).not.toMatch(/saving to disk/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('trouble reading the settings is mentioned, without a path or system detail', async () => {
    jest.spyOn(store, 'health').mockReturnValue({ problem: 'could not read /srv/chester/engagement.json: EACCES', recoveredFrom: null, persistent: true });
    const text = (await invoke({ sub: 'status' }).run()).content;
    expect(text).toMatch(/trouble with my saved settings/);
    expect(text).not.toMatch(/srv|EACCES/);
  });

  test('settings that were damaged and reset are mentioned too, without the file name', async () => {
    jest.spyOn(store, 'health').mockReturnValue({ problem: null, recoveredFrom: '/srv/chester/engagement.json.corrupt-123', persistent: true });
    const text = (await invoke({ sub: 'status' }).run()).content;
    expect(text).toMatch(/had to be reset/);
    expect(text).toMatch(/\/quiet/);
    expect(text).not.toMatch(/srv|corrupt-123/);
  });
});

describe('/engage: when things go wrong', () => {
  const saveError = () => Object.assign(new Error('Could not save the engagement settings.'), {
    code: engagement.ERROR_CODES.SAVE,
    cause: new Error("EACCES: permission denied, open '/srv/chester/engagement.json.tmp'"),
  });

  test('a save failure gives a plain message with no path or system detail, and is logged in full', async () => {
    const err = saveError();
    store.setLevel = () => { throw err; };
    const reply = await invoke({ sub: 'level', options: { level: 'quiet' } }).run();
    expect(reply.content).toMatch(/could not save that/);
    expect(reply.content).toMatch(/nothing was changed/);
    expect(reply.content).not.toMatch(/EACCES|\/srv/);
    expect(console.error).toHaveBeenCalledWith('[Engagement] /engage failed:', err);   // the full error, with its cause
  });

  test('a mistake in the input is explained to the admin and is not logged as a failure', async () => {
    const reply = await invoke({ sub: 'hours', options: { timezone: 'Mars/Olympus' } }).run();
    expect(reply.content).toMatch(/Unknown time zone "Mars\/Olympus"/);
    expect(console.error).not.toHaveBeenCalled();
  });

  test('a bug is never shown to the admin: they get a generic message, which does not claim that nothing changed', async () => {
    store.setLevel = () => { throw new TypeError("Cannot read properties of undefined (reading 'channels')"); };
    const reply = await invoke({ sub: 'level', options: { level: 'quiet' } }).run();
    expect(reply.content).toMatch(/something went wrong/);
    expect(reply.content).not.toMatch(/channels|undefined|Cannot read/);
    expect(reply.content).not.toMatch(/nothing was changed/);
    expect(console.error).toHaveBeenCalledWith('[Engagement] /engage failed:', expect.any(TypeError));
  });

  test('a plain TypeError or RangeError that is not marked as input is a bug too', async () => {
    store.setLevel = () => { throw new RangeError('Maximum call stack size exceeded'); };
    const reply = await invoke({ sub: 'level', options: { level: 'quiet' } }).run();
    expect(reply.content).not.toMatch(/call stack/);
    expect(console.error).toHaveBeenCalled();
  });

  test('if the reply itself cannot be sent, that is not reported as a save failure', async () => {
    const call = invoke({ sub: 'level', options: { level: 'quiet' }, replyFails: true });
    await expect(engage.execute(call.interaction)).rejects.toThrow('Unknown interaction');
    expect(call.interaction.reply).toHaveBeenCalledTimes(1);        // not a second, wrong "could not save" reply
    expect(store.getGuild(G).level).toBe('quiet');                  // and the change did happen
    expect(console.error).not.toHaveBeenCalled();
  });

  test('an unknown subcommand is answered, not ignored', async () => {
    const reply = await invoke({ sub: 'nonsense' }).run();
    expect(reply.content).toMatch(/do not know/);
  });

  test('every subcommand the command defines has a handler, so none is answered as unknown', async () => {
    const defined = [];
    for (const option of engage.data.toJSON().options) {
      if (option.type === 2) for (const inner of option.options) defined.push({ group: option.name, sub: inner.name });
      else defined.push({ group: null, sub: option.name });
    }
    expect(defined.length).toBeGreaterThan(0);
    for (const { group, sub } of defined) {
      const options = { level: 'quiet', enabled: false };
      const reply = await invoke({ group, sub, options }).run();
      expect(reply.content).not.toMatch(/do not know that subcommand/);
    }
  });

  test('a channel command in a DM-like context (no channel at all) asks for a channel', async () => {
    const reply = await invoke({ group: 'channel', sub: 'add', channel: null }).run();
    expect(reply.content).toMatch(/could not tell which channel/);
    const removal = await invoke({ group: 'channel', sub: 'remove', channel: null }).run();
    expect(removal.content).toMatch(/could not tell which channel/);
  });
});

describe('/quiet', () => {
  const run = async ({ replyFails = false } = {}) => {
    const replies = [];
    const interaction = {
      user: { id: USER },
      reply: jest.fn(async (r) => { replies.push(r); if (replyFails) throw new Error('Unknown interaction'); }),
    };
    await quiet.execute(interaction);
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
    expect(reply.content).toMatch(/If you mention him he will still answer/);
    expect(reply.content).toMatch(/not be sent to an AI model/);
    expect(reply.content).toMatch(/\/quiet/);
  });

  test('the reply cannot ping anyone', async () => {
    expect((await run()).allowedMentions).toEqual({ parse: [] });
  });

  test('says so when the opt-out will not outlast a restart (settings kept in memory only)', async () => {
    const reply = await run();                                       // the test setup runs with ENGAGEMENT_FILE=off
    expect(reply.content).toMatch(/forgotten when it restarts/);
    expect(reply.content).toMatch(/run `\/quiet` again/);
  });

  test('says nothing of the kind when it is saved, nor when opting back in', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-quiet-'));
    try {
      process.env.ENGAGEMENT_FILE = path.join(dir, 'engagement.json');
      engagement._resetShared();
      store = engagement.getStore();
      expect((await run()).content).not.toMatch(/forgotten when it restarts/);
      expect(engagement.getStore().isOptedOut(USER)).toBe(true);
      expect(fs.existsSync(path.join(dir, 'engagement.json'))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    engagement._resetShared();
    process.env.ENGAGEMENT_FILE = 'off';
    store = engagement.getStore();
    await run();
    expect((await run()).content).not.toMatch(/forgotten when it restarts/);   // opting back in needs no such warning
  });

  test('does not promise more than it does: a mention still makes him read the channel', async () => {
    const reply = await run();
    expect(reply.content).toMatch(/reads the recent messages in that channel/);
    expect(reply.content).toMatch(/does not hide your messages/);
  });

  test('running it again asks before opting back in, and changes nothing until it is answered', async () => {
    await run();
    const reply = await run();
    expect(store.isOptedOut(USER)).toBe(true);
    expect(reply.content).toMatch(/Undo that\?/);
    expect(reply.content).not.toMatch(/Welcome back/);
    const ids = reply.components.flatMap((row) => row.toJSON().components).map((c) => c.custom_id);
    expect(ids).toEqual([`quiet:v1:undo:${USER}`, `quiet:v1:stay:${USER}`]);
  });

  test('if it cannot be saved, says so rather than claiming success, and logs the cause', async () => {
    const err = new Error('disk full');
    store.setOptOut = () => { throw err; };
    const reply = await run();
    expect(reply.content).toMatch(/nothing was changed/);
    expect(reply.content).not.toMatch(/Understood/);
    expect(console.error).toHaveBeenCalledWith('[Engagement] /quiet failed:', err);
  });

  test('if the reply cannot be sent, that is not reported as a save failure', async () => {
    const replies = [];
    const interaction = { user: { id: USER }, reply: jest.fn(async (r) => { replies.push(r); throw new Error('Unknown interaction'); }) };
    await expect(quiet.execute(interaction)).rejects.toThrow('Unknown interaction');
    expect(replies).toHaveLength(1);
    expect(replies[0].content).toMatch(/Understood/);               // the toggle did happen, and the one reply said so
    expect(store.isOptedOut(USER)).toBe(true);
  });
});

describe('/engage channel add: what he is not allowed to do in the channel', () => {
  const botMayOnly = (...granted) => textChannel(C2, {
    permissionsFor: (who) => ({ has: (flag) => who?.id !== 'bot' || granted.includes(flag) }),
  });
  const add = (channel) => {
    const call = invoke({ group: 'channel', sub: 'add', options: { channel } });
    call.interaction.guild.members = { me: { id: 'bot' } };
    return call.run();
  };

  test('is said, naming each permission that is missing, and the channel is listed all the same', async () => {
    const reply = await add(botMayOnly(PermissionFlagsBits.ViewChannel));
    expect(reply.content).toContain('I am missing Read Message History, Send Messages, Add Reactions there');
    expect(store.getGuild(G).channels).toEqual([C2]);
  });

  test('is not said when he has all of it', async () => {
    const reply = await add(botMayOnly(
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AddReactions,
    ));
    expect(reply.content).toContain('Added');
    expect(reply.content).not.toMatch(/I am missing/);
  });
});

describe('/engage: a listed channel that was deleted while he was away', () => {
  const GONE = '222222222222222222';
  const there = { [C1]: textChannel(C1) };

  test.each([
    ['status', { sub: 'status' }],
    ['channel add', { group: 'channel', sub: 'add' }],
    ['channel remove', { group: 'channel', sub: 'remove', channel: textChannel(C2) }],
  ])('is taken off the list by %s', async (_, call) => {
    store.addChannel(G, GONE);
    store.addChannel(G, C1);
    const reply = await invoke({ ...call, channels: there }).run();
    expect(store.getGuild(G).channels).toEqual([C1]);
    expect(reply.content).not.toContain(GONE);
  });

  test('does not count toward the limit', async () => {
    for (let i = 0; i < engagement.MAX_CHANNELS; i++) store.addChannel(G, String(10 ** 15 + i));
    const reply = await invoke({ group: 'channel', sub: 'add', channels: there }).run();
    expect(reply.content).toContain('Added');
    expect(store.getGuild(G).channels).toEqual([C1]);
  });

  test('is left alone when the channel cache is empty, which says nothing about what exists', async () => {
    store.addChannel(G, GONE);
    await invoke({ sub: 'status' }).run();
    expect(store.getGuild(G).channels).toEqual([GONE]);
  });

  test('that cannot be taken off (the save fails) does not stop status being shown', async () => {
    store.addChannel(G, GONE);
    jest.spyOn(store, 'removeChannel').mockImplementation(() => { throw new Error('disk full'); });
    const reply = await invoke({ sub: 'status', channels: there }).run();
    expect(reply.content).toContain(`Channels: <#${GONE}>`);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/deleted channel/), 'disk full');
  });
});

describe('/engage: "he stays silent" does not cover greetings', () => {
  test.each([
    ['no channel is listed yet', () => store.setLevel(G, 'quiet'), /No channels are on the list/],
    ['the level is off', () => store.addChannel(G, C1), /The level is off/],
  ])('when %s, the note says greetings still happen, if they are on', async (_, arrange, note) => {
    arrange();
    const without = (await invoke({ sub: 'status' }).run()).content;
    expect(without).toMatch(note);
    expect(without).not.toMatch(/Greetings are separate/);
    store.setGreet(G, { on: true, channel: C3 });
    const withGreetings = (await invoke({ sub: 'status' }).run()).content;
    expect(withGreetings).toMatch(note);
    expect(withGreetings).toMatch(/Greetings are separate, and still happen\./);
  });
});
