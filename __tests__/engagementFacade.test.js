'use strict';

// engagement.js is the one door the rest of the bot uses (chester.js, the commands, the runner, the greeter,
// memoryStore, memoryNotice, tools/check-engagement.js). Its job is split over several files, so what must
// not change is the door itself: the names it exports, what each is, and the one shared store behind
// getStore(). The lists below were written down from the file before it was split.

const fs = require('fs');
const os = require('os');
const path = require('path');
const engagement = require('../engagement');

const EXPORTS = {
  LEVEL_OFF: 'string',
  LEVELS: 'object',
  DEFAULT_HOURS: 'object',
  MAX_CHANNELS: 'number',
  AVAILABLE: 'object',
  ERROR_CODES: 'object',
  isSwitchedOn: 'function',
  isEnabled: 'function',
  neededIntents: 'function',
  gatewayIntents: 'function',
  explainLoginFailure: 'function',
  isValidTimeZone: 'function',
  isHour: 'function',
  isSnowflake: 'function',
  isPlainObject: 'function',
  writeDurably: 'function',
  writeFileAtomically: 'function',
  removeQuietly: 'function',
  withoutBom: 'function',
  defaultFile: 'function',
  createStore: 'function',
  getStore: 'function',
  _resetShared: 'function',
};

const STORE_METHODS = [
  'getGuild', 'setLevel', 'addChannel', 'removeChannel', 'setGreet', 'setHours',
  'isOptedOut', 'toggleOptOut', 'setOptOut', 'optOutCount', 'health',
];

const G1 = '111111111111111111';
const G2 = '222222222222222222';
const U1 = '555555555555555555';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-facade-'));
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ENGAGEMENT_FILE;
  engagement._resetShared();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the names engagement.js exports', () => {
  test('are exactly this set, in this order: none dropped, none added', () => {
    expect(Object.keys(engagement)).toEqual(Object.keys(EXPORTS));
  });

  test.each(Object.entries(EXPORTS))('%s is a %s', (name, type) => {
    expect(typeof engagement[name]).toBe(type);
    expect(engagement[name]).not.toBeNull();
    expect(engagement[name]).not.toBeUndefined();
  });

  test('every export is an own, enumerable, writable property of a plain object (callers and tests spy on them)', () => {
    for (const name of Object.keys(EXPORTS)) {
      expect(Object.getOwnPropertyDescriptor(engagement, name)).toMatchObject({ enumerable: true, writable: true, configurable: true });
    }
  });
});

describe('the constants', () => {
  test('hold the values the rest of the bot was written against, and cannot be changed by a caller', () => {
    expect(engagement.LEVEL_OFF).toBe('off');
    expect(engagement.LEVELS).toEqual(['off', 'quiet', 'friendly', 'lively']);   // the order is the order /engage lists them in
    expect(engagement.DEFAULT_HOURS).toEqual({ tz: 'UTC', start: 22, end: 8 });
    expect(engagement.MAX_CHANNELS).toBe(50);
    expect(engagement.AVAILABLE).toEqual({ react: true, chime: true, start: true, greet: true });
    expect(engagement.ERROR_CODES).toEqual({ INPUT: 'ENGAGEMENT_INPUT', SAVE: 'ENGAGEMENT_SAVE' });
    for (const frozen of [engagement.LEVELS, engagement.DEFAULT_HOURS, engagement.AVAILABLE, engagement.ERROR_CODES]) {
      expect(Object.isFrozen(frozen)).toBe(true);
    }
  });
});

