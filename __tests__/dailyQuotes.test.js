'use strict';

/**
 * The daily quotation: the list in daily_list.json (old entries included), the zone arithmetic, and the
 * job driven by a fake clock across several time zones, DST days, a skipped day and restarts.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const daily = require('../dailyQuotes');
const engagement = require('../engagement');
const { MAX_CHOICES } = require('../commandReply');
const zones = require('../timeZones');

const {
  DEFAULT_TIME_ZONE, SETTINGS_KEY, SEND_AT_HOUR, SEND_AT_MINUTES, RUN_EVERY_MINUTES,
  localClock, isDue, nextDelivery, channelsOf, toggleChannel, claimDueChannels, pickQuote, createDailyJob, readList,
} = daily;
const { canonicalZone, suggestZones } = zones;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STEP = RUN_EVERY_MINUTES * MINUTE;
const TOKEN = 'SECRET-INTERACTION-TOKEN';
const G1 = '668868202721312798';   // the server the file has always been seeded with
const C1 = '668868203195400234';
const G2 = '300000000000000002';
const id = (n) => String(400000000000000000n + BigInt(n));
const discordError = (code, message) => Object.assign(new Error(message), { code });

// The job is run every 15 minutes over days of fake time, with real file writes each run: a few hundred
// runs, which take longer than Jest's default 5 s when the whole suite is loading the machine.
jest.setTimeout(30_000);

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-daily-job-')); });
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

const listFile = () => path.join(dir, 'daily_list.json');
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * A job over `list`, with channels that record when (by the fake clock) they were sent to.
 * `zones`: channel id -> its zone, for reading the local time of each send.
 */
function harness(list, { quotes = ['## “The way to love anything is to realize that it may be lost.”'], missing = [] } = {}) {
  writeJson(listFile(), list);
  const quotesFile = path.join(dir, 'quotes.json');
  writeJson(quotesFile, quotes);
  let t = 0;
  const sends = new Map();   // channel id -> [times]
  const cache = new Map();
  for (const ids of Object.values(list)) {
    if (!Array.isArray(ids)) continue;
    for (const c of ids) {
      if (typeof c !== 'string' || missing.includes(c)) continue;
      cache.set(c, { id: c, send: jest.fn(async () => { sends.set(c, [...(sends.get(c) ?? []), t]); return {}; }) });
    }
  }
  const log = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const client = { isReady: () => true, channels: { cache, fetch: jest.fn(async () => { throw discordError(10003, 'Unknown Channel'); }) } };
  const make = () => createDailyJob({ client, file: listFile(), quotesFile, now: () => t, log, random: () => 0 });
  let job = make();
  return {
    client, cache, log, sends,
    at: (when) => { t = when; },
    run: () => job.run(),
    restart: () => { job = make(); },
    /** Runs the job every 15 minutes from `from` up to (not including) `to`. */
    async every(from, to) {
      for (let when = from; when < to; when += STEP) { t = when; await job.run(); }
    },
    logged: () => [...log.log.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls],
  };
}

describe('the local clock and when a channel is due', () => {
  test('local date and minutes, in whole-hour, half-hour and quarter-hour zones', () => {
    const t = Date.UTC(2026, 11, 20, 0, 30);
    expect(localClock(t, 'Asia/Kolkata')).toEqual({ date: '2026-12-20', minutes: SEND_AT_MINUTES });          // +05:30
    expect(localClock(t, 'Asia/Kathmandu')).toEqual({ date: '2026-12-20', minutes: 6 * 60 + 15 });          // +05:45
    expect(localClock(t, 'America/New_York')).toEqual({ date: '2026-12-19', minutes: 19 * 60 + 30 });       // -05:00
  });

  test('due from 06:00 for an hour, once a day; never late in the day', () => {
    const six = Date.UTC(2026, 11, 20, 11, 0);   // 06:00 in New York
    expect(isDue(six - MINUTE, 'America/New_York', null)).toBe(false);
    expect(isDue(six, 'America/New_York', null)).toBe(true);
    expect(isDue(six + 59 * MINUTE, 'America/New_York', null)).toBe(true);
    expect(isDue(six + HOUR, 'America/New_York', null)).toBe(false);          // 07:00: an hour has passed
    expect(isDue(six + 9 * HOUR, 'America/New_York', null)).toBe(false);      // 3 pm: no stale "morning" quotation
    expect(isDue(six, 'America/New_York', '2026-12-20')).toBe(false);         // sent already today
    expect(isDue(six, 'America/New_York', '2026-12-19')).toBe(true);
  });

  test('a day whose clocks jump over 06:00 still gets one, just after the jump; one that repeats 06:00 gets only one', () => {
    // A made-up zone: on this day the clock jumps from 05:30 straight to 07:10 (over the whole hour after 06:00) at real
    // time JUMP, and later falls back from 07:20 to 06:10.
    const JUMP = 1_000 * HOUR;
    const BACK = JUMP + 10 * MINUTE;
    const clock = (t) => {
      const real = 5 * 60 + 30 + (t - JUMP) / MINUTE;   // local minutes, had nothing jumped
      if (t < JUMP) return { date: 'D', minutes: real };
      if (t < BACK) return { date: 'D', minutes: real + 100 };
      return { date: 'D', minutes: real + 100 - 70 };
    };
    expect(isDue(JUMP - MINUTE, 'X', null, clock)).toBe(false);   // 05:29
    expect(isDue(JUMP, 'X', null, clock)).toBe(true);             // 07:10, and an hour ago it was before 06:00
    expect(isDue(JUMP + 59 * MINUTE, 'X', null, clock)).toBe(true);
    expect(isDue(JUMP + HOUR, 'X', null, clock)).toBe(false);     // an hour after the jump: too late
    expect(isDue(BACK + MINUTE, 'X', 'D', clock)).toBe(false);    // 06:00 to 07:00 again: that day has had its quotation
  });

  test('the next delivery for a channel registered now', () => {
    const evening = Date.UTC(2026, 11, 20, 20, 7);
    expect(nextDelivery(evening, 'Asia/Kolkata')).toBe(Date.UTC(2026, 11, 21, 0, 30));
    expect(nextDelivery(evening, 'America/New_York')).toBe(Date.UTC(2026, 11, 21, 11, 0));
    // registered at 06:20 New York time: the next run, since this morning's is still due
    expect(nextDelivery(Date.UTC(2026, 11, 20, 11, 20), 'America/New_York')).toBe(Date.UTC(2026, 11, 20, 11, 30));
  });
});

