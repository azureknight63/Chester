'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const engagement = require('../engagement');

const {
  LEVEL_OFF, LEVELS, MAX_CHANNELS, AVAILABLE, ERROR_CODES, isEnabled, neededIntents, gatewayIntents, explainLoginFailure,
  isValidTimeZone, defaultFile, createStore, getStore, _resetShared,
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
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.ENGAGEMENT_FILE;
  _resetShared();
});

/** An error like the ones the OS gives. */
const osError = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });

const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The copies of damaged settings that were kept. */
const asides = () => fs.readdirSync(dir).filter((f) => f.startsWith('engagement.json.corrupt-'));

describe('the global gate', () => {
  test.each([undefined, '', '  ', 'off', 'no', '0', 'false', 'maybe'])('%p is off', (v) => {
    expect(isEnabled({ ENGAGEMENT: v })).toBe(false);
  });

  test.each(['on', 'ON', ' On ', '1', 'true', 'TRUE', 'yes'])('%p is on', (v) => {
    expect(isEnabled({ ENGAGEMENT: v })).toBe(true);
  });

  test('the rule for an on/off setting can be asked of any value', () => {
    for (const on of ['on', ' YES ', '1', 'True']) expect(engagement.isSwitchedOn(on)).toBe(true);
    for (const off of [undefined, null, '', 'off', 'enabled']) expect(engagement.isSwitchedOn(off)).toBe(false);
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

  describe('members: something else (the memory privacy notice) needs to see who joins', () => {
    const everything = { react: true, chime: true, start: true, greet: true };
    const nothing = { react: false, chime: false, start: false, greet: false };

    test('asks for Server Members alone, with the engagement gate off', () => {
      expect(gatewayIntents(Bits, { env: {}, available: everything, members: true })).toEqual([1, 2, 8]);
    });

    test('asks for it once when engagement wants it too, and for Message Content as well', () => {
      const asked = gatewayIntents(Bits, { env: on, available: everything, members: true });
      expect([...asked].sort()).toEqual([1, 2, 4, 8]);
      expect(new Set(asked).size).toBe(asked.length);
    });

    test('asks for it with the gate on and nothing built that needs it', () => {
      expect(gatewayIntents(Bits, { env: on, available: nothing, members: true })).toEqual([1, 2, 8]);
    });

    test('does not ask for it unless told to', () => {
      expect(gatewayIntents(Bits, { env: {}, available: everything })).toEqual([1, 2]);
      expect(gatewayIntents(Bits, { env: {}, available: everything, members: false })).toEqual([1, 2]);
    });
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

  // What this build ships. Changing a flag is done on purpose, together with the code that makes it true.
  test('this build has every behaviour', () => {
    expect(AVAILABLE).toEqual({ react: true, chime: true, start: true, greet: true });
  });

  test('so, with the gate on, it asks for Message Content and for Server Members; with the gate off, for neither', () => {
    expect(neededIntents(AVAILABLE)).toEqual({ messageContent: true, guildMembers: true });
    expect(gatewayIntents(Bits, { env: on, available: AVAILABLE })).toEqual([1, 2, 4, 8]);
    expect(gatewayIntents(Bits, { env: {}, available: AVAILABLE })).toEqual([1, 2]);
  });
});

describe('isValidTimeZone', () => {
  test.each(['UTC', 'Europe/London', 'America/New_York', 'Asia/Kolkata'])('%s is valid', (tz) => {
    expect(isValidTimeZone(tz)).toBe(true);
  });

  test.each(['', '   ', 'Mars/Olympus', 'not a zone', 5, null, undefined])('%p is not', (tz) => {
    expect(isValidTimeZone(tz)).toBe(false);
  });

  test('asking again gives the same answer (a remembered answer is never the wrong one)', () => {
    for (let i = 0; i < 3; i++) {
      expect(isValidTimeZone('Europe/London')).toBe(true);
      expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    }
  });
});

describe('LEVEL_OFF', () => {
  test('is the first level and what a new server has', () => {
    expect(LEVELS[0]).toBe(LEVEL_OFF);
    expect(store().getGuild(G1).level).toBe(LEVEL_OFF);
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

    test.each(['yes', 'true', 1, 0, null, {}])('rejects %p as the on/off switch, and changes nothing', (on) => {
      const s = store();
      s.setGreet(G1, { on: true, channel: C1 });
      expect(() => s.setGreet(G1, { on })).toThrow(expect.objectContaining({ code: ERROR_CODES.INPUT }));
      expect(s.getGuild(G1).greet).toEqual({ on: true, channel: C1 });
    });

    test('an omitted field is left alone, and channel: null clears the channel', () => {
      const s = store();
      s.setGreet(G1, { on: true, channel: C1 });
      s.setGreet(G1, {});
      expect(s.getGuild(G1).greet).toEqual({ on: true, channel: C1 });
      s.setGreet(G1, { on: false, channel: undefined });
      expect(s.getGuild(G1).greet).toEqual({ on: false, channel: C1 });
      s.setGreet(G1, { channel: null });
      expect(s.getGuild(G1).greet).toEqual({ on: false, channel: null });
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

  test('setOptOut sets it the way asked, whatever it was: a second call the same way changes nothing', () => {
    const s = store();
    expect(s.setOptOut(U1, false)).toBe(false);
    expect(s.isOptedOut(U1)).toBe(false);
    expect(s.setOptOut(U1, true)).toBe(true);
    expect(s.setOptOut(U1, true)).toBe(true);
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.optOutCount()).toBe(1);                                  // not listed twice
    expect(store().isOptedOut(U1)).toBe(true);                         // saved
    expect(s.setOptOut(U1, false)).toBe(false);
    expect(s.setOptOut(U1, false)).toBe(false);
    expect(s.isOptedOut(U1)).toBe(false);
    expect(store().isOptedOut(U1)).toBe(false);
    expect(s.setOptOut(U2, true)).toBe(true);
    expect(s.isOptedOut(U1)).toBe(false);                              // for that member only
  });

  test('setOptOut refuses what is not a member id, or not true or false, and changes nothing', () => {
    const s = store();
    expect(() => s.setOptOut('someone', true)).toThrow(TypeError);
    for (const junk of [undefined, 'yes', 1, null]) {
      expect(() => s.setOptOut(U1, junk)).toThrow(expect.objectContaining({ name: 'TypeError', code: ERROR_CODES.INPUT }));
    }
    expect(s.optOutCount()).toBe(0);
  });

  test('setOptOut that cannot be saved is undone and thrown', () => {
    const s = createStore({ file: path.join(dir, 'no-such-folder', 'engagement.json'), log });
    expect(() => s.setOptOut(U1, true)).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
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

  test.each([undefined, null, '', 'someone', {}, [], '12'])(
    'asked about %p, which is not a member id, it says "opted out": it cannot tell who that is, so it does not guess "no"',
    (who) => {
      expect(store().isOptedOut(who)).toBe(true);
    },
  );

  test('the answer follows every change: the lookup is rebuilt after a toggle', () => {
    const s = store();
    expect(s.isOptedOut(U1)).toBe(false);              // builds the lookup
    s.toggleOptOut(U1);
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.isOptedOut(U2)).toBe(false);
    s.toggleOptOut(U2);
    s.toggleOptOut(U1);
    expect(s.isOptedOut(U1)).toBe(false);
    expect(s.isOptedOut(U2)).toBe(true);
  });

  test('a toggle that could not be saved leaves the answer as it was', () => {
    const s = store();
    s.toggleOptOut(U1);
    expect(s.isOptedOut(U2)).toBe(false);              // builds the lookup
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw osError('EBUSY', 'resource busy'); });
    expect(() => s.toggleOptOut(U2)).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    expect(s.isOptedOut(U2)).toBe(false);
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.optOutCount()).toBe(1);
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

  test('unparseable JSON is kept aside, never overwritten; the opt-outs that can still be read are kept', () => {
    const damaged = `{ "guilds": {}, "optOut": [ "${U1}", "66666666666`;       // a write cut short
    fs.writeFileSync(file, damaged);
    const s = store();
    expect(s.isOptedOut(U1)).toBe(true);                       // read from the damaged text
    expect(s.isOptedOut(U2)).toBe(false);                      // cut off mid-id: not guessed
    expect(log.error).toHaveBeenCalledWith(expect.stringMatching(/not valid JSON.*1 opt-out/s));
    expect(asides()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, asides()[0]), 'utf8')).toBe(damaged);
    expect(s.health().recoveredFrom).toMatch(/engagement\.json\.corrupt-\d+$/);
    expect(saved().optOut).toEqual([U1]);                      // the recovered opt-out is saved at once
    expect(store().isOptedOut(U1)).toBe(true);                 // so it survives the next restart too
    s.setLevel(G1, 'quiet');                                   // and it carries on working
    expect(store().getGuild(G1).level).toBe('quiet');
  });

  test('nothing to recover from a damaged file: the store starts empty and writes nothing until there is a change', () => {
    fs.writeFileSync(file, '{ "guilds": ');
    const s = store();
    expect(s.isOptedOut(U1)).toBe(false);
    expect(s.health().recoveredFrom).not.toBeNull();
    expect(fs.existsSync(file)).toBe(false);
    expect(asides()).toHaveLength(1);
  });

  test('recovered opt-outs that cannot be saved are still there after a restart: the damaged file stays until they are', () => {
    const damaged = `{ "optOut": [ "${U1}" `;
    fs.writeFileSync(file, damaged);
    jest.spyOn(fs, 'openSync').mockImplementation(() => { throw osError('ENOSPC', 'no space left'); });
    const s = store();
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.setOptOut(U1, true)).toBe(true);                  // asking again changes nothing, so writes nothing
    expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
    jest.restoreAllMocks();
    expect(store().isOptedOut(U1)).toBe(true);                 // the restart finds them
    expect(saved().optOut).toEqual([U1]);                      // and, with room now, saves them
  });

  test('a channel id written as a number is left out: it has lost digits, and would name another channel', () => {
    fs.writeFileSync(file, `{"guilds":{"${G1}":{"level":"quiet","channels":["${C1}",123456789012345678]}},"optOut":[]}`);
    expect(store().getGuild(G1).channels).toEqual([C1]);
  });

  test('a file that has lost its list of opt-outs is reported, and a copy of it is kept', () => {
    const original = JSON.stringify({ guilds: { [G1]: { level: 'quiet' } }, optout: [U1] });   // a key renamed by hand
    fs.writeFileSync(file, original);
    const s = store();
    expect(s.getGuild(G1).level).toBe('quiet');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('"optOut" is missing'));
    expect(asides()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, asides()[0]), 'utf8')).toBe(original);
    expect(s.health().recoveredFrom).not.toBeNull();
  });

  test('a file holding nothing at all has lost nothing: no copy and no complaint', () => {
    fs.writeFileSync(file, '{}');
    expect(store().getGuild(G1).level).toBe('off');
    expect(asides()).toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
  });

  test('recovered opt-outs that cannot be saved yet stay in force in memory, and it says so', () => {
    fs.writeFileSync(file, `{ "optOut": [ "${U1}" `);
    jest.spyOn(fs, 'openSync').mockImplementation(() => { throw osError('ENOSPC', 'no space left'); });
    const s = store();
    expect(s.isOptedOut(U1)).toBe(true);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('could not be saved yet'));
  });

  test('a byte-order mark (Windows editors add one) does not make a good file look damaged', () => {
    fs.writeFileSync(file, `\uFEFF${JSON.stringify({ guilds: { [G1]: { level: 'quiet' } }, optOut: [U1] })}`);
    const s = store();
    expect(s.getGuild(G1).level).toBe('quiet');
    expect(s.isOptedOut(U1)).toBe(true);
    expect(asides()).toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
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

describe('the store: a file that cannot be read (settings must never be overwritten by an empty store)', () => {
  const settingsFile = () => {
    fs.writeFileSync(file, JSON.stringify({ guilds: { [G1]: { level: 'lively', channels: [C1] } }, optOut: [U1] }));
    return fs.readFileSync(file, 'utf8');
  };

  test('a read error that is not "no such file" refuses every change and leaves the file alone', () => {
    const original = settingsFile();
    jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('EACCES', 'permission denied'); });
    const s = store();
    expect(() => s.setLevel(G2, 'quiet')).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    expect(() => s.toggleOptOut(U2)).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    jest.restoreAllMocks();
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.readdirSync(dir)).toEqual(['engagement.json']);
  });

  test('while it cannot be read he fails closed: servers are off and everyone counts as opted out', () => {
    settingsFile();
    jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    const s = store();
    expect(s.getGuild(G1).level).toBe('off');
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.isOptedOut(U2)).toBe(true);
    expect(s.health().problem).toMatch(/could not read/);
  });

  test('while the file is unreadable the disk is looked at again only after a pause, not once per message', () => {
    settingsFile();
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const s = store({ retryMs: 5000 });
    for (let i = 0; i < 20; i++) s.isOptedOut(U1);
    expect(read).toHaveBeenCalledTimes(1);                         // twenty messages, one read
    expect(s.isOptedOut(U1)).toBe(true);                           // and still failing closed meanwhile
    clock.mockReturnValue(1_000_000 + 4999);
    s.isOptedOut(U1);
    expect(read).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1_000_000 + 5000);
    s.isOptedOut(U1);
    expect(read).toHaveBeenCalledTimes(2);                         // the pause is over: look again
  });

  test('nothing is cached from a failed read: once the file can be read again, it just works', () => {
    settingsFile();
    const real = fs.readFileSync;
    const failing = jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    const s = store({ retryMs: 0 });
    expect(s.getGuild(G1).level).toBe('off');
    failing.mockImplementation(real);
    expect(s.getGuild(G1)).toMatchObject({ level: 'lively', channels: [C1] });
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.isOptedOut(U2)).toBe(false);
    expect(s.health().problem).toBeNull();
    expect(s.setLevel(G2, 'quiet').level).toBe('quiet');
    expect(saved().guilds[G1].level).toBe('lively');               // the original settings are still there
  });

  test('the same trouble is reported once, not on every call', () => {
    settingsFile();
    jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    const s = store();
    for (let i = 0; i < 5; i++) { s.isOptedOut(U1); s.getGuild(G1); }
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('could not read'));
  });

  test('a damaged file that cannot be moved aside is not overwritten either', () => {
    fs.writeFileSync(file, '{ "optOut": [ "55555');               // no whole opt-out to carry over, so it is moved
    const damaged = fs.readFileSync(file, 'utf8');
    jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    const s = store({ retryMs: 0 });
    expect(s.isOptedOut(U2)).toBe(true);                           // cannot tell, so fail closed
    expect(() => s.setLevel(G1, 'quiet')).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    expect(() => s.toggleOptOut(U2)).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    jest.restoreAllMocks();
    expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
    expect(fs.readdirSync(dir)).toEqual(['engagement.json']);
    expect(log.error).toHaveBeenCalledTimes(1);                    // reported once, however often it was asked
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('could not be moved aside'));
    expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining('kept as'));   // it never claims what it did not do
  });

  test('the same failure is reported once even when the OS message names paths that change every time', () => {
    // A real rename error names both paths, and the "aside" name carries the time: so the text differs on every try.
    fs.writeFileSync(file, '{ "optOut": [ "55555');
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      throw osError('EBUSY', `resource busy or locked, rename '${from}' -> '${to}'`);
    });
    let now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
    const s = store({ retryMs: 0 });
    for (let i = 0; i < 6; i++) s.isOptedOut(U1);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  test('...and once it can be copied aside, the store carries on and says so', () => {
    fs.writeFileSync(file, '{ "optOut": [ "555555555555555555" ');   // an opt-out to carry over, so it is copied
    jest.spyOn(fs, 'copyFileSync').mockImplementation(() => { throw osError('ENOSPC', 'no space left'); });
    const s = store({ retryMs: 0 });
    expect(s.health().problem).toMatch(/could not be copied aside/);
    expect(s.health().recoveredFrom).toBeNull();
    expect(s.isOptedOut(U2)).toBe(true);                           // cannot tell, so fail closed
    jest.restoreAllMocks();                                        // there is room again
    expect(s.setLevel(G1, 'quiet').level).toBe('quiet');
    const { problem, recoveredFrom } = s.health();
    expect(problem).toBeNull();
    expect(recoveredFrom).toMatch(/engagement\.json\.corrupt-\d+$/);
    expect(fs.readFileSync(recoveredFrom, 'utf8')).toContain('555555555555555555');
    expect(s.isOptedOut(U1)).toBe(true);                           // the opt-out that could be read survived
  });

  test('a different kind of trouble is reported even right after another', () => {
    fs.writeFileSync(file, '{ "optOut": ');
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    const s = store({ retryMs: 0 });
    s.isOptedOut(U1);                                              // damaged, and cannot be moved
    jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('EACCES', 'permission denied'); });
    s.isOptedOut(U1);                                              // now cannot even be read
    expect(rename).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenNthCalledWith(1, expect.stringContaining('could not be moved aside'));
    expect(log.error).toHaveBeenNthCalledWith(2, expect.stringContaining('could not read'));
  });

  test('a healthy store reports no trouble', () => {
    expect(store().health()).toEqual({ problem: null, recoveredFrom: null, persistent: true, file });
  });

  test('a store that is kept in memory only says so, so nobody is told a setting will outlast a restart', () => {
    const s = createStore({ file: null, log });
    expect(s.health()).toEqual({ problem: null, recoveredFrom: null, persistent: false, file: null });
    expect(createStore({ file: '', log }).health().file).toBeNull();     // a blank name keeps nothing either, so it names no file
    s.toggleOptOut(U1);
    expect(s.isOptedOut(U1)).toBe(true);
    expect(createStore({ file: null, log }).isOptedOut(U1)).toBe(false);     // and indeed a new one has forgotten it
  });
});

