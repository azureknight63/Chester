/**
 * engagement.js
 *
 * The foundation of Chester's proactive engagement (reacting to, joining in on and
 * starting conversations without being mentioned). This file holds:
 *
 *   - the global gate: nothing here does anything unless the operator sets
 *     ENGAGEMENT=on in .env, and the extra Discord intents are only requested then;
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

const LEVELS = Object.freeze(['off', 'quiet', 'friendly', 'lively']);
const DEFAULT_HOURS = Object.freeze({ tz: 'UTC', start: 22, end: 8 });
const MAX_CHANNELS = 50;
const SNOWFLAKE = /^\d{5,25}$/;

/**
 * Which behaviours exist in this build. Each stage of the feature flips its own flag when
 * it ships; /engage uses it to be honest about what a setting does, and gatewayIntents()
 * uses it so a privileged intent is never requested before something needs it.
 */
const AVAILABLE = Object.freeze({ react: false, chime: false, start: false, greet: false });

// ---------------------------------------------------------------------------
// The global gate
// ---------------------------------------------------------------------------

/** True only when the operator has set ENGAGEMENT=on (also 1, true, yes). Read lazily. */
function isEnabled(env = process.env) {
  return ['on', '1', 'true', 'yes'].includes(String(env.ENGAGEMENT ?? '').trim().toLowerCase());
}

/**
 * The gateway intents to log in with. Reading messages that were not addressed to Chester
 * needs the privileged Message Content intent, and greeting joiners needs Server Members;
 * both must be switched on in the Discord Developer Portal, and asking for one that is not
 * makes login fail. So they are requested only when the gate is on AND a behaviour that
 * needs them exists in this build. `npm run check:engagement` shows what the portal allows.
 *
 * @param {object} Bits  discord.js's GatewayIntentBits.
 */