describe('time zone names', () => {
  test('a known zone in any case is stored in the usual spelling; an unknown one is refused', () => {
    expect(canonicalZone('america/chicago')).toBe('America/Chicago');
    expect(canonicalZone('  Asia/Kolkata ')).toBe('Asia/Kolkata');
    expect(canonicalZone('utc')).toBe('UTC');
    expect(canonicalZone('Mars/Olympus')).toBeNull();
    expect(canonicalZone('')).toBeNull();
    expect(canonicalZone(null)).toBeNull();
  });

  test('suggestions: the common zones, the default first, before anything is typed; then those containing it', () => {
    const none = suggestZones('');
    expect(none[0]).toBe(DEFAULT_TIME_ZONE);
    expect(none.length).toBeLessThanOrEqual(MAX_CHOICES);
    expect(suggestZones('kolk')).toEqual(['Asia/Kolkata']);
    expect(suggestZones('new york')).toContain('America/New_York');
    expect(suggestZones('a').length).toBe(MAX_CHOICES);
    for (const z of suggestZones('america')) expect(canonicalZone(z)).toBe(z);
  });
});

describe('the list in daily_list.json', () => {
  test('an old list (channels only) reads as before: each channel on the default zone, never sent one', () => {
    expect(channelsOf({ [G1]: [C1] })).toEqual([{ guildId: G1, channelId: C1, timeZone: DEFAULT_TIME_ZONE, lastSent: null }]);
  });

  test('only keys that are server ids are read as lists of channels', () => {
    expect(channelsOf({ notAServer: [C1], 12: [C1], [G2]: [id(1)], [SETTINGS_KEY]: [{ channel: id(2), timeZone: 'Asia/Tokyo' }] }))
      .toEqual([{ guildId: G2, channelId: id(1), timeZone: DEFAULT_TIME_ZONE, lastSent: null }]);
  });

  test('registering with a zone keeps the old shape, and every value stays a list an older reader can walk', async () => {
    writeJson(listFile(), { [G1]: [C1] });
    expect(await toggleChannel({ file: listFile(), guildId: G2, channelId: id(1), timeZone: 'Asia/Kolkata' }))
      .toEqual({ result: 'added', timeZone: 'Asia/Kolkata' });
    expect(await toggleChannel({ file: listFile(), guildId: G2, channelId: id(2) }))
      .toEqual({ result: 'added', timeZone: DEFAULT_TIME_ZONE });
    const data = readJson(listFile());
    expect(data[G1]).toEqual([C1]);                       // the old registration is untouched
    expect(data[G2]).toEqual([id(1), id(2)]);
    expect(data[SETTINGS_KEY]).toEqual([{ channel: id(1), timeZone: 'Asia/Kolkata' }]);
    expect(Object.values(data).every(Array.isArray)).toBe(true);
    for (const channels of Object.values(data)) for (const c of channels) expect(['string', 'object']).toContain(typeof c);
  });

  test('running it again, with no zone, takes the channel off, with its settings, and says which zone it was in', async () => {
    writeJson(listFile(), { [G1]: [C1], [G2]: [id(1)], [SETTINGS_KEY]: [{ channel: id(1), timeZone: 'Europe/London', lastSent: '2026-12-19' }] });
    expect(await toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) }))
      .toEqual({ result: 'removed', timeZone: 'Europe/London' });
    expect(readJson(listFile())).toEqual({ [G1]: [C1] });
  });

  test('registering a channel drops any setting an older bot left behind for it, so the zone reported is the zone used', async () => {
    writeJson(listFile(), { [G1]: [C1], [SETTINGS_KEY]: [{ channel: id(1), timeZone: 'Europe/London', lastSent: '2026-12-20' }, { channel: C1, timeZone: 'Asia/Tokyo' }] });
    expect(await toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) })).toEqual({ result: 'added', timeZone: DEFAULT_TIME_ZONE });
    expect(readJson(listFile())[SETTINGS_KEY]).toEqual([{ channel: C1, timeZone: 'Asia/Tokyo' }]);
    expect(channelsOf(readJson(listFile())).find((c) => c.channelId === id(1))).toEqual({ guildId: G2, channelId: id(1), timeZone: DEFAULT_TIME_ZONE, lastSent: null });
    // with a zone given, the old entry is replaced, not merged: the old day is not carried into the new registration
    writeJson(listFile(), { [G1]: [C1], [SETTINGS_KEY]: [{ channel: id(2), timeZone: 'Europe/London', lastSent: '2026-12-20' }] });
    expect(await toggleChannel({ file: listFile(), guildId: G2, channelId: id(2), timeZone: 'Asia/Kolkata' })).toEqual({ result: 'added', timeZone: 'Asia/Kolkata' });
    expect(readJson(listFile())[SETTINGS_KEY]).toEqual([{ channel: id(2), timeZone: 'Asia/Kolkata' }]);
  });

  test('a list that cannot be understood is never written over', async () => {
    fs.writeFileSync(listFile(), '{"668868202721312798": ["66886');
    await expect(toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) })).rejects.toThrow();
    expect(fs.readFileSync(listFile(), 'utf8')).toBe('{"668868202721312798": ["66886');
    fs.writeFileSync(listFile(), '[1, 2]');
    await expect(readList(listFile())).rejects.toThrow(/does not hold a list/);
  });

  test('a list that cannot be read (not merely missing) is refused, not taken for an empty one and overwritten', async () => {
    writeJson(listFile(), { [G1]: [C1] });
    jest.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    await expect(toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) })).rejects.toThrow('EACCES');
    expect(readJson(listFile())).toEqual({ [G1]: [C1] });
  });

  test('a list saved by an editor that adds a byte-order mark is still read', async () => {
    fs.writeFileSync(listFile(), String.fromCharCode(0xFEFF) + JSON.stringify({ [G1]: [C1] }));
    expect(await readList(listFile())).toEqual({ [G1]: [C1] });
  });

  test('a list that is not there yet is begun', async () => {
    await toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) });
    expect(readJson(listFile())).toEqual({ [G2]: [id(1)] });
  });
});