describe('the store: valid JSON that is only partly understood is repaired field by field, and a copy is kept', () => {
  test.each([
    ['optOut is not a list', { guilds: { [G1]: { level: 'quiet' } }, optOut: U1 }],
    ['optOut is an object', { guilds: { [G1]: { level: 'quiet' } }, optOut: { [U1]: true } }],
  ])('%s: the server settings survive, the opt-outs are empty, and the original is kept as it was', (_name, content) => {
    const original = JSON.stringify(content);
    fs.writeFileSync(file, original);
    const s = store();
    expect(s.getGuild(G1).level).toBe('quiet');
    expect(s.optOutCount()).toBe(0);
    expect(asides()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, asides()[0]), 'utf8')).toBe(original);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('"optOut" is not a list'));
    expect(s.health().recoveredFrom).toMatch(/engagement\.json\.corrupt-\d+$/);
  });

  test.each([
    ['a list', '[]'],
    ['null', 'null'],
    ['a number', '5'],
    ['guilds as a list', '{"guilds":[1,2],"optOut":[]}'],
    ['guilds as null', '{"guilds":null,"optOut":[]}'],
    ['guilds as a string', '{"guilds":"x"}'],
  ])('%s is an empty store, not a crash, and a copy is kept', (_name, text) => {
    fs.writeFileSync(file, text);
    const s = store();
    expect(s.getGuild(G1).level).toBe('off');
    expect(s.optOutCount()).toBe(0);
    expect(s.isOptedOut(U1)).toBe(false);                          // it answers: it does not throw
    expect(s.setLevel(G1, 'quiet').level).toBe('quiet');
    expect(asides()).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, asides()[0]), 'utf8')).toBe(text);
  });

  test('opt-out entries that are not valid ids are dropped, the valid ones stay, and the original is kept', () => {
    // 123456789012345678 as a number has already lost its last digits when JSON.parse reads it
    const original = `{"optOut":["${U1}","someone",123456789012345678]}`;
    fs.writeFileSync(file, original);
    const s = store();
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.optOutCount()).toBe(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('2 opt-out entries are not valid ids'));
    expect(fs.readFileSync(path.join(dir, asides()[0]), 'utf8')).toBe(original);
  });

  test('after the copy is kept the file is rewritten clean, so the next start keeps no further copy', () => {
    fs.writeFileSync(file, '{"guilds":{},"optOut":"nope"}');
    store().optOutCount();                                         // the first read
    expect(asides()).toHaveLength(1);
    expect(saved().optOut).toEqual([]);
    store().optOutCount();                                         // the next start
    expect(asides()).toHaveLength(1);
  });

  test('duplicates and odd per-server values are tidied without a copy or a log line', () => {
    fs.writeFileSync(file, JSON.stringify({ guilds: { [G1]: { level: 'berserk', channels: [C1, C1, 'general'] } }, optOut: [U1, U1] }));
    const s = store();
    expect(s.getGuild(G1).channels).toEqual([C1]);
    expect(s.optOutCount()).toBe(1);
    expect(asides()).toEqual([]);
    expect(log.error).not.toHaveBeenCalled();
  });

  test('when even a copy cannot be kept, the file is not used or overwritten, and everyone counts as opted out', () => {
    const original = '{"guilds":{},"optOut":"nope"}';
    fs.writeFileSync(file, original);
    jest.spyOn(fs, 'copyFileSync').mockImplementation(() => { throw osError('ENOSPC', 'no space left'); });
    const s = store({ retryMs: 0 });
    expect(s.isOptedOut(U2)).toBe(true);
    expect(s.health().problem).toMatch(/cannot be understood.*copy could not be kept/);
    expect(() => s.setLevel(G1, 'quiet')).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    jest.restoreAllMocks();
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(asides()).toEqual([]);
  });
});

