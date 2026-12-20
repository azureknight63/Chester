'use strict';

const policy = require('../engagementPolicy');

const {
  BEHAVIOURS, RULES, LEVEL_BLURB, rulesFor, levelAllows, retentionMs, plural, describeDays, localHour, hasQuietHours, inQuietHours,
  describeQuietHours, channelInfo, isChannelInfo, governedChannelId, channelVerdict, Governor, getGovernor,
  _resetGovernor, decide,
} = policy;
const { LEVELS } = require('../engagement');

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

  test('a level that is not even a string is treated as off', () => {
    const sneaky = { toString: () => 'lively' };      // would read as "lively" if it were turned into text
    for (const level of [sneaky, 3, ['lively'], true]) {
      expect(rulesFor(level)).toBe(RULES.off);
      expect(levelAllows(level, 'react')).toBe(false);
    }
  });

  test('an unknown behaviour is never allowed', () => {
    expect(levelAllows('lively', 'shout')).toBe(false);
  });

  test('every level switches exactly the behaviours there are on or off (RULES and BEHAVIOURS agree)', () => {
    expect(BEHAVIOURS.length).toBeGreaterThan(0);
    for (const [level, rules] of Object.entries(RULES)) {
      const switches = Object.keys(rules).filter((key) => typeof rules[key] === 'boolean');
      expect([level, switches.sort()]).toEqual([level, [...BEHAVIOURS].sort()]);
    }
  });

  test('plural', () => {
    expect(plural(1, 'reaction')).toBe('1 reaction');
    expect(plural(2, 'reaction')).toBe('2 reactions');
    expect(plural(0, 'reaction')).toBe('0 reactions');
    expect(plural(1, 'reply', 'replies')).toBe('1 reply');
    expect(plural(3, 'reply', 'replies')).toBe('3 replies');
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
    expect(RULES.friendly.chimesPerDay).toBeLessThanOrEqual(RULES.lively.chimesPerDay);
  });

  test('the default caps are the ones Alex chose: at most 3 replies a day, and one conversation-starter every 3 days', () => {
    const repliers = LEVELS.filter((l) => levelAllows(l, 'chime'));
    expect(repliers).toEqual(['friendly', 'lively']);   // so the loop below checked something
    for (const level of repliers) expect([level, RULES[level].chimesPerDay]).toEqual([level, 3]);
    const starters = LEVELS.filter((l) => levelAllows(l, 'start'));
    expect(starters).toEqual(['lively']);
    for (const level of starters) expect([level, RULES[level].starterEveryMs]).toEqual([level, 3 * DAY]);
  });

  test('describeDays: a window in whole days, rounded up so it is never understated, and never "1 days"', () => {
    expect(describeDays(DAY)).toBe('day');
    expect(describeDays(3 * DAY)).toBe('3 days');
    expect(describeDays(2 * DAY)).toBe('2 days');
    expect(describeDays(DAY + 1)).toBe('2 days');
    expect(describeDays(HOUR)).toBe('day');
  });

  test('what lets him open conversations is fully specified, and he may ask the model at least as often as he may post', () => {
    for (const level of LEVELS.filter((l) => levelAllows(l, 'start'))) {
      const rules = rulesFor(level);
      for (const key of ['starterSilenceMs', 'starterEveryMs', 'starterLooksPerDay']) {
        expect(Number.isInteger(rules[key]) && rules[key] > 0).toBe(true);
      }
      const mostPostsInADay = Math.ceil(DAY / rules.starterEveryMs);
      expect(rules.starterLooksPerDay).toBeGreaterThanOrEqual(mostPostsInADay);
    }
    expect(LEVELS.filter((l) => levelAllows(l, 'start'))).toEqual(['lively']);   // so the loop above checked something
  });

  test('the Governor remembers a conversation-starter for as long as any level looks back on it, and everything else for a day', () => {
    const windows = LEVELS.filter((l) => levelAllows(l, 'start')).map((l) => RULES[l].starterEveryMs);
    expect(windows.length).toBeGreaterThan(0);
    expect(retentionMs('start')).toBe(Math.max(DAY, ...windows));
    expect(retentionMs('start')).toBeGreaterThan(DAY);   // the point: a starter's window is longer than a day, so a day's memory would not do
    for (const kind of BEHAVIOURS.filter((b) => b !== 'start')) expect([kind, retentionMs(kind)]).toEqual([kind, DAY]);
  });

  test('RULES and LEVEL_BLURB describe exactly the levels the store accepts, in order', () => {
    expect(LEVELS.length).toBeGreaterThan(0);
    expect(Object.keys(RULES)).toEqual([...LEVELS]);
    expect(Object.keys(LEVEL_BLURB)).toEqual([...LEVELS]);
  });

  test('every behaviour a level allows has the caps it needs (a missing cap would let everything through)', () => {
    const governor = new Governor();
    let allowed = 0;
    for (const level of LEVELS) {
      for (const behaviour of BEHAVIOURS) {
        if (!levelAllows(level, behaviour)) continue;
        allowed += 1;
        const scope = { guildId: G, channelId: C1, level };
        expect(() => governor.allow(behaviour, scope, T0)).not.toThrow();
        expect(governor.allow(behaviour, scope, T0)).toEqual({ ok: true });
      }
    }
    // Not vacuous: something was checked, and not everything is allowed (level off allows nothing).
    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(LEVELS.length * BEHAVIOURS.length);
  });

  test('every cap of every level that allows a behaviour actually bites (a cap that is missing means no limit at all)', () => {
    // One scenario per behaviour, each driving the Governor past the cap it is about.
    const scenarios = {
      react: (g, level) => {                                  // reactions an hour, per channel
        for (let i = 0; i < 200; i++) g.record('react', { guildId: G, channelId: C1 }, T0 + i);
        return { now: T0 + 1000, scope: { guildId: G, channelId: C1, level }, expect: /reactions an hour/ };
      },
      chime: (g, level) => {                                  // replies a day, per server (the cooldown has long passed)
        const gap = RULES[level].chimeCooldownMs + MIN;
        for (let i = 0; i < 40; i++) g.record('chime', { guildId: G, channelId: C1 }, T0 + i * gap);
        return { now: T0 + 39 * gap + gap, scope: { guildId: G, channelId: C1, level }, expect: /replies a day/ };
      },
      start: (g, level) => {                                  // one starter per window, per server across channels
        g.record('start', { guildId: G, channelId: C2 }, T0);
        return { now: T0 + HOUR, scope: { guildId: G, channelId: C1, level }, expect: /one conversation-starter every 3 days in this server/ };
      },
    };
    expect(Object.keys(scenarios)).toEqual([...BEHAVIOURS]);   // a new behaviour needs a scenario here

    let checked = 0;
    for (const level of LEVELS) {
      for (const behaviour of BEHAVIOURS) {
        if (!levelAllows(level, behaviour)) continue;
        const g = new Governor();
        const run = scenarios[behaviour](g, level);
        const verdict = g.allow(behaviour, run.scope, run.now);
        expect({ level, behaviour, ok: verdict.ok }).toEqual({ level, behaviour, ok: false });
        expect(verdict.why).toMatch(run.expect);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  test('the reply cooldown is per channel', () => {
    const g = new Governor();
    g.record('chime', { guildId: G, channelId: C1 }, T0);
    expect(g.allow('chime', { guildId: G, channelId: C1, level: 'friendly' }, T0 + MIN).why).toMatch(/one reply per 30 minutes/);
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

  test('hours or a time zone that make no sense count as quiet: when he cannot tell, he stays silent', () => {
    const noon = new Date(T0);
    const nonsense = [
      undefined, {}, { tz: 'UTC' }, { tz: 'UTC', start: '22', end: 8 }, { tz: 'UTC', start: 22, end: 24 },
      { tz: 'Nowhere/Land', start: 1, end: 2 }, { start: 1, end: 2 },
    ];
    for (const hours of nonsense) expect(inQuietHours(hours, noon)).toBe(true);
    // while a valid "no quiet hours" is still none
    expect(inQuietHours({ tz: 'UTC', start: 5, end: 5 }, noon)).toBe(false);
  });

  test('a date that is not a real time counts as quiet, even where there are no quiet hours', () => {
    const none = { tz: 'UTC', start: 5, end: 5 };
    for (const date of [new Date('not a date'), new Date(NaN), 1766232000000, '2026-12-20T12:00:00Z', {}, null]) {
      expect(inQuietHours(night, date)).toBe(true);
      expect(inQuietHours(none, date)).toBe(true);
    }
    expect(inQuietHours(none, new Date(T0))).toBe(false);          // while a real time is still fine
  });

  test('missing hours (null) count as quiet instead of throwing', () => {
    expect(inQuietHours(null, new Date(T0))).toBe(true);
  });

  test('hasQuietHours: only start === end means none', () => {
    expect(hasQuietHours({ start: 22, end: 8 })).toBe(true);
    expect(hasQuietHours({ start: 0, end: 23 })).toBe(true);
    expect(hasQuietHours({ start: 4, end: 4 })).toBe(false);
  });

  test('every time zone gets its own answer, however the zones are asked in turn', () => {
    const noonUtc = at('2026-12-20T12:00:00Z');
    for (let i = 0; i < 3; i++) {
      expect(localHour(noonUtc, 'UTC')).toBe(12);
      expect(localHour(noonUtc, 'America/New_York')).toBe(7);
      expect(localHour(noonUtc, 'Asia/Tokyo')).toBe(21);
    }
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

  test('a channel that does not say whether it is age-restricted is treated as age-restricted', () => {
    const unsure = channelInfo({ id: C1, isThread: () => false });          // no .nsfw at all
    expect(unsure.nsfw).toBe(true);
    expect(channelVerdict(guild([C1]), unsure)).toBe('nsfw');
    expect(channelInfo({ id: C1, isThread: () => false, nsfw: 'no' }).nsfw).toBe(true);   // not a real boolean either
  });

  test('a thread has no age flag of its own (it follows its parent), so that is not held against it', () => {
    const bare = channelInfo({ id: T1, parentId: C1, isThread: () => true, parent: { nsfw: false } });   // no .nsfw
    expect(bare.nsfw).toBe(false);
    expect(channelVerdict(guild([C1]), bare)).toBeNull();
  });

  test('a parent that does not say whether it is age-restricted counts as age-restricted', () => {
    const vague = channelInfo({ id: T1, parentId: C1, isThread: () => true, nsfw: false, parent: {} });
    expect(vague.parentNsfw).toBe(true);
    expect(channelVerdict(guild([C1]), vague)).toBe('nsfw');
  });

  test('channelVerdict only passes an explicit "not age-restricted": a partial description is refused', () => {
    expect(channelVerdict(guild([C1]), { id: C1, isThread: false, parentId: null })).toBe('nsfw');   // nsfw missing
    expect(channelVerdict(guild([C1]), { id: T1, isThread: true, parentId: C1, nsfw: false })).toBe('nsfw');   // parentNsfw missing
    expect(channelVerdict(guild([C1]), { id: C1, isThread: false, parentId: null, nsfw: false })).toBeNull();
    expect(channelVerdict(undefined, { id: C1, isThread: false, parentId: null, nsfw: false })).toBe('channel');
  });

  test('isChannelInfo accepts a full description and nothing less', () => {
    const full = { id: C1, isThread: false, parentId: null, nsfw: false, parentNsfw: false };
    expect(isChannelInfo(full)).toBe(true);
    expect(isChannelInfo({ ...full, parentId: C2, isThread: true })).toBe(true);
    expect(isChannelInfo(channelInfo(thread()))).toBe(true);
    for (const key of Object.keys(full)) {
      const partial = { ...full };
      delete partial[key];
      expect([key, isChannelInfo(partial)]).toEqual([key, false]);
    }
    expect(isChannelInfo({ ...full, nsfw: 'false' })).toBe(false);
    expect(isChannelInfo({ ...full, parentNsfw: 0 })).toBe(false);
    expect(isChannelInfo({ ...full, parentId: 5 })).toBe(false);
    expect(isChannelInfo({ ...full, id: 5 })).toBe(false);
    expect(isChannelInfo(undefined)).toBe(false);
    expect(isChannelInfo(thread())).toBe(false);                   // a raw discord.js channel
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

  test('a thread whose parent cannot be seen is treated as age-restricted, not as safe', () => {
    const orphan = thread();
    delete orphan.parent;
    expect(channelInfo(orphan)).toMatchObject({ isThread: true, parentId: C1, parentNsfw: true });
    expect(channelVerdict(guild([C1]), channelInfo(orphan))).toBe('nsfw');
  });

  test('governedChannelId: a thread is its parent, anything else is itself', () => {
    expect(governedChannelId(channelInfo(thread()))).toBe(C1);
    expect(governedChannelId(channelInfo(channel()))).toBe(C1);
    expect(governedChannelId(channelInfo(channel({ id: C2 })))).toBe(C2);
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

  test('starters: one every 3 days per server, whichever channel, and free again exactly 3 days on', () => {
    const g = new Governor();
    const refused = { ok: false, why: 'one conversation-starter every 3 days in this server' };
    g.record('start', ctx('lively', C1), T0);
    for (const [channel, later] of [[C1, HOUR], [C2, HOUR], [C2, DAY + HOUR], [C2, 2 * DAY + 23 * HOUR]]) {
      expect([channel, later, g.allow('start', ctx('lively', channel), T0 + later)]).toEqual([channel, later, refused]);
    }
    expect(g.allow('start', ctx('lively', C2), T0 + 3 * DAY - 1)).toEqual(refused);
    expect(g.allow('start', ctx('lively', C2), T0 + 3 * DAY)).toEqual({ ok: true });
    expect(g.allow('start', { guildId: '888888888888888888', channelId: C1, level: 'lively' }, T0 + HOUR)).toEqual({ ok: true });   // another server has its own
  });

  test('a conversation-starter is still counted after everything else has been forgotten (a day on, and two days on)', () => {
    const g = new Governor();
    g.record('start', ctx('lively', C1), T0);
    g.record('react', ctx('lively', C2), T0 + 2 * DAY);   // any write prunes: this one would drop a starter that was kept only for a day
    expect(g.usage(G, T0 + 2 * DAY).start).toBe(0);        // "the last 24 hours" no longer shows it...
    expect(g.allow('start', ctx('lively', C2), T0 + 2 * DAY).ok).toBe(false);   // ...but the cap still does
    g.record('react', ctx('lively', C2), T0 + 3 * DAY + HOUR);
    expect(g.allow('start', ctx('lively', C2), T0 + 3 * DAY + HOUR).ok).toBe(true);
    expect(g.events.filter((e) => e.kind === 'start')).toHaveLength(0);   // and once the window has passed it is forgotten, so memory stays bounded
  });

  test('a level that does not allow the behaviour refuses it, caps or no caps', () => {
    const g = new Governor();
    const refused = { ok: false, why: 'not allowed at this level' };
    expect(g.allow('chime', ctx('quiet'), T0)).toEqual(refused);
    expect(g.allow('start', ctx('friendly'), T0)).toEqual(refused);
    expect(g.allow('react', ctx('off'), T0)).toEqual(refused);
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

describe('the Governor: what it cannot make sense of', () => {
  const ctx = (over = {}) => ({ guildId: G, channelId: C1, level: 'friendly', ...over });

  test.each([NaN, Infinity, -Infinity, '1766232000000', null, {}])('allow() refuses a time of %p instead of counting nothing', (now) => {
    const g = new Governor();
    for (let i = 0; i < 50; i++) g.record('react', ctx(), T0);    // far beyond any cap
    expect(g.allow('react', ctx(), now)).toMatchObject({ ok: false, why: expect.stringMatching(/time/) });
    expect(g.allow('chime', ctx(), now).ok).toBe(false);
  });

  test('allow() refuses a missing server or channel instead of counting against one called "undefined"', () => {
    const g = new Governor();
    for (const bad of [undefined, null, '']) {
      expect(g.allow('react', ctx({ guildId: bad }), T0)).toMatchObject({ ok: false, why: expect.stringMatching(/server or channel/) });
      expect(g.allow('react', ctx({ channelId: bad }), T0)).toMatchObject({ ok: false, why: expect.stringMatching(/server or channel/) });
    }
  });

  test.each([
    ['a time that is not finite', 'react', {}, NaN],
    ['a time that is not a number', 'react', {}, '5'],
    ['a behaviour nothing counts (a cap would never fill)', 'reakt', {}, T0],
    ['a missing behaviour', undefined, {}, T0],
    ['no server', 'react', { guildId: undefined }, T0],
    ['no channel', 'react', { channelId: '' }, T0],
  ])('record() throws, and remembers nothing, for %s', (_what, behaviour, scope, now) => {
    const g = new Governor();
    g.record('react', ctx(), T0);
    expect(() => g.record(behaviour, ctx(scope), now)).toThrow(TypeError);
    expect(g.events).toHaveLength(1);                              // the earlier one was not wiped by a NaN
  });

  test('markEvaluated() throws on a missing channel or a time that is not finite; evaluationDue() says "not due"', () => {
    const g = new Governor();
    g.markEvaluated({ channelId: C1 }, T0);
    expect(() => g.markEvaluated({ channelId: C1 }, NaN)).toThrow(TypeError);
    expect(() => g.markEvaluated({ channelId: undefined }, T0)).toThrow(TypeError);
    expect(g.evaluated.size).toBe(1);
    expect(g.evaluationDue({ channelId: C2, level: 'friendly' }, NaN)).toBe(false);
    expect(g.evaluationDue({ channelId: undefined, level: 'friendly' }, T0)).toBe(false);
    expect(g.evaluationDue({ channelId: C2, level: 'friendly' }, T0)).toBe(true);          // while a sane question is answered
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
      g.markEvaluated({ channelId: String(10 ** 15 + i) }, T0 + i);
    }
    expect(g.events).toHaveLength(50);
    expect(g.evaluated.size).toBe(50);
    // Each way of writing prunes by itself (checked on separate governors, so one cannot hide the other).
    g.record('react', { guildId: G, channelId: C1 }, T0 + 2 * DAY);
    expect(g.events).toHaveLength(1);              // only the new one is left
    expect(g.evaluated.size).toBe(0);              // and the old schedule entries went with it
  });

  test('...and marking an evaluation prunes on its own too', () => {
    const g = new Governor();
    for (let i = 0; i < 50; i++) {
      g.record('react', { guildId: G, channelId: C1 }, T0 + i);
      g.markEvaluated({ channelId: String(10 ** 15 + i) }, T0 + i);
    }
    g.markEvaluated({ channelId: C2 }, T0 + 2 * DAY);
    expect(g.evaluated.size).toBe(1);
    expect(g.events).toHaveLength(0);
  });

  test('asking (allow, usage, evaluationDue) never changes what is remembered', () => {
    const g = new Governor();
    g.record('react', { guildId: G, channelId: C1 }, T0);
    g.markEvaluated({ channelId: C1 }, T0);
    g.allow('react', { guildId: G, channelId: C1, level: 'quiet' }, T0 + 2 * DAY);
    g.usage(G, T0 + 2 * DAY);
    g.evaluationDue({ channelId: C1, level: 'quiet' }, T0 + 2 * DAY);
    expect(g.events).toHaveLength(1);
    expect(g.evaluated.size).toBe(1);
  });

  test('usage reports every behaviour there is', () => {
    expect(Object.keys(new Governor().usage(G, T0))).toEqual([...BEHAVIOURS]);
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

  test('anything it cannot make sense of is a refusal, never a yes', () => {
    const rawChannel = { id: C1, isThread: () => false, parentId: null, nsfw: false };   // a discord.js channel, not channelInfo()
    expect(ask({ channel: rawChannel })).toEqual({ ok: false, reason: 'channel' });
    // A raw discord.js thread would otherwise slip through: its parent is on the list, and its
    // age restriction lives in fields that channelInfo() would have read and a raw channel lacks.
    const rawThread = { id: T1, isThread: () => true, parentId: C1, nsfw: false, parent: { nsfw: true } };
    expect(ask({ channel: rawThread })).toEqual({ ok: false, reason: 'channel' });
    expect(ask({ channel: channelInfo(rawThread) })).toEqual({ ok: false, reason: 'nsfw' });   // the same thread, properly read
    expect(ask({ channel: undefined })).toEqual({ ok: false, reason: 'channel' });
    expect(ask({ guild: undefined })).toEqual({ ok: false, reason: 'level' });
    expect(ask({ guild: guildWith({ channels: undefined }) })).toEqual({ ok: false, reason: 'channel' });
    expect(ask({ guild: guildWith({ hours: undefined }) })).toEqual({ ok: false, reason: 'quiet-hours' });
    expect(ask({ guild: guildWith({ hours: { tz: 'Nope/Nope', start: 22, end: 8 } }) })).toEqual({ ok: false, reason: 'quiet-hours' });
  });

  test('a partial description of a channel is refused, whatever it leaves out', () => {
    const partials = [
      { id: C1, isThread: false },                                     // no age flags
      { id: C1, isThread: false, parentId: null, nsfw: false },        // no parentNsfw
      { id: T1, isThread: true, parentId: C1 },                        // a thread of an unknown-age parent
      { id: C1, isThread: false, parentId: null, nsfw: false, parentNsfw: 'false' },
    ];
    for (const channel of partials) expect(ask({ channel })).toEqual({ ok: false, reason: 'channel' });
  });

  test('a date that is not a real time is refused as quiet hours, even for a server with none', () => {
    const noQuietHours = guildWith({ hours: { tz: 'UTC', start: 3, end: 3 } });
    for (const date of [new Date('x'), new Date(NaN), T0, null]) {
      expect(ask({ guild: noQuietHours, date })).toEqual({ ok: false, reason: 'quiet-hours' });
    }
    expect(ask({ guild: noQuietHours, date: new Date(T0) })).toEqual({ ok: true });
  });

  test('a missing server id is refused rather than counted against a shared bucket', () => {
    for (const guildId of [undefined, null, '']) expect(ask({ guildId })).toEqual({ ok: false, reason: 'level' });
  });

  test('hours that are null (not just missing) count as quiet', () => {
    expect(ask({ guild: guildWith({ hours: null }) })).toEqual({ ok: false, reason: 'quiet-hours' });
  });

  test('a thread whose parent cannot be seen is refused as age-restricted', () => {
    const orphan = channelInfo({ id: T1, parentId: C1, isThread: () => true, nsfw: false });   // no .parent
    expect(ask({ channel: orphan })).toEqual({ ok: false, reason: 'nsfw' });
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
