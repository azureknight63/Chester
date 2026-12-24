'use strict';

// engagementWelcomed.js on its own: the record of who was welcomed when. The greeter's tests (engagementGreeter.test.js)
// reach it through whole welcomes; these are about the record itself, above all how it reads and keeps its file.

const fs = require('fs');
const os = require('os');
const path = require('path');
const engagement = require('../engagement');
const { CLOCK_SKEW_MS } = require('../engagementJoins');
const {
  MAX_WELCOMED_KEPT, WELCOMED_FILE_VERSION, welcomedFileFor, createWelcomedRecord,
} = require('../engagementWelcomed');

const G = '300000000000000001';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const KEEP = 3 * DAY + 5 * MINUTE;
const MEGABYTE = 1024 * 1024;

const member = (n) => String(200000000000000000n + BigInt(n));
const keyOf = (n) => `${G}:${member(n)}`;

let dir;
let file;
let log;
let clock;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-welcomed-record-'));
  file = path.join(dir, 'engagement.welcomed.json');
  log = { error: jest.fn() };
  clock = NOW;
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const make = (over = {}) => createWelcomedRecord({ file, now: () => clock, log, keepMs: KEEP, ...over });
const write = (record) => fs.writeFileSync(file, typeof record === 'string' ? record : JSON.stringify(record));
const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const tempFiles = () => fs.readdirSync(dir).filter((name) => name !== path.basename(file));
const errorText = () => log.error.mock.calls.map((call) => call.join(' ')).join('\n');

describe('what the module is', () => {
  test('the numbers the rest of the bot is written against', () => {
    expect(MAX_WELCOMED_KEPT).toBe(20_000);
    expect(WELCOMED_FILE_VERSION).toBe(1);
  });

  test.each([
    [path.join('data', 'engagement.json'), path.join('data', 'engagement.welcomed.json')],
    [path.join('mine.json'), 'mine.welcomed.json'],
    [path.join('data', 'settings'), path.join('data', 'settings.welcomed.json')],
    [path.join(path.sep, 'srv', 'chester', 'e.v2.json'), path.join(path.sep, 'srv', 'chester', 'e.v2.welcomed.json')],
  ])('the record for the settings in %s is %s', (settings, expected) => {
    expect(welcomedFileFor(settings)).toBe(expected);
  });

  test.each([[null], [undefined], ['']])('no settings file (%p) means no record file', (settings) => {
    expect(welcomedFileFor(settings)).toBeNull();
  });
});

