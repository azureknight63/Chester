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
 *     memory is only ever read from, written to, cleared and deleted as that server's own. A file
 *     name is built only from something that is a server id.
 *   - Off by default, twice: the operator's switch (`MEMORY=on`, see `isEnabled`) and the
 *     server's own (`setOn`). Nothing is stored or recalled unless both are on. Listing and deleting
 *     work whatever the switches say, so nobody is ever locked out of removing their data.
 *   - Every entry lists the people whose words went into it (`about`). Anyone who has opted out
 *     (`/quiet`) is never stored (an entry listing them is refused) and never recalled (checked
 *     again on the way out, and an unreadable opt-out list counts as everybody opted out).
 *     `forgetMember` deletes every entry that lists a person, in every server.
 *   - What an admin may delete one entry at a time is decided here, not by the commands: `remove`
 *     (/memory remove) refuses an entry of any kind but `ADMIN_KINDS`, whoever calls it. A member's own
 *     fact is for that member to delete (`removeOwn`); it also goes with `clear` and `forgetMember`.
 *   - Entries are one plain line each (no link, no ping, no spoiler or code marks), are refused
 *     if longer than a limit that depends on their kind, expire after `TTL_DAYS` days, and are
 *     capped per kind, per member and per server (the oldest go first).
 *   - A file that cannot be read is left exactly as it is: nothing is written over it, and the
 *     server counts as off until it can be read again. Asking about such a server never answers
 *     "nothing is held": `list` gives null, and the changing methods give `{ ok: false }`.
 *     (A file that can be read but holds an entry this version does not understand is different:
 *     that entry is left out, logged, and erased from the file at the next change, so that
 *     deleting a person's entries cannot leave a raw copy of one behind.)
 *   - One process at a time may use a memory folder: each keeps what it has read in memory.
 *   - Beside its entries a server's file records when each member was last sent the privacy notice
 *     (see memoryNotice.js): who was told, when, and whether they asked not to be reminded. That
 *     is bookkeeping, not memory: `/memory clear` leaves it, but it goes with the server (`drop`) and
 *     with the person (`forgetMember`), and is capped per server.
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
const REMIND_DAYS = 90;
const REMIND_MS = REMIND_DAYS * DAY_MS;      // a member is sent the privacy notice again this long after the last time, unless they asked not to be
const MAX_NOTICES = 5000;                    // how many members' notice records one server's file keeps (the oldest go first)
const DUE_NOTICES_LIMIT = 50;                // how many due reminders `dueNotices` hands back unless asked for another number
const MAX_FUTURE_MS = DAY_MS;                // an entry in a file dated later than this from now is not believed (a clock gone wrong would keep it forever)
const RETRY_AFTER_TROUBLE_MS = 60_000;       // a file that could not be read is looked at again after this
const SWEEP_EVERY_MS = 6 * 60 * 60_000;      // how often expired entries are removed from the files of servers nobody writes to
const MAX_FILE_BYTES = 2 * 1024 * 1024;      // far more than 200 entries need; a larger file is not one of ours
const STORE_VERSION = 1;
const PRIVATE_DIR = 0o700;                   // the folder, like the files in it, is for the bot's own user
const JSON_EXT = '.json';
const TEMP_EXT = '.tmp';
const MAX_ID_ATTEMPTS = 10;
const ID_BYTES = 4;
const ENTRY_ID_LENGTH = ID_BYTES * 2;        // an entry's id is this many hex digits
const ENTRY_ID = new RegExp(`^[0-9a-f]{${ENTRY_ID_LENGTH}}$`);
const ENABLED_VALUES = Object.freeze(['on', '1', 'true', 'yes']);   // as for ENGAGEMENT

const KINDS = Object.freeze(['note', 'fact', 'summary']);
/** The kinds an admin may see, and may delete one at a time (a member's own facts are shown only to that member, and go only with `removeOwn`, `clear` or `forgetMember`). */
const ADMIN_KINDS = Object.freeze(['note', 'summary']);
/**
 * First-release numbers: proposals, not decisions.
 *   chars            the longest an entry of each kind may be
 *   notes, summaries the most of each kept per server
 *   factsPerMember   the most facts kept about one member
 *   entriesPerServer the most of everything kept per server
 *   aboutPerEntry    the most people one entry may list (more would make it impossible to forget exactly)
 *   recall           how many entries `recall` hands back unless asked for another number
 */
const LIMITS = Object.freeze({
  chars: Object.freeze({ note: 300, fact: 200, summary: 500 }),
  notes: 40,
  summaries: 30,
  factsPerMember: 10,
  entriesPerServer: 200,
  aboutPerEntry: 25,
  recall: 8,
});

/** Why a request was refused. */
const REASONS = Object.freeze({
  OFF: 'off',                    // memory is not switched on for the server (or for the bot)
  GATE_OFF: 'gate-off',          // the operator has not set MEMORY=on, so a server cannot switch it on
  OPTED_OUT: 'opted-out',        // someone the entry lists has opted out
  INVALID: 'invalid',            // the request itself is wrong
  UNAVAILABLE: 'unavailable',    // the server's file cannot be read or saved right now
  NOT_ALLOWED: 'not-allowed',    // the entry is of a kind that this request may not delete (an admin may not pick out a member's own fact)
});
const UNAVAILABLE = Object.freeze({ ok: false, reason: REASONS.UNAVAILABLE });

/**
 * What this version of the bot does with memory. The store is only the foundation: until the stages
 * that do these arrive nothing writes a memory by itself or puts one in front of the model. A stage
 * that adds one of them sets `available` to true, and the commands then stop saying it is missing.
 */
const BEHAVIOURS = Object.freeze({
  recall: Object.freeze({ available: false, name: 'using memories when he answers' }),
  remember: Object.freeze({ available: false, name: 'writing memories by himself' }),
});

/**
 * An entry. `about` is everyone whose words went into it (a fact has exactly one person).
 * @typedef {object} MemoryEntry
 * @property {string}   id
 * @property {'note'|'fact'|'summary'} kind
 * @property {string}   text
 * @property {string[]} about
 * @property {number}   at     when it was written (epoch ms)
 */

/** Whether the operator has switched memory on (`MEMORY=on`, also 1, true, yes). */
function isEnabled(env = process.env) {
  return ENABLED_VALUES.includes(String(env.MEMORY ?? '').trim().toLowerCase());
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

const SPOILER_OR_CODE_MARKS = /\|\||`/;

const emptyServer = () => ({ version: STORE_VERSION, on: false, entries: [], notices: {} });

/** Whether a member's privacy-notice record says a reminder is due at time `t`: not stopped, and told long enough ago. */
const isReminderDue = (notice, t) => !notice.stop && t - notice.at >= REMIND_MS;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The server a file name stands for, or null if the name is not one of a server's files. */
const serverIdOfFile = (name) => {
  if (!name.endsWith(JSON_EXT)) return null;
  const id = name.slice(0, -JSON_EXT.length);
  return engagement.isSnowflake(id) ? id : null;
};

/** A file a crash left between writing and renaming: it holds a copy of a server's entries. */
const isStrayTemp = (name) => name.endsWith(TEMP_EXT) && serverIdOfFile(name.slice(0, -TEMP_EXT.length)) !== null;

/** Who an entry may list: one to 25 people, and a fact is about exactly one. */
const isValidAbout = (kind, about) => Array.isArray(about)
  && about.length >= 1
  && about.length <= LIMITS.aboutPerEntry
  && about.every(engagement.isSnowflake)
  && (kind !== 'fact' || about.length === 1);

/**
 * The text of an entry made safe to keep and to show: the rules for a reply (one line, no link, no
 * ping, no hidden characters, not too long), and no spoiler or code marks, which could hide
 * text from an admin or break the list it is shown in. Null if there is nothing safe to keep.
 */
function cleanEntryText(text, kind) {
  if (typeof text !== 'string') return null;
  const clean = judge.cleanReply(text.replace(/\|\|/g, '').replace(/`/g, "'"), {}, { maxChars: LIMITS.chars[kind] });
  // cleanReply itself removes things (hidden characters, angle brackets, a <think> block) that can bring the two
  // halves of a mark together again ("|<|"), so the marks are looked for once more: text that has them is
  // refused, not stored (it would be rejected, and erased, the next time the file was read).
  return clean !== null && !SPOILER_OR_CODE_MARKS.test(clean) ? clean : null;
}

