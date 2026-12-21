/**
 * engagementStore.js
 *
 * The settings of each server (level, allowed channels, greeting, quiet hours) and the global list of
 * members who asked to be left alone, behind one small API; and the one store the whole process shares
 * (getStore). Where the settings are kept, and how they survive a bad file, is engagementPersistence.js;
 * what a valid record is, engagementRecords.js.
 *
 * Privacy: the store holds settings and user ids only. It never holds message text.
 */

'use strict';

const { LEVELS, MAX_HOUR, MAX_CHANNELS, ERROR_CODES, defaultFile } = require('./engagementConfig');
const { isValidTimeZone, isHour, isSnowflake, defaultGuild, sanitizeGuild, isDefaultGuild } = require('./engagementRecords');
const { createSettingsFile } = require('./engagementPersistence');

function inputError(ErrorType, message) {
  const err = new ErrorType(message);
  err.code = ERROR_CODES.INPUT;
  return err;
}

/** The id as a string, or an input error naming what it was meant to be ("server", "channel"...). */
function assertSnowflake(value, what) {
  const id = String(value);
  if (!isSnowflake(id)) throw inputError(TypeError, `Not a Discord ${what} id: ${value}`);
  return id;
}

/**
 * The first call that needs the settings reads the file, and may move a damaged one aside.
 *
 * @param {object} [options]
 * @param {string|null} [options.file]     Where to persist; null keeps it in memory only. Defaults to defaultFile().
 * @param {object} [options.log]           console-like: only error() is used. Defaults to console; tests pass a stub.
 * @param {number} [options.retryMs]       How long (ms) to leave an unreadable file alone before looking again.
 *                                         Left out, the default is RETRY_AFTER_TROUBLE_MS in engagementPersistence.js.
 */
