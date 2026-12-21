'use strict';

/**
 * chester.js is the entry point: it builds the client, takes in every interaction, and attaches the
 * listeners. These tests load the real file with a fake Discord client (no network, no login) and
 * check what an interaction does when Discord itself refuses a reply, and what the log says.
 *
 * It runs from a scratch folder, so the files chester.js writes at start-up (daily_list.json) and the
 * .env it looks for are not the project's own.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const TOKEN = 'SECRET-INTERACTION-TOKEN';
const STOP_ID = 'memory-notice:stop';

/** What discord.js throws when Discord refuses a reply: the url holds the interaction's token. */
const refused = () => Object.assign(new Error('Unknown interaction'), {
  code: 10062,
  url: `https://discord.com/api/v10/interactions/123/${TOKEN}/callback`,
  requestBody: { json: { content: 'whatever was being sent' } },
});

let scratch;
let originalCwd;
let client;
let handler;
let out;       // everything written to the log, one string per call, objects included as they were given

const asked = [];   // the intents the fake client was built with
let withMemory = false;   // whether the bot is started with MEMORY=on (the tests of the privacy notice's listeners say so)

function load() {
  jest.resetModules();
  class FakeClient extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.user = { tag: 'Chester#0000' };
      client = this;
    }

    login() { return new Promise(() => {}); }
  }
  jest.doMock('discord.js', () => ({ ...jest.requireActual('discord.js'), Client: FakeClient }));
  jest.doMock('node-cron', () => ({ schedule: () => ({ stop() {} }) }));
  jest.doMock('../llm', () => ({ chat: jest.fn(), isAvailable: () => true, LLM_ERROR_CODES: {} }));
  // the statistics are written to a file a few seconds after a command is counted: not what is being tested
  jest.doMock('../analytics', () => new Proxy({}, { get: () => () => Promise.resolve() }));
  // loading /quote starts a web scrape: that command is replaced by one that does nothing
  jest.doMock('../commands/quote', () => ({ data: { name: 'quote' }, execute: jest.fn() }));
  require('../chester');
  handler = client.listeners('interactionCreate')[0];
}

let counter = 0;
/** A slash command interaction whose command does `execute`, in a channel called general. */
function commandInteraction(name, execute, extra = {}) {
  counter += 1;
  return {
    user: { tag: `person${counter}#0001`, id: `9000000000000000${counter}` },
    channel: { name: 'general' },
    isChatInputCommand: () => true,
    isButton: () => false,
    commandName: name,
    client: { commands: new Map([[name, { execute }]]) },
    replied: false,
    deferred: false,
    reply: jest.fn().mockResolvedValue(undefined),
    followUp: jest.fn().mockResolvedValue(undefined),
    ...extra,
  };
}

const everythingLogged = () => out.map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry))).join('\n');

beforeEach(() => {
  originalCwd = process.cwd();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-wiring-'));
  process.chdir(scratch);
  process.env.MEMORY_DIR = path.join(scratch, 'memory');
  process.env.ENGAGEMENT_FILE = 'off';
  delete process.env.ENGAGEMENT;
  delete process.env.MEMORY;
  if (withMemory) process.env.MEMORY = 'on';
  out = [];
  const keep = (...args) => { out.push(...args); };
  jest.spyOn(console, 'log').mockImplementation(keep);
  jest.spyOn(console, 'error').mockImplementation(keep);
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(process, 'exit').mockImplementation(() => {});
  load();
});

afterEach(async () => {
  jest.restoreAllMocks();
  jest.dontMock('discord.js');
  jest.dontMock('node-cron');
  jest.dontMock('../llm');
  jest.dontMock('../commands/quote');
  jest.dontMock('../analytics');
  await new Promise((resolve) => setTimeout(resolve, 20));   // let the start-up file check finish before its folder goes
  process.chdir(originalCwd);
  fs.rmSync(scratch, { recursive: true, force: true });
  delete process.env.MEMORY_DIR;
  delete process.env.ENGAGEMENT_FILE;
});

