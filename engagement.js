/**
 * engagement.js
 *
 * The foundation of Chester's proactive engagement (reacting to, joining in on and
 * starting conversations without being mentioned). This file holds:
 *
 *   - the global gate: nothing here does anything unless the operator sets
 *     ENGAGEMENT=on in .env, and the privileged intents engagement needs are only requested
 *     then (MEMORY=on asks for the Server Members intent by itself: see gatewayIntents);
 *   - the settings store: each server's level, allowed channels, greeting and quiet
 *     hours, and the global list of members who asked to be left alone.
 *
 * Every server starts at level "off" with no channels, so even with the gate on
 * Chester stays silent until a server admin turns him on there (/engage).
 *
 * Privacy: the store holds settings and user ids only. It never holds message text.
 *
 * What the levels do lives in engagementPolicy.js.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const LEVEL_OFF = 'off';
const LEVELS = Object.freeze([LEVEL_OFF, 'quiet', 'friendly', 'lively']);
const DEFAULT_HOURS = Object.freeze({ tz: 'UTC', start: 22, end: 8 });
const MAX_HOUR = 23;
const MAX_CHANNELS = 50;
const SNOWFLAKE = /^\d{5,25}$/;
const ENABLED_VALUES = Object.freeze(['on', '1', 'true', 'yes']);
const STORE_VERSION = 1;   // written for a future migration; nothing reads it yet
const OWNER_ONLY = 0o600;  // the settings file is for the bot's own user
const RETRY_AFTER_TROUBLE_MS = 5000;   // how long an unreadable file is left alone before looking again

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

function inputError(ErrorType, message) {
  const err = new ErrorType(message);
  err.code = ERROR_CODES.INPUT;
  return err;
}

function saveError(cause) {
  const err = new Error('Could not save the engagement settings.', { cause });
  err.code = ERROR_CODES.SAVE;
  return err;
}

// ---------------------------------------------------------------------------
// The global gate
// ---------------------------------------------------------------------------

/** True only when the operator has set ENGAGEMENT=on (also 1, true, yes). Read lazily. */
function isEnabled(env = process.env) {
  return ENABLED_VALUES.includes(String(env.ENGAGEMENT ?? '').trim().toLowerCase());
}

/**
 * Which privileged intents a set of available behaviours needs. Reading messages that were
 * not addressed to Chester needs Message Content; greeting joiners needs Server Members.
 * The one place this rule lives: gatewayIntents() requests them and
 * `npm run check:engagement` checks them.
 *
 * @param {{react?: boolean, chime?: boolean, start?: boolean, greet?: boolean}} [available]
 * @returns {{ messageContent: boolean, guildMembers: boolean }}
 */
function neededIntents(available = AVAILABLE) {
  return {
    messageContent: Boolean(available.react || available.chime || available.start),
    guildMembers: Boolean(available.greet),
  };
}

/**
 * The gateway intents to log in with. Both privileged intents must be switched on in the
 * Discord Developer Portal, and asking for one that is not makes login fail. So they are
 * requested only when the gate is on AND a behaviour that needs them exists in this build.
 * `npm run check:engagement` shows what the portal allows.
 *
 * `members` is for something other than engagement that must see who joins (the memory privacy
 * notice, when MEMORY=on): it adds the Server Members intent whether or not ENGAGEMENT is on.
 *
 * @param {object} Bits  discord.js's GatewayIntentBits.
 * @param {{ env?: object, available?: object, members?: boolean }} [options]
 */
function gatewayIntents(Bits, { env = process.env, available = AVAILABLE, members = false } = {}) {
  const intents = [Bits.Guilds, Bits.GuildMessages];
  if (members) intents.push(Bits.GuildMembers);
  if (!isEnabled(env)) return intents;
  const needs = neededIntents(available);
  if (needs.messageContent) intents.push(Bits.MessageContent);
  if (needs.guildMembers && !intents.includes(Bits.GuildMembers)) intents.push(Bits.GuildMembers);
  return intents;
}

