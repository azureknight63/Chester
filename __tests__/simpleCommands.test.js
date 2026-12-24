'use strict';

/**
 * The small commands: /ping, /quote and /daily. What they say, and that what they say cannot ping anyone.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { MessageFlags, InteractionContextType, PermissionFlagsBits, PermissionsBitField } = require('discord.js');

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

  test('one page that cannot be read does not throw away the others, and is logged as one line', async () => {
    load(async (url) => {
      if (url.includes('/CHRISTMAS/')) throw new Error('Request failed with status code 404\nbody');
      return { data: '<p>“A quotation.”</p>' };
    });
    await quote._internal.ensureQuotes();
    expect(quote._internal.isReady()).toBe(true);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('/CHRISTMAS/'), 'Request failed with status code 404');
  });

  test('a page is given a time limit and a size limit', async () => {
    load(async () => ({ data: '<p>“A quotation.”</p>' }));
    await quote._internal.ensureQuotes();
    for (const [, options] of axios.get.mock.calls) {
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.maxContentLength).toBeGreaterThan(0);
    }
  });

  test('a long quotation is never cut through the middle of a character', async () => {
    const smile = String.fromCodePoint(0x1F642);
    // the second half of a pair falls at the 2000th place, whichever of the two lengths of lead is used
    for (const lead of ['', 'a']) {
      load(async () => ({ data: `<p>“${lead}${smile.repeat(1500)}”</p>` }));
      await quote._internal.ensureQuotes();
      const reply = jest.fn().mockResolvedValue();
      await quote.execute({ reply });
      const { content } = reply.mock.calls[0][0];
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(content.isWellFormed()).toBe(true);
    }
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
  const NOW = Date.UTC(2026, 11, 20, 20, 7);
  let scratch;
  let originalCwd;
  let daily;
  let dailyQuotes;

  beforeEach(() => {
    originalCwd = process.cwd();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-daily-'));
    process.chdir(scratch);
    fs.writeFileSync('daily_list.json', JSON.stringify({ 1: ['2'] }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.isolateModules(() => {
      daily = require('../commands/daily');
      dailyQuotes = require('../dailyQuotes');
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await flush();
    process.chdir(originalCwd);
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function run({ timezone = null, at = NOW, ...extra } = {}) {
    const i = {
      inGuild: () => true,
      guildId: GUILD,
      channelId: CHANNEL,
      guild: { name: '@everyone\'s server' },
      channel: { name: 'general' },
      options: { getString: (name) => (name === 'timezone' ? timezone : null) },
      reply: jest.fn().mockResolvedValue(),
      ...extra,
    };
    return daily.execute(i, { now: () => at }).then(() => i);
  }
  const saved = () => JSON.parse(fs.readFileSync('daily_list.json', 'utf8'));
  const said = (i) => i.reply.mock.calls[0][0];

  test('registering with a zone: the zone is stored and named, the first delivery is a Discord timestamp, nobody is pinged', async () => {
    const i = await run({ timezone: 'asia/kolkata' });
    expect(saved()[GUILD]).toEqual([CHANNEL]);
    expect(saved()[dailyQuotes.SETTINGS_KEY]).toEqual([{ channel: CHANNEL, timeZone: 'Asia/Kolkata' }]);
    const next = dailyQuotes.nextDelivery(NOW, 'Asia/Kolkata');
    expect(said(i)).toEqual({ content: daily._internal.TEXT.added(CHANNEL, 'Asia/Kolkata', next), allowedMentions: { parse: [] } });
    expect(said(i).content).toContain('Asia/Kolkata time');
    expect(said(i).content).toContain(`<#${CHANNEL}>`);
    expect(said(i).content).toContain(`<t:${Math.floor(next / 1000)}:R>`);
    expect(said(i).content).not.toContain('@everyone');   // the server's name is not repeated
  });

  test('registering without one: America/New_York, as /daily has always promised, and nothing extra is stored', async () => {
    const i = await run();
    expect(said(i).content).toContain(`${dailyQuotes.DEFAULT_TIME_ZONE} time`);
    expect(saved()).toEqual({ 1: ['2'], [GUILD]: [CHANNEL] });
  });

  test('running it again with no zone takes the channel off (the toggle is kept)', async () => {
    await run({ timezone: 'Europe/London' });
    const second = await run();
    expect(saved()).toEqual({ 1: ['2'] });
    expect(said(second)).toEqual({ content: daily._internal.TEXT.removed(CHANNEL), allowedMentions: { parse: [] } });
  });

  test('running it again with a zone moves the channel to it and keeps it registered; the reply names the zone and the next delivery', async () => {
    await run({ timezone: 'Europe/London' });
    const second = await run({ timezone: 'asia/tokyo' });
    expect(saved()[GUILD]).toEqual([CHANNEL]);
    expect(saved()[dailyQuotes.SETTINGS_KEY]).toEqual([{ channel: CHANNEL, timeZone: 'Asia/Tokyo' }]);
    const next = dailyQuotes.nextDelivery(NOW, 'Asia/Tokyo');
    expect(said(second)).toEqual({ content: daily._internal.TEXT.changed(CHANNEL, 'Asia/Tokyo', 'Europe/London', next), allowedMentions: { parse: [] } });
    expect(said(second).content).toContain('Asia/Tokyo time now, instead of Europe/London time');
    expect(said(second).content).toContain(`<t:${Math.floor(next / 1000)}:R>`);
    expect(said(second).content).toContain(`<#${CHANNEL}>`);
    expect(said(second).content).not.toMatch(/no more daily quotations/);
  });

  test('moving it right after the day\'s quotation: the reply\'s next delivery is the one that is really coming, not a second one that day', async () => {
    const sixInNewYork = Date.UTC(2026, 11, 20, 11, 20);   // 06:20 in New York, 00:20 on the 21st in Auckland
    fs.writeFileSync('daily_list.json', JSON.stringify({ [GUILD]: [CHANNEL], [dailyQuotes.SETTINGS_KEY]: [{ channel: CHANNEL, lastSent: '2026-12-20' }] }));
    const i = await run({ timezone: 'Pacific/Auckland', at: sixInNewYork });
    expect(saved()[dailyQuotes.SETTINGS_KEY]).toEqual([{ channel: CHANNEL, timeZone: 'Pacific/Auckland', lastSent: '2026-12-21' }]);
    const tomorrowsSix = Date.UTC(2026, 11, 21, 17, 0);   // 06:00 on the 22nd in Auckland; the one of the 21st (17:00 UTC on the 20th) is held back
    expect(said(i).content).toContain(`<t:${tomorrowsSix / 1000}:R>`);
  });

  test('giving the zone it is on already is said plainly, and changes nothing', async () => {
    await run({ timezone: 'Europe/London' });
    const before = fs.readFileSync('daily_list.json', 'utf8');
    const second = await run({ timezone: 'EUROPE/london' });
    expect(fs.readFileSync('daily_list.json', 'utf8')).toBe(before);
    expect(said(second).content).toContain('Europe/London time, as before');
    expect(said(second).content).not.toContain('instead of');
  });

  test('a zone of only blanks is no zone at all; one with blanks around it is the zone', async () => {
    const first = await run({ timezone: '   ' });
    expect(said(first)).toEqual({ content: daily._internal.TEXT.added(CHANNEL, dailyQuotes.DEFAULT_TIME_ZONE, dailyQuotes.nextDelivery(NOW, dailyQuotes.DEFAULT_TIME_ZONE)), allowedMentions: { parse: [] } });
    const second = await run({ timezone: '  Asia/Kolkata\t' });
    expect(saved()[dailyQuotes.SETTINGS_KEY]).toEqual([{ channel: CHANNEL, timeZone: 'Asia/Kolkata' }]);
    expect(said(second).content).toContain('Asia/Kolkata time now, instead of');
  });

  test('an unknown zone is refused kindly, nothing is written, and what was typed is repeated safely', async () => {
    const typed = 'Mars/`Olympus`\n@everyone' + 'x'.repeat(80);
    const i = await run({ timezone: typed });
    expect(saved()).toEqual({ 1: ['2'] });
    const { content } = said(i);
    expect(content).toBe(daily._internal.TEXT.unknownZone(typed));
    expect(content).toMatch(/do not know a time zone/);
    expect(content.match(/`[A-Z][a-z]+\/[A-Za-z_]+`/g)).toHaveLength(2);   // two examples, no more
    // the line break and the backticks are gone (they could break the code span), and it is cut to 40 characters
    expect(content).toContain(`called \`Mars/'Olympus' @everyone${'x'.repeat(15)}…\`.`);
    expect(said(i).allowedMentions).toEqual({ parse: [] });
  });

  test.each([
    ['nothing but invisible characters', '\u200b\u200d\u2060', '`(nothing visible)`'],
    ['combining marks, which can pile up into a column of dots and strokes', `Mars${'\u0301\u0489'.repeat(20)}/Olympus`, '`Mars/Olympus`'],
    ['private-use characters', 'Mars\ue000\uf8ff/Olympus', '`Mars  /Olympus`'],
  ])('what it repeats back of an unknown zone is safe in a code span: %s', async (_, typed, repeated) => {
    const i = await run({ timezone: typed });
    expect(said(i).content).toContain(`called ${repeated}.`);
    expect(said(i).content).toBe(daily._internal.TEXT.unknownZone(typed));
    expect(saved()).toEqual({ 1: ['2'] });
  });

  test('a list that cannot be read is answered with an apology, not silence, and nothing is written', async () => {
    fs.writeFileSync('daily_list.json', '{not json');
    console.log.mockClear();
    const i = await run();
    expect(said(i)).toEqual({ content: daily._internal.TEXT.failed, allowedMentions: { parse: [] } });
    expect(fs.readFileSync('daily_list.json', 'utf8')).toBe('{not json');
    // one failure, one tagged line, which says where
    expect(console.log).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledTimes(1);
    const [line, ...more] = console.error.mock.calls[0];
    expect(line).toMatch(/^\[Daily\] .* for /);
    expect(line).toContain(': general');
    expect(more.join(' ')).not.toContain('\n');
  });

  test.each([
    ['a channel he may not post in', false, ['ViewChannel'], 'View Channel and Send Messages '],
    ['a channel he may not see', false, ['SendMessages'], 'View Channel and Send Messages '],
    ['a thread he may not post in', true, ['ViewChannel', 'SendMessages'], 'View Channel and Send Messages in Threads '],
  ])('registering %s warns that nothing will arrive', async (_, thread, granted, needs) => {
    const appPermissions = new PermissionsBitField(granted.map((name) => PermissionFlagsBits[name]));
    const i = await run({ appPermissions, channel: { name: 'here', isThread: () => thread } });
    expect(said(i).content).toContain('will receive a quotation');
    expect(said(i).content).toContain(`Grant me ${needs}`);
    const moved = await run({ timezone: 'Asia/Tokyo', appPermissions, channel: { name: 'here', isThread: () => thread } });
    expect(said(moved).content).toContain(`Grant me ${needs}`);
    const removed = await run({ appPermissions, channel: { name: 'here', isThread: () => thread } });
    expect(said(removed).content).not.toContain('Grant me');
  });

  test.each([
    ['a channel', false, ['ViewChannel', 'SendMessages']],
    ['a thread', true, ['ViewChannel', 'SendMessagesInThreads']],
  ])('registering %s he can post in carries no warning', async (_, thread, granted) => {
    const appPermissions = new PermissionsBitField(granted.map((name) => PermissionFlagsBits[name]));
    const i = await run({ appPermissions, channel: { name: 'here', isThread: () => thread } });
    expect(said(i).content).not.toContain('Grant me');
  });

  test('a list that cannot be written is answered with the apology too', async () => {
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    const i = await run();
    expect(said(i)).toEqual({ content: daily._internal.TEXT.failed, allowedMentions: { parse: [] } });
  });

  test('outside a server it does nothing but say where it works', async () => {
    const i = await run({ inGuild: () => false, guildId: null });
    expect(said(i)).toEqual({ content: daily._internal.TEXT.guildOnly, allowedMentions: { parse: [] } });
    expect(saved()).toEqual({ 1: ['2'] });
  });

  test('the timezone option suggests zones as you type, and nothing for any other option', async () => {
    const respond = jest.fn().mockResolvedValue();
    await daily.autocomplete({ options: { getFocused: () => ({ name: 'timezone', value: 'kolk' }) }, respond });
    expect(respond).toHaveBeenCalledWith([{ name: 'Asia/Kolkata', value: 'Asia/Kolkata' }]);
    await daily.autocomplete({ options: { getFocused: () => ({ name: 'other', value: 'kolk' }) }, respond });
    expect(respond).toHaveBeenLastCalledWith([]);
    await daily.autocomplete({ options: { getFocused: () => ({ name: 'timezone', value: 'a' }) }, respond });
    expect(respond.mock.calls.at(-1)[0]).toHaveLength(require('../commandReply').MAX_CHOICES);   // the same clamp as every other command's suggestions
  });

  test('loading the command writes nothing: the list is begun by the first registration, and by chester.js at start-up', async () => {
    fs.rmSync('daily_list.json');
    jest.isolateModules(() => { require('../commands/daily'); });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.existsSync('daily_list.json')).toBe(false);
  });

  test('the hour and the default zone it speaks of are the ones dailyQuotes uses, not copies of them', () => {
    jest.isolateModules(() => {
      jest.doMock('../dailyQuotes', () => ({ ...jest.requireActual('../dailyQuotes'), SEND_AT_HOUR: 9, DEFAULT_TIME_ZONE: 'Europe/Paris' }));
      const other = require('../commands/daily');
      jest.dontMock('../dailyQuotes');
      const json = other.data.toJSON();
      expect(json.description).toContain('at 9 ');
      expect(json.options[0].description).toContain("Whose 9 o'clock");
      expect(json.options[0].description).toContain('(default Europe/Paris)');
      expect(json.description + json.options[0].description).not.toMatch(/America\/New_York|\b6\b/);
      for (const text of [other._internal.TEXT.added(CHANNEL, 'Asia/Kolkata', null), other._internal.TEXT.changed(CHANNEL, 'Asia/Kolkata', 'Asia/Tokyo', null)]) {
        expect(text).toContain("every morning at 9 o'clock");
      }
    });
  });

  test('it is offered only in servers, to those who can manage messages by default, with an optional time zone', () => {
    const json = daily.data.toJSON();
    expect(json.contexts).toEqual([InteractionContextType.Guild]);
    expect(json.default_member_permissions).toBe(String(PermissionFlagsBits.ManageMessages));
    expect(json.description.length).toBeLessThanOrEqual(100);
    expect(json.description).not.toMatch(/EST/);
    const [zone] = json.options;
    const timeZones = require('../timeZones');
    expect(zone).toEqual(expect.objectContaining({ name: 'timezone', autocomplete: true, max_length: timeZones.MAX_ZONE_NAME_LENGTH }));
    expect(zone.required).toBeFalsy();
    expect(zone.description.length).toBeLessThanOrEqual(100);
    expect(zone.description).toContain(`${dailyQuotes.SEND_AT_HOUR} o'clock`);
    expect(zone.description).toContain(dailyQuotes.DEFAULT_TIME_ZONE);
    expect(json.description).toContain(`at ${dailyQuotes.SEND_AT_HOUR} `);
    const longest = Math.max(...timeZones.allZones().map((z) => z.length));
    expect(longest).toBeLessThanOrEqual(timeZones.MAX_ZONE_NAME_LENGTH);
  });
});
