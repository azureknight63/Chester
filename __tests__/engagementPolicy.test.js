'use strict';

const policy = require('../engagementPolicy');

const {
  BEHAVIOURS, RULES, LEVEL_BLURB, rulesFor, levelAllows, localHour, inQuietHours, describeQuietHours,
  channelInfo, channelVerdict, Governor, getGovernor, _resetGovernor, decide,
} = policy;

const G = '111111111111111111';
const C1 = '333333333333333333';
const C2 = '444444444444444444';
const T1 = '777777777777777777';          // a thread
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);   // 12:00 UTC, outside the default quiet hours

describe('what each level allows', () => {
  test.each([
    ['off', false, false, false],
    ['quiet', true, false, false],
    ['friendly', true, true, false],
    ['lively', true, true, true],
  ])('%s: react=%s chime=%s start=%s', (level, react, chime, start) => {
    expect(levelAllows(level, 'react')).toBe(react);
    expect(levelAllows(level, 'chime')).toBe(chime);
    expect(levelAllows(level, 'start')).toBe(start);
  });

  test('an unknown or missing level is treated as off', () => {
    for (const level of ['berserk', undefined, null, '']) {
      expect(rulesFor(level)).toBe(RULES.off);
      expect(levelAllows(level, 'react')).toBe(false);
    }
  });

  test('an unknown behaviour is never allowed', () => {
    expect(levelAllows('lively', 'shout')).toBe(false);
  });

  test('every rung adds behaviours and loosens the caps', () => {
    const rungs = ['off', 'quiet', 'friendly', 'lively'];
    for (let i = 1; i < rungs.length; i++) {
      const lower = RULES[rungs[i - 1]];
      const higher = RULES[rungs[i]];
      for (const b of BEHAVIOURS) if (lower[b]) expect(higher[b]).toBe(true);
    }
    expect(RULES.quiet.evalEveryMs).toBeGreaterThan(RULES.friendly.evalEveryMs);
    expect(RULES.friendly.evalEveryMs).toBeGreaterThan(RULES.lively.evalEveryMs);
    expect(RULES.quiet.reactionsPerHour).toBeLessThan(RULES.friendly.reactionsPerHour);
    expect(RULES.friendly.reactionsPerHour).toBeLessThan(RULES.lively.reactionsPerHour);
    expect(RULES.friendly.chimeCooldownMs).toBeGreaterThan(RULES.lively.chimeCooldownMs);
    expect(RULES.friendly.chimesPerDay).toBeLessThan(RULES.lively.chimesPerDay);
  });

  test('the rules cannot be changed at runtime', () => {
    expect(Object.isFrozen(RULES)).toBe(true);
    for (const level of Object.keys(RULES)) expect(Object.isFrozen(RULES[level])).toBe(true);
  });

  test('every level has a one-line description', () => {
    for (const level of Object.keys(RULES)) expect(LEVEL_BLURB[level]).toEqual(expect.any(String));
  });
});