describe('the job', () => {
  const DAY = 24 * HOUR;
  const START = Date.UTC(2026, 11, 20, 0, 0);

  test('across zones (whole-hour, half-hour, quarter-hour, old entries): once a day each, at 06:00 local', async () => {
    const zones = { [C1]: DEFAULT_TIME_ZONE, [id(1)]: 'America/Chicago', [id(2)]: 'Asia/Kolkata', [id(3)]: 'Asia/Kathmandu', [id(4)]: 'Australia/Lord_Howe' };
    const h = harness({
      [G1]: [C1],   // an old entry, with no settings
      [G2]: [id(1), id(2), id(3), id(4)],
      [SETTINGS_KEY]: [1, 2, 3, 4].map((n) => ({ channel: id(n), timeZone: zones[id(n)] })),
    });
    await h.every(START, START + 3 * DAY);
    for (const [channel, zone] of Object.entries(zones)) {
      const times = h.sends.get(channel) ?? [];
      const local = times.map((t) => localClock(t, zone));
      expect({ channel, minutes: local.map((c) => c.minutes) }).toEqual({ channel, minutes: Array(local.length).fill(SEND_AT_MINUTES) });
      expect(new Set(local.map((c) => c.date)).size).toBe(local.length);   // never twice in one local day
      expect(local.length).toBeGreaterThanOrEqual(2);
    }
    expect(readJson(listFile())[G1]).toEqual([C1]);   // the old entry is still registered as it was
    const sent = h.cache.get(id(2)).send.mock.calls[0][0];
    expect(sent).toEqual({ content: expect.stringContaining('The way to love anything'), allowedMentions: { parse: [] } });
  });

  test.each([
    ['spring forward', Date.UTC(2026, 2, 7, 0, 0)],
    ['fall back', Date.UTC(2026, 9, 31, 0, 0)],
  ])('New York, a DST change day (%s): one quotation each day, at 06:00 local', async (_, from) => {
    const h = harness({ [G1]: [C1] });
    await h.every(from, from + 3 * DAY);
    const local = h.sends.get(C1).map((t) => localClock(t, DEFAULT_TIME_ZONE));
    expect(local.map((c) => c.minutes)).toEqual([SEND_AT_MINUTES, SEND_AT_MINUTES, SEND_AT_MINUTES]);
    expect(new Set(local.map((c) => c.date)).size).toBe(3);
  });

  test('a zone that skipped a whole day (Samoa, 30 December 2011): nothing that day, and the others as usual', async () => {
    const h = harness({ [G2]: [id(1)], [SETTINGS_KEY]: [{ channel: id(1), timeZone: 'Pacific/Apia' }] });
    await h.every(Date.UTC(2011, 11, 27, 0, 0), Date.UTC(2012, 0, 2, 0, 0));
    const dates = h.sends.get(id(1)).map((t) => localClock(t, 'Pacific/Apia').date);
    expect(dates).not.toContain('2011-12-30');
    expect(dates).toEqual(expect.arrayContaining(['2011-12-29', '2011-12-31', '2012-01-01']));
    expect(new Set(dates).size).toBe(dates.length);
  });

  test('a restart in the middle of the window does not send a second one; the day is written down before sending', async () => {
    const six = Date.UTC(2026, 11, 20, 11, 0);
    const h = harness({ [G1]: [C1] });
    h.at(six + 15 * MINUTE);
    await h.run();
    expect(readJson(listFile())[SETTINGS_KEY]).toEqual([{ channel: C1, lastSent: '2026-12-20' }]);
    h.restart();
    h.at(six + 30 * MINUTE);
    await h.run();
    h.at(six + 45 * MINUTE);
    await h.run();
    expect(h.sends.get(C1)).toHaveLength(1);
  });

  test('a restart outside the window (3 pm) sends nothing until the next morning', async () => {
    const six = Date.UTC(2026, 11, 20, 11, 0);
    const h = harness({ [G1]: [C1] });
    h.restart();
    await h.every(six + 9 * HOUR, six + 24 * HOUR);
    expect(h.sends.get(C1)).toBeUndefined();
    h.at(six + 24 * HOUR);
    await h.run();
    expect(h.sends.get(C1)).toHaveLength(1);
  });

  test('a channel that fails, or is gone, does not stop the others, and nothing but one line is logged, no token', async () => {
    const six = Date.UTC(2026, 11, 20, 11, 0);
    const h = harness({ [G1]: [C1, id(1), id(2)] }, { missing: [id(2)] });
    h.cache.get(C1).send.mockRejectedValue(Object.assign(new Error('Missing Permissions\nbody'), {
      url: `https://discord.com/api/v10/webhooks/1/${TOKEN}`, code: 50013,
    }));
    h.at(six);
    expect(await h.run()).toEqual({ due: 3, sent: 1, failed: 2 });
    expect(h.sends.get(id(1))).toHaveLength(1);
    const logged = h.logged();
    expect(logged.flat().every((x) => typeof x === 'string')).toBe(true);
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
    expect(JSON.stringify(logged)).toMatch(/Missing Permissions/);
    expect(JSON.stringify(logged)).not.toMatch(/body/);
    expect(JSON.stringify(logged)).toMatch(new RegExp(`Channel ${id(2)} was not found`));
  });

  test('if the day cannot be written down, nothing is sent (never twice is the promise kept)', async () => {
    const h = harness({ [G1]: [C1] });
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    h.at(Date.UTC(2026, 11, 20, 11, 0));
    expect(await h.run()).toBeNull();
    expect(h.sends.get(C1)).toBeUndefined();
  });

  test('before the client is ready nothing is looked at or marked', async () => {
    const h = harness({ [G1]: [C1] });
    h.client.isReady = () => false;
    h.at(Date.UTC(2026, 11, 20, 11, 0));
    expect(await h.run()).toBeNull();
    expect(readJson(listFile())[SETTINGS_KEY]).toBeUndefined();
  });

  test('a damaged list: the job logs one line and sends nothing; the file is left as it was', async () => {
    const h = harness({ [G1]: [C1] });
    fs.writeFileSync(listFile(), '{oops');
    h.at(Date.UTC(2026, 11, 20, 11, 0));
    expect(await h.run()).toBeNull();
    expect(fs.readFileSync(listFile(), 'utf8')).toBe('{oops');
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringMatching(/could not be prepared/));   // through the once-an-hour complainer: a warning
  });

  test('a stored zone that is not valid (edited by hand) falls back to the default rather than stopping the job', async () => {
    const h = harness({ [G1]: [C1], [SETTINGS_KEY]: [{ channel: C1, timeZone: 'Mars/Olympus' }] });
    h.at(Date.UTC(2026, 11, 20, 11, 0));   // 06:00 New York
    await h.run();
    expect(h.sends.get(C1)).toHaveLength(1);
  });

  test('/daily and the job never write over each other', async () => {
    const h = harness({ [G1]: [C1] });
    h.at(Date.UTC(2026, 11, 20, 11, 0));
    await Promise.all([h.run(), toggleChannel({ file: listFile(), guildId: G2, channelId: id(9), timeZone: 'Europe/London' })]);
    const data = readJson(listFile());
    expect(data[G2]).toEqual([id(9)]);
    expect(data[SETTINGS_KEY]).toEqual(expect.arrayContaining([
      { channel: C1, lastSent: '2026-12-20' }, { channel: id(9), timeZone: 'Europe/London' },
    ]));
  });
});