const copy = (e) => ({ ...e, about: [...e.about] });
const involves = (e, userId) => e.about.includes(userId);
const byAge = (a, b) => a.at - b.at;    // the oldest first (entries written in the same millisecond keep the order they were written in)
/** The newest first, and of two written in the same millisecond the later one first. */
const newestFirst = (entries) => [...entries].reverse().sort((a, b) => b.at - a.at);

/** Removes every entry that `test` is true of. @returns {number} how many went */
function deleteWhere(data, test) {
  const before = data.entries.length;
  data.entries = data.entries.filter((e) => !test(e));
  return before - data.entries.length;
}

/** Removes the oldest entries that `matches`, as many as it takes to leave `keep`. */
function dropOldest(data, matches, keep) {
  const matching = data.entries.filter(matches).sort(byAge);
  const surplus = new Set(matching.slice(0, Math.max(0, matching.length - keep)));
  if (surplus.size > 0) data.entries = data.entries.filter((e) => !surplus.has(e));
}

const sameEntry = (e, kind, text, about) => e.kind === kind && e.text === text && e.about.length === about.length && about.every((id) => e.about.includes(id));

/**
 * @param {object}   [options]
 * @param {string|null} [options.dir]        where to keep the files; null keeps them in memory only
 * @param {Function} [options.now]           () => epoch milliseconds
 * @param {object}   [options.log]           console-like
 * @param {Function} [options.isOptedOut]    (userId) => boolean. Defaults to "everybody", so a store given no way to tell stores nothing about anybody.
 * @param {Function} [options.gate]          () => boolean, the operator's switch
 * @param {Function} [options.makeId]        () => an entry id (tests make collisions with it)
 * @param {number}   [options.maxNotices]    how many privacy-notice records one server keeps (tests use a small number)
 */