describe('beginning the record', () => {
  test('nothing is read or written until it is first used (or told to begin), and then `since` is that time', () => {
    const record = make();
    expect(fs.existsSync(file)).toBe(false);
    clock = NOW + HOUR;
    record.begin();
    expect(onDisk()).toEqual({ version: WELCOMED_FILE_VERSION, since: NOW + HOUR, welcomed: {} });
    expect(record.status()).toEqual({ since: NOW + HOUR, kept: 0, trouble: false });
  });

  test('beginning it again changes nothing: `since` is the first time', () => {
    const record = make();
    record.begin();
    clock = NOW + DAY;
    record.begin();
    expect(record.status().since).toBe(NOW);
  });

  test('with no file there is nothing to begin: no `since`, no late path, and it says there is trouble', () => {
    const record = make({ file: null });
    record.begin();
    expect(record.status()).toEqual({ since: null, kept: 0, trouble: true });
    expect(record.coversJoin(NOW + DAY)).toBe(false);
    record.add(G, [member(1)], NOW);
    expect(record.within(G, member(1), NOW + MINUTE, DAY)).toBe(true);   // it still remembers, for a rejoin
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('an existing record keeps the `since` it had', () => {
    write({ version: 1, since: NOW - 2 * DAY, welcomed: { [keyOf(1)]: NOW - DAY } });
    const record = make();
    record.begin();
    expect(record.status()).toEqual({ since: NOW - 2 * DAY, kept: 1, trouble: false });
  });
});

describe('who was welcomed, and when', () => {
  test('within: less than `ms` after the welcome, not at it', () => {
    const record = make();
    record.add(G, [member(1)], NOW);
    expect(record.within(G, member(1), NOW + DAY - 1, DAY)).toBe(true);
    expect(record.within(G, member(1), NOW + DAY, DAY)).toBe(false);
    expect(record.within(G, member(2), NOW, DAY)).toBe(false);
    expect(record.within('300000000000000002', member(1), NOW, DAY)).toBe(false);   // it is per server
  });

  test('every id given is written down, in the file, by one write', () => {
    const record = make();
    const spy = jest.spyOn(engagement, 'writeFileAtomically');
    record.begin();
    spy.mockClear();
    record.add(G, [member(1), member(2), member(3)], NOW + MINUTE);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(onDisk().welcomed).toEqual({ [keyOf(1)]: NOW + MINUTE, [keyOf(2)]: NOW + MINUTE, [keyOf(3)]: NOW + MINUTE });
  });

  test('a member noted again is the newest, so the cap forgets someone else first', () => {
    const record = make({ maxKept: 2 });
    record.add(G, [member(1)], NOW);
    record.add(G, [member(2)], NOW + MINUTE);
    record.add(G, [member(1)], NOW + 2 * MINUTE);
    record.add(G, [member(3)], NOW + 3 * MINUTE);
    expect(Object.keys(onDisk().welcomed)).toEqual([keyOf(1), keyOf(3)]);
  });

  test('when the cap forgets the oldest, `since` moves up to its time, and never down', () => {
    write({ version: 1, since: NOW - 10 * MINUTE, welcomed: {} });
    const record = make({ maxKept: 1 });
    record.add(G, [member(1)], NOW);
    expect(record.status().since).toBe(NOW - 10 * MINUTE);
    record.add(G, [member(2)], NOW + MINUTE);               // forgets member 1, welcomed at NOW
    expect(record.status().since).toBe(NOW);
    record.add(G, [member(3)], NOW + 2 * MINUTE);           // forgets member 2
    expect(record.status().since).toBe(NOW + MINUTE);

    write({ version: 1, since: NOW, welcomed: { [keyOf(1)]: NOW - 2 * HOUR, [keyOf(2)]: NOW - HOUR } });
    const older = make({ maxKept: 1 });
    older.add(G, [member(3)], NOW + 1);                     // forgets two that were welcomed before `since`
    expect(older.status().since).toBe(NOW);
  });

  test('welcomes older than keepMs go as new ones are noted', () => {
    const record = make();
    record.add(G, [member(1)], NOW);
    record.add(G, [member(2)], NOW + KEEP);
    expect(Object.keys(onDisk().welcomed)).toEqual([keyOf(2)]);
  });
});

describe('taking a welcome back', () => {
  test('a member who was never noted before is simply forgotten', () => {
    const record = make();
    record.add(G, [member(1), member(2)], NOW);
    record.forget(G, [member(1), member(2)], NOW);
    expect(record.within(G, member(1), NOW, DAY)).toBe(false);
    expect(onDisk().welcomed).toEqual({});
    expect(record.status().kept).toBe(0);
  });

  test('a member who had a welcome before has it back, not none: only the new one is taken back', () => {
    const record = make();
    record.add(G, [member(1)], NOW);
    record.add(G, [member(1)], NOW + 2 * DAY);               // they rejoined, past the day a rejoin counts for
    record.forget(G, [member(1)], NOW + 2 * DAY);
    expect(onDisk().welcomed).toEqual({ [keyOf(1)]: NOW });
    expect(record.within(G, member(1), NOW + HOUR, DAY)).toBe(true);
    expect(record.status().kept).toBe(1);
  });

  test('the time is the token: a welcome noted again since is not touched, nor one that is not there', () => {
    const record = make();
    record.add(G, [member(1)], NOW);
    record.add(G, [member(1)], NOW + 2 * DAY);
    const spy = jest.spyOn(engagement, 'writeFileAtomically');
    record.forget(G, [member(1)], NOW);                      // the earlier note: not this one's
    record.forget(G, [member(2)], NOW + 2 * DAY);            // never noted
    expect(spy).not.toHaveBeenCalled();                      // nothing changed, so nothing is written
    expect(onDisk().welcomed).toEqual({ [keyOf(1)]: NOW + 2 * DAY });
  });

  test('the ones named are taken back and the others are left', () => {
    const record = make();
    record.add(G, [member(1), member(2), member(3)], NOW);
    record.forget(G, [member(1), member(3)], NOW);
    expect(Object.keys(onDisk().welcomed)).toEqual([keyOf(2)]);
  });

  test('what was kept to give a welcome back goes with the welcome when it expires as a new one is noted, too', () => {
    const record = make();
    record.add(G, [member(1)], NOW);
    record.add(G, [member(1)], NOW + 2 * DAY);
    record.add(G, [member(2)], NOW + 2 * DAY + KEEP);         // noting a welcome lets the expired ones go: member 1's
    expect(record.within(G, member(1), NOW + 2 * DAY + KEEP, 100 * DAY)).toBe(false);
    record.add(G, [member(1)], NOW + 10 * DAY);
    record.forget(G, [member(1)], NOW + 10 * DAY);
    expect(record.within(G, member(1), NOW + 10 * DAY, 100 * DAY)).toBe(false);   // not given back the welcome of NOW
  });

  test('what was kept to give a welcome back goes when the welcome does: it does not pile up', () => {
    const record = make();
    record.add(G, [member(1)], NOW);
    record.add(G, [member(1)], NOW + 2 * DAY);
    record.sweep(NOW + 2 * DAY + KEEP);                       // both are long gone
    expect(record.status().kept).toBe(0);
    record.add(G, [member(1)], NOW + 10 * DAY);
    record.forget(G, [member(1)], NOW + 10 * DAY);
    expect(record.status().kept).toBe(0);                     // not the time of the earlier ones, from before they expired
  });
});

describe('reading the file', () => {
  const entry = (n, when) => ({ [keyOf(n)]: when });

  test('entries from the future, beyond the clock margin, are dropped, and the file is written back without them', () => {
    write({ version: 1, since: NOW - HOUR, welcomed: { ...entry(1, NOW + CLOCK_SKEW_MS), ...entry(2, NOW + CLOCK_SKEW_MS + 1), ...entry(3, NOW - MINUTE) } });
    const record = make();
    expect(record.status().kept).toBe(2);
    expect(record.within(G, member(2), NOW, DAY)).toBe(false);
    expect(Object.keys(onDisk().welcomed).sort()).toEqual([keyOf(1), keyOf(3)].sort());
  });

  test('entries that have expired are dropped, and the file is written back without them', () => {
    write({ version: 1, since: NOW - 9 * DAY, welcomed: { ...entry(1, NOW - KEEP), ...entry(2, NOW - KEEP + 1) } });
    const record = make();
    expect(record.status()).toEqual({ since: NOW - 9 * DAY, kept: 1, trouble: false });
    expect(Object.keys(onDisk().welcomed)).toEqual([keyOf(2)]);
  });

  test('entries that are not a server id, a colon and a member id, or have no time, are dropped too', () => {
    write({
      version: 1,
      since: NOW - HOUR,
      welcomed: {
        ...entry(1, NOW - MINUTE), 'x:y': NOW - MINUTE, '1:': NOW - MINUTE, ':1': NOW - MINUTE, [`${G}:${member(2)}x`]: NOW - MINUTE,
        [keyOf(3)]: 'soon', [keyOf(4)]: null, [keyOf(5)]: NOW - MINUTE, [keyOf(6)]: String(NOW - MINUTE), [keyOf(7)]: true,
      },
    });
    const record = make();
    expect(record.status().kept).toBe(2);
    expect(Object.keys(onDisk().welcomed).sort()).toEqual([keyOf(1), keyOf(5)].sort());
  });

  test('a file with nothing wrong in it is not written again', () => {
    write({ version: 1, since: NOW - HOUR, welcomed: entry(1, NOW - MINUTE) });
    const spy = jest.spyOn(engagement, 'writeFileAtomically');
    make().begin();
    expect(spy).not.toHaveBeenCalled();
  });

  test('entries are put in the order of their time, whatever order the file has them in', () => {
    write({ version: 1, since: NOW - 4 * DAY, welcomed: { ...entry(2, NOW - 2 * DAY), ...entry(1, NOW - KEEP + HOUR) } });
    const record = make();
    record.add(G, [member(3)], NOW + 2 * HOUR);     // member 1's welcome has expired by now: it is first in time, and goes first
    expect(Object.keys(onDisk().welcomed)).toEqual([keyOf(2), keyOf(3)]);
  });

  test('a byte-order mark at the start is no obstacle', () => {
    const bom = String.fromCharCode(0xFEFF);
    write(`${bom}${JSON.stringify({ version: 1, since: NOW - HOUR, welcomed: entry(1, NOW - MINUTE) })}`);
    const record = make();
    expect(record.status()).toEqual({ since: NOW - HOUR, kept: 1, trouble: false });
    expect(log.error).not.toHaveBeenCalled();
  });

  test('a file too large to be one of ours is not read: the record begins afresh, and the log says so once', () => {
    const padding = 'x'.repeat(4 * MEGABYTE);
    write(JSON.stringify({ version: 1, since: NOW - DAY, welcomed: entry(1, NOW - MINUTE), padding }));
    const record = make();
    expect(record.status()).toEqual({ since: NOW, kept: 0, trouble: false });
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(errorText()).toMatch(/larger than any record could be/);
    expect(fs.statSync(file).size).toBeLessThan(MEGABYTE);
    expect(onDisk()).toEqual({ version: 1, since: NOW, welcomed: {} });
  });

  test('a file as large as the limit is still read', () => {
    const base = JSON.stringify({ version: 1, since: NOW - DAY, welcomed: entry(1, NOW - MINUTE), padding: '' });
    write(JSON.stringify({ version: 1, since: NOW - DAY, welcomed: entry(1, NOW - MINUTE), padding: 'x'.repeat(4 * MEGABYTE - base.length) }));
    expect(fs.statSync(file).size).toBe(4 * MEGABYTE);
    expect(make().status()).toEqual({ since: NOW - DAY, kept: 1, trouble: false });
    expect(log.error).not.toHaveBeenCalled();
  });

  test('a file that is not JSON is started afresh, and the log says so', () => {
    write('{"since": 1, "welcomed": {"300000000000000001:2000');
    const record = make();
    expect(record.status()).toEqual({ since: NOW, kept: 0, trouble: false });
    expect(errorText()).toMatch(/could not be understood/);
    expect(onDisk()).toEqual({ version: 1, since: NOW, welcomed: {} });
  });

  test.each([
    ['an array', '[]'],
    ['null', 'null'],
    ['a number', '5'],
    ['text', '"welcomed"'],
    ['an object with nothing in it', '{}'],
    ['no `since`', JSON.stringify({ version: 1, welcomed: {} })],
    ['a `since` that is not a number', JSON.stringify({ version: 1, since: 'yesterday', welcomed: {} })],
    ['a `since` that is far in the future', JSON.stringify({ version: 1, since: NOW + CLOCK_SKEW_MS + 1, welcomed: {} })],
    ['no table of welcomes', JSON.stringify({ version: 1, since: NOW - HOUR })],
    ['a table that is null', JSON.stringify({ version: 1, since: NOW - HOUR, welcomed: null })],
    ['a table that is a list', JSON.stringify({ version: 1, since: NOW - HOUR, welcomed: [] })],
    ['a table that is text', JSON.stringify({ version: 1, since: NOW - HOUR, welcomed: 'many' })],
  ])('valid JSON of the wrong shape (%s) is replaced, afresh from now, and the log says so', (_name, text) => {
    write(text);
    const record = make();
    expect(record.status()).toEqual({ since: NOW, kept: 0, trouble: false });
    expect(errorText()).toMatch(/not in a form this version understands/);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(onDisk()).toEqual({ version: 1, since: NOW, welcomed: {} });
  });

  test.each([[2], [0], ['1'], [undefined]])('a file of version %p is not read as ours: afresh from now, and the log says so', (version) => {
    write({ version, since: NOW - HOUR, welcomed: entry(1, NOW - MINUTE) });
    const record = make();
    expect(record.status()).toEqual({ since: NOW, kept: 0, trouble: false });
    expect(errorText()).toMatch(/not in a form this version understands/);
    expect(onDisk()).toEqual({ version: WELCOMED_FILE_VERSION, since: NOW, welcomed: {} });
  });

  test('a file that is there but cannot be read is left as it is: no file is written over it, and the log says so once', () => {
    fs.mkdirSync(file);            // reading a folder fails with something other than "not there"
    const record = make();
    record.add(G, [member(1)], NOW);
    expect(record.status()).toEqual({ since: null, kept: 1, trouble: true });
    expect(record.coversJoin(NOW + DAY)).toBe(false);
    expect(fs.statSync(file).isDirectory()).toBe(true);
    expect(tempFiles()).toEqual([]);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(errorText()).toMatch(/could not be read/);
    expect(record.within(G, member(1), NOW + MINUTE, DAY)).toBe(true);   // memory still serves a rejoin
  });

  test('forgetting the oldest at the cap does not open the late path of a record that could not be read', () => {
    fs.mkdirSync(file);
    const record = make({ maxKept: 1 });
    record.add(G, [member(1)], NOW);
    record.add(G, [member(2)], NOW + MINUTE);       // the cap moves `since` up: that must not be taken for a record that is sound
    expect(record.status().trouble).toBe(true);
    expect(record.coversJoin(NOW + DAY)).toBe(false);
  });

  test('nor the late path of a record that has no file at all', () => {
    const record = make({ file: null, maxKept: 1 });
    record.add(G, [member(1)], NOW);
    record.add(G, [member(2)], NOW + MINUTE);
    expect(record.status().trouble).toBe(true);
    expect(record.coversJoin(NOW + DAY)).toBe(false);
  });
});

describe('looking through the record from time to time', () => {
  test('sweep lets go of every welcome that has expired, wherever it is in the order, and writes the record if there were any', () => {
    const record = make();
    record.add(G, [member(1)], NOW + 2 * HOUR);              // noted later in time than the next, as if the clock had been put back
    record.add(G, [member(2)], NOW);
    record.sweep(NOW + KEEP + 1);                            // member 2's welcome has expired, member 1's has not
    expect(Object.keys(onDisk().welcomed)).toEqual([keyOf(1)]);
    expect(record.status().kept).toBe(1);
  });

  test('it looks once an hour, and writes nothing when nothing has expired', () => {
    const record = make();
    record.add(G, [member(1)], NOW);
    const spy = jest.spyOn(engagement, 'writeFileAtomically');
    record.sweep(NOW + HOUR);
    record.sweep(NOW + 2 * HOUR);
    expect(spy).not.toHaveBeenCalled();
    record.sweep(NOW + KEEP + 1);                            // an hour and more since the last look
    expect(spy).toHaveBeenCalledTimes(1);
    expect(record.status().kept).toBe(0);
  });

  test('a second look inside the hour does nothing, even if something has expired by then', () => {
    const record = make();
    record.add(G, [member(1)], NOW);
    record.sweep(NOW + KEEP - 1);
    const spy = jest.spyOn(engagement, 'writeFileAtomically');
    record.sweep(NOW + KEEP + 1);
    expect(spy).not.toHaveBeenCalled();
    expect(record.status().kept).toBe(1);
    record.sweep(NOW + KEEP - 1 + HOUR);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(record.status().kept).toBe(0);
  });

  test('a write that failed is made good at the next look, with no new welcome to prompt it', () => {
    const record = make();
    record.begin();
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); });
    record.add(G, [member(1)], NOW);
    expect(fs.existsSync(file)).toBe(false);
    record.sweep(NOW + HOUR);
    expect(Object.keys(onDisk().welcomed)).toEqual([keyOf(1)]);
    expect(record.status().trouble).toBe(false);
  });

  test('the first look is at once', () => {
    const record = make();
    write({ version: 1, since: NOW - 9 * DAY, welcomed: {} });
    record.add(G, [member(1)], NOW - 5 * DAY);               // already old when it is noted: it expires on the first look
    const spy = jest.spyOn(engagement, 'writeFileAtomically');
    record.sweep(NOW);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(record.status().kept).toBe(0);
  });
});

describe('whether a member seen after a restart may be welcomed', () => {
  test('only if they joined after the record began, by the clock margin', () => {
    const record = make();
    record.begin();
    expect(record.coversJoin(NOW + CLOCK_SKEW_MS - 1)).toBe(false);
    expect(record.coversJoin(NOW + CLOCK_SKEW_MS)).toBe(true);
    expect(record.coversJoin(NOW - DAY)).toBe(false);
  });

  test.each([[null], [undefined], [Number.NaN], ['soon']])('a join time of %p is not covered', (joinedAt) => {
    const record = make();
    record.begin();
    expect(record.coversJoin(joinedAt)).toBe(false);
  });
});
