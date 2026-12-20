'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const engagement = require('../engagement');

const {
  LEVELS, MAX_CHANNELS, AVAILABLE, isEnabled, gatewayIntents, isValidTimeZone, createStore, getStore, _resetShared,
} = engagement;

const G1 = '111111111111111111';
const G2 = '222222222222222222';
const C1 = '333333333333333333';
const C2 = '444444444444444444';
const U1 = '555555555555555555';
const U2 = '666666666666666666';

let dir;
let file;
let log;
const store = (opts = {}) => createStore({ file, log, ...opts });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-engagement-'));
  file = path.join(dir, 'engagement.json');
  log = { error: jest.fn() };
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.ENGAGEMENT_FILE;
  _resetShared();
});

const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('the global gate', () => {
  test.each([undefined, '', '  ', 'off', 'no', '0', 'false', 'maybe'])('%p is off', (v) => {
    expect(isEnabled({ ENGAGEMENT: v })).toBe(false);
  });

  test.each(['on', 'ON', ' On ', '1', 'true', 'TRUE', 'yes'])('%p is on', (v) => {
    expect(isEnabled({ ENGAGEMENT: v })).toBe(true);
  });

  test('is read from the environment at call time', () => {
    process.env.ENGAGEMENT = 'on';
    expect(isEnabled()).toBe(true);
    delete process.env.ENGAGEMENT;
    expect(isEnabled()).toBe(false);
  });
});

describe('gatewayIntents', () => {
  const Bits = { Guilds: 1, GuildMessages: 2, MessageContent: 4, GuildMembers: 8 };
  const on = { ENGAGEMENT: 'on' };

  test('with the gate off, only the original two intents, whatever is available', () => {
    const everything = { react: true, chime: true, start: true, greet: true };
    expect(gatewayIntents(Bits, { env: {}, available: everything })).toEqual([1, 2]);
  });

  test('with the gate on but nothing built that needs them, still only the original two', () => {
    const nothing = { react: false, chime: false, start: false, greet: false };
    expect(gatewayIntents(Bits, { env: on, available: nothing })).toEqual([1, 2]);
  });

  test.each(['react', 'chime', 'start'])('%s needs Message Content (and not Server Members)', (behaviour) => {
    expect(gatewayIntents(Bits, { env: on, available: { [behaviour]: true } })).toEqual([1, 2, 4]);
  });

  test('greeting needs Server Members (and not Message Content)', () => {
    expect(gatewayIntents(Bits, { env: on, available: { greet: true } })).toEqual([1, 2, 8]);
  });

  test('everything on asks for both', () => {
    expect(gatewayIntents(Bits, { env: on, available: { react: true, greet: true } })).toEqual([1, 2, 4, 8]);
  });

  test('defaults to this build and the real environment', () => {
    expect(gatewayIntents(Bits, { env: on })).toEqual(
      gatewayIntents(Bits, { env: on, available: AVAILABLE }),
    );
  });

  test('the build\'s availability table cannot be changed at runtime', () => {
    expect(Object.isFrozen(AVAILABLE)).toBe(true);
    expect(Object.keys(AVAILABLE).sort()).toEqual(['chime', 'greet', 'react', 'start']);
  });
});

describe('isValidTimeZone', () => {
  test.each(['UTC', 'Europe/London', 'America/New_York', 'Asia/Kolkata'])('%s is valid', (tz) => {
    expect(isValidTimeZone(tz)).toBe(true);
  });

  test.each(['', '   ', 'Mars/Olympus', 'not a zone', 5, null, undefined])('%p is not', (tz) => {
    expect(isValidTimeZone(tz)).toBe(false);
  });
});