describe('the store: saving', () => {
  test('a change that alters nothing is not written', () => {
    const s = store();
    expect(s.setLevel(G1, 'off').level).toBe('off');                // already the default
    expect(s.removeChannel(G1, C1)).toEqual({ changed: false });
    expect(fs.existsSync(file)).toBe(false);

    s.setLevel(G1, 'quiet');
    s.addChannel(G1, C1);
    const write = jest.spyOn(fs, 'writeSync');
    s.setLevel(G1, 'quiet');
    s.addChannel(G1, C1);
    s.removeChannel(G1, C2);
    expect(write).not.toHaveBeenCalled();
    s.setLevel(G1, 'friendly');
    expect(write).toHaveBeenCalledTimes(1);                         // a real change is
  });

  test('the file is private to the app (mode 600) and written through a temporary file', () => {
    const open = jest.spyOn(fs, 'openSync');
    store().setLevel(G1, 'quiet');
    expect(open).toHaveBeenCalledWith(`${file}.tmp`, 'wx', 0o600);
    expect(fs.readdirSync(dir)).toEqual(['engagement.json']);       // the temporary file became the real one
  });

  test('the contents are flushed to disk before the rename makes them the real file', () => {
    const sync = jest.spyOn(fs, 'fsyncSync');
    const rename = jest.spyOn(fs, 'renameSync');
    store().setLevel(G1, 'quiet');
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync.mock.invocationCallOrder[0]).toBeLessThan(rename.mock.invocationCallOrder[0]);
  });

  test('a leftover temporary file from a crash is replaced, not written through', () => {
    fs.writeFileSync(`${file}.tmp`, 'half-written junk');
    store().setLevel(G1, 'quiet');
    expect(saved().guilds[G1].level).toBe('quiet');
    expect(fs.readdirSync(dir)).toEqual(['engagement.json']);
  });

  test('a write that fails halfway leaves no temporary file behind', () => {
    jest.spyOn(fs, 'writeSync').mockImplementation(() => { throw osError('ENOSPC', 'no space left'); });
    const s = store();
    expect(() => s.setLevel(G1, 'quiet')).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(s.getGuild(G1).level).toBe('off');
  });

  test('a write that stops short is finished, so the file that is renamed into place is whole', () => {
    const real = fs.writeSync;
    const calls = [];
    jest.spyOn(fs, 'writeSync').mockImplementation((fd, bytes, from, length) => {
      calls.push(length);
      return real(fd, bytes, from, Math.min(length, 7));            // the disk takes seven bytes at a time
    });
    const s = store();
    s.setLevel(G1, 'friendly');
    s.addChannel(G1, C1);
    s.toggleOptOut(U1);
    expect(calls.length).toBeGreaterThan(3);                        // it really was written in pieces
    expect(saved()).toMatchObject({ guilds: { [G1]: { level: 'friendly', channels: [C1] } }, optOut: [U1] });
  });

  test('a write that takes no bytes at all is a failure, not an endless loop, and nothing is renamed over the real file', () => {
    const s = store();
    s.setLevel(G1, 'quiet');
    jest.spyOn(fs, 'writeSync').mockImplementation(() => 0);
    expect(() => s.setLevel(G1, 'lively')).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    jest.restoreAllMocks();
    expect(saved().guilds[G1].level).toBe('quiet');
    expect(fs.readdirSync(dir)).toEqual(['engagement.json']);
  });

  test('the opt-outs are written before the servers, so a file cut short in the servers still gives them back', () => {
    const s = store();
    for (let i = 0; i < 30; i += 1) s.setLevel(`1${String(i).padStart(17, '0')}`, 'quiet');   // a long list of servers
    s.toggleOptOut(U1);
    s.toggleOptOut(U2);
    const text = fs.readFileSync(file, 'utf8');
    expect(text.indexOf('"optOut"')).toBeGreaterThan(-1);
    expect(text.indexOf('"optOut"')).toBeLessThan(text.indexOf('"guilds"'));

    fs.writeFileSync(file, text.slice(0, text.length - 40));        // cut short, deep inside the servers
    expect(() => JSON.parse(fs.readFileSync(file, 'utf8'))).toThrow();
    const again = store();
    expect(again.isOptedOut(U1)).toBe(true);
    expect(again.isOptedOut(U2)).toBe(true);
  });

  test('a failed save says plainly what happened, and keeps the detail in `cause`, not in the message', () => {
    const s = createStore({ file: path.join(dir, 'no-such-folder', 'engagement.json'), log });
    const err = (() => { try { s.setLevel(G1, 'lively'); } catch (e) { return e; } return null; })();
    expect(err).toMatchObject({ code: ERROR_CODES.SAVE, message: 'Could not save the engagement settings.' });
    expect(err.message).not.toContain(dir);
    expect(err.cause).toMatchObject({ code: 'ENOENT', message: expect.stringContaining('no-such-folder') });
  });

  test('a rename that fails leaves no temporary file behind, and the old file as it was', () => {
    const s = store();
    s.setLevel(G1, 'quiet');
    const before = fs.readFileSync(file, 'utf8');
    jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw osError('EBUSY', 'resource busy'); });
    expect(() => s.setLevel(G1, 'lively')).toThrow(expect.objectContaining({ code: ERROR_CODES.SAVE }));
    expect(fs.readdirSync(dir)).toEqual(['engagement.json']);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(s.getGuild(G1).level).toBe('quiet');
  });
});

