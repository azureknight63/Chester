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
    expect(g.count('start', T0 + 3 * DAY + HOUR, Infinity, { guildId: G })).toBe(0);   // and once the window has passed it is forgotten, so memory stays bounded (a window of Infinity counts whatever is still held)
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
    expect(g.footprint().events).toBe(1);                          // the earlier one was not wiped by a NaN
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
    expect(g.footprint().events).toBe(50);
    expect(g.evaluated.size).toBe(50);
    // Each way of writing prunes by itself (checked on separate governors, so one cannot hide the other).
    g.record('react', { guildId: G, channelId: C1 }, T0 + 2 * DAY);
    expect(g.footprint().events).toBe(1);          // only the new one is left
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
    expect(g.footprint().events).toBe(0);
  });

  test('asking (allow, usage, evaluationDue) never changes what is remembered', () => {
    const g = new Governor();
    g.record('react', { guildId: G, channelId: C1 }, T0);
    g.markEvaluated({ channelId: C1 }, T0);
    g.allow('react', { guildId: G, channelId: C1, level: 'quiet' }, T0 + 2 * DAY);
    g.usage(G, T0 + 2 * DAY);
    g.evaluationDue({ channelId: C1, level: 'quiet' }, T0 + 2 * DAY);
    expect(g.footprint().events).toBe(1);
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

// ---------------------------------------------------------------------------
// The Governor with several servers at once. These pin what he does when he is in many servers: they were
// written against the version that kept one flat list for all of them, and hold unchanged for the version
// that keeps a bucket per server.
// ---------------------------------------------------------------------------

describe('what the module offers (the shape of the Governor is not changed by how it stores things)', () => {
  test('the module exports exactly these names', () => {
    expect(Object.keys(policy).sort()).toEqual([
      'BEHAVIOURS', 'Governor', 'LEVEL_BLURB', 'RULES', '_resetGovernor', 'channelInfo', 'channelVerdict', 'decide', 'describeDays',
      'describeQuietHours', 'getGovernor', 'governedChannelId', 'hasQuietHours', 'inQuietHours', 'isChannelInfo', 'levelAllows',
      'localHour', 'plural', 'retentionMs', 'rulesFor',
    ]);
  });

  test('the Governor has exactly these methods, and a fresh one answers every question with nothing', () => {
    expect(Object.getOwnPropertyNames(Governor.prototype).sort()).toEqual([
      'allow', 'constructor', 'count', 'evaluationDue', 'footprint', 'markEvaluated', 'prune', 'record', 'usage',
    ]);
    const g = new Governor();
    expect(g.usage(G, T0)).toEqual({ react: 0, chime: 0, start: 0 });
    expect(g.count('react', T0, DAY, {})).toBe(0);
    expect(g.evaluationDue({ channelId: C1, level: 'friendly' }, T0)).toBe(true);
    expect(g.allow('start', { guildId: G, channelId: C1, level: 'lively' }, T0)).toEqual({ ok: true });
    expect(() => g.prune(T0)).not.toThrow();
  });
});

describe('the Governor across several servers', () => {
  const guilds = ['111111111111111111', '222222222222222222', '333333333333333333', '555555555555555555'];
  // Channel ids are unique across Discord, so each server here has channels of its own.
  const channelOf = (guild, n) => `${guild.slice(0, 4)}${String(n).padStart(14, '0')}`;
  const where = (guild, n = 1) => ({ guildId: guild, channelId: channelOf(guild, n) });
  const ctxOf = (guild, level, n = 1) => ({ ...where(guild, n), level });

  // What he still remembers, whatever its age: a window of Infinity looks back for ever, so this counts every
  // event that has not been forgotten yet. (It is how these tests see pruning without looking inside.)
  const retained = (g, now) => BEHAVIOURS.reduce((sum, kind) => sum + g.count(kind, now, Infinity, {}), 0);
  const retainedIn = (g, guild, now) => BEHAVIOURS.reduce((sum, kind) => sum + g.count(kind, now, Infinity, { guildId: guild }), 0);

  test('each server has its own caps: filling one leaves the others as they were', () => {
    const g = new Governor();
    const [busy, ...others] = guilds;
    for (let i = 0; i < RULES.lively.reactionsPerHour; i++) g.record('react', where(busy), T0 + i);
    for (let i = 0; i < RULES.lively.chimesPerDay; i++) g.record('chime', where(busy, 2 + i), T0 + i);
    g.record('start', where(busy, 9), T0);
    const later = T0 + 5 * MIN;
    expect(g.allow('react', ctxOf(busy, 'lively'), later).ok).toBe(false);
    expect(g.allow('chime', ctxOf(busy, 'lively', 7), later).ok).toBe(false);            // the server's daily cap, a channel that never replied
    expect(g.allow('start', ctxOf(busy, 'lively', 8), later).ok).toBe(false);
    for (const guild of others) {
      for (const behaviour of BEHAVIOURS) expect([guild, behaviour, g.allow(behaviour, ctxOf(guild, 'lively'), later)]).toEqual([guild, behaviour, { ok: true }]);
    }
  });

  test('count answers for one server, one channel, both, or everything, and only for the kind and the window asked', () => {
    const g = new Governor();
    const [a, b] = guilds;
    g.record('react', where(a, 1), T0);
    g.record('react', where(a, 1), T0 + MIN);
    g.record('react', where(a, 2), T0 + MIN);
    g.record('chime', where(a, 1), T0 + MIN);
    g.record('react', where(b, 1), T0 + MIN);
    const now = T0 + 10 * MIN;
    expect(g.count('react', now, HOUR, { guildId: a })).toBe(3);
    expect(g.count('react', now, HOUR, { guildId: b })).toBe(1);
    expect(g.count('react', now, HOUR, { guildId: a, channelId: channelOf(a, 1) })).toBe(2);
    expect(g.count('react', now, HOUR, { guildId: a, channelId: channelOf(a, 2) })).toBe(1);
    expect(g.count('react', now, HOUR, { channelId: channelOf(b, 1) })).toBe(1);
    expect(g.count('react', now, HOUR, {})).toBe(4);
    expect(g.count('chime', now, HOUR, {})).toBe(1);
    expect(g.count('start', now, HOUR, {})).toBe(0);
    expect(g.count('react', now, 9 * MIN + 1, { guildId: a })).toBe(2);                   // the first one is 10 minutes old
    expect(g.count('react', now, 9 * MIN, { guildId: a })).toBe(0);
    expect(g.count('react', now, HOUR, { guildId: '999999999999999999' })).toBe(0);       // a server he has never been in
  });

  test('an event is in a window up to, not including, its age; one from after the question counts too', () => {
    const g = new Governor();
    g.record('react', where(guilds[0]), T0);
    expect(g.count('react', T0 + HOUR - 1, HOUR, { guildId: guilds[0] })).toBe(1);
    expect(g.count('react', T0 + HOUR, HOUR, { guildId: guilds[0] })).toBe(0);
    expect(g.count('react', T0 - MIN, HOUR, { guildId: guilds[0] })).toBe(1);             // asked about a moment before it happened
  });

  test('ids are compared as they are stored (strings): a number does not match the string it prints as', () => {
    const g = new Governor();
    g.record('react', { guildId: 5, channelId: 6 }, T0);
    expect(g.count('react', T0, HOUR, { guildId: '5' })).toBe(1);
    expect(g.count('react', T0, HOUR, { channelId: '6' })).toBe(1);
    expect(g.count('react', T0, HOUR, { guildId: 5 })).toBe(0);
    expect(g.count('react', T0, HOUR, { channelId: 6 })).toBe(0);
    expect(g.usage(5, T0)).toEqual({ react: 1, chime: 0, start: 0 });                    // usage asks with the id as text
    expect(g.usage('5', T0)).toEqual({ react: 1, chime: 0, start: 0 });
  });

  test('usage is one server\'s last 24 hours, and an unknown or missing server has none', () => {
    const g = new Governor();
    const [a, b] = guilds;
    g.record('react', where(a), T0);
    g.record('chime', where(a), T0 + MIN);
    g.record('start', where(a, 2), T0 + 2 * MIN);
    g.record('react', where(b), T0 + 3 * MIN);
    expect(g.usage(a, T0 + HOUR)).toEqual({ react: 1, chime: 1, start: 1 });
    expect(g.usage(b, T0 + HOUR)).toEqual({ react: 1, chime: 0, start: 0 });
    expect(g.usage('999999999999999999', T0 + HOUR)).toEqual({ react: 0, chime: 0, start: 0 });
    expect(g.usage(undefined, T0 + HOUR)).toEqual({ react: 0, chime: 0, start: 0 });
    expect(g.usage(a, T0 + DAY + 2 * MIN)).toEqual({ react: 0, chime: 0, start: 0 });     // the 24 hours have rolled past them
    expect(g.usage(a, NaN)).toEqual({ react: 0, chime: 0, start: 0 });                    // a time that is no time counts nothing
  });

  test('each kind is remembered for its own retention, and a write in one server forgets what has expired in the others', () => {
    const g = new Governor();
    for (const guild of guilds) for (const kind of BEHAVIOURS) g.record(kind, where(guild), T0);
    const everything = guilds.length * BEHAVIOURS.length;
    expect(retained(g, T0)).toBe(everything);
    g.record('react', where(guilds[3], 2), T0 + DAY - 1);                                 // a hair short of a day on: nothing has expired yet
    expect(retained(g, T0 + DAY - 1)).toBe(everything + 1);
    g.record('react', where(guilds[3], 2), T0 + DAY);                                     // a day on: reactions and replies go, in every server; starters stay
    expect(retained(g, T0 + DAY)).toBe(guilds.length + 2);
    for (const guild of guilds.slice(0, 3)) expect(retainedIn(g, guild, T0 + DAY)).toBe(1);   // just its starter
    g.record('chime', where(guilds[0]), T0 + 3 * DAY - 1);                                // starters have one more millisecond
    expect(retained(g, T0 + 3 * DAY - 1)).toBe(guilds.length + 1);
    g.record('chime', where(guilds[0]), T0 + 3 * DAY);
    expect(retained(g, T0 + 3 * DAY)).toBe(2);                                            // the starters are gone; the two replies are a millisecond apart
    expect(retainedIn(g, guilds[0], T0 + 3 * DAY)).toBe(2);
    expect(retainedIn(g, guilds[1], T0 + 3 * DAY)).toBe(0);
  });

  test('prune() on its own forgets exactly what a write would, in every server, and records nothing', () => {
    const g = new Governor();
    for (const guild of guilds) for (const kind of BEHAVIOURS) g.record(kind, where(guild), T0);
    g.prune(T0 + DAY - 1);
    expect(retained(g, T0)).toBe(guilds.length * BEHAVIOURS.length);
    g.prune(T0 + DAY);
    expect(retained(g, T0 + DAY)).toBe(guilds.length);                                    // the starters
    g.prune(T0 + 3 * DAY - 1);
    expect(retained(g, T0 + DAY)).toBe(guilds.length);
    g.prune(T0 + 3 * DAY);
    expect(retained(g, T0 + 3 * DAY)).toBe(0);
    expect(g.usage(guilds[0], T0 + 3 * DAY)).toEqual({ react: 0, chime: 0, start: 0 });
  });

  test('a server he has left, and so never writes in again, is forgotten once its events expire', () => {
    const g = new Governor();
    g.record('react', where(guilds[0]), T0);
    g.record('start', where(guilds[1]), T0);
    g.record('react', where(guilds[2]), T0 + DAY + HOUR);
    expect(retainedIn(g, guilds[0], T0 + DAY + HOUR)).toBe(0);
    expect(retainedIn(g, guilds[1], T0 + DAY + HOUR)).toBe(1);                            // still inside a starter's three days
    g.record('react', where(guilds[2]), T0 + 4 * DAY);
    expect(retainedIn(g, guilds[1], T0 + 4 * DAY)).toBe(0);
    expect(retained(g, T0 + 4 * DAY)).toBe(1);
  });

  test('events recorded out of order are counted and forgotten by their own time, not by when they arrived', () => {
    const g = new Governor();
    g.record('react', where(guilds[0]), T0 + 2 * HOUR);
    g.record('react', where(guilds[0]), T0);                                              // arrives later, happened earlier
    expect(g.count('react', T0 + 2 * HOUR + MIN, HOUR, { guildId: guilds[0] })).toBe(1);
    expect(g.count('react', T0 + 2 * HOUR + MIN, 3 * HOUR, { guildId: guilds[0] })).toBe(2);
    g.record('chime', where(guilds[1]), T0 + DAY + HOUR);                                 // the earlier of the two reactions expired, the other has not
    expect(retainedIn(g, guilds[0], T0 + DAY + HOUR)).toBe(1);
  });

  test('the schedule does not depend on the server: channels are looked at on their own clocks', () => {
    const g = new Governor();
    for (const [i, guild] of guilds.entries()) g.markEvaluated({ channelId: channelOf(guild, 1) }, T0 + i * MIN);
    expect(g.evaluated.size).toBe(guilds.length);
    expect(g.evaluationDue({ channelId: channelOf(guilds[0], 1), level: 'friendly' }, T0 + 9 * MIN)).toBe(false);
    expect(g.evaluationDue({ channelId: channelOf(guilds[0], 1), level: 'friendly' }, T0 + 10 * MIN)).toBe(true);
    expect(g.evaluationDue({ channelId: channelOf(guilds[3], 1), level: 'friendly' }, T0 + 10 * MIN)).toBe(false);   // marked 3 minutes later
    expect(g.evaluationDue({ channelId: channelOf(guilds[3], 2), level: 'friendly' }, T0)).toBe(true);                // never marked
    g.record('react', where(guilds[0]), T0 + 2 * DAY);                                                                  // a write forgets schedules a day old
    expect(g.evaluated.size).toBe(0);
  });

  test('strictness is unchanged: recording junk throws and leaves every server as it was, asking about junk is a plain no', () => {
    const g = new Governor();
    for (const guild of guilds) g.record('react', where(guild), T0);
    for (const bad of [
      () => g.record('react', { guildId: undefined, channelId: '1' }, T0),
      () => g.record('react', { guildId: '', channelId: '1' }, T0),
      () => g.record('react', { guildId: guilds[0], channelId: null }, T0),
      () => g.record('nope', where(guilds[0]), T0),
      () => g.record('react', where(guilds[0]), NaN),
      () => g.record('react', where(guilds[0]), '5'),
    ]) expect(bad).toThrow(TypeError);
    expect(retained(g, T0)).toBe(guilds.length);
    expect(g.allow('react', { guildId: guilds[0], channelId: undefined, level: 'quiet' }, T0).ok).toBe(false);
    expect(g.allow('react', ctxOf(guilds[0], 'quiet'), NaN).ok).toBe(false);
    expect(g.allow('react', ctxOf(guilds[0], 'nonsense'), T0).ok).toBe(false);
    expect(g.allow('react', ctxOf(guilds[0], 'quiet'), T0).ok).toBe(true);
  });

  test('asking about a server (allow, count, usage) leaves nothing behind for it, however many servers are asked about', () => {
    const g = new Governor();
    g.record('react', where(guilds[0]), T0);
    for (let i = 0; i < 50; i++) {
      const stranger = `7${String(i).padStart(17, '0')}`;
      g.allow('react', { guildId: stranger, channelId: `${stranger}1`, level: 'lively' }, T0);
      g.allow('start', { guildId: stranger, channelId: `${stranger}1`, level: 'lively' }, T0);
      g.usage(stranger, T0);
      g.count('chime', T0, DAY, { guildId: stranger });
      g.prune(T0);
    }
    expect(retained(g, T0)).toBe(1);
  });

  // The same questions put to a deliberately naive model: one flat list, filtered on every question and every write.
  // This is the whole contract of the Governor in a few lines, and a long, seeded run of mixed traffic must never
  // make the Governor and the model disagree.
  test('a long run of mixed traffic in several servers always agrees with a naive model of the contract', () => {
    const naive = () => {
      let events = [];
      const schedule = new Map();
      const model = {
        record(kind, { guildId, channelId }, t) { events.push({ t, kind, guildId, channelId }); model.prune(t); },
        prune(now) {
          events = events.filter((e) => now - e.t < retentionMs(e.kind));
          for (const [channelId, t] of schedule) if (now - t >= DAY) schedule.delete(channelId);
        },
        size: () => events.length,
        mark(channelId, t) { schedule.set(channelId, t); model.prune(t); },
        scheduled: () => schedule.size,
        due(channelId, level, now) {
          const { evalEveryMs } = rulesFor(level);
          const last = schedule.get(channelId);
          return Boolean(evalEveryMs) && (last === undefined || now - last >= evalEveryMs);
        },
        count(kind, now, windowMs, { guildId, channelId }) {
          return events.filter((e) => e.kind === kind && now - e.t < windowMs
            && (guildId === undefined || e.guildId === guildId) && (channelId === undefined || e.channelId === channelId)).length;
        },
        allows(behaviour, { guildId, channelId, level }, now) {
          if (!levelAllows(level, behaviour)) return false;
          const rules = rulesFor(level);
          if (behaviour === 'react') return model.count('react', now, HOUR, { guildId, channelId }) < rules.reactionsPerHour;
          if (behaviour === 'chime') {
            return model.count('chime', now, rules.chimeCooldownMs, { guildId, channelId }) === 0
              && model.count('chime', now, DAY, { guildId }) < rules.chimesPerDay;
          }
          return model.count('start', now, rules.starterEveryMs, { guildId }) === 0;
        },
      };
      return model;
    };
    const levels = ['quiet', 'friendly', 'lively', 'lively', 'off'];
    // Runs mixed traffic through the Governor and the model side by side, checking every answer. `stepsBack` lets the clock step back now and then.
    const drive = ({ seed, steps, stepsBack }) => {
      const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
      const pick = (list) => list[Math.floor(rand() * list.length)];
      const g = new Governor();
      const model = naive();
      const seen = { allowed: new Set(), refused: new Set(), forgot: 0, backwards: 0 };
      let now = T0;
      let before = 0;
      for (let step = 0; step < steps; step++) {
        const mode = rand();
        if (stepsBack && mode < 0.03) { now -= pick([MIN, HOUR, 2 * DAY]); seen.backwards += 1; }
        else if (mode < 0.78) now += Math.floor(rand() * 3 * MIN);
        else if (mode < 0.97) now += Math.floor(rand() * 8 * HOUR);
        else now += pick([DAY, 2 * DAY, 4 * DAY]);

        const guild = pick(guilds);
        const channel = pick([1, 2, 3]);
        const scope = ctxOf(guild, pick(levels), channel);
        const behaviour = pick(BEHAVIOURS);
        const op = rand();
        if (op < 0.4) {                                                                 // the real flow: ask, and act if allowed
          const verdict = g.allow(behaviour, scope, now).ok;
          expect([step, behaviour, scope, verdict]).toEqual([step, behaviour, scope, model.allows(behaviour, scope, now)]);
          (verdict ? seen.allowed : seen.refused).add(`${scope.level}/${behaviour}`);
          if (verdict) { g.record(behaviour, where(guild, channel), now); model.record(behaviour, where(guild, channel), now); }
        } else if (op < 0.65) {                                                         // recorded whatever the caps say
          g.record(behaviour, where(guild, channel), now);
          model.record(behaviour, where(guild, channel), now);
        } else if (op < 0.7) {
          g.prune(now);
          model.prune(now);
        } else if (op < 0.78) {
          const asked = pick([{ guildId: guild }, { guildId: guild, channelId: channelOf(guild, channel) }, { channelId: channelOf(guild, channel) }, {}]);
          const window = pick([MIN, HOUR, DAY, 3 * DAY, Infinity]);
          expect([step, g.count(behaviour, now, window, asked)]).toEqual([step, model.count(behaviour, now, window, asked)]);
        } else if (op < 0.88) {
          const usage = g.usage(guild, now);
          for (const kind of BEHAVIOURS) expect([step, kind, usage[kind]]).toEqual([step, kind, model.count(kind, now, DAY, { guildId: guild })]);
        } else {                                                                        // the schedule of channels to look at
          const channelId = channelOf(guild, channel);
          if (rand() < 0.5) { g.markEvaluated({ channelId }, now); model.mark(channelId, now); }
          expect([step, g.evaluationDue({ channelId, level: scope.level }, now)]).toEqual([step, model.due(channelId, scope.level, now)]);
        }
        expect([step, retained(g, now)]).toEqual([step, model.size()]);                  // and it has forgotten exactly as much
        // The schedule is dropped oldest first, up to the first entry that is still fresh: with a clock that only moves forward
        // that is exactly the model's, and when the clock stepped back an entry marked out of order may outlast it a little.
        if (stepsBack) expect(g.evaluated.size).toBeGreaterThanOrEqual(model.scheduled());
        else expect([step, g.evaluated.size]).toEqual([step, model.scheduled()]);
        if (model.size() < before) seen.forgot += 1;
        before = model.size();
      }
      return seen;
    };
    // Not vacuous: each run asked, was refused and was allowed for every behaviour, and forgot things.
    const sawEverything = (seen) => {
      for (const behaviour of BEHAVIOURS) {
        expect([behaviour, [...seen.allowed].some((s) => s.endsWith(`/${behaviour}`))]).toEqual([behaviour, true]);
        expect([behaviour, [...seen.refused].some((s) => s.endsWith(`/${behaviour}`))]).toEqual([behaviour, true]);
      }
      expect(seen.forgot).toBeGreaterThan(20);
    };

    sawEverything(drive({ seed: 20261220, steps: 1500, stepsBack: false }));
    const withBackSteps = drive({ seed: 20261221, steps: 1500, stepsBack: true });
    sawEverything(withBackSteps);
    expect(withBackSteps.backwards).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------------------
// One bucket per server: what the Governor holds, and how much of it a question or a write has to read
// ---------------------------------------------------------------------------

describe('the Governor: one bucket per server', () => {
  const A = '111111111111111111';
  const B = '222222222222222222';
  const SHARED = '999999999999999999';   // one channel id in two servers: Discord never does that, but the caps are per server and must not rely on it
  const nobody = { react: 0, chime: 0, start: 0 };

  test('what one server did never affects another\'s caps or counts, even when both name the same channel id', () => {
    const g = new Governor();
    const cap = RULES.lively.reactionsPerHour;
    for (let i = 0; i < cap; i++) g.record('react', { guildId: A, channelId: SHARED }, T0 + i);
    g.record('chime', { guildId: A, channelId: SHARED }, T0);
    g.record('start', { guildId: A, channelId: SHARED }, T0);
    const later = T0 + MIN;
    const inA = { guildId: A, channelId: SHARED, level: 'lively' };
    const inB = { guildId: B, channelId: SHARED, level: 'lively' };
    for (const behaviour of BEHAVIOURS) expect([behaviour, g.allow(behaviour, inA, later).ok]).toEqual([behaviour, false]);   // A is full on every count, so the next lines are not vacuous
    for (const behaviour of BEHAVIOURS) expect([behaviour, g.allow(behaviour, inB, later)]).toEqual([behaviour, { ok: true }]);
    expect(g.usage(B, later)).toEqual(nobody);
    expect(g.count('react', later, DAY, { guildId: B, channelId: SHARED })).toBe(0);
    expect(g.count('react', later, DAY, { guildId: A, channelId: SHARED })).toBe(cap);

    g.record('chime', { guildId: B, channelId: SHARED }, later);                            // and B's own events do not show up in A's
    expect(g.usage(A, later)).toEqual({ react: cap, chime: 1, start: 1 });
    expect(g.usage(B, later)).toEqual({ react: 0, chime: 1, start: 0 });
    expect(g.count('chime', later, DAY, { guildId: A, channelId: SHARED })).toBe(1);
  });

  test('a server whose events have all expired has no bucket any more, whether a write elsewhere or prune() clears it', () => {
    const g = new Governor();
    g.record('react', { guildId: A, channelId: C1 }, T0);
    g.record('chime', { guildId: B, channelId: C2 }, T0 + HOUR);
    expect(g.footprint()).toEqual({ guilds: 2, events: 2, channels: 0 });
    g.record('react', { guildId: B, channelId: C2 }, T0 + DAY);                             // A's reaction is exactly a day old: gone, and with it A's bucket
    expect(g.footprint()).toEqual({ guilds: 1, events: 2, channels: 0 });
    g.prune(T0 + DAY + HOUR);                                                               // B's chime is a day old now
    expect(g.footprint()).toEqual({ guilds: 1, events: 1, channels: 0 });
    g.prune(T0 + 2 * DAY);
    expect(g.footprint()).toEqual({ guilds: 0, events: 0, channels: 0 });
    expect(g.usage(A, T0 + 2 * DAY)).toEqual(nobody);
    g.record('react', { guildId: A, channelId: C1 }, T0 + 2 * DAY);                         // a server that comes back simply starts a new bucket
    expect(g.footprint()).toEqual({ guilds: 1, events: 1, channels: 0 });
  });

  test('a bucket stays while anything in it is still remembered: a starter outlives what was recorded beside it', () => {
    const g = new Governor();
    g.record('react', { guildId: A, channelId: C1 }, T0);
    g.record('start', { guildId: A, channelId: C1 }, T0);
    g.prune(T0 + 2 * DAY);
    expect(g.footprint()).toEqual({ guilds: 1, events: 1, channels: 0 });
    g.prune(T0 + 3 * DAY - 1);
    expect(g.footprint().guilds).toBe(1);
    g.prune(T0 + 3 * DAY);
    expect(g.footprint().guilds).toBe(0);
  });

  test('asking about servers he has never heard of leaves nothing behind (no bucket, no schedule entry)', () => {
    const g = new Governor();
    g.record('react', { guildId: A, channelId: C1 }, T0);
    const before = g.footprint();
    for (let i = 0; i < 200; i++) {
      const stranger = `8${String(i).padStart(17, '0')}`;
      for (const behaviour of BEHAVIOURS) g.allow(behaviour, { guildId: stranger, channelId: `${stranger}0`, level: 'lively' }, T0);
      g.usage(stranger, T0);
      g.count('react', T0, DAY, { guildId: stranger, channelId: `${stranger}0` });
      g.evaluationDue({ channelId: `${stranger}0`, level: 'lively' }, T0);
    }
    expect(g.footprint()).toEqual(before);
  });

  test('servers he has left do not pile up: over weeks of servers coming and going, only the recent ones are held', () => {
    const g = new Governor();
    const stay = 2 * DAY;                         // each server is posted in, hourly, for two days and then left
    let mostGuilds = 0;
    let mostEvents = 0;
    for (let h = 0; h < 60 * 24; h++) {
      const now = T0 + h * HOUR;
      for (let server = 0; server < 150; server++) {
        const joined = server * 6 * HOUR;       // a new server every six hours
        if (now - T0 >= joined && now - T0 < joined + stay) g.record('react', { guildId: `5${String(server).padStart(17, '0')}`, channelId: `6${String(server).padStart(17, '0')}` }, now);
      }
      mostGuilds = Math.max(mostGuilds, g.footprint().guilds);
      mostEvents = Math.max(mostEvents, g.footprint().events);
    }
    // Servers are held for their stay plus the day the reactions are remembered; every one of them posted at most 24 an hour-long day.
    const overlapping = Math.ceil((stay + DAY) / (6 * HOUR)) + 1;
    expect(mostGuilds).toBeLessThanOrEqual(overlapping);
    expect(mostGuilds).toBeGreaterThan(5);        // so many servers did come and go
    expect(mostEvents).toBeLessThanOrEqual(overlapping * 24);
    g.prune(T0 + 70 * DAY);
    expect(g.footprint()).toEqual({ guilds: 0, events: 0, channels: 0 });
  });

  describe('work is bounded by the server asked about, not by how many servers there are', () => {
    // These look inside, like the tests above that read `evaluated`: each bucket's event list is wrapped so that every
    // read of it is counted, which is the one way to see what a question or a write did not look at.
    const NOW = T0 + 12 * HOUR + MIN;
    const idOf = (i) => `4${String(i).padStart(17, '0')}`;
    const chanOf = (i) => `5${String(i).padStart(17, '0')}`;
    const retainedOf = (g, guild, now) => BEHAVIOURS.reduce((sum, kind) => sum + g.count(kind, now, Infinity, { guildId: guild }), 0);   // what a server holds, whatever its age
    const hold = (n, extra = () => {}) => {
      const g = new Governor();
      extra(g);
      for (let i = 0; i < n; i++) for (let j = 0; j < 5; j++) g.record('react', { guildId: idOf(i), channelId: chanOf(i) }, T0 + j * MIN);
      return g;
    };
    const watch = (g) => {
      const reads = new Map();
      for (const [guild, bucket] of g.buckets) {
        reads.set(guild, 0);
        bucket.events = new Proxy(bucket.events, { get(target, key, receiver) { reads.set(guild, reads.get(guild) + 1); return Reflect.get(target, key, receiver); } });
      }
      return reads;
    };
    const readsOutside = (reads, guild) => [...reads].filter(([id]) => id !== guild).reduce((sum, [, n]) => sum + n, 0);

    test('asking and recording read only the events of the server they are about', () => {
      const g = hold(300);
      const reads = watch(g);
      const mine = idOf(7);
      const scope = { guildId: mine, channelId: chanOf(7), level: 'lively' };
      for (const behaviour of BEHAVIOURS) g.allow(behaviour, scope, NOW);
      g.usage(mine, NOW);
      g.count('react', NOW, HOUR, { guildId: mine, channelId: chanOf(7) });
      g.record('react', scope, NOW);
      g.markEvaluated({ channelId: chanOf(7) }, NOW);
      g.evaluationDue({ channelId: chanOf(7), level: 'lively' }, NOW);
      expect(reads.get(mine)).toBeGreaterThan(0);                // it did read its own
      expect(readsOutside(reads, mine)).toBe(0);                 // and nobody else's
      expect(g.footprint().guilds).toBe(300);

      g.count('react', NOW, HOUR, {});                           // asking about no server in particular does read them all: the watching works
      expect(readsOutside(reads, mine)).toBeGreaterThan(300);
    });

    test('a write reads inside a bucket only when something in it has expired, and only that bucket', () => {
      const old = idOf(9999);
      const g = hold(300, (governor) => governor.record('react', { guildId: old, channelId: chanOf(9999) }, T0 - 12 * HOUR));   // a day old at NOW
      expect(g.footprint().guilds).toBe(301);
      const reads = watch(g);
      g.record('react', { guildId: idOf(7), channelId: chanOf(7) }, NOW);
      expect(reads.get(old)).toBeGreaterThan(0);                 // the one with an expired event was looked into...
      expect(reads.get(idOf(7))).toBeGreaterThan(0);             // ...so was the one written to (to add the event)...
      expect([...reads].filter(([id]) => id !== old && id !== idOf(7)).every(([, n]) => n === 0)).toBe(true);   // ...and no other
      expect(g.footprint().guilds).toBe(300);                    // the old one was dropped, being empty
    });

    test('a bucket that has been cleaned out is not looked into again until something else in it expires', () => {
      const slow = idOf(777);
      const g = hold(50, (governor) => {
        governor.record('react', { guildId: slow, channelId: chanOf(777) }, T0 - 12 * HOUR);   // expires at T0 + 12 hours
        governor.record('react', { guildId: slow, channelId: chanOf(777) }, T0 - 2 * HOUR);    // expires at T0 + 22 hours
      });
      expect(g.footprint().guilds).toBe(51);
      let reads = watch(g);
      g.record('react', { guildId: idOf(2), channelId: chanOf(2) }, NOW);                    // the first one has expired, the second has not
      expect(reads.get(slow)).toBeGreaterThan(0);
      expect(retainedOf(g, slow, NOW)).toBe(1);
      reads = watch(g);
      g.record('react', { guildId: idOf(2), channelId: chanOf(2) }, NOW + MIN);
      g.record('react', { guildId: idOf(3), channelId: chanOf(3) }, NOW + 2 * MIN);
      expect(reads.get(slow)).toBe(0);                                                       // not looked into again...
      g.record('react', { guildId: idOf(3), channelId: chanOf(3) }, T0 + 22 * HOUR + MIN);   // ...until its second one has expired too
      expect(g.footprint().guilds).toBe(50);
    });

    class CountingMap extends Map {
      static tally = { n: 0 };
      *[Symbol.iterator]() { for (const entry of super.entries()) { CountingMap.tally.n += 1; yield entry; } }
      entries() { return this[Symbol.iterator](); }
      *keys() { for (const [key] of this) yield key; }
      *values() { for (const [, value] of this) yield value; }
      forEach(fn, thisArg) { for (const [key, value] of this) fn.call(thisArg, value, key, this); }
    }

    test('the schedule is read from its oldest end, up to the first channel that is still fresh', () => {
      const g = new Governor();
      for (let i = 0; i < 500; i++) g.markEvaluated({ channelId: chanOf(i) }, T0 + i * 1000);
      g.evaluated = new CountingMap(g.evaluated);
      CountingMap.tally.n = 0;
      g.record('react', { guildId: A, channelId: C1 }, T0 + HOUR);                          // all 500 are fresh
      expect(CountingMap.tally.n).toBeLessThanOrEqual(1);
      expect(g.footprint().channels).toBe(500);
      g.prune(T0 + 2 * DAY);                                                                // all expired: this is work that has to be done
      expect(CountingMap.tally.n).toBeGreaterThanOrEqual(500);
      expect(g.footprint().channels).toBe(0);
    });
  });

  test('a channel he looks at again goes to the back of the schedule, so one he keeps looking at cannot hold back the pruning of the rest', () => {
    const g = new Governor();
    g.markEvaluated({ channelId: C1 }, T0);
    g.markEvaluated({ channelId: C2 }, T0 + MIN);
    g.markEvaluated({ channelId: C1 }, T0 + HOUR);                                          // C1 again: no longer the oldest
    g.markEvaluated({ channelId: T1 }, T0 + DAY + 2 * MIN);                                 // C2 is now over a day old, C1 is not
    expect([...g.evaluated.keys()]).toEqual([C1, T1]);
    expect(g.evaluationDue({ channelId: C2, level: 'quiet' }, T0 + DAY + 2 * MIN)).toBe(true);
    expect(g.evaluationDue({ channelId: C1, level: 'quiet' }, T0 + DAY + 2 * MIN)).toBe(true);   // a day on, due again either way
    expect(g.evaluationDue({ channelId: T1, level: 'quiet' }, T0 + DAY + 3 * MIN)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// What prune() does to a bucket, and what a bucket holds
// ---------------------------------------------------------------------------

describe('the Governor: pruning', () => {
  const A = '111111111111111111';
  const B = '222222222222222222';
  const at = (guildId, channelId = C1) => ({ guildId, channelId });

  test('a bucket holds its events and, for each kind, the time of the oldest of them (Infinity for a kind with none)', () => {
    const g = new Governor();
    g.record('react', at(A), T0 + 2 * HOUR);
    expect(Object.keys(g.buckets.get(A)).sort()).toEqual(['events', 'oldest']);
    expect(Object.keys(g.buckets.get(A).oldest)).toEqual([...BEHAVIOURS]);
    expect(g.buckets.get(A).oldest).toEqual({ react: T0 + 2 * HOUR, chime: Infinity, start: Infinity });
    g.record('react', at(A), T0);                                                         // happened earlier, arrives later: the oldest is the earlier
    g.record('chime', at(A), T0 + 3 * HOUR);
    g.record('react', at(A), T0 + 5 * HOUR);                                              // a later one never moves the oldest
    expect(g.buckets.get(A).events).toHaveLength(4);
    expect(g.buckets.get(A).oldest).toEqual({ react: T0, chime: T0 + 3 * HOUR, start: Infinity });
    expect(g.buckets.get(B)).toBeUndefined();                                             // a server he has not written in has no bucket
  });

  test('after a prune the oldest times are those of what is left, so the bucket is not looked into again for nothing', () => {
    const g = new Governor();
    g.record('react', at(A), T0);
    g.record('react', at(A), T0 + 2 * HOUR);
    g.record('chime', at(A), T0);
    g.record('start', at(A), T0 + 30 * MIN);
    g.prune(T0 + DAY + MIN);                                                              // the first reaction and the chime are over a day old
    const kept = g.buckets.get(A).events;
    expect(kept).toHaveLength(2);
    expect(kept).toEqual(expect.arrayContaining([{ t: T0 + 2 * HOUR, kind: 'react', channelId: C1 }, { t: T0 + 30 * MIN, kind: 'start', channelId: C1 }]));
    expect(g.buckets.get(A).oldest).toEqual({ react: T0 + 2 * HOUR, chime: Infinity, start: T0 + 30 * MIN });
    g.prune(T0 + 3 * DAY + 30 * MIN - 1);                                                 // the starter is not three days old yet
    expect(g.buckets.get(A).events.map((e) => e.kind)).toEqual(['start']);
    g.prune(T0 + 3 * DAY + 30 * MIN);
    expect(g.buckets.has(A)).toBe(false);
  });

  test('a bucket that has lost its last event is dropped, and one that has lost only some keeps the rest', () => {
    const g = new Governor();
    g.record('react', at(A), T0);
    g.record('react', at(B), T0);
    g.record('react', at(B), T0 + 12 * HOUR);
    g.prune(T0 + DAY);
    expect([...g.buckets.keys()]).toEqual([B]);
    expect(g.buckets.get(B).events.map((e) => e.t)).toEqual([T0 + 12 * HOUR]);
    expect(g.footprint()).toEqual({ guilds: 1, events: 1, channels: 0 });
  });

  test('a bucket in which something has expired is walked once, not once to clean it and again to find its oldest times', () => {
    const g = new Governor();
    for (let i = 0; i < 3; i++) g.record('react', at(A), T0 + i);                         // these expire...
    for (let i = 0; i < 4; i++) g.record('react', at(A), T0 + 12 * HOUR + i);             // ...these do not
    // Every read of an element of the bucket's events is counted, and so is every read of an array made from them
    // (filter, map and the like make theirs with the same class), so a second walk over what was kept would show.
    let reads = 0;
    class Counted extends Array {
      static get [Symbol.species]() { return Counted; }
      constructor(...args) {
        super(...args);
        return new Proxy(this, { get(target, key, receiver) { if (/^\d+$/.test(String(key))) reads += 1; return Reflect.get(target, key, receiver); } });
      }
    }
    g.buckets.get(A).events = Counted.from(g.buckets.get(A).events);
    expect(g.buckets.get(A).events).toHaveLength(7);
    reads = 0;                                                                            // (making it was not the prune)
    g.prune(T0 + DAY + MIN);
    expect(g.buckets.get(A).events).toHaveLength(4);
    expect(reads).toBe(7);                                                                // each of the seven, once
  });

  test('prune() with a time that is no time forgets every event, and leaves the schedule as it was (kept as it always was)', () => {
    const g = new Governor();
    g.record('react', at(A), T0);
    g.record('start', at(B), T0);
    g.markEvaluated({ channelId: C1 }, T0);
    g.markEvaluated({ channelId: C2 }, T0 + MIN);
    g.prune(NaN);
    expect(g.footprint()).toEqual({ guilds: 0, events: 0, channels: 2 });
    expect(g.evaluationDue({ channelId: C1, level: 'friendly' }, T0 + MIN)).toBe(false);   // still scheduled
  });

  test('the schedule is pruned from its oldest end: an entry marked out of order (the clock stepped back) is kept a little longer, and is still due', () => {
    const g = new Governor();
    g.markEvaluated({ channelId: C1 }, T0 + 2 * HOUR);
    g.markEvaluated({ channelId: C2 }, T0);                                               // later in the list, earlier in time
    const later = T0 + DAY + MIN;                                                         // C2 is over a day old, C1 is not
    g.prune(later);
    expect(g.footprint().channels).toBeGreaterThanOrEqual(1);                             // C1 is kept for sure; C2 may be, for a little
    for (const channelId of [C1, C2]) expect([channelId, g.evaluationDue({ channelId, level: 'lively' }, later)]).toEqual([channelId, true]);
    g.prune(T0 + 2 * HOUR + DAY);                                                         // and once C1 has expired too, nothing is left
    expect(g.footprint().channels).toBe(0);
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