describe('the store: a new server', () => {
  test('starts at level off with no channels, no greeting and default quiet hours', () => {
    expect(store().getGuild(G1)).toEqual({
      level: 'off', channels: [], greet: { on: false, channel: null }, hours: { tz: 'UTC', start: 22, end: 8 },
    });
  });

  test('getGuild returns a copy: changing it changes nothing', () => {
    const s = store();
    s.getGuild(G1).level = 'lively';
    s.getGuild(G1).channels.push(C1);
    expect(s.getGuild(G1)).toMatchObject({ level: 'off', channels: [] });
  });

  test('reading never creates a file', () => {
    store().getGuild(G1);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('the store: settings', () => {
  test.each(LEVELS)('setLevel(%s) is saved and survives a restart', (level) => {
    store().setLevel(G1, level);
    expect(store().getGuild(G1).level).toBe(level);
  });

  test('setLevel returns the updated settings and rejects unknown levels', () => {
    const s = store();
    expect(s.setLevel(G1, 'friendly')).toMatchObject({ level: 'friendly' });
    expect(() => s.setLevel(G1, 'shouty')).toThrow(RangeError);
    expect(s.getGuild(G1).level).toBe('friendly');
  });

  test('servers are independent', () => {
    const s = store();
    s.setLevel(G1, 'lively');
    expect(s.getGuild(G2).level).toBe('off');
  });

  test('a server whose settings are back to the defaults is forgotten', () => {
    const s = store();
    s.setLevel(G1, 'friendly');
    s.addChannel(G1, C1);
    expect(Object.keys(saved().guilds)).toEqual([G1]);
    s.setLevel(G1, 'off');
    s.removeChannel(G1, C1);
    expect(saved().guilds).toEqual({});
  });

  test('only a snowflake can be a server id', () => {
    expect(() => store().setLevel('not-an-id', 'quiet')).toThrow(TypeError);
    expect(() => store().setLevel('', 'quiet')).toThrow(TypeError);
  });

  describe('channels', () => {
    test('add, duplicate add, remove, missing remove', () => {
      const s = store();
      expect(s.addChannel(G1, C1)).toEqual({ changed: true, full: false });
      expect(s.addChannel(G1, C1)).toEqual({ changed: false, full: false });
      expect(s.addChannel(G1, C2)).toEqual({ changed: true, full: false });
      expect(s.getGuild(G1).channels).toEqual([C1, C2]);
      expect(s.removeChannel(G1, C1)).toEqual({ changed: true });
      expect(s.removeChannel(G1, C1)).toEqual({ changed: false });
      expect(s.getGuild(G1).channels).toEqual([C2]);
    });

    test('the list has a size limit', () => {
      const s = store();
      for (let i = 0; i < MAX_CHANNELS; i++) s.addChannel(G1, String(1000000000000000 + i));
      expect(s.addChannel(G1, C1)).toEqual({ changed: false, full: true });
      expect(s.getGuild(G1).channels).toHaveLength(MAX_CHANNELS);
    });

    test('only a snowflake can be a channel id', () => {
      expect(() => store().addChannel(G1, 'general')).toThrow(TypeError);
    });
  });

  describe('greeting', () => {
    test('on and channel merge independently', () => {
      const s = store();
      s.setGreet(G1, { channel: C1 });
      expect(s.getGuild(G1).greet).toEqual({ on: false, channel: C1 });
      s.setGreet(G1, { on: true });
      expect(s.getGuild(G1).greet).toEqual({ on: true, channel: C1 });
      s.setGreet(G1, { channel: null });
      expect(s.getGuild(G1).greet).toEqual({ on: true, channel: null });
    });

    test('rejects a channel id that is not a snowflake', () => {
      expect(() => store().setGreet(G1, { channel: 'welcome' })).toThrow(TypeError);
    });
  });

  describe('quiet hours', () => {
    test('merge: any of tz, start, end', () => {
      const s = store();
      s.setHours(G1, { tz: 'Europe/London' });
      expect(s.getGuild(G1).hours).toEqual({ tz: 'Europe/London', start: 22, end: 8 });
      s.setHours(G1, { start: 23, end: 7 });
      expect(s.getGuild(G1).hours).toEqual({ tz: 'Europe/London', start: 23, end: 7 });
    });

    test('start equal to end is allowed and means no quiet hours', () => {
      expect(store().setHours(G1, { start: 0, end: 0 }).hours).toMatchObject({ start: 0, end: 0 });
    });

    test.each([-1, 24, 3.5, '5'])('rejects the hour %p', (hour) => {
      expect(() => store().setHours(G1, { start: hour })).toThrow(/0 to 23/);
      expect(() => store().setHours(G1, { end: hour })).toThrow(/0 to 23/);
    });

    test('rejects an unknown time zone with a helpful message', () => {
      expect(() => store().setHours(G1, { tz: 'Mars/Olympus' })).toThrow(/Europe\/London/);
    });

    test('a rejected change changes nothing', () => {
      const s = store();
      s.setHours(G1, { tz: 'Europe/London' });
      expect(() => s.setHours(G1, { tz: 'Nope/Nope', start: 5 })).toThrow();
      expect(s.getGuild(G1).hours).toEqual({ tz: 'Europe/London', start: 22, end: 8 });
    });
  });
});

describe('the store: member opt-out', () => {
  test('toggles, and says which way it went', () => {
    const s = store();
    expect(s.isOptedOut(U1)).toBe(false);
    expect(s.toggleOptOut(U1)).toBe(true);
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.toggleOptOut(U1)).toBe(false);
    expect(s.isOptedOut(U1)).toBe(false);
  });

  test('is remembered across a restart, for that member only', () => {
    store().toggleOptOut(U1);
    const again = store();
    expect(again.isOptedOut(U1)).toBe(true);
    expect(again.isOptedOut(U2)).toBe(false);
    expect(again.optOutCount()).toBe(1);
  });

  test('does not depend on any server', () => {
    const s = store();
    s.toggleOptOut(U1);
    s.setLevel(G1, 'lively');
    s.setLevel(G1, 'off');
    expect(store().isOptedOut(U1)).toBe(true);
  });

  test('accepts an id as a number or a string, rejects junk', () => {
    const s = store();
    s.toggleOptOut(U1);
    expect(s.isOptedOut(BigInt(U1).toString())).toBe(true);
    expect(() => s.toggleOptOut('someone')).toThrow(TypeError);
  });
});

describe('the store: what is written to disk', () => {
  test('is versioned settings and user ids, nothing else', () => {
    const s = store();
    s.setLevel(G1, 'friendly');
    s.addChannel(G1, C1);
    s.toggleOptOut(U1);
    expect(saved()).toEqual({
      version: 1,
      guilds: { [G1]: { level: 'friendly', channels: [C1], greet: { on: false, channel: null }, hours: { tz: 'UTC', start: 22, end: 8 } } },
      optOut: [U1],
    });
  });

  test('leaves no temporary file behind', () => {
    store().setLevel(G1, 'quiet');
    expect(fs.readdirSync(dir)).toEqual(['engagement.json']);
  });

  test('a missing file is simply an empty store, silently', () => {
    expect(store().getGuild(G1).level).toBe('off');
    expect(log.error).not.toHaveBeenCalled();
  });

  test('memory-only mode (no file) works and writes nothing', () => {
    const s = createStore({ file: null, log });
    s.setLevel(G1, 'lively');
    s.toggleOptOut(U1);
    expect(s.getGuild(G1).level).toBe('lively');
    expect(s.isOptedOut(U1)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('the store: a file that was edited by hand or damaged', () => {
  test('values that make no sense fall back to safe defaults', () => {
    fs.writeFileSync(file, JSON.stringify({
      guilds: {
        [G1]: { level: 'berserk', channels: [C1, 'general', 42, C1], greet: { on: 'yes', channel: 'x' }, hours: { tz: 'Nowhere/Land', start: 99, end: 'late' } },
        'not-a-guild': { level: 'lively' },
      },
      optOut: [U1, 'someone', U1],
    }));
    const s = store();
    expect(s.getGuild(G1)).toEqual({
      level: 'off', channels: [C1], greet: { on: false, channel: null }, hours: { tz: 'UTC', start: 22, end: 8 },
    });
    expect(s.getGuild('not-a-guild').level).toBe('off');
    expect(s.optOutCount()).toBe(1);
  });

  test('a list longer than the limit is cut to it', () => {
    const channels = Array.from({ length: MAX_CHANNELS + 10 }, (_, i) => String(1000000000000000 + i));
    fs.writeFileSync(file, JSON.stringify({ guilds: { [G1]: { level: 'quiet', channels } } }));
    expect(store().getGuild(G1).channels).toHaveLength(MAX_CHANNELS);
  });

  test('unparseable JSON is kept aside, not overwritten, and the store starts empty', () => {
    fs.writeFileSync(file, '{ "optOut": [ "555555555555555555" ');
    const s = store();
    expect(s.isOptedOut(U1)).toBe(false);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('not valid JSON'));
    const aside = fs.readdirSync(dir).find((f) => f.startsWith('engagement.json.corrupt-'));
    expect(aside).toBeDefined();
    expect(fs.readFileSync(path.join(dir, aside), 'utf8')).toContain('555555555555555555');
    s.setLevel(G1, 'quiet');                       // and it carries on working
    expect(store().getGuild(G1).level).toBe('quiet');
  });
});

describe('the store: when the disk will not take a change', () => {
  const unwritable = () => path.join(dir, 'no-such-folder', 'engagement.json');

  test('the change is refused, undone, and flagged so callers can show a plain message', () => {
    const s = createStore({ file: unwritable(), log });
    expect.assertions(4);
    try {
      s.setLevel(G1, 'lively');
    } catch (err) {
      expect(err.code).toBe('ENGAGEMENT_SAVE');
    }
    expect(s.getGuild(G1).level).toBe('off');
    expect(() => s.addChannel(G1, C1)).toThrow(/Could not save/);
    expect(s.getGuild(G1).channels).toEqual([]);
  });

  test('an opt-out that cannot be saved is not pretended to have happened', () => {
    const s = createStore({ file: unwritable(), log });
    expect(() => s.toggleOptOut(U1)).toThrow(/Could not save/);
    expect(s.isOptedOut(U1)).toBe(false);
  });
});

describe('getStore', () => {
  test('is one shared store, using ENGAGEMENT_FILE read at first use', () => {
    process.env.ENGAGEMENT_FILE = file;
    getStore().setLevel(G1, 'quiet');
    expect(getStore()).toBe(getStore());
    expect(saved().guilds[G1].level).toBe('quiet');
  });

  test('ENGAGEMENT_FILE=off keeps it in memory', () => {
    process.env.ENGAGEMENT_FILE = 'off';
    getStore().setLevel(G1, 'quiet');
    expect(getStore().getGuild(G1).level).toBe('quiet');
    expect(fs.existsSync(file)).toBe(false);
  });

  test('_resetShared makes the next call build a fresh store', () => {
    process.env.ENGAGEMENT_FILE = 'off';
    const first = getStore();
    first.setLevel(G1, 'quiet');
    _resetShared();
    expect(getStore()).not.toBe(first);
    expect(getStore().getGuild(G1).level).toBe('off');
  });
});