describe('quiet hours', () => {
  const night = { tz: 'UTC', start: 22, end: 8 };
  const at = (iso) => new Date(iso);

  test('wrap past midnight: quiet from 22:00 up to, not including, 08:00', () => {
    expect(inQuietHours(night, at('2026-12-20T21:59:00Z'))).toBe(false);
    expect(inQuietHours(night, at('2026-12-20T22:00:00Z'))).toBe(true);
    expect(inQuietHours(night, at('2026-12-21T00:30:00Z'))).toBe(true);
    expect(inQuietHours(night, at('2026-12-21T07:59:00Z'))).toBe(true);
    expect(inQuietHours(night, at('2026-12-21T08:00:00Z'))).toBe(false);
    expect(inQuietHours(night, at('2026-12-21T12:00:00Z'))).toBe(false);
  });

  test('a window that does not wrap', () => {
    const siesta = { tz: 'UTC', start: 13, end: 15 };
    expect(inQuietHours(siesta, at('2026-12-20T12:59:00Z'))).toBe(false);
    expect(inQuietHours(siesta, at('2026-12-20T13:00:00Z'))).toBe(true);
    expect(inQuietHours(siesta, at('2026-12-20T14:59:00Z'))).toBe(true);
    expect(inQuietHours(siesta, at('2026-12-20T15:00:00Z'))).toBe(false);
  });

  test('start equal to end means there are no quiet hours at all', () => {
    for (const hour of [0, 6, 12, 23]) {
      expect(inQuietHours({ tz: 'UTC', start: 5, end: 5 }, new Date(Date.UTC(2026, 11, 20, hour)))).toBe(false);
    }
  });

  test('uses the server\'s own time zone', () => {
    const ny = { tz: 'America/New_York', start: 22, end: 8 };
    const noonUtc = at('2026-12-20T12:00:00Z');
    expect(inQuietHours(night, noonUtc)).toBe(false);                   // midday in UTC...
    expect(inQuietHours(ny, noonUtc)).toBe(true);                       // ...but 07:00 in New York
    expect(inQuietHours(ny, at('2026-12-20T16:00:00Z'))).toBe(false);   // 11:00 in New York
    expect(inQuietHours(ny, at('2026-12-21T04:00:00Z'))).toBe(true);    // 23:00 in New York
  });

  test('follows daylight saving time', () => {
    const ny = { tz: 'America/New_York', start: 22, end: 8 };
    expect(inQuietHours(ny, at('2026-07-01T02:00:00Z'))).toBe(true);    // 22:00 EDT
    expect(inQuietHours(ny, at('2026-12-20T02:00:00Z'))).toBe(false);   // 21:00 EST
  });

  test('localHour at and around midnight is 0, never 24', () => {
    expect(localHour(at('2026-12-21T00:00:00Z'), 'UTC')).toBe(0);
    expect(localHour(at('2026-12-21T00:30:00Z'), 'UTC')).toBe(0);
    expect(localHour(at('2026-12-21T23:59:00Z'), 'UTC')).toBe(23);
    expect(localHour(at('2026-12-20T05:00:00Z'), 'America/New_York')).toBe(0);
  });

  test('an invalid time zone falls back to UTC instead of throwing', () => {
    expect(localHour(at('2026-12-20T13:00:00Z'), 'Nowhere/Land')).toBe(13);
    expect(inQuietHours({ tz: 'Nowhere/Land', start: 22, end: 8 }, at('2026-12-20T23:00:00Z'))).toBe(true);
  });

  test('describeQuietHours', () => {
    expect(describeQuietHours({ tz: 'UTC', start: 22, end: 8 })).toBe('22:00-08:00 UTC');
    expect(describeQuietHours({ tz: 'Europe/London', start: 0, end: 6 })).toBe('00:00-06:00 Europe/London');
    expect(describeQuietHours({ tz: 'UTC', start: 3, end: 3 })).toBe('none');
  });
});

describe('channels', () => {
  const channel = (over = {}) => ({ id: C1, parentId: null, nsfw: false, isThread: () => false, ...over });
  const thread = (over = {}) => channel({ id: T1, parentId: C1, isThread: () => true, parent: { nsfw: false }, ...over });
  const guild = (channels) => ({ channels });

  test('channelInfo reads the facts the rules need', () => {
    expect(channelInfo(channel())).toEqual({ id: C1, isThread: false, parentId: null, nsfw: false, parentNsfw: false });
    expect(channelInfo(thread({ parent: { nsfw: true } }))).toEqual({ id: T1, isThread: true, parentId: C1, nsfw: false, parentNsfw: true });
  });

  test('channelInfo copes with a channel object that has no isThread', () => {
    expect(channelInfo({ id: C1 })).toMatchObject({ id: C1, isThread: false });
  });

  test('a listed channel is eligible, an unlisted one is not', () => {
    expect(channelVerdict(guild([C1]), channelInfo(channel()))).toBeNull();
    expect(channelVerdict(guild([C2]), channelInfo(channel()))).toBe('channel');
    expect(channelVerdict(guild([]), channelInfo(channel()))).toBe('channel');
  });

  test('a listed channel that is age-restricted is never eligible', () => {
    expect(channelVerdict(guild([C1]), channelInfo(channel({ nsfw: true })))).toBe('nsfw');
  });

  test('a thread counts as its parent channel', () => {
    expect(channelVerdict(guild([C1]), channelInfo(thread()))).toBeNull();
    expect(channelVerdict(guild([C2]), channelInfo(thread()))).toBe('channel');
    expect(channelVerdict(guild([C1]), channelInfo(thread({ parent: { nsfw: true } })))).toBe('nsfw');
  });

  test('listing the thread itself does not make it eligible', () => {
    expect(channelVerdict(guild([T1]), channelInfo(thread()))).toBe('channel');
  });

  test('a thread whose parent is unknown is not eligible', () => {
    expect(channelVerdict(guild([C1]), channelInfo(thread({ parentId: null })))).toBe('channel');
  });
});

