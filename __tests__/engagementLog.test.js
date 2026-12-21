'use strict';

const { firstLine, createComplainer, HOUR_MS, MAX_LINE_CHARS } = require('../engagementLog');

describe('firstLine', () => {
  test('is the first line of an error message', () => {
    expect(firstLine(new Error('boom\nat somewhere\nat elsewhere'))).toBe('boom');
  });

  test.each([['\n'], ['\r\n'], ['\r']])('stops at a line break written as %j', (lineBreak) => {
    expect(firstLine(new Error(`one${lineBreak}two`))).toBe('one');
  });

  test('every other kind of line break ends it too, and a control character is a space (an escape would start a terminal sequence)', () => {
    for (const code of [0x85, 0x2028, 0x2029]) expect(firstLine(new Error(`one${String.fromCharCode(code)}two`))).toBe('one');
    expect(firstLine(new Error(`red${String.fromCharCode(27)}[31m text${String.fromCharCode(7)}`))).toBe('red [31m text ');
  });

  test('an error with no message is named by its code, or else its name', () => {
    expect(firstLine(Object.assign(new Error(''), { code: 'ECONNRESET' }))).toBe('ECONNRESET');
    expect(firstLine(new TypeError(''))).toBe('TypeError');
    expect(firstLine(new Error(`${String.fromCharCode(0x2028)}only after the break`))).toBe('Error');
  });

  test('is cut to 200 characters', () => {
    expect(MAX_LINE_CHARS).toBe(200);
    expect(firstLine(new Error('x'.repeat(500)))).toBe('x'.repeat(200));
    expect(firstLine(new Error('x'.repeat(200)))).toBe('x'.repeat(200));
  });

  test.each([['a plain string', 'oops', 'oops'], ['a number', 7, '7'], ['nothing', undefined, 'undefined'], ['an object with no message', {}, '[object Object]']])('copes with %s', (_name, thrown, expected) => {
    expect(firstLine(thrown)).toBe(expected);
  });
});

describe('createComplainer', () => {
  const makeLog = () => ({ warn: jest.fn() });

  test('says a complaint at once, and the same one again only after an hour', () => {
    expect(HOUR_MS).toBe(3_600_000);
    const log = makeLog();
    const complain = createComplainer({ log });
    complain('a', 'first', 0);
    complain('a', 'second', HOUR_MS - 1);
    expect(log.warn.mock.calls).toEqual([['first']]);
    complain('a', 'third', HOUR_MS);
    expect(log.warn.mock.calls).toEqual([['first'], ['third']]);
  });

  test('with no time given it uses the clock, so the hour still counts', () => {
    const log = makeLog();
    const complain = createComplainer({ log });
    complain('a', 'first');
    complain('a', 'second');
    expect(log.warn.mock.calls).toEqual([['first']]);
  });

  test('complaints are told apart by their key, and the gap can be chosen', () => {
    const log = makeLog();
    const complain = createComplainer({ log, gapMs: 1000 });
    complain('a', 'about a', 0);
    complain('b', 'about b', 1);
    complain('a', 'about a again', 999);
    complain('a', 'about a later', 1000);
    expect(log.warn.mock.calls.map(([message]) => message)).toEqual(['about a', 'about b', 'about a later']);
  });

  test('every complainer keeps its own memory', () => {
    const log = makeLog();
    createComplainer({ log })('a', 'one', 0);
    createComplainer({ log })('a', 'two', 1);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  test('forgets everything rather than grow without bound, so a complaint then repeats once', () => {
    const log = makeLog();
    const complain = createComplainer({ log, maxKept: 3 });
    for (const key of ['a', 'b', 'c']) complain(key, key, 0);
    complain('d', 'd', 1);          // the list was full: cleared, then d is kept
    complain('a', 'a again', 2);    // a was forgotten, so it is said again
    complain('d', 'd again', 3);    // d was kept, so it is not
    expect(log.warn.mock.calls.map(([message]) => message)).toEqual(['a', 'b', 'c', 'd', 'a again']);
  });
});