/**
 * The lines to log when logging in fails. A missing intent is the failure ENGAGEMENT=on can
 * cause, so with the gate on it gets a hint. discord.js reports it as a plain Error ("Used
 * disallowed intents") without a code, so the message is matched as well as the code.
 *
 * @param {Error} err
 * @param {{ env?: object, memory?: boolean }} [options]  memory: MEMORY=on, which asks for the Server Members intent too
 * @returns {string[]}
 */
function explainLoginFailure(err, { env = process.env, memory = false } = {}) {
  const lines = [`[FATAL] Discord login failed: ${[err?.code, err?.message].filter(Boolean).join(' ')}`];
  const intentsRefused = err?.code === 'DisallowedIntents' || /disallowed intents/i.test(err?.message ?? '');
  if (intentsRefused && isEnabled(env)) {
    lines.push('[FATAL] ENGAGEMENT=on asks for an intent that is not enabled in the Discord Developer Portal. '
      + 'Enable it there (Bot > Privileged Gateway Intents) or unset ENGAGEMENT, then restart. '
      + '`npm run check:engagement` shows what is enabled.');
  }
  if (intentsRefused && memory) {
    // Discord does not say which intent it refused, and with ENGAGEMENT=on as well it may not be this one.
    lines.push('[FATAL] MEMORY=on asks for the Server Members intent. If that is not enabled in the Discord Developer Portal, '
      + 'enable it there (Bot > Privileged Gateway Intents) or unset MEMORY, then restart.');
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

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

/** The id as a string, or an input error naming what it was meant to be ("server", "channel"...). */
function assertSnowflake(value, what) {
  const id = String(value);
  if (!isSnowflake(id)) throw inputError(TypeError, `Not a Discord ${what} id: ${value}`);
  return id;
}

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
    guild.channels = [...new Set(raw.channels.map(String).filter(isSnowflake))].slice(0, MAX_CHANNELS);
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

  if (saved.optOut !== undefined) {
    if (!Array.isArray(saved.optOut)) {
      unusable.push('"optOut" is not a list');
    } else {
      // Strings only: an id written as a number has already lost digits when it was parsed.
      const ids = saved.optOut.filter(isSnowflake);
      if (ids.length !== saved.optOut.length) unusable.push(`${saved.optOut.length - ids.length} opt-out entries are not valid ids`);
      data.optOut = [...new Set(ids)];
    }
  }
  return { data, unusable };
}

/** The opt-out ids that can still be read in text that is not valid JSON (a write cut short, say). */
function salvageOptOut(text) {
  const list = /"optOut"\s*:\s*\[([^\]]*)/.exec(text);
  if (!list) return [];
  return [...new Set([...list[1].matchAll(/"(\d{5,25})"/g)].map((match) => match[1]))];
}

const withoutBom = (text) => text.replace(/^\uFEFF/, '');   // Windows editors add one

function removeQuietly(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* nothing more to do */ }
}

/**
 * Writes a file that survives a crash: contents flushed to disk before the caller renames it into place.
 * A write can stop short (the disk fills part-way), and what it did not write must not be renamed over
 * the real file as if it were whole: so it writes until every byte is out, and throws if it cannot.
 */
