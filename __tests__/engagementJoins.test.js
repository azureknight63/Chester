'use strict';

// engagementJoins.js: the rules the greeter and the memory notice share about newcomers. Each of them is also
// tested through its two users (engagementGreeter.test.js, memoryNotice.test.js); these are about the rules themselves.

const {
  RECENT_JOIN_DAYS, RECENT_JOIN_MS, CLOCK_SKEW_MS, joinedRecently, screeningChange, guildIdOf,
} = require('../engagementJoins');
const { MINUTE_MS, DAY_MS } = require('../engagementLimits');

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);

describe('the window and the clock margin', () => {
  test('are counted in the units engagementLimits.js defines, from their own number of days and minutes', () => {
    expect(DAY_MS).toBe(86_400_000);
    expect(MINUTE_MS).toBe(60_000);
    expect(RECENT_JOIN_MS).toBe(RECENT_JOIN_DAYS * DAY_MS);
    expect(CLOCK_SKEW_MS).toBe(5 * MINUTE_MS);
  });

  test('"a few days at most": a whole number of days, at least one and at most seven', () => {
    expect(Number.isInteger(RECENT_JOIN_DAYS)).toBe(true);
    expect(RECENT_JOIN_DAYS).toBeGreaterThanOrEqual(1);
    expect(RECENT_JOIN_DAYS).toBeLessThanOrEqual(7);
  });
});

describe('joinedRecently', () => {
  const joinedAt = (joinedTimestamp) => ({ joinedTimestamp });

  test('the last moment of the window counts, the next does not', () => {
    expect(joinedRecently(joinedAt(NOW - RECENT_JOIN_MS), NOW)).toBe(true);
    expect(joinedRecently(joinedAt(NOW - RECENT_JOIN_MS - 1), NOW)).toBe(false);
    expect(joinedRecently(joinedAt(NOW - 1), NOW)).toBe(true);
  });

  test('a time a little ahead of the clock is believed, one further ahead than a clock could be out is not', () => {
    expect(joinedRecently(joinedAt(NOW + CLOCK_SKEW_MS), NOW)).toBe(true);
    expect(joinedRecently(joinedAt(NOW + CLOCK_SKEW_MS + 1), NOW)).toBe(false);
  });

  test.each([[null], [undefined], [Number.NaN], [Infinity], ['now'], [new Date(NOW)]])('a join time of %p is not known: not new', (joinedTimestamp) => {
    expect(joinedRecently(joinedAt(joinedTimestamp), NOW)).toBe(false);
  });

  test.each([[null], [undefined], [{}]])('nor is %p', (member) => {
    expect(joinedRecently(member, NOW)).toBe(false);
  });
});

describe('screeningChange: what a change of a member says about the membership screening', () => {
  const held = { pending: true };
  const passed = { pending: false };

  test('held back before and not now: they have just passed it', () => {
    expect(screeningChange(held, passed)).toBe('passed');
  });

  test.each([
    ['nothing at all', null],
    ['undefined', undefined],
    ['a member with no `pending`', {}],
    ['a partial member, whose `pending` is null', { pending: null, joinedTimestamp: null, partial: true }],
    ['a `pending` that is undefined', { pending: undefined }],
  ])('nothing known of them before (%s), and not held back now: unknown, which the late path decides', (_name, before) => {
    expect(screeningChange(before, passed)).toBe('unknown');
  });

  test('not held back before or now: an ordinary change of a role or a nickname', () => {
    expect(screeningChange(passed, passed)).toBeNull();
  });

  test.each([
    ['held back before and now', held, held],
    ['not held back before, held back now', passed, held],
    ['unknown before, held back now', null, held],
    ['held back before, nothing now', held, null],
    ['held back before, undefined now', held, undefined],
    ['held back before, `pending` null now', held, { pending: null }],
    ['held back before, no `pending` now', held, {}],
    ['nothing before or now', null, null],
  ])('%s: nothing to do', (_name, before, after) => {
    expect(screeningChange(before, after)).toBeNull();
  });
});

describe('guildIdOf', () => {
  test.each([
    ['its guild object', { guild: { id: '300000000000000001' } }, '300000000000000001'],
    ['its guildId, when it has no guild object', { guildId: '300000000000000002' }, '300000000000000002'],
    ['the guild object, before guildId', { guild: { id: '300000000000000001' }, guildId: '300000000000000002' }, '300000000000000001'],
    ['a number, as text', { guild: { id: 300000000000000 } }, '300000000000000'],
    ['neither: nothing', { id: '1' }, ''],
    ['a guild with no id: nothing', { guild: {} }, ''],
    ['a guild whose id is empty: that, not the guildId behind it', { guild: { id: '' }, guildId: '300000000000000002' }, ''],
    ['nothing at all', undefined, ''],
    ['null', null, ''],
  ])('%s', (_name, member, expected) => {
    expect(guildIdOf(member)).toBe(expected);
  });
});