describe('the Governor: caps', () => {
  const ctx = (level, channelId = C1) => ({ guildId: G, channelId, level });

  test('reactions: a per-channel hourly cap, freed as the hour rolls on', () => {
    const g = new Governor();
    const cap = RULES.quiet.reactionsPerHour;
    for (let i = 0; i < cap; i++) {
      expect(g.allow('react', ctx('quiet'), T0 + i * MIN)).toEqual({ ok: true });
      g.record('react', ctx('quiet'), T0 + i * MIN);
    }
    const blocked = g.allow('react', ctx('quiet'), T0 + cap * MIN);
    expect(blocked.ok).toBe(false);
    expect(blocked.why).toMatch(new RegExp(`${cap} reactions an hour`));
    expect(g.allow('react', ctx('quiet', C2), T0 + cap * MIN).ok).toBe(true);     // another channel is unaffected
    expect(g.allow('react', ctx('quiet'), T0 + HOUR + MIN).ok).toBe(true);        // the first ones have aged out
  });

  test('replies: a cooldown per channel', () => {
    const g = new Governor();
    g.record('chime', ctx('friendly'), T0);
    expect(g.allow('chime', ctx('friendly'), T0 + 29 * MIN).ok).toBe(false);
    expect(g.allow('chime', ctx('friendly'), T0 + 30 * MIN).ok).toBe(true);
    expect(g.allow('chime', ctx('friendly', C2), T0 + MIN).ok).toBe(true);        // another channel has no cooldown
  });

  test('replies: a daily cap per server, shared by its channels', () => {
    const g = new Governor();
    const cap = RULES.friendly.chimesPerDay;
    for (let i = 0; i < cap; i++) g.record('chime', ctx('friendly', i % 2 ? C1 : C2), T0 + i * HOUR / 4);
    const later = T0 + 3 * HOUR;
    const blocked = g.allow('chime', ctx('friendly', '999999999999999999'), later);
    expect(blocked.ok).toBe(false);
    expect(blocked.why).toMatch(new RegExp(`${cap} replies a day`));
    expect(g.allow('chime', ctx('friendly', '999999999999999999'), T0 + DAY + HOUR).ok).toBe(true);
  });

  test('replies: another server has its own daily allowance', () => {
    const g = new Governor();
    for (let i = 0; i < RULES.friendly.chimesPerDay; i++) g.record('chime', ctx('friendly'), T0 + i);
    expect(g.allow('chime', { guildId: '888888888888888888', channelId: '999999999999999999', level: 'friendly' }, T0 + HOUR).ok).toBe(true);
  });

  test('starters: one a day per channel and three a day per server at lively', () => {
    const g = new Governor();
    g.record('start', ctx('lively', C1), T0);
    expect(g.allow('start', ctx('lively', C1), T0 + HOUR).ok).toBe(false);
    expect(g.allow('start', ctx('lively', C2), T0 + HOUR).ok).toBe(true);
    g.record('start', ctx('lively', C2), T0 + MIN);
    g.record('start', ctx('lively', '999999999999999999'), T0 + 2 * MIN);
    const blocked = g.allow('start', ctx('lively', '121212121212121212'), T0 + HOUR);
    expect(blocked.ok).toBe(false);
    expect(blocked.why).toMatch(/3 conversation-starters a day/);
    expect(g.allow('start', ctx('lively', C1), T0 + DAY + HOUR).ok).toBe(true);
  });

  test('a level that does not allow the behaviour refuses it, caps or no caps', () => {
    const g = new Governor();
    expect(g.allow('chime', ctx('quiet'), T0)).toEqual({ ok: false, why: 'level' });
    expect(g.allow('start', ctx('friendly'), T0)).toEqual({ ok: false, why: 'level' });
    expect(g.allow('react', ctx('off'), T0)).toEqual({ ok: false, why: 'level' });
  });

  test('an unknown behaviour is refused', () => {
    expect(new Governor().allow('shout', ctx('lively'), T0).ok).toBe(false);
  });

  test('numbers are not mixed up between ids given as numbers or strings', () => {
    const g = new Governor();
    g.record('chime', { guildId: Number(1), channelId: Number(2) }, T0);
    expect(g.allow('chime', { guildId: '1', channelId: '2', level: 'friendly' }, T0 + MIN).ok).toBe(false);
  });
});

