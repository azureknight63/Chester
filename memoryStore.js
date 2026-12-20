/**
 * memoryStore.js
 *
 * What Chester remembers between conversations, kept apart for each server and forgotten on
 * request. This is the foundation only: it stores, expires, lists and deletes. Nothing here puts
 * a memory into a prompt or writes one by itself (later stages do, through `add` and `recall`).
 *
 * The rules, which every method keeps:
 *
 *   - One file per server (`memory/<server id>.json`), so there is nothing to mix up: a server's
 *     memory is only ever read from, written to, cleared and deleted as that server's own.
 *   - Off by default, twice: the operator's switch (`MEMORY=on`, see `isEnabled`) and the
 *     server's own (`setOn`). Nothing is stored or recalled unless both are on. Listing and deleting
 *     work whatever the switches say, so nobody is ever locked out of removing their data.
 *   - Every entry lists the people whose words went into it (`about`). Anyone who has opted out
 *     (`/quiet`) is never stored (an entry listing them is refused) and never recalled (checked
 *     again on the way out, and an unreadable opt-out list counts as everybody opted out).
 *     `forgetMember` deletes every entry that lists a person, in every server.
 *   - Entries are one plain line each, with no link, mention or markup (the same rules as a
 *     reply), are cut to a size by kind, expire after 90 days, and are capped per kind, per member
 *     and per server (the oldest go first).
 *   - A file that cannot be read is left exactly as it is: nothing is written over it, and the
 *     server counts as off until it can be read again.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const engagement = require('./engagement');
const judge = require('./engagementJudge');
const { firstLine, createComplainer } = require('./engagementLog');

const DAY_MS = 24 * 60 * 60_000;
const TTL_DAYS = 90;
const TTL_MS = TTL_DAYS * DAY_MS;            // an entry is forgotten this long after it was written
const RETRY_AFTER_TROUBLE_MS = 60_000;       // a file that could not be read is looked at again after this
const STORE_VERSION = 1;
const PRIVATE_DIR = 0o700;                   // the folder, like the files in it, is for the bot's own user
const SWEEP_EVERY_MS = 6 * 60 * 60_000;      // how often expired entries are removed from the files of servers nobody writes to
const MAX_ID_ATTEMPTS = 10;

const KINDS = Object.freeze(['note', 'fact', 'summary']);
/**
 * First-release numbers: proposals, not decisions.
 *   chars            the longest an entry of each kind may be
 *   notes, summaries the most of each kept per server
 *   factsPerMember   the most facts kept about one member
 *   entriesPerServer the most of everything kept per server
 *   aboutPerEntry    the most people one entry may list (more would make it impossible to forget exactly)
 */
const LIMITS = Object.freeze({
  chars: Object.freeze({ note: 300, fact: 200, summary: 500 }),
  notes: 40,
  summaries: 30,
  factsPerMember: 10,
  entriesPerServer: 200,
  aboutPerEntry: 25,
});
const ENTRY_ID = /^[0-9a-f]{8}$/;
const SERVER_FILE = /^\d{5,25}\.json$/;   // the file of one server (a server id is 5 to 25 digits, as everywhere else)

/**
 * What this version of the bot does with memory. The store is only the foundation: until the later
 * stages arrive nothing writes a memory by itself or puts one in front of the model, and the commands say so.
 */
const AVAILABLE = Object.freeze({ recall: false, remember: false });
const BEHAVIOUR_NAMES = Object.freeze({ recall: 'using memories when he answers', remember: 'writing memories by himself' });

/**
 * An entry. `about` is everyone whose words went into it (a fact has exactly one person).
 * @typedef {object} MemoryEntry
 * @property {string}   id
 * @property {'note'|'fact'|'summary'} kind
 * @property {string}   text
 * @property {string[]} about
 * @property {number}   at     when it was written (epoch ms)
 */

/** Whether the operator has switched memory on (`MEMORY=on`). */
function isEnabled(env = process.env) {
  return String(env.MEMORY ?? '').trim().toLowerCase() === 'on';
}

