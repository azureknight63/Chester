'use strict';

const { createMentionLimit, WINDOWS, PRUNE_AT } = require('../mentionLimit');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function setup() {
  let t = 1_000_000;
  const limit = createMentionLimit({ now: () => t });
  return { limit, at: () => t, wait: (ms) => { t += ms; } };
}

const takeAll = (limit, userId, n) => Array.from({ length: n }, () => limit.take(userId).ok);

test('the limits are five a minute and thirty an hour', () => {
  expect(WINDOWS).toEqual([{ ms: MINUTE, max: 5 }, { ms: HOUR, max: 30 }]);
});

test('the sixth mention in a minute is refused until the first is a minute old', () => {
  const { limit, at, wait } = setup();
  const started = at();
  expect(takeAll(limit, 'a', 5)).toEqual([true, true, true, true, true]);
  wait(10_000);
  expect(limit.take('a')).toEqual({ ok: false, retryAt: started + MINUTE, tell: true });
  wait(MINUTE - 10_000 - 1);
  expect(limit.take('a').ok).toBe(false);
  wait(1);
  expect(limit.take('a').ok).toBe(true);
});

test('a refused mention is not counted, and the person is told only once in a pause', () => {
  const { limit, wait } = setup();
  takeAll(limit, 'a', 5);
  expect(limit.take('a').tell).toBe(true);
  for (let i = 0; i < 20; i++) expect(limit.take('a')).toMatchObject({ ok: false, tell: false });
  wait(MINUTE);
  expect(takeAll(limit, 'a', 5)).toEqual([true, true, true, true, true]);
  expect(limit.take('a').tell).toBe(true);   // a new pause, so told again
});

test('thirty in an hour is the other limit, and it says when the hour frees up', () => {
  const { limit, at, wait } = setup();
  const started = at();
  for (let i = 0; i < 6; i++) { expect(takeAll(limit, 'a', 5)).not.toContain(false); wait(2 * MINUTE); }
  expect(limit.take('a')).toEqual({ ok: false, retryAt: started + HOUR, tell: true });
});

test('one person does not use up another’s', () => {
  const { limit } = setup();
  takeAll(limit, 'a', 6);
  expect(limit.take('b').ok).toBe(true);
});

test('people with nothing recent are forgotten once many are remembered', () => {
  const { limit, wait } = setup();
  for (let i = 0; i < PRUNE_AT; i++) limit.take(`person${i}`);
  expect(limit.size()).toBe(PRUNE_AT);
  wait(HOUR);
  limit.take('one more');
  expect(limit.size()).toBe(1);
});
