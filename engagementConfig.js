/**
 * engagementConfig.js
 *
 * What the operator and this build decide about engagement, kept apart from the code that acts on it:
 * the ENGAGEMENT=on gate, the levels and limits, which behaviours exist in this build, the codes on the
 * errors the settings store throws, and where the settings file lives (ENGAGEMENT_FILE). It requires
 * nothing from the other engagement files, so every one of them can read it.
 *
 * Callers use these through engagement.js, except MAX_HOUR: engagement.js does not export it, and only
 * engagementRecords.js and engagementStore.js use it.
 */

'use strict';

const path = require('path');

const LEVEL_OFF = 'off';
const LEVELS = Object.freeze([LEVEL_OFF, 'quiet', 'friendly', 'lively']);
const DEFAULT_HOURS = Object.freeze({ tz: 'UTC', start: 22, end: 8 });
const MAX_HOUR = 23;
const MAX_CHANNELS = 50;
const ENABLED_VALUES = Object.freeze(['on', '1', 'true', 'yes']);

/**
 * Which behaviours exist in this build. Each stage of the feature flips its own flag when
 * it ships; /engage uses it to be honest about what a setting does, and gatewayIntents()
 * uses it so a privileged intent is never requested before something needs it.
 */
const AVAILABLE = Object.freeze({ react: true, chime: true, start: true, greet: true });

/**
 * `err.code` on the errors the store throws on purpose, so callers can tell them from bugs:
 *   INPUT  the caller passed something invalid; the message is safe to show to an admin
 *   SAVE   the change was not made: it could not be written to disk (and was undone), or the
 *          saved settings cannot be trusted right now. Show a plain message; the detail (a file
 *          path, an OS error) is in `err.cause` for the log
 */
const ERROR_CODES = Object.freeze({ INPUT: 'ENGAGEMENT_INPUT', SAVE: 'ENGAGEMENT_SAVE' });

/** Whether an operator's on/off setting says on: on, 1, true or yes, in any case and with any spaces around. */
const isSwitchedOn = (value) => ENABLED_VALUES.includes(String(value ?? '').trim().toLowerCase());

/** True only when the operator has set ENGAGEMENT=on (also 1, true, yes). Read lazily. */
function isEnabled(env = process.env) {
  return isSwitchedOn(env.ENGAGEMENT);
}

/**
 * Where the settings live: engagement.json in the app's folder, or ENGAGEMENT_FILE. The app's
 * folder is the one this file is in (__dirname), where all of the bot's files sit together, so a
 * relative ENGAGEMENT_FILE does not depend on where the bot was started from; an absolute one is
 * used as it is. Only the exact value "off" keeps everything in memory: a blank value (an empty
 * line in .env) is the same as unset, never a way to lose settings silently. Read lazily, after
 * dotenv has run.
 */
function defaultFile(env = process.env) {
  const configured = (env.ENGAGEMENT_FILE ?? '').trim();
  if (configured.toLowerCase() === 'off') return null;
  return path.resolve(__dirname, configured || 'engagement.json');
}

module.exports = {
  LEVEL_OFF,
  LEVELS,
  DEFAULT_HOURS,
  MAX_HOUR,
  MAX_CHANNELS,
  AVAILABLE,
  ERROR_CODES,
  isSwitchedOn,
  isEnabled,
  defaultFile,
};
