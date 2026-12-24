'use strict';

// engagementPersistence.js on its own (the store tests in engagement.test.js reach it only through
// createStore), and the one rule that has to hold between it and engagementStore.js: while the settings
// cannot be trusted, every member counts as opted out. That rule lives in the answer optOutIds() gives
// (null: nothing to answer from), so neither file has to call the other in a particular order.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSettingsFile, writeFileAtomically, withoutBom } = require('../engagementPersistence');
const { createStore } = require('../engagementStore');

const U1 = '555555555555555555';
const U2 = '666666666666666666';

let dir;
let file;
let log;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-persistence-'));
  file = path.join(dir, 'engagement.json');
  log = { error: jest.fn() };
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.dontMock('../engagementPersistence');
  fs.rmSync(dir, { recursive: true, force: true });
});

const osError = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
const unreadable = () => jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });

describe('createSettingsFile: what is left out of the options', () => {
  test('no file means the settings are kept in memory only, and it says so', () => {
    const settings = createSettingsFile({ log });
    expect(settings.persistent).toBe(false);
    expect(settings.load()).toEqual({ guilds: {}, optOut: [] });
    settings.commit((data) => data.optOut.push(U1));
    expect(settings.optOutIds().has(U1)).toBe(true);
  });

  test('no options at all is the same: in memory, and not an error', () => {
    const settings = createSettingsFile();
    expect(settings.persistent).toBe(false);
    expect(settings.problem()).toBeNull();
    expect(settings.load()).toEqual({ guilds: {}, optOut: [] });
  });

  test('file: null is in memory only', () => {
    expect(createSettingsFile({ file: null, log }).persistent).toBe(false);
  });

  test('an empty file name is in memory only too: it is never opened, so it must not claim to be saved', () => {
    const settings = createSettingsFile({ file: '', log });
    expect(settings.persistent).toBe(false);
    settings.commit((data) => data.optOut.push(U1));
    expect(settings.optOutIds().has(U1)).toBe(true);
    expect(createStore({ file: '', log }).health().persistent).toBe(false);
  });

  test('a real file is persistent', () => {
    expect(createSettingsFile({ file, log }).persistent).toBe(true);
  });

  test('no log means console: trouble is still reported', () => {
    const complaint = jest.spyOn(console, 'error').mockImplementation(() => {});
    unreadable();
    const settings = createSettingsFile({ file });
    settings.load();
    expect(settings.problem()).toMatch(/could not read/);
    expect(complaint).toHaveBeenCalledTimes(1);
    expect(complaint).toHaveBeenCalledWith(expect.stringContaining('could not read'));
  });

  describe('no retryMs: an unreadable file is looked at again after 5 seconds', () => {
    const NOW = 1_000_000;
    const FIVE_SECONDS = 5000;

    const check = (open) => {
      fs.writeFileSync(file, JSON.stringify({ optOut: [U1] }));
      const read = unreadable();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
      const asked = open();
      asked();
      asked();
      expect(read).toHaveBeenCalledTimes(1);                       // two questions, one look at the disk
      clock.mockReturnValue(NOW + FIVE_SECONDS - 1);
      asked();
      expect(read).toHaveBeenCalledTimes(1);                       // not yet
      clock.mockReturnValue(NOW + FIVE_SECONDS);
      asked();
      expect(read).toHaveBeenCalledTimes(2);                       // now
    };

    test('on the settings file', () => {
      check(() => createSettingsFile({ file, log }).load);
    });

    test('on a store, which leaves the pause for the settings file to decide', () => {
      check(() => { const s = createStore({ file, log }); return () => s.isOptedOut(U1); });
    });
  });
});

describe('createSettingsFile: optOutIds is null while there is nothing to answer from', () => {
  test('before the settings have been read', () => {
    fs.writeFileSync(file, JSON.stringify({ optOut: [U1] }));
    const settings = createSettingsFile({ file, log });
    expect(settings.optOutIds()).toBeNull();
    expect(settings.problem()).toBeNull();                         // not trouble, just not read yet
    settings.load();
    expect(settings.optOutIds()).toBeInstanceOf(Set);
  });

  test('while the file cannot be read: a null, not a TypeError, and the same answer however often it is asked', () => {
    fs.writeFileSync(file, JSON.stringify({ optOut: [U1] }));
    unreadable();
    const settings = createSettingsFile({ file, log, retryMs: 0 });
    settings.load();
    expect(settings.problem()).toMatch(/could not read/);
    expect(() => settings.optOutIds()).not.toThrow();
    expect(settings.optOutIds()).toBeNull();
    expect(settings.optOutIds()).toBeNull();
  });

  test('while a damaged file cannot be moved aside', () => {
    fs.writeFileSync(file, '{ "optOut": [ ');                  // no opt-out to carry over, so it is moved
    jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    const settings = createSettingsFile({ file, log });
    settings.load();
    expect(settings.problem()).toMatch(/could not be moved aside/);
    expect(settings.optOutIds()).toBeNull();
  });

  test('...and a Set again as soon as the file can be read', () => {
    fs.writeFileSync(file, JSON.stringify({ optOut: [U1] }));
    const real = fs.readFileSync;
    const failing = jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    const settings = createSettingsFile({ file, log, retryMs: 0 });
    settings.load();
    expect(settings.optOutIds()).toBeNull();
    failing.mockImplementation(real);
    settings.load();
    expect(settings.problem()).toBeNull();
    expect([...settings.optOutIds()]).toEqual([U1]);
  });

  test('with a healthy file it holds the opt-outs, one lookup that follows every change', () => {
    const settings = createSettingsFile({ file, log });
    settings.load();
    const first = settings.optOutIds();
    expect([...first]).toEqual([]);
    expect(settings.optOutIds()).toBe(first);                      // built once, not on every message
    settings.commit((data) => data.optOut.push(U1));
    expect([...settings.optOutIds()]).toEqual([U1]);
    settings.commit((data) => data.optOut.push(U2));
    expect([...settings.optOutIds()]).toEqual([U1, U2]);
    settings.commit((data) => data.optOut.splice(0, 1));
    expect([...settings.optOutIds()]).toEqual([U2]);
  });
});