describe('the schedule', () => {
  test('06:00 is written once: the hour and the minutes agree, and the cron schedule is the run interval', () => {
    expect(SEND_AT_MINUTES).toBe(SEND_AT_HOUR * 60);
    expect(60 % RUN_EVERY_MINUTES).toBe(0);   // the runs fall on the same minutes of every hour, which nextDelivery assumes
    expect(daily.CRON_SCHEDULE).toBe(`*/${RUN_EVERY_MINUTES} * * * *`);
    expect(daily.WINDOW_MS).toBe(HOUR);
  });

  test('the next delivery honours a day already sent: it is the day after', () => {
    const t = Date.UTC(2026, 11, 20, 11, 20);   // 00:20 on 21 December in Auckland (summer time, UTC+13)
    expect(nextDelivery(t, 'Pacific/Auckland')).toBe(Date.UTC(2026, 11, 20, 17, 0));
    expect(nextDelivery(t, 'Pacific/Auckland', '2026-12-21')).toBe(Date.UTC(2026, 11, 21, 17, 0));
  });
});

describe('moving a registered channel to another zone', () => {
  const SIX_NY = Date.UTC(2026, 11, 20, 11, 0);   // 06:00 in New York on 20 December
  const DAY = 24 * HOUR;
  const firstTick = (t) => Math.ceil(t / STEP) * STEP;
  const move = (channelId, timeZone, at, guildId = G1) => toggleChannel({ file: listFile(), guildId, channelId, timeZone, now: () => at });

  test('a zone given for a channel that is registered moves it and keeps it registered, with everything else as it was', async () => {
    writeJson(listFile(), {
      [G1]: [C1], [G2]: [id(1), id(2)],
      [SETTINGS_KEY]: [{ channel: id(1), timeZone: 'Europe/London', lastSent: '2026-12-19' }, { channel: id(2), timeZone: 'Asia/Tokyo', lastSent: '2026-12-20' }],
    });
    expect(await move(id(1), 'Asia/Kolkata', SIX_NY, G2))
      .toEqual({ result: 'changed', timeZone: 'Asia/Kolkata', was: 'Europe/London', lastSent: '2026-12-19' });
    expect(readJson(listFile())).toEqual({
      [G1]: [C1], [G2]: [id(1), id(2)],
      [SETTINGS_KEY]: [{ channel: id(1), timeZone: 'Asia/Kolkata', lastSent: '2026-12-19' }, { channel: id(2), timeZone: 'Asia/Tokyo', lastSent: '2026-12-20' }],
    });
  });

  test('a channel registered long ago (no settings) is on the default zone until moved; a stored zone nobody knows counts as the default', async () => {
    writeJson(listFile(), { [G1]: [C1], [G2]: [id(1)], [SETTINGS_KEY]: [{ channel: id(1), timeZone: 'Mars/Olympus' }] });
    expect(await move(C1, 'Asia/Tokyo', SIX_NY)).toEqual({ result: 'changed', timeZone: 'Asia/Tokyo', was: DEFAULT_TIME_ZONE, lastSent: null });
    expect(await move(id(1), 'Europe/Paris', SIX_NY, G2)).toEqual({ result: 'changed', timeZone: 'Europe/Paris', was: DEFAULT_TIME_ZONE, lastSent: null });
    expect(readJson(listFile())[SETTINGS_KEY]).toEqual([{ channel: id(1), timeZone: 'Europe/Paris' }, { channel: C1, timeZone: 'Asia/Tokyo' }]);
  });

  test('right after the 06:00 quotation, a move to a zone that is already on the next date does not bring a second one that day', async () => {
    const h = harness({ [G1]: [C1] });
    h.at(SIX_NY);
    await h.run();
    expect(h.sends.get(C1)).toEqual([SIX_NY]);
    const moved = SIX_NY + 20 * MINUTE;   // 06:20 in New York; in Auckland it is already 00:20 on 21 December
    expect(localClock(moved, 'Pacific/Auckland').date).toBe('2026-12-21');   // what makes the case: the two zones are on different dates
    expect(await move(C1, 'Pacific/Auckland', moved)).toEqual({ result: 'changed', timeZone: 'Pacific/Auckland', was: DEFAULT_TIME_ZONE, lastSent: '2026-12-21' });
    await h.every(firstTick(moved), SIX_NY + 3 * DAY);
    // 06:00 in Auckland on the 21st (17:00 UTC on the 20th) is held back: the day had its quotation. Then one a day, at 06:00 Auckland time.
    expect(h.sends.get(C1)).toEqual([SIX_NY, Date.UTC(2026, 11, 21, 17, 0), Date.UTC(2026, 11, 22, 17, 0)]);
  });

  test.each([
    ['06:00 there is still to come', 'America/Chicago', [Date.UTC(2026, 11, 20, 12, 0), Date.UTC(2026, 11, 21, 12, 0)]],
    ['06:00 there has gone by (no stale morning quotation)', 'Europe/London', [Date.UTC(2026, 11, 21, 6, 0), Date.UTC(2026, 11, 22, 6, 0)]],
  ])('before the 06:00 quotation of the day, a move to a zone where %s sends one a day from there on, as if registered there', async (_, zone, expected) => {
    const h = harness({ [G1]: [C1], [SETTINGS_KEY]: [{ channel: C1, timeZone: DEFAULT_TIME_ZONE, lastSent: '2026-12-19' }] });
    const moved = SIX_NY - HOUR;   // 05:00 in New York, and the 20th has had nothing yet
    expect((await move(C1, zone, moved)).lastSent).toBe('2026-12-19');   // the earlier day is left alone
    await h.every(firstTick(moved), Date.UTC(2026, 11, 22, 12, 0));
    expect(h.sends.get(C1)).toEqual(expected);
  });

  test('a move to the zone it is on already changes nothing, and does not bring a second quotation that day', async () => {
    const h = harness({ [G1]: [C1] });
    h.at(SIX_NY);
    await h.run();
    const moved = SIX_NY + 20 * MINUTE;
    expect(await move(C1, DEFAULT_TIME_ZONE, moved)).toEqual({ result: 'changed', timeZone: DEFAULT_TIME_ZONE, was: DEFAULT_TIME_ZONE, lastSent: '2026-12-20' });
    expect(readJson(listFile())[SETTINGS_KEY]).toEqual([{ channel: C1, timeZone: DEFAULT_TIME_ZONE, lastSent: '2026-12-20' }]);
    await h.every(firstTick(moved), SIX_NY + 2 * DAY - HOUR);
    expect(h.sends.get(C1)).toEqual([SIX_NY, SIX_NY + DAY]);
  });

  test('a zone given for a channel that is not registered registers it, as before; none given for one that is takes it off', async () => {
    expect(await move(C1, 'Asia/Tokyo', SIX_NY)).toEqual({ result: 'added', timeZone: 'Asia/Tokyo' });
    expect(await toggleChannel({ file: listFile(), guildId: G1, channelId: C1, now: () => SIX_NY })).toEqual({ result: 'removed', timeZone: 'Asia/Tokyo' });
    expect(readJson(listFile())).toEqual({});
  });
});