describe('the store: errors that are the caller\'s fault are marked, so a bug is never shown as one', () => {
  const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return undefined; };

  test('every validation error carries ERROR_CODES.INPUT', () => {
    const s = store();
    expect(codeOf(() => s.setLevel(G1, 'shouty'))).toBe(ERROR_CODES.INPUT);
    expect(codeOf(() => s.setLevel('not-an-id', 'quiet'))).toBe(ERROR_CODES.INPUT);
    expect(codeOf(() => s.addChannel(G1, 'general'))).toBe(ERROR_CODES.INPUT);
    expect(codeOf(() => s.removeChannel(G1, 'general'))).toBe(ERROR_CODES.INPUT);
    expect(codeOf(() => s.setGreet(G1, { channel: 'welcome' }))).toBe(ERROR_CODES.INPUT);
    expect(codeOf(() => s.setHours(G1, { tz: 'Mars/Olympus' }))).toBe(ERROR_CODES.INPUT);
    expect(codeOf(() => s.setHours(G1, { start: 24 }))).toBe(ERROR_CODES.INPUT);
    expect(codeOf(() => s.toggleOptOut('someone'))).toBe(ERROR_CODES.INPUT);
  });

  test('the two codes are different, and a save failure is not an input error', () => {
    expect(ERROR_CODES.INPUT).not.toBe(ERROR_CODES.SAVE);
    const s = createStore({ file: path.join(dir, 'missing', 'engagement.json'), log });
    expect(codeOf(() => s.setLevel(G1, 'quiet'))).toBe(ERROR_CODES.SAVE);
  });

  test('an id such as "constructor" is not a server: it gets the defaults, not an inherited value', () => {
    const s = store();
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(s.getGuild(id)).toEqual({
        level: 'off', channels: [], greet: { on: false, channel: null }, hours: { tz: 'UTC', start: 22, end: 8 },
      });
    }
  });
});