describe('the store fails closed on what optOutIds() says, not on the order it asks things in', () => {
  /** A store over a settings file that answers as given (the real file would never disagree with itself). */
  function storeOver(fake) {
    let created;
    jest.isolateModules(() => {
      jest.doMock('../engagementPersistence', () => ({ createSettingsFile: () => ({
        load: () => ({ guilds: {}, optOut: [] }),
        commit: (change) => change({ guilds: {}, optOut: [] }),
        problem: () => null,
        recoveredFrom: () => null,
        persistent: true,
        ...fake,
      }) }));
      created = require('../engagementStore').createStore({ file: null, log });
    });
    jest.dontMock('../engagementPersistence');
    return created;
  }

  test('no lookup to answer from: everyone is opted out, even when nothing else reports a problem', () => {
    const s = storeOver({ optOutIds: () => null });
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.isOptedOut(U2)).toBe(true);
  });

  test('a lookup to answer from: only the members in it are opted out', () => {
    const s = storeOver({ optOutIds: () => new Set([U1]) });
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.isOptedOut(U2)).toBe(false);
  });

  test.each([undefined, null, '', 'someone', '12'])('what is not a member id is opted out, whatever the lookup says: %p', (who) => {
    expect(storeOver({ optOutIds: () => new Set() }).isOptedOut(who)).toBe(true);
  });

  test('the same through a real file that cannot be read', () => {
    fs.writeFileSync(file, JSON.stringify({ optOut: [U1] }));
    unreadable();
    const s = createStore({ file, log });
    expect(s.isOptedOut(U1)).toBe(true);
    expect(s.isOptedOut(U2)).toBe(true);
    expect(s.health().problem).toMatch(/could not read/);
  });
});

describe('writeFileAtomically: the whole of replacing a file, shared by the settings, the memory files and the record of welcomes', () => {
  const target = () => path.join(dir, 'record.json');

  test('writes the text through <file>.tmp and renames it over the file, leaving no temporary file', () => {
    fs.writeFileSync(target(), 'old');
    const rename = jest.spyOn(fs, 'renameSync');
    writeFileAtomically(target(), 'new');
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename).toHaveBeenCalledWith(`${target()}.tmp`, target());
    expect(fs.readFileSync(target(), 'utf8')).toBe('new');
    expect(fs.readdirSync(dir)).toEqual(['record.json']);
  });

  test('a file that cannot be put in place leaves the old one as it was, no temporary file, and the error for the caller', () => {
    fs.writeFileSync(target(), 'old');
    jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw osError('EBUSY', 'resource busy'); });
    expect(() => writeFileAtomically(target(), 'new')).toThrow(/EBUSY/);
    expect(fs.readFileSync(target(), 'utf8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['record.json']);
  });

  test('a write that cannot be made at all (no such folder) throws, and nothing appears', () => {
    const elsewhere = path.join(dir, 'no-such-folder', 'record.json');
    expect(() => writeFileAtomically(elsewhere, 'new')).toThrow(/ENOENT/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test('a temporary file left by a crash is not written through', () => {
    fs.writeFileSync(`${target()}.tmp`, 'half of something');
    writeFileAtomically(target(), 'whole');
    expect(fs.readFileSync(target(), 'utf8')).toBe('whole');
    expect(fs.readdirSync(dir)).toEqual(['record.json']);
  });
});

describe('withoutBom', () => {
  const bom = String.fromCharCode(0xFEFF);

  test('takes the byte-order mark off the start of a text, and nothing else', () => {
    expect(withoutBom(`${bom}{"a":1}`)).toBe('{"a":1}');
    expect(withoutBom('{"a":1}')).toBe('{"a":1}');
    expect(withoutBom(`{"a":${bom}1}`)).toBe(`{"a":${bom}1}`);
    expect(withoutBom(`${bom}${bom}x`)).toBe(`${bom}x`);   // one mark, not every one
    expect(withoutBom('')).toBe('');
  });
});
