'use strict';

// memoryStore.js is the one door the rest of the bot uses for memory (chester.js, the commands, memoryNotice,
// commandSet, tools/check-engagement.js). Its job is split over several files, so what must not change is
// the door itself: the names it exports, what each is, the shape of the memory createMemory hands back, and
// the one shared memory behind getMemory(). The lists below were written down from the file before it was split.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');

const EXPORTS = {
  KIND: 'object',
  KINDS: 'object',
  ADMIN_KINDS: 'object',
  LIMITS: 'object',
  REASONS: 'object',
  TTL_DAYS: 'number',
  TTL_MS: 'number',
  REMIND_DAYS: 'number',
  REMIND_MS: 'number',
  MAX_NOTICES: 'number',
  ENTRY_ID_LENGTH: 'number',
  isReminderDue: 'function',
  isEnabled: 'function',
  isEntryId: 'function',
  allForgotten: 'function',
  defaultDir: 'function',
  createMemory: 'function',
  startSweeping: 'function',
  getMemory: 'function',
  defaultIsOptedOut: 'function',
  _resetShared: 'function',
};

/** How many arguments a function declares before its first default (what `.length` says). */
const ARITY = {
  isReminderDue: 2,
  isEnabled: 0,
  isEntryId: 1,
  allForgotten: 1,
  defaultDir: 0,
  createMemory: 0,
  startSweeping: 0,
  getMemory: 0,
  defaultIsOptedOut: 1,
  _resetShared: 0,
};

// The methods of a memory, in the order createMemory lists them, with their declared arity.
const MEMORY_METHODS = {
  isOn: 1,
  setOn: 2,
  add: 1,
  list: 1,
  recall: 1,
  remove: 2,
  removeOwn: 3,
  clear: 1,
  forgetMember: 1,
  noticeFor: 2,
  noteNotice: 2,
  removeNotice: 2,
  dueNotices: 0,
  hasStoppedReminders: 1,
  stopReminders: 1,
  sweep: 0,
  drop: 1,
  discardWaiting: 1,
  onErase: 1,
  counts: 1,
  health: 0,
};

const G = '300000000000000001';
const G2 = '300000000000000002';
const ALEX = '200000000000000001';
const BO = '200000000000000002';
const DAY = 24 * 60 * 60_000;

let dir;
let clock;
let optedOut;
let log;
let ids;

const make = (over = {}) => memoryStore.createMemory({
  dir,
  now: () => clock,
  log,
  isOptedOut: (id) => optedOut.has(id),
  gate: () => true,
  makeId: () => (++ids).toString(16).padStart(memoryStore.ENTRY_ID_LENGTH, '0'),
  ...over,
});

const savedEnv = { ...process.env };

beforeEach(() => {
  clock = Date.UTC(2026, 11, 20, 12, 0, 0);
  optedOut = new Set();
  ids = 0;
  log = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-memfacade-'));
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  process.env = { ...savedEnv };
  memoryStore._resetShared();
  engagement._resetShared();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the names memoryStore.js exports', () => {
  test('are exactly this set, in this order: none dropped, none added', () => {
    expect(Object.keys(memoryStore)).toEqual(Object.keys(EXPORTS));
  });

  test.each(Object.entries(EXPORTS))('%s is a %s', (name, type) => {
    expect(typeof memoryStore[name]).toBe(type);
    expect(memoryStore[name]).not.toBeNull();
    expect(memoryStore[name]).not.toBeUndefined();
  });

  test('every export is an own, enumerable, writable property of a plain object (callers and tests spy on and redefine them)', () => {
    expect(Object.getPrototypeOf(memoryStore)).toBe(Object.prototype);
    for (const name of Object.keys(EXPORTS)) {
      expect(Object.getOwnPropertyDescriptor(memoryStore, name)).toMatchObject({ enumerable: true, writable: true, configurable: true });
    }
  });

  test.each(Object.entries(ARITY))('%s declares %i parameters before its first default', (name, arity) => {
    expect(memoryStore[name]).toHaveLength(arity);
  });
});