describe('chester.js: a refusal from Discord does not end the process', () => {
  test('the client has an error listener, so an error it reports is logged, not thrown', () => {
    expect(client.listenerCount('error')).toBeGreaterThan(0);
    expect(() => client.emit('error', refused())).not.toThrow();
    expect(out.some((line) => /Unknown interaction/.test(String(line)))).toBe(true);
  });

  test('a command that fails, and a reply to say so that Discord refuses as well, ends quietly', async () => {
    const interaction = commandInteraction('ping', async () => { throw new Error('the command broke'); }, {
      reply: jest.fn().mockRejectedValue(refused()),
    });
    await expect(handler(interaction)).resolves.toBeUndefined();
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    expect(everythingLogged()).toMatch(/the command broke/);
  });

  test('the same when the command had already answered, and the follow-up is what Discord refuses', async () => {
    const interaction = commandInteraction('ping', async () => { throw new Error('the command broke'); }, {
      deferred: true,
      followUp: jest.fn().mockRejectedValue(refused()),
    });
    await expect(handler(interaction)).resolves.toBeUndefined();
    expect(interaction.followUp).toHaveBeenCalledTimes(1);
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  test('and when the person is told to wait a few seconds and Discord refuses that reply', async () => {
    const execute = jest.fn().mockResolvedValue(undefined);
    const first = commandInteraction('quiet', execute);
    await handler(first);
    const second = commandInteraction('quiet', execute, {
      user: first.user,
      reply: jest.fn().mockRejectedValue(refused()),
    });
    await expect(handler(second)).resolves.toBeUndefined();
    expect(second.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringMatching(/wait a few seconds/) }));
    expect(execute).toHaveBeenCalledTimes(1);
  });

  test('a person whose command fails is told so, once, as before', async () => {
    const interaction = commandInteraction('ping', async () => { throw new Error('the command broke'); });
    await handler(interaction);
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ ephemeral: true, content: expect.stringMatching(/error while executing/) }));
  });
});