describe('writing the list', () => {
  const tmp = () => `${listFile()}.tmp`;

  test('is flushed to disk before it is renamed into place, through a temporary file nothing is left of afterwards', async () => {
    writeJson(listFile(), { [G1]: [C1] });
    fs.writeFileSync(tmp(), 'left by a crash');
    const fsync = jest.spyOn(fs, 'fsyncSync');
    const atomically = jest.spyOn(engagement, 'writeFileAtomically');
    await toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) });
    expect(atomically).toHaveBeenCalledTimes(1);
    expect(atomically).toHaveBeenCalledWith(listFile(), JSON.stringify({ [G1]: [C1], [G2]: [id(1)] }));
    expect(fsync).toHaveBeenCalledTimes(1);
    expect(readJson(listFile())).toEqual({ [G1]: [C1], [G2]: [id(1)] });
    expect(fs.existsSync(tmp())).toBe(false);
  });

  test('a rename that fails removes the temporary file, leaves the list as it was, and is reported', async () => {
    writeJson(listFile(), { [G1]: [C1] });
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) })).rejects.toThrow('disk full');
    expect(fs.existsSync(tmp())).toBe(false);
    expect(readJson(listFile())).toEqual({ [G1]: [C1] });
  });

  test('a write that stops half-way removes what it wrote, and the list is as it was', async () => {
    writeJson(listFile(), { [G1]: [C1] });
    jest.spyOn(fs, 'writeSync').mockImplementationOnce(() => 0);   // a write that makes no progress
    await expect(toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) })).rejects.toThrow(/wrote 0 of \d+ bytes/);
    expect(fs.existsSync(tmp())).toBe(false);
    expect(readJson(listFile())).toEqual({ [G1]: [C1] });
  });

  test('a change that fails does not stop the ones queued behind it', async () => {
    fs.writeFileSync(listFile(), '{oops');
    const other = path.join(dir, 'other_list.json');
    const first = toggleChannel({ file: listFile(), guildId: G2, channelId: id(1) });
    const second = toggleChannel({ file: other, guildId: G2, channelId: id(2) });
    await expect(first).rejects.toThrow();
    await expect(second).resolves.toEqual({ result: 'added', timeZone: DEFAULT_TIME_ZONE });
    await expect(toggleChannel({ file: other, guildId: G2, channelId: id(3) })).resolves.toEqual({ result: 'added', timeZone: DEFAULT_TIME_ZONE });
  });
});

