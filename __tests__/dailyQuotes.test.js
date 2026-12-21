'use strict';

/**
 * The daily quotation: the list in daily_list.json (old entries included), the zone arithmetic, and the
 * job driven by a fake clock across several time zones, DST days, a skipped day and restarts.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const daily = require('../dailyQuotes');

const {
  DEFAULT_TIME_ZONE, SETTINGS_KEY, SEND_AT_MINUTES, RUN_EVERY_MINUTES, MAX_SUGGESTIONS,
  localClock, isDue, nextDelivery, canonicalZone, suggestZones, channelsOf, toggleChannel, createDailyJob, readList,
} = daily;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STEP = RUN_EVERY_MINUTES * MINUTE;
const TOKEN = 'SECRET-INTERACTION-TOKEN';
const G1 = '668868202721312798';   // the server the file has always been seeded with
const C1 = '668868203195400234';
const G2 = '300000000000000002';
const id = (n) => String(400000000000000000n + BigInt(n));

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
  const client = { isReady: () => true, channels: { cache, fetch: jest.fn(async () => { throw new Error('Unknown Channel'); }) } };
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
    expect(none.length).toBeLessThanOrEqual(MAX_SUGGESTIONS);
    expect(suggestZones('kolk')).toEqual(['Asia/Kolkata']);
    expect(suggestZones('new york')).toContain('America/New_York');
    expect(suggestZones('a').length).toBe(MAX_SUGGESTIONS);
    for (const z of suggestZones('america')) expect(canonicalZone(z)).toBe(z);
  });
});

describe('the list in daily_list.json', () => {
  test('an old list (channels only) reads as before: each channel on the default zone, never sent one', () => {
    expect(channelsOf({ [G1]: [C1] })).toEqual([{ guildId: G1, channelId: C1, timeZone: DEFAULT_TIME_ZONE, lastSent: null }]);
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

  test('running it again takes the channel off, with its settings, and says which zone it was in', async () => {
    writeJson(listFile(), { [G1]: [C1], [G2]: [id(1)], [SETTINGS_KEY]: [{ channel: id(1), timeZone: 'Europe/London', lastSent: '2026-12-19' }] });
    expect(await toggleChannel({ file: listFile(), guildId: G2, channelId: id(1), timeZone: 'Asia/Tokyo' }))
      .toEqual({ result: 'removed', timeZone: 'Europe/London' });
    expect(readJson(listFile())).toEqual({ [G1]: [C1] });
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
    jest.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk full'));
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
    expect(h.log.error).toHaveBeenCalledWith(expect.stringMatching(/could not be prepared/), expect.any(String));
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
