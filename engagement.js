/**
 * engagement.js
 *
 * The foundation of Chester's proactive engagement (reacting to, joining in on and
 * starting conversations without being mentioned). This file is the one door to it: it holds no
 * logic of its own, only the names the rest of the bot uses, each from the file that owns it:
 *
 *   - engagementConfig.js       the global gate (nothing here does anything unless the operator sets
 *                               ENGAGEMENT=on in .env), the levels and limits, which behaviours exist in
 *                               this build, the error codes, where the settings file lives;
 *   - engagementIntents.js      the privileged intents engagement needs, requested only when the gate is
 *                               on (MEMORY=on asks for the Server Members intent by itself: see
 *                               gatewayIntents);
 *   - engagementRecords.js      what a valid setting, id, hour and time zone are;
 *   - engagementPersistence.js  the settings file: durable writes (also for the other files the bot keeps:
 *                               memory, the record of welcomes), and what is done with a damaged one;
 *   - engagementStore.js        the settings store: each server's level, allowed channels, greeting and
 *                               quiet hours, and the global list of members who asked to be left alone.
 *
 * Every server starts at level "off" with no channels, so even with the gate on
 * Chester stays silent until a server admin turns him on there (/engage).
 *
 * Privacy: the store holds settings and user ids only. It never holds message text.
 *
 * What the levels do lives in engagementPolicy.js.
 *
 * Require this file, not the ones behind it: the names exported here are pinned by
 * __tests__/engagementFacade.test.js, and the one shared store (getStore) lives behind them.
 */

'use strict';

const {
  LEVEL_OFF, LEVELS, DEFAULT_HOURS, MAX_CHANNELS, AVAILABLE, ERROR_CODES, isSwitchedOn, isEnabled, defaultFile,
} = require('./engagementConfig');
const { neededIntents, gatewayIntents, explainLoginFailure } = require('./engagementIntents');
const { isValidTimeZone, isHour, isSnowflake, isPlainObject } = require('./engagementRecords');
const { writeDurably, writeFileAtomically, removeQuietly, withoutBom } = require('./engagementPersistence');
const { createStore, getStore, _resetShared } = require('./engagementStore');

module.exports = {
  LEVEL_OFF,
  LEVELS,
  DEFAULT_HOURS,
  MAX_CHANNELS,
  AVAILABLE,
  ERROR_CODES,
  isSwitchedOn,
  isEnabled,
  neededIntents,
  gatewayIntents,
  explainLoginFailure,
  isValidTimeZone,
  isHour,
  isSnowflake,
  isPlainObject,
  writeDurably,
  writeFileAtomically,
  removeQuietly,
  withoutBom,
  defaultFile,
  createStore,
  getStore,
  _resetShared,
};