describe('claiming the channels that are due', () => {
  const SIX_NY = Date.UTC(2026, 11, 20, 11, 0);
  const quotesPath = () => path.join(dir, 'quotes.json');
  const claim = (t, extra = {}) => claimDueChannels({ t, file: listFile(), quotesFile: quotesPath(), ...extra });
  const many = (n) => Array.from({ length: n }, (_, i) => id(100 + i));

  test('returns them with the quotations, after writing their day down; nothing due returns no quotations and leaves the list alone', async () => {
    writeJson(listFile(), { [G1]: [C1], [G2]: [id(1)], [SETTINGS_KEY]: [{ channel: id(1), timeZone: 'Asia/Kolkata' }] });
    writeJson(quotesPath(), ['one', 'two']);
    const before = fs.readFileSync(listFile(), 'utf8');
    expect(await claim(SIX_NY - HOUR)).toEqual({ due: [], quotes: null });
    expect(fs.readFileSync(listFile(), 'utf8')).toBe(before);
    const { due, quotes } = await claim(SIX_NY);   // 06:00 in New York, 16:30 in Kolkata
    expect(due).toEqual([{ guildId: G1, channelId: C1, timeZone: DEFAULT_TIME_ZONE, lastSent: null }]);
    expect(quotes).toEqual(['one', 'two']);
    expect(readJson(listFile())[SETTINGS_KEY]).toEqual([{ channel: id(1), timeZone: 'Asia/Kolkata' }, { channel: C1, lastSent: '2026-12-20' }]);
  });

  test('the quotations are read only when something is due, and before any day is marked', async () => {
    writeJson(listFile(), { [G1]: [C1] });
    expect(await claim(SIX_NY - HOUR)).toEqual({ due: [], quotes: null });   // no library at all: nothing to read, nothing wrong
    await expect(claim(SIX_NY)).rejects.toThrow();                          // due, and the library is not there
    expect(readJson(listFile())).toEqual({ [G1]: [C1] });                    // no day was burned
    writeJson(quotesPath(), []);
    await expect(claim(SIX_NY)).rejects.toThrow(/holds no quotations/);
    expect(readJson(listFile())).toEqual({ [G1]: [C1] });
    writeJson(quotesPath(), ['one']);
    expect((await claim(SIX_NY)).due).toHaveLength(1);
  });

  test('asks the clock once for each zone and moment, however many channels there are, marking the days included', async () => {
    writeJson(listFile(), { [G1]: many(5) });
    writeJson(quotesPath(), ['one']);
    localClock(SIX_NY, DEFAULT_TIME_ZONE);   // the formatter of the zone exists already
    const formatted = jest.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    expect((await claim(SIX_NY)).due).toHaveLength(5);
    expect(formatted).toHaveBeenCalledTimes(2);   // now, and an hour ago
    writeJson(listFile(), { [G1]: many(5), [G2]: many(5).map((c) => String(BigInt(c) + 1000n)), [SETTINGS_KEY]: many(5).map((c) => ({ channel: String(BigInt(c) + 1000n), timeZone: 'Europe/London' })) });
    formatted.mockClear();
    await claim(Date.UTC(2026, 11, 21, 6, 0));   // 06:00 in London, 01:00 in New York: only the London channels are due
    expect(formatted).toHaveBeenCalledTimes(3);   // New York: now (01:00, too early to look further); London: now and an hour ago
  });

  test('looks each channel\'s settings up in a map made once, not by searching the list for every channel', async () => {
    const channels = many(300);
    writeJson(listFile(), { [G1]: channels, [SETTINGS_KEY]: channels.slice(0, 150).map((channel) => ({ channel, timeZone: DEFAULT_TIME_ZONE })) });
    writeJson(quotesPath(), ['one']);
    const find = jest.spyOn(Array.prototype, 'find');
    const { due } = await claim(SIX_NY);
    const searches = find.mock.calls.length;
    find.mockRestore();
    expect(due).toHaveLength(300);
    expect(searches).toBeLessThan(10);   // a search for each of the 300 channels, and again to mark it, would be 600
    expect(readJson(listFile())[SETTINGS_KEY]).toHaveLength(300);
  });

  test('says once, through the complainer it is given, that a stored zone is not one', async () => {
    writeJson(listFile(), { [G1]: [C1], [SETTINGS_KEY]: [{ channel: C1, timeZone: 'Mars/\u001b[31mOlympus\nsecond line' }] });
    writeJson(quotesPath(), ['one']);
    const complain = jest.fn();
    await claim(SIX_NY, { complain });
    expect(complain).toHaveBeenCalledTimes(1);
    const [key, message, at] = complain.mock.calls[0];
    expect(key).toBe(`zone:${C1}`);
    expect(message).toBe(`[Daily] Channel ${C1} is listed with the time zone "Mars/ [31mOlympus", which is not one; it is on ${DEFAULT_TIME_ZONE} instead.`);
    expect(at).toBe(SIX_NY);
  });

  test('a quotation is picked by the random number, and a number that is no place in the list picks the first or the last', () => {
    const quotes = ['a', 'b', 'c'];
    expect(pickQuote(quotes, () => 0)).toBe('a');
    expect(pickQuote(quotes, () => 0.5)).toBe('b');
    expect(pickQuote(quotes, () => 0.999)).toBe('c');
    expect(pickQuote(quotes, () => 1)).toBe('c');       // a source that can return 1 would name the place after the last
    expect(pickQuote(quotes, () => NaN)).toBe('a');
    expect(pickQuote(quotes, () => -0.5)).toBe('a');
  });
});