function createMemory({
  dir = defaultDir(),
  now = Date.now,
  log = console,
  isOptedOut = () => true,
  gate = isEnabled,
  makeId = () => crypto.randomBytes(ID_BYTES).toString('hex'),
  maxNotices = MAX_NOTICES,
} = {}) {
  const servers = new Map();      // server id -> its loaded data (only ever a value that was read or made, never a guess)
  const troubled = new Map();     // server id -> when its file may be looked at again, while it cannot be read
  const dirty = new Set();        // servers whose file holds something that was left out of what was loaded, so it is rewritten at the next change
  const complain = createComplainer({ log });

  const fileOf = (guildId) => path.join(dir, `${guildId}${JSON_EXT}`);
  const isLive = (e) => now() - e.at < TTL_MS;

  const fileProblem = (guildId, reason) => {
    troubled.set(guildId, now() + RETRY_AFTER_TROUBLE_MS);
    complain(`file:${guildId}`, `[Memory] Server ${guildId}: ${reason}. Its memory is left as it is, and counts as off until the file can be read.`, now());
    return null;
  };

  /** An entry as read from a file, or null if it is not one this version understands. Nothing is trusted: the text must already be what `add` would have kept. */
  const readEntry = (raw) => {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !ENTRY_ID.test(raw.id) || !KINDS.includes(raw.kind)) return null;
    if (!isValidAbout(raw.kind, raw.about) || !Number.isFinite(raw.at) || raw.at > now() + MAX_FUTURE_MS) return null;
    if (cleanEntryText(raw.text, raw.kind) !== raw.text) return null;
    return { id: raw.id, kind: raw.kind, text: raw.text, about: [...raw.about], at: raw.at };
  };

  /** A notice record as read from a file, or null if it is not one this version understands. */
  const readNotice = (raw) => {
    if (!isPlainObject(raw) || !Number.isFinite(raw.at) || raw.at < 0 || raw.at > now() + MAX_FUTURE_MS) return null;
    if (raw.stop !== undefined && typeof raw.stop !== 'boolean') return null;
    return { at: raw.at, stop: raw.stop === true };
  };

  /** The server's file, understood; null (and the trouble noted) if it cannot be. */
  function readServerFile(guildId) {
    let raw;
    try {
      const file = fileOf(guildId);
      if (fs.statSync(file).size > MAX_FILE_BYTES) return fileProblem(guildId, 'its file is larger than any memory file should be');
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return emptyServer();
      return fileProblem(guildId, `its file cannot be read (${firstLine(err)})`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);   // a Windows editor adds a byte-order mark
    } catch {
      return fileProblem(guildId, 'its file is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== STORE_VERSION || typeof parsed.on !== 'boolean' || !Array.isArray(parsed.entries)) {
      return fileProblem(guildId, 'its file is not in a form this version understands');
    }
    if (parsed.notices !== undefined && !isPlainObject(parsed.notices)) {
      return fileProblem(guildId, 'its file is not in a form this version understands');
    }
    const seen = new Set();   // two entries with one id could not be told apart when one is deleted: the first is kept
    const entries = parsed.entries.map(readEntry).filter((e) => e && !seen.has(e.id) && seen.add(e.id));
    const rawNotices = Object.entries(parsed.notices ?? {});
    const notices = {};
    for (const [userId, raw] of rawNotices) {
      const notice = engagement.isSnowflake(userId) ? readNotice(raw) : null;
      if (notice) notices[userId] = notice;
    }
    const left = parsed.entries.length - entries.length + rawNotices.length - Object.keys(notices).length;
    if (left > 0) {
      dirty.add(guildId);
      complain(`dropped:${guildId}`, `[Memory] Server ${guildId}: ${left} unreadable entries were left out, and will be erased from the file at its next change.`, now());
    }
    return { version: STORE_VERSION, on: parsed.on, entries, notices };
  }

  /**
   * A server's data, read on first use; null while its file cannot be read (nothing is then touched),
   * and for anything that is not a server id (so a file name is never built from anything else).
   */
  function load(guildId) {
    if (!engagement.isSnowflake(guildId)) return null;
    if (servers.has(guildId)) return servers.get(guildId);
    if (dir === null) return keep(guildId, emptyServer());
    if (now() < (troubled.get(guildId) ?? 0)) return null;
    const data = readServerFile(guildId);
    return data ? keep(guildId, data) : null;
  }

  function keep(guildId, data) {
    servers.set(guildId, data);
    return data;
  }

  /** Atomic write: a flushed temporary file, then a rename. Throws if it cannot. */
  function persist(guildId, data) {
    if (dir === null) return;
    fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
    const file = fileOf(guildId);
    const tmp = `${file}${TEMP_EXT}`;
    try {
      engagement.writeDurably(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, file);
    } catch (err) {
      engagement.removeQuietly(tmp);
      throw err;
    }
    dirty.delete(guildId);
  }

  const expire = (data) => { data.entries = data.entries.filter(isLive); };

  /**
   * Applies `change` to a server's data (after removing what has expired) and saves it if anything
   * changed. If that fails, the change is undone in memory too, so what is held is never ahead of what is on disk.
   * @returns {{ok: true, value: *}|{ok: false, reason: 'unavailable'}}  what `change` returned; or that the server's file cannot be read or saved
   */
  function commit(guildId, change) {
    const data = load(guildId);
    if (!data) return UNAVAILABLE;
    const before = JSON.stringify(data);
    try {
      expire(data);
      const value = change(data);
      if (dirty.has(guildId) || JSON.stringify(data) !== before) persist(guildId, data);   // a request that changes nothing writes nothing
      return { ok: true, value };
    } catch (err) {
      servers.set(guildId, JSON.parse(before));
      complain(`write:${guildId}`, `[Memory] Server ${guildId}: could not be updated (${firstLine(err)}); nothing was changed.`, now());
      return UNAVAILABLE;
    }
  }

  function newId(data) {
    for (let i = 0; i < MAX_ID_ATTEMPTS; i++) {
      const id = makeId();
      if (!data.entries.some((e) => e.id === id)) return id;
    }
    throw new Error('could not make a unique entry id');
  }

  /**
   * Every server that has memory: those loaded and those with a file. Leftover temporary files
   * are deleted on the way, since each is a copy of a server's entries that nothing else would reach.
   * @returns {{ids: Set<string>, listFailed: boolean}}  listFailed: the folder could not be listed, so `ids` may be missing servers
   */
  function knownServerIds() {
    const ids = new Set(servers.keys());
    if (dir === null) return { ids, listFailed: false };
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (err.code === 'ENOENT') return { ids, listFailed: false };
      complain('list-dir', `[Memory] The memory folder cannot be listed (${firstLine(err)}).`, now());
      return { ids, listFailed: true };
    }
    for (const name of names) {
      if (isStrayTemp(name)) engagement.removeQuietly(path.join(dir, name));
      else if (serverIdOfFile(name) !== null) ids.add(serverIdOfFile(name));
    }
    return { ids, listFailed: false };
  }

  /** Whether a person has asked, in any server whose file can be read, not to be reminded. */
  function stoppedAnywhere(who) {
    for (const guildId of knownServerIds().ids) if (load(guildId)?.notices[who]?.stop === true) return true;
    return false;
  }

  const api = {
    /** Whether memory is on for this server: the operator's switch, the server's own, and a readable file. */
    isOn(guildId) {
      if (!gate()) return false;
      return load(String(guildId))?.on === true;
    },

    /**
     * Switches memory on or off for one server. Turning it off keeps what is there (it expires, or is cleared),
     * and is allowed whatever the operator's switch says; turning it on is not.
     * @returns {{ok: true, on: boolean}|{ok: false, reason: 'invalid'|'gate-off'|'unavailable'}}
     */
    setOn(guildId, on) {
      const id = String(guildId);
      if (!engagement.isSnowflake(id)) return { ok: false, reason: REASONS.INVALID };
      if (on && !gate()) return { ok: false, reason: REASONS.GATE_OFF };
      const result = commit(id, (data) => { data.on = Boolean(on); return data.on; });
      return result.ok ? { ok: true, on: result.value } : result;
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
      if (!engagement.isSnowflake(id) || !KINDS.includes(kind) || !Array.isArray(about)) return { ok: false, reason: REASONS.INVALID };
      const people = [...new Set(about.map(String))];
      // Every entry lists someone, or /forgetme and /quiet could never find it.
      if (!isValidAbout(kind, people)) return { ok: false, reason: REASONS.INVALID };
      if (!gate()) return { ok: false, reason: REASONS.OFF };
      if (people.some((person) => isOptedOut(person))) return { ok: false, reason: REASONS.OPTED_OUT };
      const clean = cleanEntryText(text, kind);
      if (!clean) return { ok: false, reason: REASONS.INVALID };
      const result = commit(id, (data) => {
        if (!data.on) return { ok: false, reason: REASONS.OFF };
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
      return result.ok ? result.value : result;
    },

    /**
     * What is held for a server, newest first, whatever the switches say (for showing and deleting).
     * @param {string} guildId
     * @param {{kind?: string, userId?: string}} [filter]  only this kind; only entries listing this person
     * @returns {MemoryEntry[]|null}  null if the server's file cannot be read (so "nothing held" is never said of it)
     */
    list(guildId, { kind, userId } = {}) {
      const data = load(String(guildId));
      if (!data) return null;
      return newestFirst(data.entries
        .filter((e) => isLive(e) && (kind === undefined || e.kind === kind) && (userId === undefined || involves(e, String(userId)))))
        .map(copy);
    },

    /**
     * What may be put in front of the model for a reply: this server's notes and summaries, and the facts about
     * `userIds` (the people in the conversation), newest first, at most `limit`; nothing that lists anyone who has opted out.
     * Empty unless memory is on, and whenever anything is in doubt. (Later stages decide how it is worded.)
     * @returns {MemoryEntry[]}
     */
    recall(guildId, { userIds = [], limit = LIMITS.recall } = {}) {
      const id = String(guildId);
      if (!gate() || limit < 1) return [];
      const data = load(id);
      if (!data?.on) return [];
      const present = new Set(userIds.map(String));
      return newestFirst(data.entries
        .filter((e) => isLive(e)
          && (e.kind !== 'fact' || present.has(e.about[0]))
          && !e.about.some((person) => isOptedOut(person))))
        .slice(0, limit)
        .map(copy);
    },

    /**
     * Deletes one entry of a server (an admin's act, /memory remove). Only an entry of a kind in `ADMIN_KINDS` goes: an
     * admin does not pick out a member's own fact (that is `removeOwn`, or `clear`), and nothing is changed if the id is one.
     * @returns {{ok: true, removed: boolean}|{ok: false, reason: 'not-allowed'|'unavailable'}}  removed: whether there was such an entry
     */
    remove(guildId, entryId) {
      const result = commit(String(guildId), (data) => {
        const held = data.entries.find((e) => e.id === entryId);
        if (held && !ADMIN_KINDS.includes(held.kind)) return { ok: false, reason: REASONS.NOT_ALLOWED };
        return { ok: true, removed: deleteWhere(data, (e) => e.id === entryId) > 0 };
      });
      return result.ok ? result.value : result;
    },

    /**
     * Deletes one entry, but only if it lists this person (a member's act).
     * @returns {{ok: true, removed: boolean}|{ok: false, reason: 'unavailable'}}
     */
    removeOwn(guildId, userId, entryId) {
      const who = String(userId);
      const result = commit(String(guildId), (data) => deleteWhere(data, (e) => e.id === entryId && involves(e, who)) > 0);
      return result.ok ? { ok: true, removed: result.value } : result;
    },

    /**
     * Empties a server's memory but not its on/off setting.
     * @returns {{ok: true, removed: number}|{ok: false, reason: 'unavailable'}}
     */
    clear(guildId) {
      const result = commit(String(guildId), (data) => deleteWhere(data, () => true));
      return result.ok ? { ok: true, removed: result.value } : result;
    },

    /**
     * Deletes every entry that lists a person, in every server.
     * @returns {{removed: number, failed: number, listFailed: boolean}}  entries deleted; servers whose file could not be changed; whether the folder could not be listed (so some servers may not have been looked at)
     */
    forgetMember(userId) {
      const who = String(userId);
      const { ids, listFailed } = knownServerIds();
      let removed = 0;
      let failed = 0;
      for (const guildId of ids) {
        const result = commit(guildId, (data) => {
          delete data.notices[who];   // the note of when they were last told goes too: nothing about them is kept
          return deleteWhere(data, (e) => involves(e, who));
        });
        if (result.ok) removed += result.value;
        else failed += 1;
      }
      return { removed, failed, listFailed };
    },

    /**
     * When a member was last sent the privacy notice by this server, and whether they asked not to be reminded.
     * @returns {{ok: true, notice: {at: number, stop: boolean}|null}|{ok: false, reason: 'unavailable'}}  notice: null if they never were
     */
    noticeFor(guildId, userId) {
      const data = load(String(guildId));
      if (!data) return UNAVAILABLE;
      const notice = data.notices[String(userId)];
      return { ok: true, notice: notice ? { ...notice } : null };
    },

    /**
     * Notes that a member has just been sent the privacy notice. If they asked, in any server, not to be
     * reminded, that is carried over, so a new server does not start reminding them again. The oldest
     * records go when a server has more than MAX_NOTICES.
     * @returns {{ok: true}|{ok: false, reason: 'invalid'|'unavailable'}}
     */
    noteNotice(guildId, userId) {
      const id = String(guildId);
      const who = String(userId);
      if (!engagement.isSnowflake(id) || !engagement.isSnowflake(who)) return { ok: false, reason: REASONS.INVALID };
      const stop = stoppedAnywhere(who);
      const result = commit(id, (data) => {
        data.notices[who] = { at: now(), stop };
        const surplus = Object.keys(data.notices).length - maxNotices;
        if (surplus > 0) {
          const oldest = Object.entries(data.notices).sort(([, a], [, b]) => a.at - b.at).slice(0, surplus);
          for (const [userKey] of oldest) delete data.notices[userKey];
        }
      });
      return result.ok ? { ok: true } : result;
    },

    /** Forgets that a member was sent the notice (they have left the server, say). @returns {{ok: true, removed: boolean}|{ok: false, reason: 'unavailable'}} */
    removeNotice(guildId, userId) {
      const who = String(userId);
      const result = commit(String(guildId), (data) => {
        const had = Object.hasOwn(data.notices, who);
        delete data.notices[who];
        return had;
      });
      return result.ok ? { ok: true, removed: result.value } : result;
    },

    /**
     * Who is due a reminder: members told at least REMIND_DAYS ago, in servers where memory is on, who have not
     * asked to stop; the longest ago first, at most `limit`. Empty unless the operator's switch is on.
     * `include` is asked about each one before the limit is applied: records that can never be reminded (a server
     * Chester has left) would otherwise be the longest overdue for ever, and fill every batch.
     * @param {{limit?: number, include?: (guildId: string, userId: string) => boolean}} [options]
     * @returns {{guildId: string, userId: string, at: number}[]}
     */
    dueNotices({ limit = DUE_NOTICES_LIMIT, include = () => true } = {}) {
      if (!gate() || !(limit >= 1)) return [];
      const due = [];
      for (const guildId of knownServerIds().ids) {
        const data = load(guildId);
        if (!data?.on) continue;
        for (const [userId, notice] of Object.entries(data.notices)) {
          if (isReminderDue(notice, now()) && include(guildId, userId)) due.push({ guildId, userId, at: notice.at });
        }
      }
      return due.sort((a, b) => a.at - b.at).slice(0, limit);
    },

    /** Whether a person has asked, in any server whose file can be read, not to be reminded (that is carried to every server that notes them). */
    hasStoppedReminders(userId) {
      return stoppedAnywhere(String(userId));
    },

    /**
     * A member asks never to be reminded again: every record of theirs, in every server, is marked
     * (and any server that notes them later copies it). Works whatever the switches say.
     * @returns {{held: number, changed: number, failed: number, listFailed: boolean}}  records of theirs there were (none after `/forgetme`, which deletes them: then there is nothing to mark, and it must not be said to be done); records newly marked; servers whose file could not be changed; whether the folder could not be listed
     */
    stopReminders(userId) {
      const who = String(userId);
      const { ids, listFailed } = knownServerIds();
      let held = 0;
      let changed = 0;
      let failed = 0;
      for (const guildId of ids) {
        const result = commit(guildId, (data) => {
          const notice = data.notices[who];
          if (!notice) return { held: 0, changed: 0 };
          const wasStopped = notice.stop;
          notice.stop = true;
          return { held: 1, changed: wasStopped ? 0 : 1 };
        });
        if (result.ok) {
          held += result.value.held;
          changed += result.value.changed;
        } else {
          failed += 1;
        }
      }
      return { held, changed, failed, listFailed };
    },

    /**
     * Removes expired entries from every server's file, including servers nobody has written to
     * for a long time (an expired entry is never shown, but it must not sit on disk either).
     * @returns {{checked: number, failed: number, listFailed: boolean}}  servers looked at; servers whose file could not be changed; whether the folder could not be listed
     */
    sweep() {
      const { ids, listFailed } = knownServerIds();
      let failed = 0;
      // Nothing to change: commit removes what has expired, and saves only if that, or a leftover entry, changed the file.
      for (const guildId of ids) if (!commit(guildId, () => undefined).ok) failed += 1;
      return { checked: ids.size, failed, listFailed };
    },

    /** Forgets a server completely, its setting too (Chester has left it). @returns {boolean} whether its file is gone */
    drop(guildId) {
      const id = String(guildId);
      servers.delete(id);
      troubled.delete(id);
      dirty.delete(id);
      if (dir === null || !engagement.isSnowflake(id)) return true;
      try {
        fs.rmSync(fileOf(id), { force: true });
        fs.rmSync(`${fileOf(id)}${TEMP_EXT}`, { force: true });
        return true;
      } catch (err) {
        complain(`drop:${id}`, `[Memory] Server ${id}: its file could not be deleted (${firstLine(err)}).`, now());
        return false;
      }
    },

    /** How much a server holds (expired entries are not counted). `readable` is false, and the counts zero, if its file cannot be read. */
    counts(guildId) {
      const entries = api.list(guildId);
      if (entries === null) return { readable: false, on: false, notes: 0, facts: 0, summaries: 0, total: 0 };
      return {
        readable: true,
        on: api.isOn(guildId),
        notes: entries.filter((e) => e.kind === 'note').length,
        facts: entries.filter((e) => e.kind === 'fact').length,
        summaries: entries.filter((e) => e.kind === 'summary').length,
        total: entries.length,
      };
    },

    /**
     * `enabled`: the operator's switch. `persistent`: whether memory is kept on disk (false: in memory only).
     * `unreadable`: the servers whose file could not be read when last looked at, and not yet looked at again.
     */
    health: () => ({
      enabled: Boolean(gate()),
      persistent: dir !== null,
      unreadable: [...troubled.keys()].filter((id) => now() < troubled.get(id)),
    }),
  };
  return api;
}

/**
 * Starts removing expired entries from disk: once now, then every few hours. This runs whatever the
 * operator's switch says, since all it does is delete (and it does nothing where there is no
 * memory folder). The timer never keeps the process alive.
 *
 * @param {object} [options]
 * @param {object} [options.memory]      defaults to the app-wide store
 * @param {object} [options.log]         console-like
 * @param {number} [options.everyMs]
 * @returns {{stop: Function}}
 */
function startSweeping({ memory = getMemory(), log = console, everyMs = SWEEP_EVERY_MS } = {}) {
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
  ADMIN_KINDS,
  LIMITS,
  REASONS,
  BEHAVIOURS,
  TTL_DAYS,
  TTL_MS,
  REMIND_DAYS,
  REMIND_MS,
  MAX_NOTICES,
  ENTRY_ID_LENGTH,
  isReminderDue,
  isEnabled,
  defaultDir,
  createMemory,
  startSweeping,
  getMemory,
  _resetShared,
};