/**
 * Where the files live: `memory/` beside the app, or MEMORY_DIR (relative paths are from the app
 * folder). `MEMORY_DIR=off` keeps everything in memory only, which is for tests.
 */
function defaultDir(env = process.env, base = __dirname) {
  const configured = String(env.MEMORY_DIR ?? '').trim();
  if (configured.toLowerCase() === 'off') return null;
  return path.resolve(base, configured || 'memory');
}

const emptyServer = () => ({ version: STORE_VERSION, on: false, entries: [] });

const isEntry = (e) =>
  Boolean(e) && typeof e === 'object' && ENTRY_ID.test(e.id ?? '') && KINDS.includes(e.kind) && typeof e.text === 'string' && e.text !== ''
  && Array.isArray(e.about) && e.about.length >= 1 && e.about.length <= LIMITS.aboutPerEntry && e.about.every(engagement.isSnowflake)
  && (e.kind !== 'fact' || e.about.length === 1)   // as when storing: a fact is about exactly one person
  && Number.isFinite(e.at);

/**
 * @param {object}   [options]
 * @param {string|null} [options.dir]        where to keep the files; null keeps them in memory only
 * @param {Function} [options.now]           () => epoch milliseconds
 * @param {object}   [options.log]           console-like
 * @param {Function} [options.isOptedOut]    (userId) => boolean. Defaults to "everybody", so a store given no way to tell stores nothing about anybody.
 * @param {Function} [options.gate]          () => boolean, the operator's switch
 * @param {Function} [options.makeId]        () => 8 hex digits, for entry ids (tests make collisions with it)
 */