describe('the job: what it reads, what it says, and which channels it gives up on', () => {
  const SIX_NY = Date.UTC(2026, 11, 20, 11, 0);
  const quotesPath = () => path.join(dir, 'quotes.json');

  test('the library of quotations is read only when a channel is due; a damaged one burns no day, and the next run sends', async () => {
    const h = harness({ [G1]: [C1] });
    const read = jest.spyOn(fs.promises, 'readFile');
    const libraryReads = () => read.mock.calls.filter(([file]) => file === quotesPath()).length;
    h.at(SIX_NY - HOUR);
    expect(await h.run()).toEqual({ due: 0, sent: 0, failed: 0 });
    expect(libraryReads()).toBe(0);
    fs.rmSync(quotesPath());
    h.at(SIX_NY - 45 * MINUTE);
    expect(await h.run()).toEqual({ due: 0, sent: 0, failed: 0 });   // nothing is due, so a missing library is no trouble
    expect(h.log.warn).not.toHaveBeenCalled();
    h.at(SIX_NY);
    expect(await h.run()).toBeNull();                                // due, and no library
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringMatching(/could not be prepared/));
    expect(readJson(listFile())[SETTINGS_KEY]).toBeUndefined();      // the day was not marked
    writeJson(quotesPath(), ['“Back again.”']);
    h.at(SIX_NY + 15 * MINUTE);
    expect(await h.run()).toEqual({ due: 1, sent: 1, failed: 0 });
    expect(h.sends.get(C1)).toEqual([SIX_NY + 15 * MINUTE]);
  });

  test('a broken list is complained about once an hour, not at every run', async () => {
    const h = harness({ [G1]: [C1] });
    fs.writeFileSync(listFile(), '{oops');
    await h.every(SIX_NY, SIX_NY + 2 * HOUR);   // eight runs
    expect(h.log.warn).toHaveBeenCalledTimes(2);
    expect(h.log.error).not.toHaveBeenCalled();
  });

  test('a stored zone that is not one is said so once an hour, and the channel is on the default zone meanwhile', async () => {
    const h = harness({ [G1]: [C1], [SETTINGS_KEY]: [{ channel: C1, timeZone: 'Mars/Olympus' }] });
    await h.every(SIX_NY, SIX_NY + HOUR);   // four runs: the first one sends
    expect(h.sends.get(C1)).toEqual([SIX_NY]);
    const said = h.log.warn.mock.calls.map(([line]) => line).filter((line) => line.includes('Mars/Olympus'));
    expect(said).toEqual([`[Daily] Channel ${C1} is listed with the time zone "Mars/Olympus", which is not one; it is on ${DEFAULT_TIME_ZONE} instead.`]);
  });

  test('a channel that does not exist (Unknown Channel) is taken off the list with its settings, and is not asked for again', async () => {
    const h = harness({
      [G1]: [C1, id(1)], [G2]: [id(2)],
      [SETTINGS_KEY]: [{ channel: id(2), timeZone: DEFAULT_TIME_ZONE }, { channel: C1, timeZone: DEFAULT_TIME_ZONE }],
    }, { missing: [id(2)] });
    h.at(SIX_NY);
    expect(await h.run()).toEqual({ due: 3, sent: 2, failed: 1 });
    expect(readJson(listFile())).toEqual({
      [G1]: [C1, id(1)],
      [SETTINGS_KEY]: [{ channel: C1, timeZone: DEFAULT_TIME_ZONE, lastSent: '2026-12-20' }, { channel: id(1), lastSent: '2026-12-20' }],
    });
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`Channel ${id(2)} was not found.*taken off`)));
    h.at(SIX_NY + 24 * HOUR);
    await h.run();
    expect(h.client.channels.fetch).toHaveBeenCalledTimes(1);
    expect(h.sends.get(C1)).toHaveLength(2);
  });

  test.each([
    ['access is lost (Missing Access)', () => discordError(50001, 'Missing Access'), /Missing Access/],
    ['it cannot be posted in (Missing Permissions)', () => discordError(50013, 'Missing Permissions'), /Missing Permissions/],
    ['the network fails', () => discordError('ECONNRESET', 'read ECONNRESET'), /ECONNRESET/],
  ])('a channel that cannot be fetched because %s stays on the list, and the warning says what was wrong, not that it was not found', async (_, error, said) => {
    const h = harness({ [G1]: [C1], [SETTINGS_KEY]: [{ channel: C1, timeZone: DEFAULT_TIME_ZONE }] }, { missing: [C1] });
    h.client.channels.fetch = jest.fn(async () => { throw error(); });
    h.at(SIX_NY);
    expect(await h.run()).toEqual({ due: 1, sent: 0, failed: 1 });
    expect(readJson(listFile())).toEqual({ [G1]: [C1], [SETTINGS_KEY]: [{ channel: C1, timeZone: DEFAULT_TIME_ZONE, lastSent: '2026-12-20' }] });
    const warned = h.log.warn.mock.calls.map(([line]) => line).join('\n');
    expect(warned).toMatch(said);
    expect(warned).not.toMatch(/was not found|taken off/);
  });

  test('a fetch that returns nothing, or a channel that takes no messages, leaves the channel on the list, with a warning of its own', async () => {
    const h = harness({ [G1]: [C1, id(1)] }, { missing: [C1] });
    h.client.channels.fetch = jest.fn(async () => null);
    h.cache.set(id(1), { id: id(1) });   // a category, say: no send
    h.at(SIX_NY);
    expect(await h.run()).toEqual({ due: 2, sent: 0, failed: 2 });
    expect(readJson(listFile())[G1]).toEqual([C1, id(1)]);
    const warned = h.log.warn.mock.calls.map(([line]) => line);
    expect(warned).toHaveLength(2);   // one for each channel: a complaint about one does not hide another
    expect(warned.join('\n')).toMatch(/did not return it/);
    expect(warned.join('\n')).toMatch(/not a channel that takes messages/);
  });

  test('a channel that could not be taken off the list is a warning, not a failed run; it is tried again next day', async () => {
    const h = harness({ [G1]: [C1, id(1)] }, { missing: [id(1)] });
    const realRename = fs.renameSync.bind(fs);
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(realRename).mockImplementationOnce(() => { throw new Error('disk full'); });
    h.at(SIX_NY);
    expect(await h.run()).toEqual({ due: 2, sent: 1, failed: 1 });
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringMatching(/could not be taken off the list: disk full/));
    expect(readJson(listFile())[G1]).toEqual([C1, id(1)]);
    h.at(SIX_NY + 24 * HOUR);
    await h.run();
    expect(readJson(listFile())[G1]).toEqual([C1]);
  });
});

