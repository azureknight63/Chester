'use strict';

// engagementRecords.js: what a valid id is, and what is read back from a settings file that was damaged.
// The width of an id is written once there and used twice (the validator, and the salvage of opt-outs
// from text that is no longer JSON); these tests hold the two together.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isSnowflake, emptyData, salvageOptOut } = require('../engagementRecords');
const { createStore } = require('../engagementStore');

const G1 = '111111111111111111';
const U1 = '555555555555555555';
const U2 = '666666666666666666';

const digits = (n) => '7'.repeat(n);

describe('how long a Discord id may be', () => {
  test.each([5, 6, 17, 18, 19, 25])('%i digits is an id', (n) => {
    expect(isSnowflake(digits(n))).toBe(true);
  });

  test.each([0, 1, 4, 26, 40])('%i digits is not an id', (n) => {
    expect(isSnowflake(digits(n))).toBe(false);
  });

  test.each([['letters', '12345a'], ['a sign', '-12345'], ['a space', '12345 '], ['a new line', '12345\n'], ['a number', 12345678], ['nothing', undefined], ['null', null]])(
    '%s is not an id',
    (_what, value) => {
      expect(isSnowflake(value)).toBe(false);
    },
  );

  test('a damaged file gives back exactly the ids that isSnowflake accepts: the two cannot drift apart', () => {
    for (let n = 1; n <= 30; n++) {
      const text = `{ "optOut": [ "${digits(n)}"`;
      expect(salvageOptOut(text)).toEqual(isSnowflake(digits(n)) ? [digits(n)] : []);
    }
  });
});

describe('salvageOptOut: the opt-outs that can still be read in text that is not valid JSON', () => {
  test('takes the quoted ids, once each, and leaves out what is not an id', () => {
    const text = `{ "guilds": {}, "optOut": [ "${U1}", "${U2}", "${U1}", "abc", 77777, "1234", "${digits(26)}" `;
    expect(salvageOptOut(text)).toEqual([U1, U2]);
  });

  test('an id cut off in the middle is not guessed', () => {
    expect(salvageOptOut(`{ "optOut": [ "${U1}", "66666666666`)).toEqual([U1]);
  });

  test.each([['no opt-out list', '{ "guilds": { '], ['nothing at all', ''], ['an empty list', '{ "optOut": [ ]']])('%s gives nothing', (_what, text) => {
    expect(salvageOptOut(text)).toEqual([]);
  });

  test('gives the same answer every time it is asked (no state is kept between calls)', () => {
    const text = `{ "optOut": [ "${U1}", "${U2}" `;
    expect(salvageOptOut(text)).toEqual([U1, U2]);
    expect(salvageOptOut(text)).toEqual([U1, U2]);
    expect(salvageOptOut(`{ "optOut": [ "${U2}" `)).toEqual([U2]);
  });
});

describe('emptyData', () => {
  test('is a new, separate value every time (a store changes what it is given)', () => {
    const a = emptyData();
    const b = emptyData();
    expect(a).toEqual({ guilds: {}, optOut: [] });
    expect(a).not.toBe(b);
    expect(a.guilds).not.toBe(b.guilds);
    expect(a.optOut).not.toBe(b.optOut);
  });
});

describe('what a store starts from when it recovers opt-outs from a damaged file', () => {
  let dir;
  let file;
  const log = { error: jest.fn() };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-records-'));
    file = path.join(dir, 'engagement.json');
    log.error.mockClear();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the recovered opt-outs and nothing else: no servers, and every server still answers with the defaults', () => {
    fs.writeFileSync(file, `{ "guilds": { "${G1}": { "level": "lively" }, "optOut": [ "${U1}", "${U2}", "66666`);
    const s = createStore({ file, log });
    expect(s.optOutCount()).toBe(2);
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.getGuild(G1)).toEqual({ level: 'off', channels: [], greet: { on: false, channel: null }, hours: { tz: 'UTC', start: 22, end: 8 } });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1, optOut: [U1, U2], guilds: {} });
  });

  test('...and it can be changed afterwards like any other store', () => {
    fs.writeFileSync(file, `{ "optOut": [ "${U1}" `);
    const s = createStore({ file, log });
    expect(s.setLevel(G1, 'quiet').level).toBe('quiet');
    expect(s.toggleOptOut(U2)).toBe(true);
    const again = createStore({ file, log });
    expect(again.getGuild(G1).level).toBe('quiet');
    expect(again.isOptedOut(U1)).toBe(true);
    expect(again.isOptedOut(U2)).toBe(true);
  });
});