describe('the constants', () => {
  test('hold the values the rest of the bot was written against', () => {
    expect(memoryStore.KINDS).toEqual(['note', 'fact', 'summary']);
    expect(memoryStore.ADMIN_KINDS).toEqual(['note', 'summary']);
    expect(memoryStore.LIMITS).toEqual({
      chars: { note: 300, fact: 200, summary: 500 },
      notes: 40,
      summaries: 30,
      factsPerMember: 10,
      entriesPerServer: 200,
      aboutPerEntry: 25,
      recall: 8,
    });
    expect(memoryStore.REASONS).toEqual({
      OFF: 'off',
      GATE_OFF: 'gate-off',
      OPTED_OUT: 'opted-out',
      INVALID: 'invalid',
      UNAVAILABLE: 'unavailable',
      NOT_ALLOWED: 'not-allowed',
    });
    expect(memoryStore.TTL_DAYS).toBe(90);
    expect(memoryStore.TTL_MS).toBe(90 * DAY);
    expect(memoryStore.REMIND_DAYS).toBe(90);
    expect(memoryStore.REMIND_MS).toBe(90 * DAY);
    expect(memoryStore.MAX_NOTICES).toBe(5000);
    expect(memoryStore.ENTRY_ID_LENGTH).toBe(8);
  });

  test('cannot be changed by a caller', () => {
    const frozen = [
      memoryStore.KIND, memoryStore.KINDS, memoryStore.ADMIN_KINDS, memoryStore.LIMITS, memoryStore.LIMITS.chars,
      memoryStore.REASONS,
    ];
    for (const value of frozen) expect(Object.isFrozen(value)).toBe(true);
  });
});

describe('each function is wired to the right behaviour', () => {
  test('the switch and the folder', () => {
    expect(memoryStore.isEnabled({ MEMORY: 'on' })).toBe(true);
    expect(memoryStore.isEnabled({ MEMORY: 'off' })).toBe(false);
    expect(memoryStore.isEnabled({})).toBe(false);
    expect(memoryStore.isEntryId('0a1b2c3d')).toBe(true);
    for (const not of ['0A1B2C3D', '0a1b2c3', '0a1b2c3d4', 'g1b2c3d4', 12345678, undefined]) expect(memoryStore.isEntryId(not)).toBe(false);
    expect(memoryStore.allForgotten({ removed: 0, failed: 0, listFailed: false })).toBe(true);
    expect(memoryStore.allForgotten({ removed: 3, failed: 1, listFailed: false })).toBe(false);
    expect(memoryStore.allForgotten({ removed: 3, failed: 0, listFailed: true })).toBe(false);
    const appFolder = path.resolve(__dirname, '..');
    expect(memoryStore.defaultDir({})).toBe(path.join(appFolder, 'memory'));
    expect(memoryStore.defaultDir({ MEMORY_DIR: 'off' })).toBeNull();
    expect(memoryStore.defaultDir({ MEMORY_DIR: 'data/m' })).toBe(path.join(appFolder, 'data', 'm'));
  });

  test('isReminderDue: not stopped, and told at least REMIND_MS ago', () => {
    const at = 1_000_000;
    expect(memoryStore.isReminderDue({ at, stop: false }, at + memoryStore.REMIND_MS)).toBe(true);
    expect(memoryStore.isReminderDue({ at, stop: false }, at + memoryStore.REMIND_MS - 1)).toBe(false);
    expect(memoryStore.isReminderDue({ at, stop: true }, at + memoryStore.REMIND_MS)).toBe(false);
  });
});