describe('where the settings live (ENGAGEMENT_FILE)', () => {
  const appFolder = path.resolve(__dirname, '..');
  const withEnv = (value) => {
    if (value === undefined) delete process.env.ENGAGEMENT_FILE;
    else process.env.ENGAGEMENT_FILE = value;
    return defaultFile();
  };

  test.each([undefined, '', '   ', '\t'])('%p means the default file beside the app', (value) => {
    expect(withEnv(value)).toBe(path.join(appFolder, 'engagement.json'));
  });

  test.each(['off', 'OFF', ' Off '])('only "off" (%p) keeps it in memory', (value) => {
    expect(withEnv(value)).toBeNull();
  });

  test('a relative path is taken from the app folder, an absolute one is used as given', () => {
    expect(withEnv('data/engagement.json')).toBe(path.join(appFolder, 'data', 'engagement.json'));
    expect(withEnv(file)).toBe(file);
  });

  test('a blank value never turns into a store that quietly forgets: it writes to the default file', () => {
    jest.spyOn(fs, 'openSync').mockImplementation(() => 99);
    jest.spyOn(fs, 'writeSync').mockImplementation((fd, bytes) => bytes.length);   // a write reports how much it wrote
    jest.spyOn(fs, 'fsyncSync').mockImplementation(() => {});
    jest.spyOn(fs, 'closeSync').mockImplementation(() => {});
    jest.spyOn(fs, 'rmSync').mockImplementation(() => {});
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {});
    jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('ENOENT', 'no such file'); });
    process.env.ENGAGEMENT_FILE = '';
    getStore().setLevel(G1, 'quiet');
    expect(fs.openSync).toHaveBeenCalledWith(path.join(appFolder, 'engagement.json.tmp'), 'wx', 0o600);
    expect(fs.renameSync).toHaveBeenCalledWith(path.join(appFolder, 'engagement.json.tmp'), path.join(appFolder, 'engagement.json'));
  });

  test('the environment can be passed in, so a test never has to touch the real one', () => {
    expect(defaultFile({})).toBe(path.join(appFolder, 'engagement.json'));
    expect(defaultFile({ ENGAGEMENT_FILE: 'off' })).toBeNull();
    expect(defaultFile({ ENGAGEMENT_FILE: file })).toBe(file);
  });
});