function writeDurably(file, text) {
  removeQuietly(file);   // never write through a leftover file (or a link someone planted)
  const fd = fs.openSync(file, 'wx', OWNER_ONLY);
  try {
    const bytes = Buffer.from(text, 'utf8');
    let done = 0;
    while (done < bytes.length) {
      const wrote = fs.writeSync(fd, bytes, done, bytes.length - done);
      if (!(wrote > 0)) throw new Error(`wrote ${done} of ${bytes.length} bytes`);
      done += wrote;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

/**
 * Where the settings live: engagement.json beside the app, or ENGAGEMENT_FILE (relative paths
 * are taken from the app's folder). Only the exact value "off" keeps everything in memory: a
 * blank value (an empty line in .env) is the same as unset, never a way to lose settings
 * silently. Read lazily, after dotenv has run.
 */
function defaultFile(env = process.env) {
  const configured = (env.ENGAGEMENT_FILE ?? '').trim();
  if (configured.toLowerCase() === 'off') return null;
  return path.resolve(__dirname, configured || 'engagement.json');
}

/**
 * The first call that needs the settings reads the file, and may move a damaged one aside.
 *
 * @param {object} [options]
 * @param {string|null} [options.file]     Where to persist; null keeps it in memory only.
 * @param {object} [options.log]           console-like, for tests.
 * @param {number} [options.retryMs]       How long to leave an unreadable file alone before looking again.
 */
function createStore({ file = defaultFile(), log = console, retryMs = RETRY_AFTER_TROUBLE_MS } = {}) {
  // Invariant: `trouble` is only ever set while `data` is null, and what load() then returns
  // is a throwaway empty value that is never cached.
  let data = null;            // the settings, once they have been read (never a guess)
  let optOutSet = null;       // the opt-outs as a Set, for the per-message lookup; rebuilt after any change
  let trouble = null;         // why they cannot be trusted or written right now, if so
  let retryAt = 0;            // while in trouble: do not touch the disk again before this time
  let recoveredFrom = null;   // where a damaged file (or a copy of it) was kept, if it was
  let lastComplaint = null;

  const setData = (next) => {
    data = next;
    optOutSet = null;
    return data;
  };

  // A given kind of trouble is reported once, not on every call that runs into it.
  const complain = (kind, message) => {
    if (kind === lastComplaint) return;
    lastComplaint = kind;
    log.error(message);
  };

  /** Records why the settings cannot be used, and hands back a throwaway empty value. */
  const refuse = (kind, reason, remedy) => {
    trouble = reason;
    retryAt = Date.now() + retryMs;
    complain(kind, `[Engagement] ${reason}. Settings are refused until ${remedy}, so it is not overwritten.`);
    return emptyData();
  };

  /** Keeps the file that could not be fully understood: moved away (it cannot be used) or copied (it can, in part). */
  const keepAside = (move) => {
    const aside = `${file}.corrupt-${Date.now()}`;
    if (move) fs.renameSync(file, aside);
    else fs.copyFileSync(file, aside);
    return aside;
  };

  /** Atomic write: a flushed temporary file, then a rename. Throws if it cannot. */
  const persist = () => {
    if (!file) return;
    const tmp = `${file}.tmp`;
    try {
      // The opt-outs go first: if the file is ever cut short, the part that matters most is the part most likely
      // to be whole (salvageOptOut reads them from a file that is no longer valid JSON).
      const { optOut, ...rest } = data;
      writeDurably(tmp, JSON.stringify({ version: STORE_VERSION, optOut, ...rest }, null, 2));
      fs.renameSync(tmp, file);
    } catch (err) {
      removeQuietly(tmp);
      throw err;
    }
  };

  /** Writes what was just recovered; if the disk refuses, it stays in memory and the next change tries again. */
  const saveQuietly = () => {
    try {
      persist();
    } catch (err) {
      log.error(`[Engagement] The recovered settings could not be saved yet (${err.message}); they are kept in memory.`);
    }
  };

  /**
   * The settings, read from disk on first use. If the file exists but cannot be read, or is
   * damaged and cannot be kept aside, nothing is cached: every change is refused (so the real
   * file is never overwritten by an empty one), opt-outs count as in force, and the disk is
   * looked at again only after a short pause. A file that is damaged or only partly
   * understood is kept (moved or copied to `.corrupt-<time>`) before anything is written.
   */
  const load = () => {
    if (data) return data;
    if (trouble && Date.now() < retryAt) return emptyData();
    trouble = null;
    if (!file) return setData(emptyData());

    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return setData(emptyData());
      return refuse('read', `could not read ${file} (${err.message})`, 'it can be read');
    }

    let saved;
    try {
      saved = JSON.parse(withoutBom(text));
    } catch (parseError) {
      // Never silently overwrite settings (above all opt-outs) that could not be understood.
      let aside;
      try {
        aside = keepAside(true);
      } catch (moveError) {
        return refuse('move', `${file} is not valid JSON and could not be moved aside (${moveError.message})`, 'that is fixed');
      }
      const recovered = salvageOptOut(text);
      recoveredFrom = aside;
      setData({ guilds: {}, optOut: recovered });
      log.error(`[Engagement] ${file} is not valid JSON (${parseError.message}); kept as ${aside}. `
        + `Starting with the ${recovered.length} opt-out(s) that could be read from it and no other settings. `
        + 'Restore the original only while the bot is stopped, or it is overwritten.');
      if (recovered.length) saveQuietly();
      return data;
    }

    const { data: understood, unusable } = fromSaved(saved);
    if (unusable.length) {
      let aside;
      try {
        aside = keepAside(false);
      } catch (copyError) {
        return refuse('copy', `${file} has parts that cannot be understood (${unusable.join('; ')}) and a copy could not be kept (${copyError.message})`, 'that is fixed');
      }
      recoveredFrom = aside;
      log.error(`[Engagement] Parts of ${file} could not be understood (${unusable.join('; ')}); a copy is kept as ${aside} and the rest is used.`);
      setData(understood);
      saveQuietly();   // so the next start finds a file it fully understands, and keeps no further copy
      return data;
    }
    return setData(understood);
  };

  /**
   * Runs a change on the settings and saves it; `mutate` receives the data to change. If it
   * cannot be saved the change is undone and an error is thrown: a setting that silently
   * vanishes at the next restart is worse than a refusal, and an opt-out that is not
   * remembered is a broken promise. A change that alters nothing is not written.
   */
  const commit = (mutate) => {
    load();
    if (trouble) throw saveError(new Error(trouble));
    const before = JSON.stringify(data);
    let result;
    try {
      result = mutate(data);
    } catch (err) {
      setData(JSON.parse(before));
      throw err;
    }
    optOutSet = null;
    if (JSON.stringify(data) === before) return result;
    try {
      persist();
    } catch (err) {
      setData(JSON.parse(before));
      throw saveError(err);
    }
    return result;
  };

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
     * Fails closed: while the settings cannot be read, and for anything that is not a Discord
     * user id (so who it is cannot be told), the answer is "opted out".
     */
    isOptedOut(userId) {
      load();
      if (trouble !== null) return true;
      const id = String(userId);
      if (!isSnowflake(id)) return true;
      optOutSet ??= new Set(data.optOut);
      return optOutSet.has(id);
    },

    /** Flips a member's opt-out. @returns {boolean} true if they are now opted out. */
    toggleOptOut(userId) {
      const id = assertSnowflake(userId, 'user');
      return commit((working) => {
        const i = working.optOut.indexOf(id);
        if (i === -1) { working.optOut.push(id); return true; }
        working.optOut.splice(i, 1);
        return false;
      });
    },

    /** How many members have opted out (0 while the settings cannot be read: check health() first). */
    optOutCount: () => load().optOut.length,

    /**
     * Whether the saved settings can be trusted. `problem` is set while the file cannot be read
     * or written safely (changes are refused); `recoveredFrom` is where a damaged file, or a
     * copy of a partly understood one, was kept (what could not be read from it is not in force);
     * `persistent` is false when the settings are kept in memory only (ENGAGEMENT_FILE=off), so
     * every change, opt-outs included, is forgotten when the bot restarts.
     * @returns {{ problem: string|null, recoveredFrom: string|null, persistent: boolean }}
     */
    health() {
      load();
      return { problem: trouble, recoveredFrom, persistent: file !== null };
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
  LEVEL_OFF,
  LEVELS,
  DEFAULT_HOURS,
  MAX_CHANNELS,
  AVAILABLE,
  ERROR_CODES,
  isEnabled,
  neededIntents,
  gatewayIntents,
  explainLoginFailure,
  isValidTimeZone,
  isHour,
  isSnowflake,
  writeDurably,
  removeQuietly,
  defaultFile,
  createStore,
  getStore,
  _resetShared,
};