describe('each function is wired to the right behaviour', () => {
  const Bits = { Guilds: 1, GuildMessages: 2, MessageContent: 4, GuildMembers: 8 };

  test('the gate and the intents', () => {
    expect(engagement.isEnabled({ ENGAGEMENT: 'on' })).toBe(true);
    expect(engagement.isEnabled({})).toBe(false);
    expect(engagement.neededIntents()).toEqual({ messageContent: true, guildMembers: true });
    expect(engagement.neededIntents({ greet: true })).toEqual({ messageContent: false, guildMembers: true });
    expect(engagement.gatewayIntents(Bits, { env: {} })).toEqual([Bits.Guilds, Bits.GuildMessages]);
    expect(engagement.gatewayIntents(Bits, { env: { ENGAGEMENT: 'on' } })).toEqual([Bits.Guilds, Bits.GuildMessages, Bits.MessageContent, Bits.GuildMembers]);
    expect(engagement.gatewayIntents(Bits, { env: {}, members: true })).toEqual([Bits.Guilds, Bits.GuildMessages, Bits.GuildMembers]);
    const lines = engagement.explainLoginFailure(Object.assign(new Error('Used disallowed intents'), { code: 'DisallowedIntents' }), { env: { ENGAGEMENT: 'on' }, memory: true });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('[FATAL] Discord login failed: DisallowedIntents Used disallowed intents');
    expect(lines[1]).toMatch(/ENGAGEMENT=on/);
    expect(lines[2]).toMatch(/MEMORY=on/);
  });

  test('the validators', () => {
    expect(engagement.isValidTimeZone('Europe/London')).toBe(true);
    expect(engagement.isValidTimeZone('Not/AZone')).toBe(false);
    expect(engagement.isHour(0)).toBe(true);
    expect(engagement.isHour(23)).toBe(true);
    expect(engagement.isHour(24)).toBe(false);
    expect(engagement.isHour('5')).toBe(false);
    expect(engagement.isSnowflake(G1)).toBe(true);
    expect(engagement.isSnowflake('1234')).toBe(false);
    expect(engagement.isSnowflake(Number(G1))).toBe(false);
  });

  test('the file helpers', () => {
    const file = path.join(dir, 'durable.txt');
    engagement.writeDurably(file, 'whole');
    expect(fs.readFileSync(file, 'utf8')).toBe('whole');
    engagement.writeDurably(file, 'replaced');   // never writes through what is already there
    expect(fs.readFileSync(file, 'utf8')).toBe('replaced');
    engagement.removeQuietly(file);
    expect(fs.existsSync(file)).toBe(false);
    expect(() => engagement.removeQuietly(file)).not.toThrow();
  });

  test('writeFileAtomically replaces a file whole, through a temporary file that does not stay behind', () => {
    const file = path.join(dir, 'atomic.json');
    engagement.writeFileAtomically(file, 'first');
    engagement.writeFileAtomically(file, 'second');
    expect(fs.readFileSync(file, 'utf8')).toBe('second');
    expect(fs.readdirSync(dir)).toEqual(['atomic.json']);
  });

  test('withoutBom takes off the byte-order mark a Windows editor adds, and only that, and only at the start', () => {
    const bom = String.fromCharCode(0xFEFF);
    expect(engagement.withoutBom(`${bom}{"a":1}`)).toBe('{"a":1}');
    expect(engagement.withoutBom('{"a":1}')).toBe('{"a":1}');
    expect(engagement.withoutBom(`x${bom}`)).toBe(`x${bom}`);
  });

  test('defaultFile reads ENGAGEMENT_FILE, relative to the folder the app is in', () => {
    const appFolder = path.resolve(__dirname, '..');
    expect(engagement.defaultFile({})).toBe(path.join(appFolder, 'engagement.json'));
    expect(engagement.defaultFile({ ENGAGEMENT_FILE: 'off' })).toBeNull();
    expect(engagement.defaultFile({ ENGAGEMENT_FILE: 'data/e.json' })).toBe(path.join(appFolder, 'data', 'e.json'));
    process.env.ENGAGEMENT_FILE = path.join(dir, 'env.json');
    expect(engagement.defaultFile()).toBe(path.join(dir, 'env.json'));
  });

  test('the errors a store throws carry the exported codes', () => {
    const store = engagement.createStore({ file: null, log: { error: jest.fn() } });
    expect(() => store.setLevel(G1, 'loud')).toThrow(expect.objectContaining({ code: engagement.ERROR_CODES.INPUT }));
    expect(() => store.toggleOptOut('nope')).toThrow(expect.objectContaining({ code: engagement.ERROR_CODES.INPUT }));
    const unwritable = engagement.createStore({ file: path.join(dir, 'no-such-folder', 'e.json'), log: { error: jest.fn() } });
    expect(() => unwritable.setLevel(G1, 'quiet')).toThrow(expect.objectContaining({ code: engagement.ERROR_CODES.SAVE }));
  });
});

describe('createStore', () => {
  test('returns a store with exactly these methods', () => {
    const store = engagement.createStore({ file: null, log: { error: jest.fn() } });
    expect(Object.keys(store)).toEqual(STORE_METHODS);
    for (const name of STORE_METHODS) expect(typeof store[name]).toBe('function');
  });

  test('makes a separate store each time, each with its own settings', () => {
    const a = engagement.createStore({ file: null, log: { error: jest.fn() } });
    const b = engagement.createStore({ file: null, log: { error: jest.fn() } });
    a.setLevel(G1, 'quiet');
    a.toggleOptOut(U1);
    expect(b.getGuild(G1).level).toBe('off');
    expect(b.isOptedOut(U1)).toBe(false);
    expect(a.getGuild(G1).level).toBe('quiet');
    expect(a.isOptedOut(U1)).toBe(true);
  });

  test('the store methods are plain properties a test can spy on (health, getGuild)', () => {
    const store = engagement.createStore({ file: null, log: { error: jest.fn() } });
    jest.spyOn(store, 'health').mockReturnValue({ problem: 'x', recoveredFrom: null, persistent: true, file: null });
    expect(store.health().problem).toBe('x');
  });
});