describe('time zone lists and names (timeZones.js)', () => {
  /** timeZones.js as if just loaded, with the engagement facade's isValidTimeZone watched. */
  function freshZones() {
    let loaded;
    jest.isolateModules(() => {
      jest.doMock('../commandReply', () => ({ MAX_CHOICES: 25, offerChoices: jest.fn() }));   // discord.js is not needed here
      const eng = require('../engagement');
      jest.spyOn(eng, 'isValidTimeZone');
      loaded = { zones: require('../timeZones'), eng, reply: require('../commandReply') };
      jest.dontMock('../commandReply');
    });
    return loaded;
  }

  test('only the extra names are checked with Intl, once; the names Intl lists are valid by definition', () => {
    const { zones: fresh, eng } = freshZones();
    const all = fresh.allZones();
    fresh.allZones();
    expect(eng.isValidTimeZone).toHaveBeenCalledTimes(fresh.EXTRA_ZONES.length);
    expect(all).toEqual(expect.arrayContaining(fresh.EXTRA_ZONES));
    expect(all).toEqual(expect.arrayContaining(Intl.supportedValuesOf('timeZone')));
    expect(all).toEqual([...new Set(all)].sort());
  });

  test('the list is frozen: nobody who is given it can change what the next one gets', () => {
    const all = zones.allZones();
    expect(Object.isFrozen(all)).toBe(true);
    expect(() => all.push('Mars/Olympus')).toThrow(TypeError);
    expect(() => { all[0] = 'Mars/Olympus'; }).toThrow(TypeError);
    expect(zones.allZones()).toBe(all);
    expect(zones.allZones()).not.toContain('Mars/Olympus');
  });

  test('a name in the list is found in any case without asking Intl, so no spelling of it is remembered; any other name is asked about', () => {
    const { zones: fresh, eng } = freshZones();
    fresh.allZones();
    eng.isValidTimeZone.mockClear();
    expect(fresh.canonicalZone('AMERICA/chicago')).toBe('America/Chicago');
    expect(fresh.canonicalZone('  utc ')).toBe('UTC');
    expect(eng.isValidTimeZone).not.toHaveBeenCalled();
    expect(fresh.canonicalZone('US/Eastern')).toBe('America/New_York');   // not in the list: Intl knows it as an alias
    expect(eng.isValidTimeZone).toHaveBeenCalledTimes(1);
    expect(fresh.canonicalZone('Mars/Olympus')).toBeNull();
    expect(eng.isValidTimeZone).toHaveBeenCalledTimes(2);
  });

  test('the names are lower-cased once, not for every suggestion that is asked for', () => {
    zones.allZones();
    const lower = jest.spyOn(String.prototype, 'toLowerCase');
    expect(zones.suggestZones('kolk')).toEqual(['Asia/Kolkata']);
    expect(zones.canonicalZone('asia/kolkata')).toBe('Asia/Kolkata');
    const calls = lower.mock.calls.length;
    lower.mockRestore();
    expect(calls).toBeLessThan(10);   // one for what was typed each time; one for each of the 400 names would be a lot more
  });

  test('one limit on the length of a zone name for the commands, and the autocomplete limit is the commandReply one', () => {
    expect(zones.MAX_ZONE_NAME_LENGTH).toBe(64);
    expect(Math.max(...zones.allZones().map((z) => z.length))).toBeLessThanOrEqual(zones.MAX_ZONE_NAME_LENGTH);
    expect(zones.MAX_SUGGESTIONS).toBeUndefined();
  });

  test('the autocomplete is answered through commandReply\'s offerChoices, which keeps every command\'s suggestions within Discord\'s limits', () => {
    const { zones: fresh, reply } = freshZones();
    const interaction = { options: { getFocused: () => ({ name: 'timezone', value: 'kolk' }) }, respond: jest.fn() };
    reply.offerChoices.mockReturnValue('answered');
    expect(fresh.zoneAutocomplete(interaction)).toBe('answered');
    expect(reply.offerChoices).toHaveBeenCalledWith(interaction, [{ name: 'Asia/Kolkata', value: 'Asia/Kolkata' }]);
    expect(interaction.respond).not.toHaveBeenCalled();
  });

  test('the autocomplete of a timezone option offers the zones, at most the Discord limit; any other option gets none', async () => {
    const respond = jest.fn().mockResolvedValue();
    const typing = (name, value) => ({ options: { getFocused: () => ({ name, value }) }, respond });
    await zones.zoneAutocomplete(typing('timezone', 'kolk'));
    expect(respond).toHaveBeenLastCalledWith([{ name: 'Asia/Kolkata', value: 'Asia/Kolkata' }]);
    await zones.zoneAutocomplete(typing('timezone', 'a'));
    expect(respond.mock.calls.at(-1)[0]).toHaveLength(MAX_CHOICES);
    await zones.zoneAutocomplete(typing('timezone', ''));
    expect(respond.mock.calls.at(-1)[0][0]).toEqual({ name: DEFAULT_TIME_ZONE, value: DEFAULT_TIME_ZONE });
    await zones.zoneAutocomplete(typing('other', 'kolk'));
    expect(respond).toHaveBeenLastCalledWith([]);
  });
});

describe('a channel listed under a key that is not quite its server\'s (an older seed wrote one id rounded)', () => {
  const SIX_NY = Date.UTC(2026, 11, 20, 11, 0);
  const ROUNDED = '668868202721312800';   // what 668868202721312798 becomes as a number
  const quotesPath = () => path.join(dir, 'quotes.json');

  test('the rounded key is what an unquoted id in an object literal gives', () => {
    expect(Object.keys({ 668868202721312798: 1 })).toEqual([ROUNDED]);
  });

  test('/daily there again takes it off, rather than adding it a second time', async () => {
    writeJson(listFile(), { [ROUNDED]: [C1] });
    expect(await toggleChannel({ file: listFile(), guildId: G1, channelId: C1 })).toMatchObject({ result: 'removed' });
    expect(readJson(listFile())).toEqual({});
  });

  test('moving its zone does not add it under the real key', async () => {
    writeJson(listFile(), { [ROUNDED]: [C1] });
    expect(await toggleChannel({ file: listFile(), guildId: G1, channelId: C1, timeZone: 'Asia/Tokyo' })).toMatchObject({ result: 'changed' });
    expect(readJson(listFile())).toEqual({ [ROUNDED]: [C1], [SETTINGS_KEY]: [{ channel: C1, timeZone: 'Asia/Tokyo' }] });
  });

  test('a list that already holds it twice sends it one quotation, and stopping takes both', async () => {
    const h = harness({ [G1]: [C1, id(1)], [ROUNDED]: [C1] });
    h.at(SIX_NY);
    expect(await h.run()).toEqual({ due: 2, sent: 2, failed: 0 });
    expect(h.sends.get(C1)).toHaveLength(1);
    expect(await toggleChannel({ file: listFile(), guildId: G1, channelId: C1 })).toMatchObject({ result: 'removed' });
    expect(readJson(listFile())).toEqual({ [G1]: [id(1)], [SETTINGS_KEY]: [{ channel: id(1), lastSent: '2026-12-20' }] });
  });

  test('a channel that is gone is taken off every key', async () => {
    const h = harness({ [G1]: [C1], [ROUNDED]: [C1] }, { missing: [C1] });
    h.at(SIX_NY);
    expect(await h.run()).toEqual({ due: 1, sent: 0, failed: 1 });
    expect(readJson(listFile())).toEqual({});
  });

  test('a channel deleted while still cached (the send is refused with Unknown Channel) is taken off too', async () => {
    const h = harness({ [G1]: [C1, id(1)] });
    h.cache.get(C1).send.mockRejectedValue(discordError(10003, 'Unknown Channel'));
    h.at(SIX_NY);
    expect(await h.run()).toEqual({ due: 2, sent: 1, failed: 1 });
    expect(readJson(listFile())[G1]).toEqual([id(1)]);
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`Channel ${C1} was not found.*taken off`)));
  });

  test('a quotation file saved with a byte-order mark is still read', async () => {
    writeJson(listFile(), { [G1]: [C1] });
    fs.writeFileSync(quotesPath(), String.fromCharCode(0xFEFF) + JSON.stringify(['one']));
    expect((await claimDueChannels({ t: SIX_NY, file: listFile(), quotesFile: quotesPath() })).quotes).toEqual(['one']);
  });
});
