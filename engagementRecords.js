/**
 * engagementRecords.js
 *
 * The shape of the saved settings: what a valid server record, id, hour and time zone are, and how
 * whatever was read from the file (which may have been edited by hand, or cut short) is turned into valid
 * data, with what could not be used told apart. Pure: no file access, and no state but a cache of the time
 * zone names that Intl has accepted.
 *
 * Callers use the validators through engagement.js; the store (engagementStore.js) and the settings file
 * (engagementPersistence.js) use the rest.
 */

'use strict';

const { LEVEL_OFF, LEVELS, DEFAULT_HOURS, MAX_HOUR, MAX_CHANNELS } = require('./engagementConfig');

const SNOWFLAKE_DIGITS = /\d{5,25}/.source;   // how long a Discord id is: written here once, for both uses below
const SNOWFLAKE = new RegExp(`^${SNOWFLAKE_DIGITS}$`);

const validTimeZones = new Set();   // names that Intl accepted (the set of real zones is small and fixed)

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  if (validTimeZones.has(tz)) return true;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
  } catch {
    return false;
  }
  validTimeZones.add(tz);
  return true;
}

const isHour = (n) => Number.isInteger(n) && n >= 0 && n <= MAX_HOUR;
const isSnowflake = (id) => typeof id === 'string' && SNOWFLAKE.test(id);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const emptyData = () => ({ guilds: {}, optOut: [] });

function defaultGuild() {
  return { level: LEVEL_OFF, channels: [], greet: { on: false, channel: null }, hours: { ...DEFAULT_HOURS } };
}

/** Normalises whatever is stored (the file may have been edited by hand) into a valid record. */
function sanitizeGuild(raw) {
  const guild = defaultGuild();
  if (!raw || typeof raw !== 'object') return guild;
  if (LEVELS.includes(raw.level)) guild.level = raw.level;
  if (Array.isArray(raw.channels)) {
    // Strings only, as for opt-outs: an id written as a number has already lost digits, and would name another channel.
    guild.channels = [...new Set(raw.channels.filter(isSnowflake))].slice(0, MAX_CHANNELS);
  }
  if (raw.greet && typeof raw.greet === 'object') {
    guild.greet.on = raw.greet.on === true;
    guild.greet.channel = isSnowflake(raw.greet.channel) ? raw.greet.channel : null;
  }
  if (raw.hours && typeof raw.hours === 'object') {
    if (isValidTimeZone(raw.hours.tz)) guild.hours.tz = raw.hours.tz;
    if (isHour(raw.hours.start) && isHour(raw.hours.end)) {
      guild.hours.start = raw.hours.start;
      guild.hours.end = raw.hours.end;
    }
  }
  return guild;
}

// Safe because every record passes through sanitizeGuild, which builds it from defaultGuild(),
// so the keys are always in the same order.
const isDefaultGuild = (guild) => JSON.stringify(guild) === JSON.stringify(defaultGuild());

/**
 * The store's data from parsed JSON, field by field: whatever is unusable is left out, never
 * fatal. `unusable` says what was left out that the caller should not lose without a trace
 * (the file's shape, and opt-outs: a member's promise); a server's own odd values just fall
 * back to the defaults.
 *
 * @returns {{ data: object, unusable: string[] }}
 */
function fromSaved(saved) {
  const data = emptyData();
  const unusable = [];
  if (!isPlainObject(saved)) return { data, unusable: ['it does not hold a settings object'] };

  if (saved.guilds !== undefined) {
    if (!isPlainObject(saved.guilds)) {
      unusable.push('"guilds" is not an object');
    } else {
      for (const [id, raw] of Object.entries(saved.guilds)) {
        if (!isSnowflake(id)) continue;
        const guild = sanitizeGuild(raw);
        if (!isDefaultGuild(guild)) data.guilds[id] = guild;
      }
    }
  }

  if (saved.optOut === undefined) {
    // The writer always writes the list, so a file that holds other things without it has lost it (a hand edit, say).
    if (Object.keys(saved).length > 0) unusable.push('"optOut" is missing');
  } else if (!Array.isArray(saved.optOut)) {
    unusable.push('"optOut" is not a list');
  } else {
    // Strings only: an id written as a number has already lost digits when it was parsed.
    const ids = saved.optOut.filter(isSnowflake);
    if (ids.length !== saved.optOut.length) unusable.push(`${saved.optOut.length - ids.length} opt-out entries are not valid ids`);
    data.optOut = [...new Set(ids)];
  }
  return { data, unusable };
}

/** The opt-out ids that can still be read in text that is not valid JSON (a write cut short, say). */
function salvageOptOut(text) {
  const list = /"optOut"\s*:\s*\[([^\]]*)/.exec(text);
  if (!list) return [];
  const quotedId = new RegExp(`"(${SNOWFLAKE_DIGITS})"`, 'g');   // made on each call: a global regex remembers where it stopped
  return [...new Set([...list[1].matchAll(quotedId)].map((match) => match[1]))];
}

module.exports = {
  isValidTimeZone,
  isHour,
  isSnowflake,
  isPlainObject,
  emptyData,
  defaultGuild,
  sanitizeGuild,
  isDefaultGuild,
  fromSaved,
  salvageOptOut,
};
