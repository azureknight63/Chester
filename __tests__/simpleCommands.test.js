'use strict';

/**
 * The small commands: /ping, /quote and /daily. What they say, and that what they say cannot ping anyone.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { MessageFlags, InteractionContextType, PermissionFlagsBits } = require('discord.js');

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('/ping', () => {
  const ping = require('../commands/ping');
  const { pongText } = ping._internal;

  test('says Pong, with the heartbeat once there is one', async () => {
    expect(pongText(42.4)).toBe('Pong! The telegraph to Discord answers in 42 ms.');
    expect(pongText(-1)).toBe('Pong!');          // discord.js says -1 before the first heartbeat
    expect(pongText(undefined)).toBe('Pong!');
    const reply = jest.fn().mockResolvedValue();
    await ping.execute({ client: { ws: { ping: 17 } }, reply });
    expect(reply).toHaveBeenCalledWith(pongText(17));
  });

  test('its description fits Discord\'s limit', () => {
    expect(ping.data.toJSON().description.length).toBeLessThanOrEqual(100);
  });
});

// jsdom takes seconds to load; /quote is loaded afresh by each test, jsdom only once.
const JSDOM_MODULE = require('jsdom');

describe('/quote', () => {
  let axios;
  let quote;
  let errors;

  /** Loads /quote afresh, with the web pages answering as `get` says. */
  function load(get) {
    jest.resetModules();
    jest.doMock('axios', () => ({ get: jest.fn(get) }));
    jest.doMock('jsdom', () => JSDOM_MODULE);   // loaded once below: loading it afresh each time is slow
    axios = require('axios');
    quote = require('../commands/quote');
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.dontMock('axios');
    jest.dontMock('jsdom');
    jest.restoreAllMocks();
  });

  test('when the site cannot be reached: nothing is thrown, it is logged as one line, and the next /quote tries again', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      load(async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND\nmore detail'), { code: 'ENOTFOUND' }); });
      await flush();
      await flush();
      expect(unhandled).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledWith(expect.stringMatching(/could not be gathered/), 'getaddrinfo ENOTFOUND');
      const calls = axios.get.mock.calls.length;
      const reply = jest.fn().mockResolvedValue();
      await quote.execute({ reply });
      expect(reply).toHaveBeenCalledWith({ content: quote._internal.NOT_READY, flags: MessageFlags.Ephemeral });
      expect(axios.get.mock.calls.length).toBeGreaterThan(calls);   // it tried again
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  test('a page with no quotations leaves it not ready, rather than replying with nothing', async () => {
    load(async () => ({ data: '<p>No quotations here.</p>' }));
    await quote._internal.ensureQuotes();
    expect(quote._internal.isReady()).toBe(false);
  });

  test('once gathered: a quotation, which can ping nobody, cut to fit a message', async () => {
    const long = `“${'word '.repeat(600)}”`;
    load(async () => ({ data: `<p>${long} @everyone</p>` }));
    await quote._internal.ensureQuotes();
    expect(quote._internal.isReady()).toBe(true);
    const reply = jest.fn().mockResolvedValue();
    await quote.execute({ reply });
    const sent = reply.mock.calls[0][0];
    expect(sent.allowedMentions).toEqual({ parse: [] });
    expect(sent.content.length).toBeLessThanOrEqual(quote._internal.MAX_MESSAGE_CHARS);
    expect(sent.content.startsWith('“word word')).toBe(true);
    expect(sent.flags).toBeUndefined();   // a quotation is for the channel
  });

  test('its description fits Discord\'s limit', () => {
    load(async () => ({ data: '' }));
    expect(quote.data.toJSON().description.length).toBeLessThanOrEqual(100);
  });
});

describe('/daily', () => {
  const GUILD = '300000000000000001';
  const CHANNEL = '400000000000000001';
  let scratch;
  let originalCwd;
  let daily;

  beforeEach(() => {
    originalCwd = process.cwd();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-daily-'));
    process.chdir(scratch);
    fs.writeFileSync('daily_list.json', JSON.stringify({ 1: ['2'] }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.isolateModules(() => { daily = require('../commands/daily'); });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await flush();
    process.chdir(originalCwd);
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function run(extra = {}) {
    return {
      inGuild: () => true,
      guildId: GUILD,
      channelId: CHANNEL,
      guild: { name: '@everyone\'s server' },
      channel: { name: 'general' },
      reply: jest.fn().mockResolvedValue(),
      ...extra,
    };
  }
  const saved = () => JSON.parse(fs.readFileSync('daily_list.json', 'utf8'));

  test('the first run adds the channel and says so with a channel link, pinging nobody; the second takes it off', async () => {
    const { TEXT } = daily._internal;
    const first = run();
    await daily.execute(first);
    expect(saved()[GUILD]).toEqual([CHANNEL]);
    expect(first.reply).toHaveBeenCalledWith({ content: TEXT.added(CHANNEL), allowedMentions: { parse: [] } });
    expect(TEXT.added(CHANNEL)).toContain(`<#${CHANNEL}>`);
    expect(first.reply.mock.calls[0][0].content).not.toContain('@everyone');   // the server's name is not repeated

    const second = run();
    await daily.execute(second);
    expect(saved()[GUILD]).toBeUndefined();
    expect(saved()[1]).toEqual(['2']);   // the other servers' channels are untouched
    expect(second.reply).toHaveBeenCalledWith({ content: TEXT.removed(CHANNEL), allowedMentions: { parse: [] } });
  });

  test('a list that cannot be read is answered with an apology, not silence, and nothing is written', async () => {
    fs.writeFileSync('daily_list.json', '{not json');
    const i = run();
    await daily.execute(i);
    expect(i.reply).toHaveBeenCalledWith({ content: daily._internal.TEXT.failed, allowedMentions: { parse: [] } });
    expect(fs.readFileSync('daily_list.json', 'utf8')).toBe('{not json');
  });

  test('a list that cannot be written is answered with the apology too', async () => {
    jest.spyOn(fs.promises, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    const i = run();
    await daily.execute(i);
    expect(i.reply).toHaveBeenCalledWith({ content: daily._internal.TEXT.failed, allowedMentions: { parse: [] } });
  });

  test('outside a server it does nothing but say where it works', async () => {
    const i = run({ inGuild: () => false, guildId: null });
    await daily.execute(i);
    expect(i.reply).toHaveBeenCalledWith({ content: daily._internal.TEXT.guildOnly, allowedMentions: { parse: [] } });
    expect(saved()).toEqual({ 1: ['2'] });
  });

  test('it is offered only in servers, still only to those who can manage messages by default', () => {
    const json = daily.data.toJSON();
    expect(json.contexts).toEqual([InteractionContextType.Guild]);
    expect(json.default_member_permissions).toBe(String(PermissionFlagsBits.ManageMessages));
    expect(json.description.length).toBeLessThanOrEqual(100);
  });
});