describe('createMemory', () => {
  test('returns a memory with exactly these methods, in this order', () => {
    const mem = make();
    expect(Object.keys(mem)).toEqual(Object.keys(MEMORY_METHODS));
    for (const [name, arity] of Object.entries(MEMORY_METHODS)) {
      expect(typeof mem[name]).toBe('function');
      expect(mem[name]).toHaveLength(arity);
      expect(mem[name].name).toBe(name);
    }
  });

  test('the methods are plain properties a test can spy on', () => {
    const mem = make();
    jest.spyOn(mem, 'noticeFor').mockReturnValue({ ok: false, reason: 'unavailable' });
    jest.spyOn(mem, 'list').mockReturnValue(null);
    expect(mem.noticeFor(G, ALEX)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.counts(G)).toEqual({ readable: false, on: false, notes: 0, facts: 0, summaries: 0, total: 0 });   // counts asks the memory's own list, so the spy is seen
  });

  test('makes a separate memory each time, each with its own state', () => {
    const a = make({ dir: null });
    const b = make({ dir: null });
    expect(a.setOn(G, true)).toEqual({ ok: true, on: true });
    expect(a.add(G, { kind: 'note', text: 'Quiz night is on.', about: [ALEX] }).ok).toBe(true);
    expect(a.noteNotice(G, ALEX)).toEqual({ ok: true });
    expect(a.stopReminders(ALEX)).toMatchObject({ held: 1, changed: 1 });
    expect(b.isOn(G)).toBe(false);
    expect(b.list(G)).toEqual([]);
    expect(b.noticeFor(G, ALEX)).toEqual({ ok: true, notice: null });
    expect(b.hasStoppedReminders(ALEX)).toBe(false);
    expect(b.health()).toEqual({ enabled: true, persistent: false, unreadable: [] });
  });

  test('two memories over one folder each keep what they read (one process uses a folder at a time)', () => {
    const a = make();
    const b = make();
    expect(a.setOn(G, true)).toEqual({ ok: true, on: true });
    expect(b.isOn(G)).toBe(true);        // b reads the file for the first time after a wrote it
    expect(a.setOn(G, false)).toEqual({ ok: true, on: false });
    expect(b.isOn(G)).toBe(true);        // and then keeps what it read
  });

  test('every method does its own job (one run through all of them, against files)', () => {
    const mem = make();
    const note = { kind: 'note', text: 'Quiz night is on Friday.', about: [ALEX] };
    const fact = { kind: 'fact', text: 'Likes tea.', about: [ALEX] };

    expect(mem.isOn(G)).toBe(false);
    expect(mem.add(G, note)).toEqual({ ok: false, reason: 'off' });
    expect(mem.setOn(G, true)).toEqual({ ok: true, on: true });
    expect(mem.setOn('nope', true)).toEqual({ ok: false, reason: 'invalid' });
    expect(mem.isOn(G)).toBe(true);

    const first = mem.add(G, note);
    expect(first).toEqual({ ok: true, renewed: false, entry: { id: '00000001', kind: 'note', text: note.text, about: [ALEX], at: clock } });
    clock += 1000;
    const second = mem.add(G, fact);
    expect(second.entry.id).toBe('00000002');
    clock += 1000;
    expect(mem.add(G, note)).toMatchObject({ ok: true, renewed: true, entry: { id: '00000001', at: clock } });   // an identical entry only renews
    expect(mem.add(G, { kind: 'note', text: 'See https://example.com now.', about: [ALEX] })).toEqual({ ok: false, reason: 'invalid' });   // no link
    expect(mem.add(G, { kind: 'note', text: 'x'.repeat(memoryStore.LIMITS.chars.note + 1), about: [ALEX] })).toEqual({ ok: false, reason: 'invalid' });   // not too long
    optedOut.add(BO);
    expect(mem.add(G, { kind: 'note', text: 'Bo is away.', about: [BO] })).toEqual({ ok: false, reason: 'opted-out' });

    expect(mem.list(G).map((e) => e.id)).toEqual(['00000001', '00000002']);   // newest first (the renewed one)
    expect(mem.list(G, { kind: 'fact' }).map((e) => e.id)).toEqual(['00000002']);
    expect(mem.list(G, { userId: BO })).toEqual([]);
    expect(mem.recall(G, { userIds: [] }).map((e) => e.id)).toEqual(['00000001']);   // a fact is recalled only for someone present
    expect(mem.recall(G, { userIds: [ALEX] }).map((e) => e.id)).toEqual(['00000001', '00000002']);
    expect(mem.recall(G, { userIds: [ALEX], limit: 1 })).toHaveLength(1);
    expect(mem.counts(G)).toEqual({ readable: true, on: true, notes: 1, facts: 1, summaries: 0, total: 2 });
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8')).entries).toHaveLength(2);

    expect(mem.remove(G, '00000002')).toEqual({ ok: false, reason: 'not-allowed' });   // an admin does not pick out a member's fact
    expect(mem.removeOwn(G, BO, '00000002')).toEqual({ ok: true, removed: false });
    expect(mem.removeOwn(G, ALEX, '00000002')).toEqual({ ok: true, removed: true });
    expect(mem.remove(G, '00000001')).toEqual({ ok: true, removed: true });
    expect(mem.remove(G, '00000001')).toEqual({ ok: true, removed: false });

    mem.add(G, note);
    mem.add(G2, note);
    mem.setOn(G2, true);
    mem.add(G2, note);
    expect(mem.clear(G)).toEqual({ ok: true, removed: 1 });
    expect(mem.isOn(G)).toBe(true);          // clearing keeps the setting

    expect(mem.noticeFor(G, ALEX)).toEqual({ ok: true, notice: null });
    expect(mem.noteNotice(G, ALEX)).toEqual({ ok: true });
    expect(mem.noteNotice(G, 'nope')).toEqual({ ok: false, reason: 'invalid' });
    expect(mem.noticeFor(G, ALEX)).toEqual({ ok: true, notice: { at: clock, stop: false } });
    expect(mem.dueNotices()).toEqual([]);
    clock += memoryStore.REMIND_MS;
    expect(mem.dueNotices()).toEqual([{ guildId: G, userId: ALEX, at: clock - memoryStore.REMIND_MS }]);
    expect(mem.dueNotices({ include: () => false })).toEqual([]);
    expect(mem.hasStoppedReminders(ALEX)).toBe(false);
    expect(mem.stopReminders(ALEX)).toEqual({ held: 1, changed: 1, failed: 0, listFailed: false });
    expect(mem.hasStoppedReminders(ALEX)).toBe(true);
    expect(mem.dueNotices()).toEqual([]);
    expect(mem.noteNotice(G2, ALEX)).toEqual({ ok: true });
    expect(mem.noticeFor(G2, ALEX).notice.stop).toBe(true);    // the request to stop is carried to another server
    expect(mem.removeNotice(G2, ALEX)).toEqual({ ok: true, removed: true });
    expect(mem.removeNotice(G2, ALEX)).toEqual({ ok: true, removed: false });

    expect(mem.add(G2, note).ok).toBe(true);    // the earlier one has expired by now
    expect(mem.noticeFor(G, ALEX).notice).not.toBeNull();
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 1, failed: 0, listFailed: false });   // G2's entry; G's notice goes with it
    expect(mem.noticeFor(G, ALEX)).toEqual({ ok: true, notice: null });
    expect(mem.list(G2)).toEqual([]);

    mem.add(G, note);
    clock += memoryStore.TTL_MS + 1;
    expect(mem.sweep()).toEqual({ checked: 2, failed: 0, listFailed: false });
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8')).entries).toEqual([]);   // erased from the file too

    expect(mem.health()).toEqual({ enabled: true, persistent: true, unreadable: [] });
    fs.writeFileSync(path.join(dir, `${G2}.json`), '{ not json');
    expect(mem.drop(G2)).toBe(true);                                    // a file that cannot be read is dropped all the same
    expect(fs.existsSync(path.join(dir, `${G2}.json`))).toBe(false);
    expect(mem.drop(G)).toBe(true);
    expect(fs.existsSync(path.join(dir, `${G}.json`))).toBe(false);
    expect(mem.isOn(G)).toBe(false);
  });

  test('ids may be given as numbers or bigints: they are made into strings before a file is named', () => {
    const mem = make();
    const big = BigInt(G);
    expect(mem.setOn(big, true)).toEqual({ ok: true, on: true });
    expect(mem.isOn(big)).toBe(true);
    expect(fs.existsSync(path.join(dir, `${G}.json`))).toBe(true);
    expect(mem.drop(big)).toBe(true);
    expect(fs.existsSync(path.join(dir, `${G}.json`))).toBe(false);
  });

  test('a file is saved through a temporary file and a rename, so a crash never leaves half a file', () => {
    const file = path.join(dir, `${G}.json`);
    const written = jest.spyOn(engagement, 'writeFileAtomically');
    const renamed = jest.spyOn(fs, 'renameSync');
    expect(make().setOn(G, true)).toEqual({ ok: true, on: true });
    expect(written).toHaveBeenCalledTimes(1);
    expect(written.mock.calls[0][0]).toBe(file);
    expect(renamed).toHaveBeenCalledWith(`${file}.tmp`, file);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).on).toBe(true);
  });

  test('what a memory has noted about a file (trouble, a leftover to rewrite) is its own, and does not reach another memory', () => {
    const other = path.join(dir, 'other');
    fs.writeFileSync(path.join(dir, `${G}.json`), '{ not json');
    fs.writeFileSync(path.join(dir, `${G2}.json`), JSON.stringify({ version: 1, on: true, entries: [{ id: 'not-an-entry' }] }));
    const a = make();
    expect(a.list(G)).toBeNull();
    expect(a.list(G2)).toEqual([]);                  // read, with what it did not understand left out and to be erased at the next change
    expect(a.health().unreadable).toEqual([G]);

    const b = make({ dir: other });
    expect(b.health().unreadable).toEqual([]);
    expect(b.setOn(G, false)).toEqual({ ok: true, on: false });   // G reads fine in b's own folder, though it is in trouble in a's
    expect(b.setOn(G2, false)).toEqual({ ok: true, on: false });
    expect(fs.existsSync(path.join(other, `${G2}.json`))).toBe(false);   // a changed nothing for b to rewrite: nothing is written
    expect(b.health()).toEqual({ enabled: true, persistent: true, unreadable: [] });
  });

  test('discardWaiting tells whoever holds a copy for that server, and writes nothing', () => {
    const mem = make();
    const heard = [];
    mem.onErase((what) => heard.push(what));
    mem.discardWaiting(BigInt(G));
    expect(heard).toEqual([{ guildId: G }]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('a file that cannot be read is reported through health, and nothing is written over it', () => {
    const file = path.join(dir, `${G}.json`);
    fs.writeFileSync(file, '{ not json');
    const mem = make();
    expect(mem.list(G)).toBeNull();
    expect(mem.setOn(G, true)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.health().unreadable).toEqual([G]);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json');
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe('getMemory: one memory for the whole process', () => {
  const useEnv = (extra = {}) => {
    Object.assign(process.env, { MEMORY: 'on', MEMORY_DIR: path.join(dir, 'shared'), ENGAGEMENT_FILE: 'off' }, extra);
    memoryStore._resetShared();
    engagement._resetShared();
  };

  test('is the same memory on every call, and what is written through it reaches its folder', () => {
    useEnv();
    const mem = memoryStore.getMemory();
    expect(memoryStore.getMemory()).toBe(mem);
    expect(mem.setOn(G, true)).toEqual({ ok: true, on: true });
    expect(memoryStore.getMemory().isOn(G)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'shared', `${G}.json`), 'utf8')).on).toBe(true);
  });

  test('_resetShared drops that one memory: the next getMemory() starts again from the environment', () => {
    useEnv();
    const before = memoryStore.getMemory();
    before.setOn(G, true);
    process.env.MEMORY_DIR = path.join(dir, 'elsewhere');
    expect(memoryStore.getMemory()).toBe(before);   // not looked at again until it is reset
    memoryStore._resetShared();
    const after = memoryStore.getMemory();
    expect(after).not.toBe(before);
    expect(after.isOn(G)).toBe(false);
    expect(memoryStore.getMemory()).toBe(after);
  });

  test('a memory from createMemory is not the shared one', () => {
    useEnv();
    expect(make()).not.toBe(memoryStore.getMemory());
  });

  test('asks the engagement settings who has opted out, and the gate is the MEMORY switch', () => {
    useEnv();
    const mem = memoryStore.getMemory();
    expect(mem.setOn(G, true)).toEqual({ ok: true, on: true });
    expect(mem.add(G, { kind: 'note', text: 'Quiz night.', about: [ALEX] }).ok).toBe(true);
    engagement.getStore().toggleOptOut(BO);
    expect(mem.add(G, { kind: 'note', text: 'Bo was here.', about: [BO] })).toEqual({ ok: false, reason: 'opted-out' });
    process.env.MEMORY = 'off';
    expect(mem.add(G, { kind: 'note', text: 'Another.', about: [ALEX] })).toEqual({ ok: false, reason: 'off' });
    expect(mem.health().enabled).toBe(false);
  });

  test('startSweeping sweeps that same shared memory unless it is given another', () => {
    jest.useFakeTimers();
    useEnv();
    const shared = memoryStore.getMemory();
    const sweep = jest.spyOn(shared, 'sweep');
    const sweeping = memoryStore.startSweeping({ log, everyMs: 1000 });
    expect(sweep).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(2000);
    expect(sweep).toHaveBeenCalledTimes(3);
    sweeping.stop();
    jest.advanceTimersByTime(5000);
    expect(sweep).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------------------------------
// Where each name lives now that the file is split. memoryStore.js must hand out the very value its
// owner holds (a copy would go stale, and a second copy of the shared memory, or of what a memory holds
// about its servers, would split the state in two), and no file behind it may require the door back (a
// cycle). The door itself keeps requiring engagement.js, never the other way round.
// ---------------------------------------------------------------------------------------------------

const HOME = {
  memoryRules: [
    'KIND', 'KINDS', 'ADMIN_KINDS', 'LIMITS', 'REASONS',
    'TTL_DAYS', 'TTL_MS', 'REMIND_DAYS', 'REMIND_MS', 'MAX_NOTICES', 'ENTRY_ID_LENGTH',
    'isReminderDue', 'isEnabled', 'isEntryId', 'allForgotten',
  ],
  memoryFiles: ['defaultDir'],
};
const OWN = ['createMemory', 'startSweeping', 'getMemory', 'defaultIsOptedOut', '_resetShared'];   // the door puts a memory together, and holds the one the process shares
const BEHIND_THE_DOOR = ['memoryRules', 'memoryFiles', 'memoryEntries', 'memoryNoticeRecords'];

const ENTRY_METHODS = ['isOn', 'setOn', 'add', 'list', 'recall', 'remove', 'removeOwn', 'clear', 'forgetMember'];
const NOTICE_METHODS = ['noticeFor', 'noteNotice', 'removeNotice', 'dueNotices', 'hasStoppedReminders', 'stopReminders'];
const MAINTENANCE_METHODS = ['sweep', 'drop', 'discardWaiting', 'onErase', 'counts', 'health'];
const FILE_METHODS = ['load', 'commit', 'knownServerIds', 'drop', 'unreadable', 'persistent'];   // the last is a flag, not a method

describe('the door and the files behind it', () => {
  test('every exported name has exactly one home', () => {
    expect([...Object.values(HOME).flat(), ...OWN].sort()).toEqual(Object.keys(EXPORTS).sort());
  });

  test.each(Object.entries(HOME))('%s: the door exports the very values it holds', (moduleName, names) => {
    const home = require(`../${moduleName}`);
    for (const name of names) {
      expect(home[name]).toBeDefined();
      expect(memoryStore[name]).toBe(home[name]);
    }
  });

  test('the door defines its own names itself', () => {
    for (const moduleName of BEHIND_THE_DOOR) {
      const home = require(`../${moduleName}`);
      for (const name of OWN) expect(home[name]).toBeUndefined();
    }
  });

  test.each(BEHIND_THE_DOOR)('loading %s first still gives a complete door (no require cycle)', (moduleName) => {
    jest.isolateModules(() => {
      require(`../${moduleName}`);
      const door = require('../memoryStore');
      expect(Object.keys(door)).toEqual(Object.keys(EXPORTS));
      for (const [name, type] of Object.entries(EXPORTS)) expect(typeof door[name]).toBe(type);
    });
  });

  test('none of the files behind the door requires the door, or the code that uses it', () => {
    for (const moduleName of BEHIND_THE_DOOR) {
      const source = fs.readFileSync(path.join(__dirname, '..', `${moduleName}.js`), 'utf8');
      expect(source).not.toMatch(/require\(\s*['"]\.\/(memoryStore|memoryNotice|memoryView)['"]\s*\)/);
    }
  });

  test('engagement.js and the files behind it never require a memory file (the door requires engagement, not the reverse)', () => {
    const root = path.join(__dirname, '..');
    const engagementFiles = fs.readdirSync(root).filter((name) => /^(engagement|replySafety)\w*\.js$/.test(name));
    expect(engagementFiles).toContain('engagement.js');
    for (const name of engagementFiles) {
      expect(fs.readFileSync(path.join(root, name), 'utf8')).not.toMatch(/require\(\s*['"]\.\/memory\w*['"]\s*\)/);
    }
    expect(fs.readFileSync(path.join(root, 'memoryStore.js'), 'utf8')).toMatch(/require\(\s*['"]\.\/engagement['"]\s*\)/);
  });

  test('a memory is its entry methods, then its notice methods, then its maintenance methods (none overwrites another)', () => {
    expect(Object.keys(make())).toEqual([...ENTRY_METHODS, ...NOTICE_METHODS, ...MAINTENANCE_METHODS]);
    expect(Object.keys(MEMORY_METHODS)).toEqual([...ENTRY_METHODS, ...NOTICE_METHODS, ...MAINTENANCE_METHODS]);
  });

  test('each part makes exactly its own methods', () => {
    const { createServerFiles } = require('../memoryFiles');
    const { createEntries } = require('../memoryEntries');
    const { createNoticeRecords } = require('../memoryNoticeRecords');
    const files = createServerFiles({ dir: null, now: () => clock, log });
    expect(Object.keys(files)).toEqual(FILE_METHODS);
    const parts = { files, gate: () => true, now: () => clock, isOptedOut: () => false, makeId: () => 'abcdef01', maxNotices: 5 };
    expect(Object.keys(createEntries(parts))).toEqual(ENTRY_METHODS);
    expect(Object.keys(createNoticeRecords(parts))).toEqual(NOTICE_METHODS);
  });

  test('what a memory holds belongs to it: two made over the same parts of code share nothing', () => {
    const { createServerFiles } = require('../memoryFiles');
    const a = createServerFiles({ dir: null, now: () => clock, log });
    const b = createServerFiles({ dir: null, now: () => clock, log });
    a.commit(G, (data) => { data.on = true; });
    expect(a.load(G).on).toBe(true);
    expect(b.load(G).on).toBe(false);
    expect([...a.knownServerIds().ids]).toEqual([G]);
    expect([...b.knownServerIds().ids]).toEqual([G]);   // b has now read G itself, but only because it was asked
    expect(b.drop(G)).toBe(true);
    expect(a.load(G).on).toBe(true);                    // dropping G from b leaves a's
    expect([...b.knownServerIds().ids]).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------
// What the files behind the door hand each other: the rules they share, who deletes a person's
// privacy-notice record, and what each part of a memory is given.
// ---------------------------------------------------------------------------------------------------

describe('the files behind the door export exactly their own names', () => {
  test.each([
    ['memoryFiles', ['commitEverywhere', 'createServerFiles', 'defaultDir']],
    ['memoryEntries', ['createEntries']],
    ['memoryNoticeRecords', ['createNoticeRecords', 'forgetNotice']],
    ['memoryRules', [
      'ADMIN_KINDS', 'DAY_MS', 'DUE_NOTICES_LIMIT', 'ENTRY_ID_LENGTH', 'ID_BYTES', 'KIND', 'KINDS', 'LIMITS',
      'MAX_ID_ATTEMPTS', 'MAX_NOTICES', 'REASONS', 'REMIND_DAYS', 'REMIND_MS', 'TTL_DAYS', 'TTL_MS', 'UNAVAILABLE',
      'allForgotten', 'cleanEntryText', 'cleanTopics', 'isEnabled', 'isEntryId', 'isLive', 'isPlainObject', 'isReminderDue', 'isValidAbout', 'readEntry', 'readNotice',
    ]],
  ])('%s', (moduleName, names) => {
    expect(Object.keys(require(`../${moduleName}`)).sort()).toEqual([...names].sort());
  });
});

describe('the rules the files behind the door share (memoryRules.js)', () => {
  const rules = require('../memoryRules');

  test('KIND names the kinds once: KINDS, ADMIN_KINDS and the length limits are made from it', () => {
    expect(Object.isFrozen(rules.KIND)).toBe(true);
    expect(rules.KIND).toEqual({ NOTE: 'note', FACT: 'fact', SUMMARY: 'summary' });
    expect(rules.KINDS).toEqual([rules.KIND.NOTE, rules.KIND.FACT, rules.KIND.SUMMARY]);
    expect(rules.ADMIN_KINDS).toEqual([rules.KIND.NOTE, rules.KIND.SUMMARY]);
    expect(Object.keys(rules.LIMITS.chars)).toEqual(rules.KINDS);
    expect(memoryStore.KINDS).toBe(rules.KINDS);
  });

  test('DAY_MS is a day, and the lifetimes are counted in it', () => {
    expect(rules.DAY_MS).toBe(24 * 60 * 60 * 1000);
    expect(rules.TTL_MS).toBe(rules.TTL_DAYS * rules.DAY_MS);
    expect(rules.REMIND_MS).toBe(rules.REMIND_DAYS * rules.DAY_MS);
  });

  test('DUE_NOTICES_LIMIT is its own number (not one of LIMITS), and is how many dueNotices hands back unless asked for another', () => {
    expect(rules.DUE_NOTICES_LIMIT).toBe(50);
    expect(Object.values(rules.LIMITS)).not.toContain(rules.DUE_NOTICES_LIMIT);
    const mem = make();
    mem.setOn(G, true);
    for (let i = 0; i < rules.DUE_NOTICES_LIMIT + 3; i++) mem.noteNotice(G, String(200000000000001000n + BigInt(i)));
    clock += rules.REMIND_MS;
    expect(mem.dueNotices()).toHaveLength(rules.DUE_NOTICES_LIMIT);
    expect(mem.dueNotices({ limit: rules.DUE_NOTICES_LIMIT + 3 })).toHaveLength(rules.DUE_NOTICES_LIMIT + 3);
  });
});

describe('a person\'s privacy-notice record is deleted by the notice-records module (forgetNotice)', () => {
  const { createServerFiles } = require('../memoryFiles');
  const { createEntries } = require('../memoryEntries');
  const { forgetNotice } = require('../memoryNoticeRecords');

  test('forgetNotice removes one person\'s record, says whether there was one, and leaves everyone else\'s', () => {
    const data = { notices: { [ALEX]: { at: 1, stop: false }, [BO]: { at: 2, stop: true } } };
    expect(forgetNotice(data, ALEX)).toBe(true);
    expect(data.notices).toEqual({ [BO]: { at: 2, stop: true } });
    expect(forgetNotice(data, ALEX)).toBe(false);
    expect(forgetNotice(data, 'toString')).toBe(false);          // a name every object has is not a record
    expect(data.notices).toEqual({ [BO]: { at: 2, stop: true } });
  });

  test('forgetMember goes through the helper it is handed, once for each server it changes, with the person as a string', () => {
    const files = createServerFiles({ dir: null, now: () => clock, log });
    for (const server of [G, G2]) files.commit(server, (data) => { data.notices[ALEX] = { at: 1, stop: false }; });
    const handed = jest.fn((data, who) => { delete data.notices[who]; return true; });
    const entries = createEntries({ files, gate: () => true, now: () => clock, isOptedOut: () => false, makeId: () => 'abcdef01', forgetNotice: handed });
    expect(entries.forgetMember(BigInt(ALEX))).toEqual({ removed: 0, failed: 0, listFailed: false });
    expect(handed).toHaveBeenCalledTimes(2);
    expect(handed.mock.calls.map(([, who]) => who)).toEqual([ALEX, ALEX]);
    expect(handed.mock.calls.map(([data]) => data)).toEqual([files.load(G), files.load(G2)]);
    expect(files.load(G).notices).toEqual({});
    expect(files.load(G2).notices).toEqual({});
  });

  test('createMemory hands the entries part that helper from the notice-records module, and each part only the file functions it uses', () => {
    jest.isolateModules(() => {
      const entries = require('../memoryEntries');
      const records = require('../memoryNoticeRecords');
      const seen = {};
      jest.spyOn(entries, 'createEntries').mockImplementation((options) => { seen.entries = options; return {}; });
      jest.spyOn(records, 'createNoticeRecords').mockImplementation((options) => { seen.records = options; return {}; });
      require('../memoryStore').createMemory({ dir: null });
      expect(seen.entries.forgetNotice).toBe(records.forgetNotice);
      expect(Object.keys(seen.entries.files).sort()).toEqual(['commit', 'knownServerIds', 'load']);
      expect(Object.keys(seen.records.files).sort()).toEqual(['commit', 'knownServerIds', 'load']);
    });
  });

  test('the parts work with only those three file functions', () => {
    const { load, commit, knownServerIds } = createServerFiles({ dir: null, now: () => clock, log });
    const parts = { files: { load, commit, knownServerIds }, gate: () => true, now: () => clock, isOptedOut: () => false, makeId: () => 'abcdef01', forgetNotice, maxNotices: 5 };
    const { createNoticeRecords } = require('../memoryNoticeRecords');
    const entries = createEntries(parts);
    const records = createNoticeRecords(parts);
    expect(entries.setOn(G, true)).toEqual({ ok: true, on: true });
    expect(entries.add(G, { kind: 'note', text: 'Quiz night.', about: [ALEX] }).ok).toBe(true);
    expect(records.noteNotice(G, ALEX)).toEqual({ ok: true });
    expect(records.stopReminders(ALEX)).toMatchObject({ held: 1, changed: 1 });
    expect(records.dueNotices()).toEqual([]);
    expect(entries.forgetMember(ALEX)).toEqual({ removed: 1, failed: 0, listFailed: false });
    expect(records.noticeFor(G, ALEX)).toEqual({ ok: true, notice: null });
  });
});

describe('the server files say whether they are kept on disk', () => {
  test('persistent is false without a folder and true with one, and health reports it', () => {
    const { createServerFiles } = require('../memoryFiles');
    expect(createServerFiles({ dir: null, now: () => clock, log }).persistent).toBe(false);
    expect(createServerFiles({ dir, now: () => clock, log }).persistent).toBe(true);
    expect(make({ dir: null }).health().persistent).toBe(false);
    expect(make().health().persistent).toBe(true);
  });

  test('a memory kept in memory only can still drop a server: there is no file to delete, and nothing to complain of', () => {
    const mem = make({ dir: null });
    expect(mem.setOn(G, true)).toEqual({ ok: true, on: true });
    expect(mem.drop(G)).toBe(true);
    expect(mem.isOn(G)).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