describe('getStore: one store for the whole process', () => {
  test('is the same store on every call, and settings written through it reach the file', () => {
    const file = path.join(dir, 'shared.json');
    process.env.ENGAGEMENT_FILE = file;
    const store = engagement.getStore();
    expect(engagement.getStore()).toBe(store);
    store.setLevel(G1, 'friendly');
    store.toggleOptOut(U1);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(onDisk.guilds[G1].level).toBe('friendly');
    expect(onDisk.optOut).toEqual([U1]);
  });

  test('reads ENGAGEMENT_FILE when it is first used, not when the module was loaded', () => {
    const first = path.join(dir, 'first.json');
    fs.writeFileSync(first, JSON.stringify({ version: 1, optOut: [], guilds: { [G1]: { level: 'lively' } } }));
    process.env.ENGAGEMENT_FILE = first;
    expect(engagement.getStore().getGuild(G1).level).toBe('lively');
  });

  test('_resetShared drops that one store: the next getStore() starts again from the environment', () => {
    const first = path.join(dir, 'first.json');
    const second = path.join(dir, 'second.json');
    fs.writeFileSync(second, JSON.stringify({ version: 1, optOut: [U1], guilds: { [G2]: { level: 'quiet' } } }));
    process.env.ENGAGEMENT_FILE = first;
    const before = engagement.getStore();
    before.setLevel(G1, 'lively');
    expect(engagement.getStore()).toBe(before);

    process.env.ENGAGEMENT_FILE = second;
    expect(engagement.getStore()).toBe(before);   // not looked at again until it is reset
    engagement._resetShared();

    const after = engagement.getStore();
    expect(after).not.toBe(before);
    expect(after.getGuild(G1).level).toBe('off');
    expect(after.getGuild(G2).level).toBe('quiet');
    expect(after.isOptedOut(U1)).toBe(true);
    expect(engagement.getStore()).toBe(after);
  });

  test('a store from createStore is not the shared one', () => {
    process.env.ENGAGEMENT_FILE = 'off';
    expect(engagement.createStore({ file: null, log: { error: jest.fn() } })).not.toBe(engagement.getStore());
  });
});

describe('the time zone cache', () => {
  test('is one cache for the exported validator and for the settings that use it', () => {
    const zone = 'Pacific/Auckland';
    const real = Intl.DateTimeFormat;
    const asked = [];
    jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locale, options) {
      asked.push(options?.timeZone);
      return new real(locale, options);
    });
    const seen = () => asked.filter((z) => z === zone).length;

    expect(engagement.isValidTimeZone(zone)).toBe(true);
    expect(seen()).toBe(1);
    expect(engagement.isValidTimeZone(zone)).toBe(true);
    expect(seen()).toBe(1);   // answered from the cache

    // the store checks the same zone name when it is set and when the saved record is read back
    const store = engagement.createStore({ file: path.join(dir, 'zones.json'), log: { error: jest.fn() } });
    store.setHours(G1, { tz: zone, start: 1, end: 2 });
    store.setLevel(G1, 'quiet');
    expect(store.getGuild(G1).hours.tz).toBe(zone);
    expect(seen()).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------
// Where each name lives now that the file is split. engagement.js must hand out the very value its
// owner holds (a copy would go stale, and the shared store and the time zone cache must stay single
// instances), and no file behind it may require the door back (a cycle).
// ---------------------------------------------------------------------------------------------------

const HOME = {
  engagementConfig: ['LEVEL_OFF', 'LEVELS', 'DEFAULT_HOURS', 'MAX_CHANNELS', 'AVAILABLE', 'ERROR_CODES', 'isSwitchedOn', 'isEnabled', 'defaultFile'],
  engagementIntents: ['neededIntents', 'gatewayIntents', 'explainLoginFailure'],
  engagementRecords: ['isValidTimeZone', 'isHour', 'isSnowflake', 'isPlainObject'],
  engagementPersistence: ['writeDurably', 'writeFileAtomically', 'removeQuietly', 'withoutBom'],
  engagementStore: ['createStore', 'getStore', '_resetShared'],
};

describe('the door and the files behind it', () => {
  test('every exported name has exactly one home, and the home is not the door', () => {
    expect(Object.values(HOME).flat().sort()).toEqual(Object.keys(EXPORTS).sort());
  });

  test.each(Object.entries(HOME))('%s: the door exports the very values it holds', (moduleName, names) => {
    const home = require(`../${moduleName}`);
    for (const name of names) {
      expect(home[name]).toBeDefined();
      expect(engagement[name]).toBe(home[name]);
    }
  });

  test('the shared store the door hands out is the one its owner holds', () => {
    process.env.ENGAGEMENT_FILE = 'off';
    const store = require('../engagementStore');
    expect(engagement.getStore()).toBe(store.getStore());
    engagement._resetShared();
    const fresh = store.getStore();
    expect(engagement.getStore()).toBe(fresh);
  });

  test.each(Object.keys(HOME))('loading %s first still gives a complete door (no require cycle)', (moduleName) => {
    jest.isolateModules(() => {
      const first = require(`../${moduleName}`);
      for (const name of HOME[moduleName]) expect(first[name]).toBeDefined();
      const door = require('../engagement');
      expect(Object.keys(door)).toEqual(Object.keys(EXPORTS));
      for (const [name, type] of Object.entries(EXPORTS)) expect(typeof door[name]).toBe(type);
    });
  });

  test('none of the files behind the door requires the door', () => {
    for (const moduleName of Object.keys(HOME)) {
      const source = fs.readFileSync(path.join(__dirname, '..', `${moduleName}.js`), 'utf8');
      expect(source).not.toMatch(/require\(\s*['"]\.\/engagement['"]\s*\)/);
    }
  });
});