describe('neededIntents and the login explanation', () => {
  const Bits = { Guilds: 1, GuildMessages: 2, MessageContent: 4, GuildMembers: 8 };
  const on = { ENGAGEMENT: 'on' };

  test('neededIntents is the one rule: gatewayIntents requests exactly what it says, for every behaviour', () => {
    const behaviours = Object.keys(AVAILABLE);
    expect(behaviours.length).toBeGreaterThan(0);
    for (const behaviour of behaviours) {
      const available = { [behaviour]: true };
      const requested = gatewayIntents(Bits, { env: on, available });
      const needs = neededIntents(available);
      expect(requested.includes(Bits.MessageContent)).toBe(needs.messageContent);
      expect(requested.includes(Bits.GuildMembers)).toBe(needs.guildMembers);
    }
    // not vacuous: the behaviours between them need both intents, and no single behaviour needs both
    const all = Object.fromEntries(behaviours.map((b) => [b, true]));
    expect(neededIntents(all)).toEqual({ messageContent: true, guildMembers: true });
    expect(neededIntents({})).toEqual({ messageContent: false, guildMembers: false });
  });

  test('neededIntents defaults to what this build has', () => {
    expect(neededIntents()).toEqual(neededIntents(AVAILABLE));
  });

  test('a disallowed-intents failure gets the Developer Portal hint, however discord.js reports it', () => {
    const plain = explainLoginFailure(new Error('Used disallowed intents'), { env: on });   // what discord.js 14 really throws
    const coded = explainLoginFailure(Object.assign(new Error('x'), { code: 'DisallowedIntents' }), { env: on });
    for (const lines of [plain, coded]) {
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatch(/Developer Portal/);
      expect(lines[1]).toMatch(/check:engagement/);
    }
  });

  test('with ENGAGEMENT off the hint is not given: the engagement gate cannot be what asked for the intent', () => {
    const lines = explainLoginFailure(new Error('Used disallowed intents'), { env: {} });
    expect(lines).toEqual(['[FATAL] Discord login failed: Used disallowed intents']);
  });

  test('with MEMORY=on the hint says that memory asked for Server Members, even with ENGAGEMENT off', () => {
    const lines = explainLoginFailure(new Error('Used disallowed intents'), { env: {}, memory: true });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/MEMORY=on/);
    expect(lines[1]).toMatch(/Server Members/);
    expect(lines[1]).toMatch(/Developer Portal/);
    expect(lines[1]).not.toMatch(/ENGAGEMENT/);
  });

  test('with both on, both are named; with MEMORY off, nothing about it; and not for a failure that is not about intents', () => {
    const both = explainLoginFailure(new Error('Used disallowed intents'), { env: on, memory: true });
    expect(both).toHaveLength(3);
    expect(both[1]).toMatch(/ENGAGEMENT=on/);
    expect(both[2]).toMatch(/MEMORY=on/);
    expect(both[2]).toMatch(/\bIf\b/);                              // with both on it may not be the Server Members intent that was refused
    expect(both[2]).not.toMatch(/which is not enabled/);
    expect(explainLoginFailure(new Error('Used disallowed intents'), { env: on, memory: false })).toHaveLength(2);
    expect(explainLoginFailure(new Error('Used disallowed intents'), { env: {} })).toHaveLength(1);
    expect(explainLoginFailure(new Error('An invalid token was provided.'), { env: on, memory: true })).toHaveLength(1);
  });

  test('the hint follows the real environment when none is passed', () => {
    process.env.ENGAGEMENT = 'on';
    expect(explainLoginFailure(new Error('Used disallowed intents'))).toHaveLength(2);
    delete process.env.ENGAGEMENT;
    expect(explainLoginFailure(new Error('Used disallowed intents'))).toHaveLength(1);
  });

  test('any other failure is a single plain line, without a stray space when there is no code', () => {
    expect(explainLoginFailure(new Error('An invalid token was provided.'))).toEqual(
      ['[FATAL] Discord login failed: An invalid token was provided.'],
    );
    expect(explainLoginFailure(Object.assign(new Error('bad'), { code: 'TokenInvalid' }))).toEqual(
      ['[FATAL] Discord login failed: TokenInvalid bad'],
    );
    expect(explainLoginFailure(undefined)).toHaveLength(1);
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