describe('the Governor: schedule and usage', () => {
  test('a channel is due the first time, then only after the level\'s interval', () => {
    const g = new Governor();
    expect(g.evaluationDue({ channelId: C1, level: 'friendly' }, T0)).toBe(true);
    g.markEvaluated({ channelId: C1 }, T0);
    expect(g.evaluationDue({ channelId: C1, level: 'friendly' }, T0 + 9 * MIN)).toBe(false);
    expect(g.evaluationDue({ channelId: C1, level: 'friendly' }, T0 + 10 * MIN)).toBe(true);
  });

  test('the interval depends on the level: quiet is slower, lively faster', () => {
    const g = new Governor();
    g.markEvaluated({ channelId: C1 }, T0);
    expect(g.evaluationDue({ channelId: C1, level: 'quiet' }, T0 + 12 * MIN)).toBe(false);
    expect(g.evaluationDue({ channelId: C1, level: 'lively' }, T0 + 6 * MIN)).toBe(true);
  });

  test('a channel at level off is never due', () => {
    expect(new Governor().evaluationDue({ channelId: C1, level: 'off' }, T0)).toBe(false);
  });

  test('channels are scheduled independently', () => {
    const g = new Governor();
    g.markEvaluated({ channelId: C1 }, T0);
    expect(g.evaluationDue({ channelId: C2, level: 'friendly' }, T0 + MIN)).toBe(true);
  });

  test('usage counts the last 24 hours for one server', () => {
    const g = new Governor();
    g.record('react', { guildId: G, channelId: C1 }, T0);
    g.record('react', { guildId: G, channelId: C2 }, T0 + MIN);
    g.record('chime', { guildId: G, channelId: C1 }, T0 + 2 * MIN);
    g.record('start', { guildId: '888888888888888888', channelId: C1 }, T0 + 3 * MIN);
    expect(g.usage(G, T0 + HOUR)).toEqual({ react: 2, chime: 1, start: 0 });
    expect(g.usage(G, T0 + DAY + HOUR)).toEqual({ react: 0, chime: 0, start: 0 });
  });

  test('old records are forgotten, so memory cannot grow without bound', () => {
    const g = new Governor();
    for (let i = 0; i < 50; i++) {
      g.record('react', { guildId: G, channelId: C1 }, T0 + i);
      g.markEvaluated({ channelId: `${i + 100000000000000000}` }, T0 + i);
    }
    g.usage(G, T0 + 2 * DAY);
    expect(g.events).toHaveLength(0);
    expect(g.evaluated.size).toBe(0);
  });

  test('getGovernor is shared until reset', () => {
    _resetGovernor();
    const g = getGovernor();
    expect(getGovernor()).toBe(g);
    _resetGovernor();
    expect(getGovernor()).not.toBe(g);
  });
});

