'use strict';

// What each file behind engagement.js exports (engagementFacade.test.js pins the door itself, and which
// of these names it hands out). The lists were written down from the files before the scrub's edits
// (comments, defaults, one shared constant): a name that is added, dropped or renamed shows up here.

const EXPORTS = {
  engagementConfig: ['LEVEL_OFF', 'LEVELS', 'DEFAULT_HOURS', 'MAX_HOUR', 'MAX_CHANNELS', 'AVAILABLE', 'ERROR_CODES', 'isSwitchedOn', 'isEnabled', 'defaultFile'],
  engagementIntents: ['neededIntents', 'gatewayIntents', 'explainLoginFailure'],
  engagementRecords: [
    'isValidTimeZone', 'isHour', 'isSnowflake', 'isPlainObject', 'emptyData', 'defaultGuild', 'sanitizeGuild', 'isDefaultGuild', 'fromSaved', 'salvageOptOut',
  ],
  engagementPersistence: ['writeDurably', 'writeFileAtomically', 'removeQuietly', 'withoutBom', 'createSettingsFile'],
  engagementStore: ['createStore', 'getStore', '_resetShared'],
  // The greeting side: not behind the door (engagement.js does not hand these out), but pinned the same way.
  engagementJoins: ['RECENT_JOIN_DAYS', 'RECENT_JOIN_MS', 'CLOCK_SKEW_MS', 'joinedRecently', 'screeningChange', 'guildIdOf'],
  engagementWelcomed: ['MAX_WELCOMED_KEPT', 'WELCOMED_FILE_VERSION', 'welcomedFileFor', 'createWelcomedRecord'],
  engagementGreeter: [
    'QUARANTINE_FLAGS', 'GATHER_MS', 'MAX_WAITING', 'MAX_NAMED', 'MAX_WELCOMES_PER_HOUR', 'REMEMBER_WELCOMED_MS', 'KEEP_WELCOMED_MS',
    'FIXED_WELCOMES', 'createGreeter', 'sweepWelcomedWhileOff',
  ],
};

describe('the files behind engagement.js', () => {
  test.each(Object.entries(EXPORTS))('%s exports exactly these names', (moduleName, names) => {
    expect(Object.keys(require(`../${moduleName}`)).sort()).toEqual([...names].sort());
  });

  test.each(Object.entries(EXPORTS))('%s: every export is defined', (moduleName, names) => {
    const home = require(`../${moduleName}`);
    for (const name of names) expect(home[name]).toBeDefined();
  });

  test('the store has the methods the rest of the bot calls', () => {
    const { createStore } = require('../engagementStore');
    const s = createStore({ file: null, log: { error() {} } });
    for (const method of ['getGuild', 'setLevel', 'addChannel', 'removeChannel', 'setGreet', 'setHours', 'isOptedOut', 'toggleOptOut', 'setOptOut', 'optOutCount', 'health']) {
      expect(typeof s[method]).toBe('function');
    }
  });

  test('the settings file has the parts the store is built on', () => {
    const { createSettingsFile } = require('../engagementPersistence');
    const settings = createSettingsFile({ file: null, log: { error() {} } });
    expect(Object.keys(settings).sort()).toEqual(['commit', 'load', 'optOutIds', 'persistent', 'problem', 'recoveredFrom']);
  });
});
