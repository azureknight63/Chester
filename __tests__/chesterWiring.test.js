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