function gatewayIntents(Bits, { env = process.env, available = AVAILABLE } = {}) {
  const intents = [Bits.Guilds, Bits.GuildMessages];
  if (!isEnabled(env)) return intents;
  if (available.react || available.chime || available.start) intents.push(Bits.MessageContent);
  if (available.greet) intents.push(Bits.GuildMembers);
  return intents;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const isHour = (n) => Number.isInteger(n) && n >= 0 && n <= 23;
const isSnowflake = (id) => typeof id === 'string' && SNOWFLAKE.test(id);

function defaultGuild() {
  return { level: 'off', channels: [], greet: { on: false, channel: null }, hours: { ...DEFAULT_HOURS } };
}

/** Normalises whatever is stored (the file may have been edited by hand) into a valid record. */
function sanitizeGuild(raw) {
  const g = defaultGuild();
  if (!raw || typeof raw !== 'object') return g;
  if (LEVELS.includes(raw.level)) g.level = raw.level;
  if (Array.isArray(raw.channels)) {
    g.channels = [...new Set(raw.channels.map(String).filter(isSnowflake))].slice(0, MAX_CHANNELS);
  }
  if (raw.greet && typeof raw.greet === 'object') {
    g.greet.on = raw.greet.on === true;
    g.greet.channel = isSnowflake(raw.greet.channel) ? raw.greet.channel : null;
  }
  if (raw.hours && typeof raw.hours === 'object') {
    if (isValidTimeZone(raw.hours.tz)) g.hours.tz = raw.hours.tz;
    if (isHour(raw.hours.start) && isHour(raw.hours.end)) {
      g.hours.start = raw.hours.start;
      g.hours.end = raw.hours.end;
    }
  }
  return g;
}

const isDefaultGuild = (g) => JSON.stringify(g) === JSON.stringify(defaultGuild());

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

/** engagement.json beside the app; ENGAGEMENT_FILE=off keeps everything in memory. Read lazily. */
function defaultFile() {
  const f = process.env.ENGAGEMENT_FILE ?? path.join(__dirname, 'engagement.json');
  return f === 'off' ? null : f;
}

/**
 * @param {object} [options]
 * @param {string|null} [options.file]  Where to persist; null keeps it in memory only.
 * @param {object} [options.log]        console-like, for tests.
 */
function createStore({ file = defaultFile(), log = console } = {}) {
  let data = null;

  const load = () => {
    if (data) return data;
    data = { guilds: {}, optOut: [] };
    if (!file) return data;

    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') log.error(`[Engagement] Could not read ${file}:`, err.message);
      return data;
    }

    try {
      const saved = JSON.parse(text);
      for (const [id, raw] of Object.entries(saved?.guilds ?? {})) {
        if (!isSnowflake(id)) continue;
        const guild = sanitizeGuild(raw);
        if (!isDefaultGuild(guild)) data.guilds[id] = guild;
      }
      data.optOut = [...new Set((saved?.optOut ?? []).map(String).filter(isSnowflake))];
    } catch (err) {
      // Never silently overwrite settings (above all opt-outs) that could not be understood.
      const aside = `${file}.corrupt-${Date.now()}`;
      log.error(`[Engagement] ${file} is not valid JSON (${err.message}); keeping it as ${aside} and starting empty.`);
      try { fs.renameSync(file, aside); } catch { /* best effort */ }
      data = { guilds: {}, optOut: [] };
    }
    return data;
  };

  /** Atomic write. Returns the error, or null on success. */
  const persist = () => {
    if (!file) return null;
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, ...data }, null, 2), 'utf8');
      fs.renameSync(tmp, file);
      return null;
    } catch (err) {
      return err;
    }
  };

  /**
   * Runs a change and saves it. If it cannot be saved the change is undone and an error is
   * thrown: a setting that silently vanishes at the next restart is worse than a refusal,
   * and an opt-out that is not remembered is a broken promise.
   */
  const commit = (mutate) => {
    load();
    const before = JSON.stringify(data);
    let result;
    try {
      result = mutate();
    } catch (err) {
      data = JSON.parse(before);
      throw err;
    }
    const err = persist();
    if (err) {
      data = JSON.parse(before);
      // The detail (a file path, an OS error) is for the log; callers show a plain message.
      const failure = new Error(`Could not save the engagement settings: ${err.message}`);
      failure.code = 'ENGAGEMENT_SAVE';
      throw failure;
    }
    return result;
  };

  const copy = (guildId) => JSON.parse(JSON.stringify(load().guilds[String(guildId)] ?? defaultGuild()));

  /** Applies a change to one server's record and drops the record once it is back to the defaults. */
  const editGuild = (guildId, edit) => {
    const id = String(guildId);
    if (!isSnowflake(id)) throw new TypeError(`Not a Discord server id: ${guildId}`);
    return commit(() => {
      const guild = sanitizeGuild(load().guilds[id]);
      const result = edit(guild);
      if (isDefaultGuild(guild)) delete data.guilds[id];
      else data.guilds[id] = guild;
      return result;
    });
  };

  return {
    /** A copy of the server's settings (the defaults if it has none). */
    getGuild: copy,

    setLevel(guildId, level) {
      if (!LEVELS.includes(level)) throw new RangeError(`Unknown level "${level}"; use one of ${LEVELS.join(', ')}.`);
      editGuild(guildId, (g) => { g.level = level; });
      return copy(guildId);
    },

    /** @returns {{ changed: boolean, full: boolean }} */
    addChannel(guildId, channelId) {
      if (!isSnowflake(String(channelId))) throw new TypeError(`Not a Discord channel id: ${channelId}`);
      const result = editGuild(guildId, (g) => {
        if (g.channels.includes(String(channelId))) return { changed: false, full: false };
        if (g.channels.length >= MAX_CHANNELS) return { changed: false, full: true };
        g.channels.push(String(channelId));
        return { changed: true, full: false };
      });
      return result;
    },

    /** @returns {{ changed: boolean }} */
    removeChannel(guildId, channelId) {
      return editGuild(guildId, (g) => {
        const i = g.channels.indexOf(String(channelId));
        if (i === -1) return { changed: false };
        g.channels.splice(i, 1);
        return { changed: true };
      });
    },

    /** Merges: pass `on`, `channel` or both. */
    setGreet(guildId, { on, channel } = {}) {
      if (channel !== undefined && channel !== null && !isSnowflake(String(channel))) {
        throw new TypeError(`Not a Discord channel id: ${channel}`);
      }
      editGuild(guildId, (g) => {
        if (on !== undefined) g.greet.on = on === true;
        if (channel !== undefined) g.greet.channel = channel === null ? null : String(channel);
      });
      return copy(guildId);
    },

    /** Merges: pass any of `tz`, `start`, `end`. Hours are 0-23 in the server's time zone; start === end means no quiet hours. */
    setHours(guildId, { tz, start, end } = {}) {
      if (tz !== undefined && !isValidTimeZone(tz)) throw new RangeError(`Unknown time zone "${tz}". Use a name like Europe/London or America/New_York.`);
      for (const [name, v] of [['start', start], ['end', end]]) {
        if (v !== undefined && !isHour(v)) throw new RangeError(`The ${name} hour must be a whole number from 0 to 23.`);
      }
      editGuild(guildId, (g) => {
        if (tz !== undefined) g.hours.tz = tz;
        if (start !== undefined) g.hours.start = start;
        if (end !== undefined) g.hours.end = end;
      });
      return copy(guildId);
    },

    isOptedOut: (userId) => load().optOut.includes(String(userId)),

    /** Flips a member's opt-out. @returns {boolean} true if they are now opted out. */
    toggleOptOut(userId) {
      const id = String(userId);
      if (!isSnowflake(id)) throw new TypeError(`Not a Discord user id: ${userId}`);
      return commit(() => {
        const i = data.optOut.indexOf(id);
        if (i === -1) { data.optOut.push(id); return true; }
        data.optOut.splice(i, 1);
        return false;
      });
    },

    optOutCount: () => load().optOut.length,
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
  LEVELS,
  DEFAULT_HOURS,
  MAX_CHANNELS,
  AVAILABLE,
  isEnabled,
  gatewayIntents,
  isValidTimeZone,
  createStore,
  getStore,
  _resetShared,
};