describe('chester.js: what is logged', () => {
  test('nothing from Discord that carries the interaction token reaches the log, from any of the places it could', async () => {
    // a command that fails with the refusal itself, a follow-up that is refused, a button that fails, the client's own error event
    await handler(commandInteraction('ping', async () => { throw refused(); }, { reply: jest.fn().mockRejectedValue(refused()) }));
    await handler(commandInteraction('ping', async () => { throw refused(); }, { deferred: true, followUp: jest.fn().mockRejectedValue(refused()) }));
    const second = commandInteraction('library', async () => {});
    await handler(second);
    await handler({ ...second, reply: jest.fn().mockRejectedValue(refused()) });
    await handler({
      user: { tag: 'someone#0001', id: '9000000000000000001' }, channel: null,
      isChatInputCommand: () => false, isButton: () => true, customId: STOP_ID,
      update: jest.fn().mockRejectedValue(refused()), reply: jest.fn().mockRejectedValue(refused()),
    });
    client.emit('error', refused());
    expect(out.length).toBeGreaterThan(4);                        // it did log: the check below is not looking at nothing
    expect(everythingLogged()).not.toContain(TOKEN);
    expect(everythingLogged()).not.toContain('requestBody');
  });

  test('an interaction that is not a command is logged by its type, not dumped whole', async () => {
    const user = { tag: 'someone#0001', id: '9000000000000000001', username: 'someone' };
    await handler({
      user, member: { displayName: 'Someone' }, guild: { name: 'A Server' }, channel: { name: 'general' },
      isChatInputCommand: () => false, isButton: () => false, type: 5, token: TOKEN,
    });
    expect(out.every((line) => typeof line === 'string')).toBe(true);
    expect(everythingLogged()).toMatch(/type 5/);
    expect(everythingLogged()).not.toContain(TOKEN);
    expect(everythingLogged()).not.toContain('A Server');
  });

  test.each(['quiet', 'forgetme', 'mymemory'])('/%s is run without the person being named in the log', async (name) => {
    const interaction = commandInteraction(name, async () => {});
    await handler(interaction);
    expect(everythingLogged()).toMatch(/in #general triggered an interaction/);
    expect(everythingLogged()).not.toContain(interaction.user.tag);
  });

  test('other commands are logged with the name, as they always were', async () => {
    const interaction = commandInteraction('ping', async () => {});
    await handler(interaction);
    expect(everythingLogged()).toContain(`${interaction.user.tag} in #general triggered an interaction`);
  });
});

const MEMBER_EVENTS = ['guildMemberAdd', 'guildMemberUpdate', 'guildMemberAvailable'];

describe('chester.js: without MEMORY=on nothing listens for members', () => {
  test.each(MEMBER_EVENTS)('%s', (event) => {
    expect(client.listenerCount(event)).toBe(0);
  });
});

describe('chester.js: the privacy notice for new members (MEMORY=on)', () => {
  const GUILD = '300000000000000001';
  const ALEX = '200000000000000001';
  const BO = '200000000000000002';
  const SEND_GAP = 5_000;
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;
  let guild;

  beforeAll(() => { withMemory = true; });
  afterAll(() => { withMemory = false; });

  /** The bot, started with MEMORY=on, is in a server (The Mill) where an admin has turned memory on, and logs in, so the notices go out. */
  function startWithMemory() {
    guild = { id: GUILD, name: 'The Mill', members: { cache: new Map(), fetch: jest.fn() } };
    client.guilds = { cache: new Map([[GUILD, guild]]) };
    require('../memoryStore').getMemory().setOn(GUILD, true);
    jest.useFakeTimers();
    client.emit('clientReady');
  }

  const member = (id, over = {}) => {
    const m = { id, user: { bot: false }, pending: false, guild, joinedTimestamp: Date.now() - HOUR, send: jest.fn(async () => ({})), ...over };
    guild.members.cache.set(id, m);
    return m;
  };
  /** Lets the sender run for as many notices as there could be waiting. */
  const letThemGo = () => jest.advanceTimersByTimeAsync(5 * SEND_GAP);

  afterEach(() => {
    jest.useRealTimers();   // before the file's own clean-up, which waits on a real timer
  });

  test.each(MEMBER_EVENTS)('each of the three ways a member is seen is listened to: %s', (event) => {
    startWithMemory();
    expect(client.listenerCount(event)).toBe(1);
  });

  test('a member who joins is sent the notice, once', async () => {
    startWithMemory();
    const alex = member(ALEX);
    client.emit('guildMemberAdd', alex);
    await letThemGo();
    expect(alex.send).toHaveBeenCalledTimes(1);
    expect(alex.send.mock.calls[0][0].content).toContain('Welcome to `The Mill`');
  });

  test('a member who passes the screening, and whom discord.js had not cached (it reports them as available), is sent it, once', async () => {
    startWithMemory();
    const alex = member(ALEX);
    client.emit('guildMemberAvailable', alex);
    await letThemGo();
    expect(alex.send).toHaveBeenCalledTimes(1);
    expect(alex.send.mock.calls[0][0].content).toContain('Welcome to `The Mill`');
  });

  test('so is one reported by the update event with a partial member before it (discord.js does that when partial members are on)', async () => {
    startWithMemory();
    const alex = member(ALEX);
    client.emit('guildMemberUpdate', { pending: null, joinedTimestamp: null, partial: true }, alex);
    await letThemGo();
    expect(alex.send).toHaveBeenCalledTimes(1);
  });

  test('and one held back before, and not now, whenever they joined (the usual case, as before)', async () => {
    startWithMemory();
    const alex = member(ALEX, { joinedTimestamp: Date.now() - 400 * DAY });
    client.emit('guildMemberUpdate', { pending: true }, alex);
    await letThemGo();
    expect(alex.send).toHaveBeenCalledTimes(1);
  });

  test('a long-standing member who is given a role is not sent anything, on either event', async () => {
    startWithMemory();
    const veteran = member(ALEX, { joinedTimestamp: Date.now() - 400 * DAY });
    client.emit('guildMemberAvailable', veteran);
    client.emit('guildMemberUpdate', null, veteran);
    client.emit('guildMemberUpdate', { pending: null }, veteran);
    await letThemGo();
    expect(veteran.send).not.toHaveBeenCalled();
  });

  test('a member whose join time Discord did not give is not sent anything', async () => {
    startWithMemory();
    const partial = member(ALEX, { joinedTimestamp: null });
    client.emit('guildMemberAvailable', partial);
    await letThemGo();
    expect(partial.send).not.toHaveBeenCalled();
  });

  test('later changes of a member who was told do not send another, however they are reported', async () => {
    startWithMemory();
    const alex = member(ALEX);
    client.emit('guildMemberAvailable', alex);
    await letThemGo();
    for (let i = 0; i < 5; i++) {
      client.emit('guildMemberAvailable', alex);
      client.emit('guildMemberUpdate', null, alex);
      client.emit('guildMemberUpdate', { pending: false }, alex);
      client.emit('guildMemberUpdate', { pending: null, joinedTimestamp: null }, alex);
    }
    await letThemGo();
    expect(alex.send).toHaveBeenCalledTimes(1);
  });

  test('someone who opted out with /quiet is not sent anything, and a bot is not either', async () => {
    startWithMemory();
    const store = require('../engagement').getStore();
    store.toggleOptOut(ALEX);
    expect(store.isOptedOut(ALEX)).toBe(true);   // so that the silence below is theirs, not nothing
    const quiet = member(ALEX);
    const bot = member(BO, { user: { bot: true } });
    client.emit('guildMemberAvailable', quiet);
    client.emit('guildMemberAvailable', bot);
    await letThemGo();
    expect(bot.send).not.toHaveBeenCalled();
    expect(quiet.send).not.toHaveBeenCalled();
  });
});