function createMemory({
  dir = defaultDir(),
  now = Date.now,
  log = console,
  isOptedOut = () => true,
  gate = isEnabled,
  makeId = () => crypto.randomBytes(4).toString('hex'),
} = {}) {
  const servers = new Map();      // server id -> its loaded data (only ever a value that was read or made, never a guess)
  const troubled = new Map();     // server id -> when its file may be looked at again, while it cannot be read
  const complain = createComplainer({ log });

  const fileOf = (guildId) => path.join(dir, `${guildId}.json`);
  const fileProblem = (guildId, reason) => {
    troubled.set(guildId, now() + RETRY_AFTER_TROUBLE_MS);
    complain(`file:${guildId}`, `[Memory] Server ${guildId}: ${reason}. Its memory is left as it is, and counts as off until the file can be read.`, now());
    return null;
  };

  /**
   * A server's data, read on first use; null while its file cannot be read (nothing is then touched),
   * and for anything that is not a server id (so a file name is never built from anything else).
   */
  function load(guildId) {
    if (!engagement.isSnowflake(guildId)) return null;
    if (servers.has(guildId)) return servers.get(guildId);
    if (dir === null) { servers.set(guildId, emptyServer()); return servers.get(guildId); }
    if (now() < (troubled.get(guildId) ?? 0)) return null;
    let raw;
    try {
      raw = fs.readFileSync(fileOf(guildId), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') { servers.set(guildId, emptyServer()); return servers.get(guildId); }
      return fileProblem(guildId, `its file cannot be read (${firstLine(err)})`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.replace(/^\ufeff/, ''));
    } catch {
      return fileProblem(guildId, 'its file is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STORE_VERSION || typeof parsed.on !== 'boolean' || !Array.isArray(parsed.entries)) {
      return fileProblem(guildId, 'its file is not in a form this version understands');
    }
    const entries = parsed.entries.filter(isEntry);
    if (entries.length !== parsed.entries.length) complain(`dropped:${guildId}`, `[Memory] Server ${guildId}: ${parsed.entries.length - entries.length} unreadable entries were left out.`, now());
    servers.set(guildId, { version: STORE_VERSION, on: parsed.on, entries });
    return servers.get(guildId);
  }

  /** Atomic write: a flushed temporary file, then a rename. Throws if it cannot. */
  function persist(guildId, data) {
    if (dir === null) return;
    fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
    const file = fileOf(guildId);
    const tmp = `${file}.tmp`;
    try {
      engagement.writeDurably(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, file);
    } catch (err) {
      engagement.removeQuietly(tmp);
      throw err;
    }
  }

  const expire = (data) => { data.entries = data.entries.filter((e) => now() - e.at < TTL_MS); };
  const unavailable = { ok: false, reason: 'unavailable' };

  /**
   * Applies `change` to a server's data and saves it. If it cannot be saved, the change is undone
   * in memory too, so what is held is never ahead of what is on disk.
   */
  function commit(guildId, change) {
    const data = load(guildId);
    if (!data) return unavailable;
    const before = JSON.stringify(data);
    try {
      expire(data);
      const result = change(data);
      if (JSON.stringify(data) !== before) persist(guildId, data);   // a request that changes nothing writes nothing
      return result;
    } catch (err) {
      servers.set(guildId, JSON.parse(before));
      complain(`write:${guildId}`, `[Memory] Server ${guildId}: could not save (${firstLine(err)}); nothing was changed.`, now());
      return unavailable;
    }
  }

  /** The oldest entries first (entries written in the same millisecond keep the order they were written in). */
  const byAge = (a, b) => a.at - b.at;
  /** The newest entries first, and of two written in the same millisecond the later one first. */
  const newestFirst = (entries) => [...entries].reverse().sort((a, b) => b.at - a.at);
  const dropOldest = (data, matches, keep) => {
    const mine = data.entries.filter(matches).sort(byAge);
    const surplus = new Set(mine.slice(0, Math.max(0, mine.length - keep)));
    if (surplus.size > 0) data.entries = data.entries.filter((e) => !surplus.has(e));
  };

  function newId(data) {
    for (let i = 0; i < MAX_ID_ATTEMPTS; i++) {
      const id = makeId();
      if (!data.entries.some((e) => e.id === id)) return id;
    }
    throw new Error('could not make a unique entry id');
  }

  const sameEntry = (e, kind, text, about) => e.kind === kind && e.text === text && e.about.length === about.length && about.every((id) => e.about.includes(id));

  const copy = (e) => ({ ...e, about: [...e.about] });
  const involves = (e, userId) => e.about.includes(userId);

  const api = {
    /** Whether memory is on for this server: the operator's switch, the server's own, and a readable file. */
    isOn(guildId) {
      if (!gate()) return false;
      return load(String(guildId))?.on === true;
    },

    /** Switches memory on or off for one server. Turning it off keeps what is there (it expires, or is cleared). */
    setOn(guildId, on) {
      const id = String(guildId);
      if (!engagement.isSnowflake(id)) return { ok: false, reason: 'invalid' };
      if (!gate()) return { ok: false, reason: 'gate-off' };
      return commit(id, (data) => { data.on = Boolean(on); return { ok: true, on: data.on }; });
    },

    /**
     * Stores one entry. Refused (with a reason) unless memory is on for the server; for anyone listed who has
     * opted out; for text that is not plain, short enough and safe; for an entry that lists nobody; and for a
     * fact that is not about exactly one person. An entry identical to one already held only renews it.
     *
     * @param {string} guildId
     * @param {{kind: string, text: string, about: string[]}} entry  `about`: everyone whose words went into it
     * @returns {{ok: true, entry: MemoryEntry, renewed: boolean} | {ok: false, reason: 'off'|'opted-out'|'invalid'|'unavailable'}}
     */
    add(guildId, { kind, text, about } = {}) {
      const id = String(guildId);
      if (!engagement.isSnowflake(id) || !KINDS.includes(kind) || !Array.isArray(about)) return { ok: false, reason: 'invalid' };
      const people = [...new Set(about.map(String))];
      // Every entry lists someone, or /forgetme and /quiet could never find it; a fact is about exactly one person.
      if (!people.every(engagement.isSnowflake) || people.length < 1 || people.length > LIMITS.aboutPerEntry || (kind === 'fact' && people.length !== 1)) return { ok: false, reason: 'invalid' };
      if (!gate()) return { ok: false, reason: 'off' };
      if (people.some((person) => isOptedOut(person))) return { ok: false, reason: 'opted-out' };
      const clean = judge.cleanReply(text, {}, { maxChars: LIMITS.chars[kind] });
      if (!clean) return { ok: false, reason: 'invalid' };
      return commit(id, (data) => {
        if (!data.on) return { ok: false, reason: 'off' };
        const held = data.entries.find((e) => sameEntry(e, kind, clean, people));
        if (held) {
          held.at = now();
          return { ok: true, entry: copy(held), renewed: true };
        }
        const entry = { id: newId(data), kind, text: clean, about: people, at: now() };
        data.entries.push(entry);
        if (kind === 'note') dropOldest(data, (e) => e.kind === 'note', LIMITS.notes);
        if (kind === 'summary') dropOldest(data, (e) => e.kind === 'summary', LIMITS.summaries);
        if (kind === 'fact') dropOldest(data, (e) => e.kind === 'fact' && involves(e, people[0]), LIMITS.factsPerMember);
        dropOldest(data, () => true, LIMITS.entriesPerServer);
        return { ok: true, entry: copy(entry), renewed: false };
      });
    },

    /**
     * What is held for a server, newest first, whatever the switches say (for showing and deleting).
     * @param {string} guildId
     * @param {{kind?: string, userId?: string}} [filter]  only this kind; only entries listing this person
     * @returns {MemoryEntry[]}
     */
    list(guildId, { kind, userId } = {}) {
      const data = load(String(guildId));
      if (!data) return [];
      return newestFirst(data.entries
        .filter((e) => now() - e.at < TTL_MS && (kind === undefined || e.kind === kind) && (userId === undefined || involves(e, String(userId)))))
        .map(copy);
    },

    /**
     * What may be put in front of the model for a reply: this server's notes and summaries, and the facts about
     * `userIds` (the people in the conversation), newest first, at most `limit`; nothing that lists anyone who has opted out.
     * Empty unless memory is on. (Later stages decide how it is worded.)
     * @returns {MemoryEntry[]}
     */
    recall(guildId, { userIds = [], limit = 8 } = {}) {
      const id = String(guildId);
      if (!gate() || limit < 1) return [];
      const data = load(id);
      if (!data?.on) return [];
      const present = new Set(userIds.map(String));
      return newestFirst(data.entries
        .filter((e) => now() - e.at < TTL_MS
          && (e.kind !== 'fact' || present.has(e.about[0]))
          && !e.about.some((person) => isOptedOut(person))))
        .slice(0, limit)
        .map(copy);
    },

    /** Deletes one entry of a server (an admin's act). @returns {boolean} whether there was such an entry */
    remove(guildId, entryId) {
      return commit(String(guildId), (data) => {
        const before = data.entries.length;
        data.entries = data.entries.filter((e) => e.id !== entryId);
        return data.entries.length !== before;
      }) === true;
    },

    /** Deletes one entry, but only if it lists this person (a member's act). @returns {boolean} */
    removeOwn(guildId, userId, entryId) {
      return commit(String(guildId), (data) => {
        const before = data.entries.length;
        data.entries = data.entries.filter((e) => !(e.id === entryId && involves(e, String(userId))));
        return data.entries.length !== before;
      }) === true;
    },

    /** Empties a server's memory but not its on/off setting. @returns {number} how many entries went */
    clear(guildId) {
      const result = commit(String(guildId), (data) => {
        const count = data.entries.length;
        data.entries = [];
        return count;
      });
      return typeof result === 'number' ? result : 0;
    },

    /**
     * Deletes every entry that lists a person, in every server.
     * @returns {{removed: number, failed: number}} entries deleted, and servers whose file could not be changed
     */
    forgetMember(userId) {
      const who = String(userId);
      const ids = new Set(servers.keys());
      if (dir !== null) {
        try {
          for (const name of fs.readdirSync(dir)) if (SERVER_FILE.test(name)) ids.add(name.slice(0, -5));
        } catch (err) {
          if (err.code !== 'ENOENT') { complain('list-dir', `[Memory] The memory folder cannot be listed (${firstLine(err)}).`, now()); return { removed: 0, failed: 1 }; }
        }
      }
      let removed = 0;
      let failed = 0;
      for (const guildId of ids) {
        const result = commit(guildId, (data) => {
          const before = data.entries.length;
          data.entries = data.entries.filter((e) => !involves(e, who));
          return before - data.entries.length;
        });
        if (typeof result === 'number') removed += result;
        else failed += 1;
      }
      return { removed, failed };
    },

    /**
     * Removes expired entries from every server's file, including servers nobody has written to
     * for a long time (an expired entry is never shown, but it must not sit on disk either).
     * @returns {{servers: number, failed: number}} servers looked at, and servers whose file could not be changed
     */
    sweep() {
      const ids = new Set(servers.keys());
      if (dir !== null) {
        try {
          for (const name of fs.readdirSync(dir)) if (SERVER_FILE.test(name)) ids.add(name.slice(0, -5));
        } catch (err) {
          if (err.code !== 'ENOENT') { complain('list-dir', `[Memory] The memory folder cannot be listed (${firstLine(err)}).`, now()); return { servers: 0, failed: 1 }; }
        }
      }
      let failed = 0;
      for (const guildId of ids) if (commit(guildId, () => true) !== true) failed += 1;
      return { servers: ids.size, failed };
    },

    /** Forgets a server completely, its setting too (Chester has left it). @returns {boolean} */
    drop(guildId) {
      const id = String(guildId);
      servers.delete(id);
      troubled.delete(id);
      if (dir === null || !engagement.isSnowflake(id)) return true;
      try {
        fs.rmSync(fileOf(id), { force: true });
        return true;
      } catch (err) {
        complain(`drop:${id}`, `[Memory] Server ${id}: its file could not be deleted (${firstLine(err)}).`, now());
        return false;
      }
    },

    /** How much a server holds (expired entries are not counted). */
    counts(guildId) {
      const entries = api.list(guildId);
      return {
        on: api.isOn(guildId),
        notes: entries.filter((e) => e.kind === 'note').length,
        facts: entries.filter((e) => e.kind === 'fact').length,
        summaries: entries.filter((e) => e.kind === 'summary').length,
        total: entries.length,
      };
    },

    /** Whether memory is kept on disk (false: in memory only), and which servers have a file that cannot be read now. */
    health: () => ({ persistent: dir !== null, unreadable: [...troubled.keys()].filter((id) => now() < troubled.get(id)) }),
  };
  return api;
}

/**
 * Starts removing expired entries from disk: once now, then every few hours. Does nothing, and
 * returns null, unless the operator has switched memory on. The timer never keeps the process alive.
 *
 * @param {object} [options]
 * @param {object} [options.memory]      defaults to the app-wide store
 * @param {object} [options.log]         console-like
 * @param {number} [options.everyMs]
 * @param {Function} [options.enabled]   () => boolean
 * @returns {{stop: Function}|null}
 */
function startSweeping({ memory = getMemory(), log = console, everyMs = SWEEP_EVERY_MS, enabled = isEnabled } = {}) {
  if (!enabled()) return null;
  const sweepOnce = () => {
    try {
      memory.sweep();
    } catch (err) {
      log.error(`[Memory] Removing expired entries failed: ${firstLine(err)}`);
    }
  };
  sweepOnce();
  const timer = setInterval(sweepOnce, everyMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

let shared = null;

/** The app-wide store, created on first use so MEMORY_DIR is read after dotenv has run. */
function getMemory() {
  shared ??= createMemory({ isOptedOut: (userId) => engagement.getStore().isOptedOut(userId) });
  return shared;
}

/** For tests: forget the shared store so the next getMemory() re-reads the environment. */
function _resetShared() {
  shared = null;
}

module.exports = {
  KINDS,
  LIMITS,
  TTL_DAYS,
  TTL_MS,
  AVAILABLE,
  BEHAVIOUR_NAMES,
  isEnabled,
  defaultDir,
  createMemory,
  startSweeping,
  getMemory,
  _resetShared,
};