function createStore({ file = defaultFile(), log = console, retryMs } = {}) {
  const settings = createSettingsFile({ file, log, retryMs });
  const { load, commit } = settings;   // the two used all through; the others are read as settings.x where needed

  /** A copy of the server's settings (the defaults if it has none). */
  const getGuild = (guildId) => {
    const { guilds } = load();
    const id = String(guildId);
    if (!Object.hasOwn(guilds, id)) return defaultGuild();
    const { level, channels, greet, hours } = guilds[id];
    return { level, channels: [...channels], greet: { ...greet }, hours: { ...hours } };
  };

  /** Applies a change to one server's record and drops the record once it is back to the defaults. */
  const editGuild = (guildId, edit) => {
    const id = assertSnowflake(guildId, 'server');
    return commit((working) => {
      const guild = sanitizeGuild(Object.hasOwn(working.guilds, id) ? working.guilds[id] : undefined);
      const result = edit(guild);
      if (isDefaultGuild(guild)) delete working.guilds[id];
      else working.guilds[id] = guild;
      return result;
    });
  };

  /** Puts a member on the opt-out list of `working` (the data a commit is changing), or takes them off. @returns {boolean} `optedOut` */
  const setIn = (working, id, optedOut) => {
    const i = working.optOut.indexOf(id);
    if (optedOut && i === -1) working.optOut.push(id);
    if (!optedOut && i !== -1) working.optOut.splice(i, 1);
    return optedOut;
  };

  return {
    getGuild,

    /** @returns {object} the server's updated settings */
    setLevel(guildId, level) {
      if (!LEVELS.includes(level)) throw inputError(RangeError, `Unknown level "${level}"; use one of ${LEVELS.join(', ')}.`);
      editGuild(guildId, (guild) => { guild.level = level; });
      return getGuild(guildId);
    },

    /** @returns {{ changed: boolean, full: boolean }} */
    addChannel(guildId, channelId) {
      const channel = assertSnowflake(channelId, 'channel');
      return editGuild(guildId, (guild) => {
        if (guild.channels.includes(channel)) return { changed: false, full: false };
        if (guild.channels.length >= MAX_CHANNELS) return { changed: false, full: true };
        guild.channels.push(channel);
        return { changed: true, full: false };
      });
    },

    /** @returns {{ changed: boolean }} */
    removeChannel(guildId, channelId) {
      const channel = assertSnowflake(channelId, 'channel');
      return editGuild(guildId, (guild) => {
        const i = guild.channels.indexOf(channel);
        if (i === -1) return { changed: false };
        guild.channels.splice(i, 1);
        return { changed: true };
      });
    },

    /**
     * Merges: pass `on`, `channel` or both. `undefined` leaves a field as it is, and
     * `channel: null` clears the greeting channel.
     * @returns {object} the server's updated settings
     */
    setGreet(guildId, { on, channel } = {}) {
      if (on !== undefined && typeof on !== 'boolean') throw inputError(TypeError, 'Greetings must be switched on or off (true or false).');
      const greetChannel = channel == null ? channel : assertSnowflake(channel, 'channel');
      editGuild(guildId, (guild) => {
        if (on !== undefined) guild.greet.on = on;
        if (greetChannel !== undefined) guild.greet.channel = greetChannel;
      });
      return getGuild(guildId);
    },

    /**
     * Merges: pass any of `tz`, `start`, `end`. Hours are 0-23 in the server's time zone;
     * start === end means no quiet hours.
     * @returns {object} the server's updated settings
     */
    setHours(guildId, { tz, start, end } = {}) {
      if (tz !== undefined && !isValidTimeZone(tz)) {
        throw inputError(RangeError, `Unknown time zone "${tz}". Use a name like Europe/London or America/New_York.`);
      }
      for (const [name, hour] of [['start', start], ['end', end]]) {
        if (hour !== undefined && !isHour(hour)) throw inputError(RangeError, `The ${name} hour must be a whole number from 0 to ${MAX_HOUR}.`);
      }
      editGuild(guildId, (guild) => {
        if (tz !== undefined) guild.hours.tz = tz;
        if (start !== undefined) guild.hours.start = start;
        if (end !== undefined) guild.hours.end = end;
      });
      return getGuild(guildId);
    },

    /**
     * Fails closed: for anything that is not a Discord user id (so who it is cannot be told), and
     * while there is no opt-out list to look in (the settings file gives none while it cannot be
     * trusted: see health()), the answer is "opted out".
     */
    isOptedOut(userId) {
      load();
      const id = String(userId);
      if (!isSnowflake(id)) return true;
      const optedOut = settings.optOutIds();
      return optedOut === null || optedOut.has(id);
    },

    /**
     * Flips a member's opt-out. Only the tests call it: the commands use setOptOut, which says what it should
     * become, so that asking twice cannot undo it. @returns {boolean} true if they are now opted out.
     */
    toggleOptOut(userId) {
      const id = assertSnowflake(userId, 'user');
      return commit((working) => setIn(working, id, !working.optOut.includes(id)));
    },

    /** Sets a member's opt-out to `optedOut`, whatever it was. @returns {boolean} true if they are now opted out. */
    setOptOut(userId, optedOut) {
      const id = assertSnowflake(userId, 'user');
      if (typeof optedOut !== 'boolean') throw inputError(TypeError, 'An opt-out must be set on or off (true or false).');
      return commit((working) => setIn(working, id, optedOut));
    },

    /** How many members have opted out (0 while the settings cannot be read: check health() first). */
    optOutCount: () => load().optOut.length,

    /**
     * Whether the saved settings can be trusted. `problem` is set while the file cannot be read
     * or written safely (changes are refused); `recoveredFrom` is where a damaged file, or a
     * copy of a partly understood one, was kept (what could not be read from it is not in force);
     * `persistent` is false when the settings are kept in memory only (ENGAGEMENT_FILE=off), so
     * every change, opt-outs included, is forgotten when the bot restarts; `file` is where they are kept
     * (null in that case), for the files that live beside it.
     * @returns {{ problem: string|null, recoveredFrom: string|null, persistent: boolean, file: string|null }}
     */
    health() {
      load();
      return { problem: settings.problem(), recoveredFrom: settings.recoveredFrom(), persistent: settings.persistent, file: settings.persistent ? file : null };
    },
  };
}

let shared = null;

/** The app-wide store, created on first use so ENGAGEMENT_FILE is read after dotenv has run. */
function getStore() {
  shared ??= createStore();
  return shared;
}

/** For tests: forget the shared store so the next getStore() re-reads the environment. */
function _resetShared() {
  shared = null;
}

module.exports = {
  createStore,
  getStore,
  _resetShared,
};
