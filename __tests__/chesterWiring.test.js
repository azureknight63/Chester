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
const { MessageFlags } = require('discord.js');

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
const scheduled = [];   // what chester.js handed node-cron: { expression, job }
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
  scheduled.length = 0;
  jest.doMock('node-cron', () => ({ schedule: (expression, job) => { scheduled.push({ expression, job }); return { stop() {} }; } }));
  jest.doMock('../llm', () => ({ chat: jest.fn(), isAvailable: () => true, LLM_ERROR_CODES: {} }));
  // the statistics are written to a file a few seconds after a command is counted: not what is being tested
  jest.doMock('../analytics', () => new Proxy({}, { get: () => () => Promise.resolve() }));
  // loading /quote starts a web scrape: that command is replaced by one that does nothing
  jest.doMock('../commands/quote', () => ({ data: { name: 'quote' }, execute: jest.fn() }));
  // a mention is answered from the recent messages in the channel: that reading is chatContext's business, not tested here
  jest.doMock('../chatContext', () => ({
    ...jest.requireActual('../chatContext'),
    buildChatPrompt: jest.fn(async () => ({ turns: [{ role: 'user', content: 'Alex: hello' }], callerName: 'Alex', callerText: 'hello', keptText: 'hello', names: {} })),
  }));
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
  jest.dontMock('../chatContext');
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

  test('the person told to wait is told so privately, with the moment they may try again as a Discord timestamp', async () => {
    const execute = jest.fn().mockResolvedValue(undefined);
    const first = commandInteraction('library', execute);
    const before = Math.floor(Date.now() / 1000);
    await handler(first);
    const second = commandInteraction('library', execute, { user: first.user });
    await handler(second);
    const said = second.reply.mock.calls[0][0];
    expect(said.flags & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
    expect(said.ephemeral).toBeUndefined();   // the deprecated option is not used
    const at = Number(/<t:(\d+):R>/.exec(said.content)?.[1]);
    // updateTimers lets a person go once more than 5 seconds have passed
    expect(at).toBeGreaterThanOrEqual(before + 6);
    expect(at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 6);
  });

  test('a person whose command fails is told so, once, privately', async () => {
    const interaction = commandInteraction('ping', async () => { throw new Error('the command broke'); });
    await handler(interaction);
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    const said = interaction.reply.mock.calls[0][0];
    expect(said.content).toMatch(/went amiss/);
    expect(said.flags & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
    expect(said.ephemeral).toBeUndefined();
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

describe('chester.js: suggestions as an option is typed (autocomplete)', () => {
  /** The interaction Discord sends for each keystroke in an option that offers suggestions. */
  function typing(name, command, extra = {}) {
    counter += 1;
    return {
      user: { tag: `typist${counter}#0001`, id: `8000000000000000${counter}` },
      channel: { name: 'general' },
      isChatInputCommand: () => false,
      isAutocomplete: () => true,
      isButton: () => false,
      commandName: name,
      client: { commands: new Map([[name, command]]) },
      responded: false,
      respond: jest.fn().mockResolvedValue(undefined),
      ...extra,
    };
  }

  test('it goes to the command\'s own autocomplete, and is not logged with the person\'s name', async () => {
    const autocomplete = jest.fn().mockResolvedValue(undefined);
    const execute = jest.fn();
    const interaction = typing('library', { execute, autocomplete });
    await handler(interaction);
    expect(autocomplete).toHaveBeenCalledWith(interaction);
    expect(execute).not.toHaveBeenCalled();
    expect(everythingLogged()).not.toContain(interaction.user.tag);
  });

  test('a command with no suggestions, or whose suggestions fail, answers with none rather than leaving Discord waiting', async () => {
    const none = typing('ping', { execute: jest.fn() });
    await handler(none);
    expect(none.respond).toHaveBeenCalledWith([]);
    const broken = typing('library', { execute: jest.fn(), autocomplete: async () => { throw refused(); } });
    await expect(handler(broken)).resolves.toBeUndefined();
    expect(broken.respond).toHaveBeenCalledWith([]);
    expect(everythingLogged()).not.toContain(TOKEN);
  });

  test('it does not answer twice, and a refused answer ends quietly', async () => {
    const answered = typing('library', { execute: jest.fn(), autocomplete: async () => { throw new Error('late'); } }, { responded: true });
    await handler(answered);
    expect(answered.respond).not.toHaveBeenCalled();
    const refusedToo = typing('library', { execute: jest.fn(), autocomplete: async () => { throw refused(); } }, {
      respond: jest.fn().mockRejectedValue(refused()),
    });
    await expect(handler(refusedToo)).resolves.toBeUndefined();
    expect(everythingLogged()).not.toContain(TOKEN);
  });
});

describe('chester.js: buttons and menus on Chester\'s own replies', () => {
  /** A press of a control whose custom id is `customId`, on a reply of /library (which handles it with `handleComponent`). */
  function press(customId, handleComponent, extra = {}) {
    counter += 1;
    return {
      user: { tag: `presser${counter}#0001`, id: `7000000000000000${counter}` },
      channel: { name: 'general' },
      customId,
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isMessageComponent: () => true,
      isButton: () => false,
      client: { commands: new Map([['library', { execute: jest.fn(), handleComponent }]]) },
      replied: false,
      deferred: false,
      reply: jest.fn().mockResolvedValue(undefined),
      followUp: jest.fn().mockResolvedValue(undefined),
      ...extra,
    };
  }

  test('a control whose id starts with a command\'s name and a version goes to that command', async () => {
    const handleComponent = jest.fn().mockResolvedValue(undefined);
    const interaction = press('library:v1:pick:pdf:1', handleComponent);
    await handler(interaction);
    expect(handleComponent).toHaveBeenCalledWith(interaction);
  });

  test.each(['quiet', 'mymemory'])('a press of a control of /%s does not name the person in the log, as the command does not', async (name) => {
    const handleComponent = jest.fn().mockResolvedValue(undefined);
    const interaction = press(`${name}:v1:undo:1`, handleComponent, { client: { commands: new Map([[name, { execute: jest.fn(), handleComponent }]]) } });
    await handler(interaction);
    expect(handleComponent).toHaveBeenCalledWith(interaction);
    expect(everythingLogged()).toMatch(/Someone in #general triggered an interaction/);
    expect(everythingLogged()).not.toContain(interaction.user.tag);
  });

  test('a press of a control of a command about nobody\'s own data names the person, as before', async () => {
    const interaction = press('library:v1:pick:pdf:1', jest.fn().mockResolvedValue(undefined));
    await handler(interaction);
    expect(everythingLogged()).toContain(`${interaction.user.tag} in #general triggered an interaction`);
  });

  test('the controls of /memory, /mymemory and /quiet are handled by the commands that made them', () => {
    for (const name of ['memory', 'mymemory', 'quiet']) {
      expect(typeof require(`../commands/${name}`).handleComponent).toBe('function');
    }
  });

  test('one without the version, or of a command that has no controls, is not handed to anything', async () => {
    const handleComponent = jest.fn();
    await handler(press('library:pick', handleComponent));
    await handler(press('ping:v1:anything', handleComponent, { client: { commands: new Map([['ping', { execute: jest.fn() }]]) } }));
    expect(handleComponent).not.toHaveBeenCalled();
    expect(everythingLogged()).toMatch(/was ignored/);
  });

  test('a handler that fails: the person is told privately, nothing is thrown, and the log has no token nor the rest of the id', async () => {
    const interaction = press('library:v1:pick:pdf:1234567890123456789', async () => { throw refused(); });
    await expect(handler(interaction)).resolves.toBeUndefined();
    const said = interaction.reply.mock.calls[0][0];
    expect(said.flags & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
    expect(everythingLogged()).toMatch(/A control of \/library failed/);
    expect(everythingLogged()).not.toContain(TOKEN);
    expect(everythingLogged()).not.toContain('1234567890123456789');
  });

  test('after the handler had acknowledged it, the failure is told in a follow-up, and a refused one ends quietly', async () => {
    const interaction = press('library:v1:pick:pdf:1', async () => { throw new Error('upload broke'); }, {
      deferred: true, followUp: jest.fn().mockRejectedValue(refused()),
    });
    await expect(handler(interaction)).resolves.toBeUndefined();
    expect(interaction.followUp).toHaveBeenCalledTimes(1);
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(everythingLogged()).not.toContain(TOKEN);
  });

  test('the privacy notice\'s button is still handled by its own handler first', async () => {
    const handleComponent = jest.fn();
    await handler(press(STOP_ID, handleComponent, { isButton: () => true, update: jest.fn().mockResolvedValue(), message: { content: 'notice' } }));
    expect(handleComponent).not.toHaveBeenCalled();
  });
});

describe('chester.js: whose control a press is comes from the one parser of the custom id', () => {
  afterEach(() => { jest.dontMock('../commandReply'); });

  test('commandReply.componentCommand decides it: an id only that parser takes for /memory\'s goes to /memory', async () => {
    jest.doMock('../commandReply', () => {
      const actual = jest.requireActual('../commandReply');
      return { ...actual, componentCommand: jest.fn((customId) => (customId === 'not-in-the-usual-layout' ? 'memory' : actual.componentCommand(customId))) };
    });
    load();
    const handleComponent = jest.fn().mockResolvedValue(undefined);
    const interaction = {
      user: { tag: 'presser#0001', id: '700000000000000001' },
      channel: { name: 'general' },
      customId: 'not-in-the-usual-layout',
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isMessageComponent: () => true,
      isButton: () => false,
      client: { commands: new Map([['memory', { execute: jest.fn(), handleComponent }]]) },
      reply: jest.fn().mockResolvedValue(undefined),
      followUp: jest.fn().mockResolvedValue(undefined),
    };
    await handler(interaction);
    expect(require('../commandReply').componentCommand).toHaveBeenCalledWith('not-in-the-usual-layout');
    expect(handleComponent).toHaveBeenCalledWith(interaction);
  });

  test.each([
    ['library:v1:pick:pdf:1', 'library'],
    ['memory:v2:something:1', 'memory'],
  ])('%s still goes to /%s, of whatever version', async (customId, name) => {
    const handleComponent = jest.fn().mockResolvedValue(undefined);
    const interaction = {
      user: { tag: 'presser#0001', id: '700000000000000002' },
      channel: { name: 'general' },
      customId,
      isChatInputCommand: () => false,
      isAutocomplete: () => false,
      isMessageComponent: () => true,
      isButton: () => false,
      client: { commands: new Map([[name, { execute: jest.fn(), handleComponent }]]) },
      reply: jest.fn().mockResolvedValue(undefined),
    };
    await handler(interaction);
    expect(handleComponent).toHaveBeenCalledWith(interaction);
  });
});

describe('chester.js: the daily list it seeds at start-up (the development default)', () => {
  const fsp = fs.promises;
  const seedFile = () => path.join(scratch, 'daily_list.json');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));   // the check and the write are asynchronous, and nothing says when they are done
  const missing = () => Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  const writesOf = (spy) => spy.mock.calls.filter(([file]) => file === 'daily_list.json');

  beforeEach(async () => {
    await settle();                                      // the load in the outer beforeEach is done with its own check
    fs.rmSync(seedFile(), { force: true });
    out.length = 0;
  });

  test('a list that is not there is made, with flag wx, so that a file that appears first is never replaced', async () => {
    const write = jest.spyOn(fsp, 'writeFile');
    load();
    await settle();
    expect(writesOf(write)).toHaveLength(1);
    const [, text, options] = writesOf(write)[0];
    expect(options).toEqual({ encoding: 'utf8', flag: 'wx' });
    expect(JSON.parse(text)).toEqual({ '668868202721312798': ['668868203195400234'] });   // the server's id whole, not rounded
    expect(JSON.parse(fs.readFileSync(seedFile(), 'utf8'))).toEqual(JSON.parse(text));
    expect(everythingLogged()).toContain('File daily_list.json does not exist');
  });

  test('a list that is there when the write comes (made in the meantime) is left exactly as it is, and that is not an error', async () => {
    fs.writeFileSync(seedFile(), 'THE LIST SOMEONE ELSE MADE');
    jest.spyOn(fsp, 'access').mockRejectedValue(missing());   // the check said "missing", the file was made before the write
    const write = jest.spyOn(fsp, 'writeFile');
    load();
    await settle();
    expect(writesOf(write)).toHaveLength(1);                   // it did try
    expect(fs.readFileSync(seedFile(), 'utf8')).toBe('THE LIST SOMEONE ELSE MADE');
    expect(everythingLogged()).toContain('made in the meantime');
    expect(everythingLogged()).not.toMatch(/Error creating/);
  });

  test.each([['EACCES'], ['EBUSY'], ['EIO'], [undefined]])('a list that could not be checked (%s) is not written at all, and the log says it was left as it is', async (code) => {
    jest.spyOn(fsp, 'access').mockRejectedValue(Object.assign(new Error(`${code}: could not look\nat ${TOKEN}`), { code }));
    const write = jest.spyOn(fsp, 'writeFile');
    load();
    await settle();
    expect(writesOf(write)).toHaveLength(0);
    expect(everythingLogged()).toContain('could not be checked, so it is left as it is');
    expect(everythingLogged()).not.toContain(TOKEN);           // one line only
  });

  test('a list that is there is not touched, and said to be there', async () => {
    fs.writeFileSync(seedFile(), '{}');
    const write = jest.spyOn(fsp, 'writeFile');
    load();
    await settle();
    expect(writesOf(write)).toHaveLength(0);
    expect(fs.readFileSync(seedFile(), 'utf8')).toBe('{}');
    expect(everythingLogged()).toContain('File daily_list.json exists');
  });

  test('a write that fails for another reason is logged as one line', async () => {
    jest.spyOn(fsp, 'writeFile').mockRejectedValue(Object.assign(new Error(`EROFS: read-only\nat ${TOKEN}`), { code: 'EROFS' }));
    load();
    await settle();
    expect(everythingLogged()).toMatch(/Error creating daily_list\.json:\r?\nEROFS: read-only(\r?\n|$)/);
    expect(everythingLogged()).not.toContain(TOKEN);
  });
});

describe('chester.js: answering a mention pings nobody but the person answered', () => {
  const { Collection } = jest.requireActual('discord.js');

  function mention(text) {
    const placeholder = { edit: jest.fn().mockResolvedValue({}) };
    const message = {
      author: { bot: false },
      content: text,
      guildId: '300000000000000009',
      mentions: { everyone: false, roles: new Collection(), has: () => true },
      channel: { messages: { fetch: jest.fn(async () => new Collection()) } },
      reply: jest.fn(async () => placeholder),
    };
    return { message, placeholder };
  }

  const answerOf = (fn) => fn.mock.calls.map((c) => c[0]);

  test('whatever the model writes (@everyone, @here), the reply and its edit allow no mentions but the replied-to person', async () => {
    client.user = { ...client.user, id: '100000000000000099' };
    require('../llm').chat.mockResolvedValue({ text: '@everyone and @here, listen to this.', model: 'm' });
    const { message, placeholder } = mention('Chester, say something');
    await client.listeners('messageCreate')[0](message);
    const sent = [...answerOf(message.reply), ...answerOf(placeholder.edit)];
    expect(placeholder.edit).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('@everyone') }));
    for (const payload of sent) {
      expect(payload.allowedMentions).toEqual({ parse: [], repliedUser: true });
    }
  });

  test('an empty mention is answered the same way', async () => {
    client.user = { ...client.user, id: '100000000000000099' };
    const { message } = mention('   ');
    await client.listeners('messageCreate')[0](message);
    expect(message.reply).toHaveBeenCalledWith(expect.objectContaining({ allowedMentions: { parse: [], repliedUser: true } }));
  });
});

describe('chester.js: what a mention sends to the model, how often one person is answered, and what is logged', () => {
  const { Collection } = jest.requireActual('discord.js');
  const CHESTER = '100000000000000099';

  function mention(text, authorId = '200000000000000001') {
    const placeholder = { edit: jest.fn().mockResolvedValue({}) };
    return {
      id: 'm1',
      author: { bot: false, id: authorId },
      content: text,
      guildId: '300000000000000009',
      mentions: { everyone: false, roles: new Collection(), has: () => true },
      channel: { messages: { fetch: jest.fn(async () => new Collection()) } },
      reply: jest.fn(async () => placeholder),
    };
  }
  const send = (message) => client.listeners('messageCreate')[0](message);
  const chat = () => require('../llm').chat;

  beforeEach(() => {
    client.user = { ...client.user, id: CHESTER };
    chat().mockResolvedValue({ text: 'A SECRET THE MEMBER TOLD HIM', model: 'm' });
  });

  test('the model is given the character prompt with how the conversation is laid out, then the turns', async () => {
    await send(mention('hello'));
    const [messages] = chat().mock.calls[0];
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain(require('../chatContext').LAYOUT_NOTE);
    expect(messages.slice(1)).toEqual([{ role: 'user', content: 'Alex: hello' }]);
  });

  test('neither the message nor the reply is written to the log', async () => {
    await send(mention('my own words'));
    expect(everythingLogged()).toMatch(/Answering a mention \(\d+ characters\)/);
    expect(everythingLogged()).not.toContain('SECRET');
    expect(everythingLogged()).not.toContain('my own words');
  });

  test('one person is answered five times in a minute, told to wait once, and then left alone; others are not affected', async () => {
    for (let i = 0; i < 5; i++) await send(mention(`question ${i}`));
    expect(chat()).toHaveBeenCalledTimes(5);
    const sixth = mention('question 6');
    await send(sixth);
    expect(sixth.reply).toHaveBeenCalledTimes(1);
    // A clock time, not "in 47 seconds": the message stays, and a countdown in it later reads "26 seconds ago".
    expect(sixth.reply.mock.calls[0][0].content).toMatch(/ask again after <t:\d+:T>\.$/);
    expect(sixth.reply.mock.calls[0][0].allowedMentions).toEqual({ parse: [], repliedUser: true });
    const seventh = mention('question 7');
    await send(seventh);
    expect(seventh.reply).not.toHaveBeenCalled();
    expect(seventh.channel.messages.fetch).not.toHaveBeenCalled();
    expect(chat()).toHaveBeenCalledTimes(5);
    await send(mention('somebody else', '200000000000000002'));
    expect(chat()).toHaveBeenCalledTimes(6);
  });
});

describe('chester.js: with MEMORY=on, what was said to him is written down later and recalled', () => {
  const { Collection } = jest.requireActual('discord.js');
  const GUILD = '300000000000000001';
  const ROOM = '400000000000000001';
  const ALEX = '200000000000000001';

  beforeAll(() => { withMemory = true; });
  afterAll(() => { withMemory = false; });
  afterEach(() => { jest.useRealTimers(); });

  // Everybody is answered a few times a minute at most, and fake clocks start over: the later tests speak as others.
  const mention = (id, who = ALEX) => ({
    id, guildId: GUILD, channelId: ROOM, guild: { id: GUILD },
    author: { bot: false, id: who }, content: 'hello',
    mentions: { everyone: false, roles: new Collection(), has: () => true },
    channel: { messages: { fetch: jest.fn(async () => new Collection()) } },
    reply: jest.fn(async () => ({ edit: jest.fn(async () => ({})) })),
  });
  const send = (message) => client.listeners('messageCreate')[0](message);

  test('a mention is answered, summarised after a quiet spell, and the summary is given to the model next time', async () => {
    client.user = { ...client.user, id: '100000000000000099' };
    const memory = require('../memoryStore').getMemory();
    memory.setOn(GUILD, true);
    const chat = require('../llm').chat;
    chat.mockResolvedValue({ text: 'Good day to you.', model: 'm' });
    jest.useFakeTimers();

    await send(mention('m1'));
    expect(memory.list(GUILD)).toEqual([]);

    chat.mockResolvedValueOnce({ text: JSON.stringify({ summary: 'Alex said hello.' }), model: 'm' });
    await jest.advanceTimersByTimeAsync(require('../memoryWriter').QUIET_MS);
    expect(memory.list(GUILD)).toEqual([expect.objectContaining({ kind: 'summary', text: 'Alex said hello.', about: [ALEX], channel: ROOM })]);

    const lastSystemPrompt = () => chat.mock.calls[chat.mock.calls.length - 1][0][0].content;
    await send(mention('m2'));   // "hello": nothing he holds is about that
    expect(lastSystemPrompt()).not.toContain('Alex said hello.');

    const { buildChatPrompt } = require('../chatContext');
    buildChatPrompt.mockResolvedValueOnce({
      turns: [{ role: 'user', content: 'Alex: what do you remember about me?' }],
      callerName: 'Alex', callerText: 'what do you remember about me?', keptText: 'what do you remember about me?', names: {},
    });
    await send(mention('m2b'));
    expect(lastSystemPrompt()).toContain('Alex said hello.');
    expect(lastSystemPrompt()).toContain(require('../memoryRecall').HEADER);
  });

  test('deleting the message first means nothing is written', async () => {
    client.user = { ...client.user, id: '100000000000000099' };
    require('../memoryStore').getMemory().setOn(GUILD, true);
    const chat = require('../llm').chat;
    chat.mockResolvedValue({ text: 'Good day to you.', model: 'm' });
    jest.useFakeTimers();
    await send(mention('m1'));
    client.emit('messageDelete', { id: 'm1' });
    await jest.advanceTimersByTimeAsync(require('../memoryWriter').MAX_WAIT_MS);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  const ready = () => {
    client.user = { ...client.user, id: '100000000000000099' };
    require('../memoryStore').getMemory().setOn(GUILD, true);
    const chat = require('../llm').chat;
    chat.mockReset();
    chat.mockResolvedValue({ text: 'Good day to you.', model: 'm' });
    jest.useFakeTimers();
    return chat;
  };
  const waitOut = () => jest.advanceTimersByTimeAsync(require('../memoryWriter').MAX_WAIT_MS);

  test.each([
    ['deleted', () => client.emit('messageDelete', { id: 'm3' })],
    ['removed in a bulk delete', () => client.emit('messageDeleteBulk', new Collection([['m3', { id: 'm3' }]]))],
    ['edited', () => client.emit('messageUpdate', { id: 'm3' }, { id: 'm3', editedTimestamp: 1 })],
  ])('a message %s while he is still thinking is not written down', async (_what, act) => {
    const chat = ready();
    let answerNow;
    chat.mockImplementationOnce(() => new Promise((resolve) => { answerNow = resolve; }));
    const done = send(mention('m3', `2000000000000001${_what.length}`));
    await jest.advanceTimersByTimeAsync(0);
    act();
    answerNow({ text: 'Good day to you.', model: 'm' });
    await done;
    await waitOut();
    expect(chat).toHaveBeenCalledTimes(1);
  });

  test('a link preview arriving does not count as an edit', async () => {
    const chat = ready();
    // his reply, then an answer the memory writer can read (it asks again for one it cannot)
    chat.mockResolvedValueOnce({ text: 'Good day to you.', model: 'm' }).mockResolvedValue({ text: '{}', model: 'm' });
    await send(mention('m4', '200000000000000102'));
    client.emit('messageUpdate', { id: 'm4' }, { id: 'm4', editedTimestamp: null });
    await waitOut();
    expect(chat).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[1][0][1].content).not.toContain('Good day to you.');
  });

  test.each(['<think>nothing to say</think>', '[]', '{}', '   '])('a reply that comes to nothing (%j) is replaced by an apology', async (text) => {
    const chat = ready();
    chat.mockResolvedValue({ text, model: 'm' });
    const message = mention('m5', '200000000000000103');
    const edit = jest.fn(async () => ({}));
    message.reply = jest.fn(async () => ({ edit }));
    await send(message);
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('rather tired') }));
  });

  test('when no model would answer, that exchange is not set aside', async () => {
    client.user = { ...client.user, id: '100000000000000099' };
    require('../memoryStore').getMemory().setOn(GUILD, true);
    const chat = require('../llm').chat;
    chat.mockRejectedValue(new Error('all resting'));
    jest.useFakeTimers();
    await send(mention('m1', '200000000000000104'));
    await jest.advanceTimersByTimeAsync(require('../memoryWriter').MAX_WAIT_MS);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('chester.js: welcome records expire with engagement off', () => {
  test('logging in starts the sweep that the absent greeter would have done', () => {
    const sweep = jest.spyOn(require('../engagementGreeter'), 'sweepWelcomedWhileOff').mockImplementation(() => () => { });
    client.user = { ...client.user, tag: 'Chester#0447' };
    client.emit('clientReady');
    expect(sweep).toHaveBeenCalledTimes(1);
    sweep.mockRestore();
  });
});

describe('chester.js: the daily quotation', () => {
  test('the job is scheduled every 15 minutes (each channel is sent its own 06:00), and a failing run ends quietly', async () => {
    const daily = scheduled.filter((s) => s.expression === require('../dailyQuotes').CRON_SCHEDULE);
    expect(daily).toHaveLength(1);
    expect(require('../dailyQuotes').CRON_SCHEDULE).toBe('*/15 * * * *');
    expect(scheduled.some((s) => s.expression === '0 6 * * *')).toBe(false);   // the old once-a-day job, in the host's zone, is gone
    client.isReady = () => true;
    client.channels = { cache: new Map() };
    await expect(Promise.resolve(daily[0].job())).resolves.not.toThrow();
  });
});

describe('chester.js: with ENGAGEMENT=on, a member first seen after a restart reaches the greeter', () => {
  afterEach(() => { delete process.env.ENGAGEMENT; jest.dontMock('../engagementRunner'); });

  test('the "available" event is listened for and handed on with nothing known of before', () => {
    process.env.ENGAGEMENT = 'on';
    const onMemberUpdate = jest.fn();
    jest.doMock('../engagementRunner', () => ({
      createRunner: () => ({ onMessage() {}, onChannelDeleted() {}, onMemberAdd() {}, onMemberUpdate, start() {} }),
      mentionTraffic: { begin: () => () => {} },
    }));
    load();
    expect(client.listenerCount('guildMemberAvailable')).toBe(1);
    const member = { id: '200000000000000001' };
    client.emit('guildMemberAvailable', member);
    expect(onMemberUpdate).toHaveBeenCalledWith(null, member);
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