describe('decide', () => {
  const guildWith = (over = {}) => ({
    level: 'friendly', channels: [C1], greet: { on: false, channel: null }, hours: { tz: 'UTC', start: 22, end: 8 }, ...over,
  });
  const chan = (over = {}) => ({ id: C1, isThread: false, parentId: null, nsfw: false, parentNsfw: false, ...over });
  const ask = (over = {}) => decide({
    enabled: true, guild: guildWith(), guildId: G, channel: chan(), behaviour: 'chime',
    governor: new Governor(), date: new Date(T0), ...over,
  });

  test('yes when everything lines up', () => {
    expect(ask()).toEqual({ ok: true });
  });

  test('no while the global gate is off', () => {
    expect(ask({ enabled: false })).toEqual({ ok: false, reason: 'disabled' });
  });

  test('no when the level does not allow it (including an unknown behaviour)', () => {
    expect(ask({ guild: guildWith({ level: 'off' }) })).toEqual({ ok: false, reason: 'level' });
    expect(ask({ guild: guildWith({ level: 'quiet' }) })).toEqual({ ok: false, reason: 'level' });
    expect(ask({ behaviour: 'shout' })).toEqual({ ok: false, reason: 'level' });
  });

  test('no in a channel that is not on the list, or is age-restricted', () => {
    expect(ask({ channel: chan({ id: C2 }) })).toEqual({ ok: false, reason: 'channel' });
    expect(ask({ channel: chan({ nsfw: true }) })).toEqual({ ok: false, reason: 'nsfw' });
  });

  test('no during quiet hours, yes just after', () => {
    expect(ask({ date: new Date(Date.UTC(2026, 11, 20, 23, 0)) })).toEqual({ ok: false, reason: 'quiet-hours' });
    expect(ask({ date: new Date(Date.UTC(2026, 11, 21, 8, 0)) })).toEqual({ ok: true });
  });

  test('quiet hours are in the server\'s time zone', () => {
    const guild = guildWith({ hours: { tz: 'Asia/Tokyo', start: 22, end: 8 } });
    expect(ask({ guild, date: new Date(Date.UTC(2026, 11, 20, 14, 0)) })).toEqual({ ok: false, reason: 'quiet-hours' });   // 23:00 in Tokyo
    expect(ask({ guild, date: new Date(Date.UTC(2026, 11, 20, 3, 0)) })).toEqual({ ok: true });                            // 12:00 in Tokyo
  });

  test('no once a cap is reached, and the reason says which', () => {
    const governor = new Governor();
    governor.record('chime', { guildId: G, channelId: C1 }, T0 - 5 * MIN);
    const result = ask({ governor });
    expect(result).toMatchObject({ ok: false, reason: 'cap' });
    expect(result.detail).toMatch(/one reply per 30 minutes/);
  });

  test('a thread is judged by its parent channel, and counts against the parent\'s caps', () => {
    const governor = new Governor();
    const inThread = chan({ id: T1, isThread: true, parentId: C1 });
    expect(ask({ governor, channel: inThread })).toEqual({ ok: true });
    governor.record('chime', { guildId: G, channelId: C1 }, T0 - MIN);
    expect(ask({ governor, channel: inThread })).toMatchObject({ ok: false, reason: 'cap' });
    expect(ask({ governor, channel: chan() })).toMatchObject({ ok: false, reason: 'cap' });
  });

  test('the checks run in a fixed order: gate, level, channel, quiet hours, caps', () => {
    const governor = new Governor();
    governor.record('chime', { guildId: G, channelId: C1 }, T0 - MIN);
    const night = new Date(Date.UTC(2026, 11, 20, 23, 0));
    const everythingWrong = { enabled: false, guild: guildWith({ level: 'off' }), channel: chan({ id: C2 }), governor, date: night };
    expect(ask(everythingWrong).reason).toBe('disabled');
    expect(ask({ ...everythingWrong, enabled: true }).reason).toBe('level');
    expect(ask({ ...everythingWrong, enabled: true, guild: guildWith() }).reason).toBe('channel');
    expect(ask({ ...everythingWrong, enabled: true, guild: guildWith(), channel: chan() }).reason).toBe('quiet-hours');
    expect(ask({ ...everythingWrong, enabled: true, guild: guildWith(), channel: chan(), date: new Date(T0) }).reason).toBe('cap');
  });

  test('deciding does not use up the allowance: only record() does', () => {
    const governor = new Governor();
    for (let i = 0; i < 20; i++) expect(ask({ governor })).toEqual({ ok: true });
  });

  test('defaults to the shared governor and the current time', () => {
    _resetGovernor();
    const result = decide({ enabled: true, guild: guildWith({ hours: { tz: 'UTC', start: 3, end: 3 } }), guildId: G, channel: chan(), behaviour: 'react' });
    expect(result).toEqual({ ok: true });
  });
});
