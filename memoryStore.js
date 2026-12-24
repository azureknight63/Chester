/**
 * memoryStore.js
 *
 * What Chester remembers between conversations, kept apart for each server and forgotten on
 * request. This is the store: it keeps, expires, lists and deletes. memoryWriter.js decides what to
 * write (through `add`), and memoryRecall.js what to put in front of the model (through `recall`).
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
 *   - What an admin may delete one entry at a time is decided by the store, not by the commands (`remove`
 *     in memoryEntries.js, and `ADMIN_KINDS` in memoryRules.js): `remove` (/memory remove) refuses an entry
 *     of any kind but `ADMIN_KINDS`, whoever calls it. A member's own fact is for that member to delete
 *     (`removeOwn`); it also goes with `clear` and `forgetMember`.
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
 *
 * Where the code is: this file is the door the rest of the bot uses, `createMemory` which puts a memory
 * together (and adds the methods that look after the files as a whole: `sweep`, `drop`, `counts` and `health`),
 * `startSweeping` which runs `sweep` on a timer, and the one memory the whole process shares (`getMemory`).
 * The numbers, kinds and what a valid entry is: memoryRules.js. Where the files are and how they are read and
 * saved: memoryFiles.js. The methods that work on entries: memoryEntries.js, and on the privacy-notice records:
 * memoryNoticeRecords.js (not memoryNotice.js, which sends the notice).
 *
 * `createMemory` also wraps `setOn`, `clear` and `forgetMember` of memoryEntries.js, so that whoever holds a
 * copy of what they delete (conversations waiting to be written down, a notice on its way) is told through
 * `onErase` and drops it; `drop` and `discardWaiting` tell them too. A method added there that deletes in bulk
 * needs the same here, or those copies live on.
 */

'use strict';

const crypto = require('node:crypto');
const engagement = require('./engagement');
const { firstLine } = require('./engagementLog');
const {
  KIND, KINDS, ADMIN_KINDS, LIMITS, REASONS,
  TTL_DAYS, TTL_MS, REMIND_DAYS, REMIND_MS, MAX_NOTICES, ID_BYTES, ENTRY_ID_LENGTH,
  isReminderDue, isEnabled, isEntryId, allForgotten,
} = require('./memoryRules');
const { defaultDir, createServerFiles, commitEverywhere } = require('./memoryFiles');
const { createEntries } = require('./memoryEntries');
const { createNoticeRecords, forgetNotice } = require('./memoryNoticeRecords');

const SWEEP_EVERY_MS = 6 * 60 * 60_000;      // how often expired entries are removed from the files of servers nobody writes to

/** Whether a person has opted out with `/quiet`, as the app's settings say: what everything that uses the shared memory asks by default. */
const defaultIsOptedOut = (userId) => engagement.getStore().isOptedOut(userId);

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
  const files = createServerFiles({ dir, now, log });
  const { load, commit, knownServerIds } = files;
  const used = { load, commit, knownServerIds };   // all the two parts below use of the files: they are not handed `drop` or `unreadable`

  const erasureListeners = new Set();
  /** Told before something is deleted, whether or not the deleting then succeeds: whoever holds a copy drops it. */
  const erased = (what) => {
    for (const listener of erasureListeners) {
      try {
        listener(what);
      } catch (err) {
        log.error(`[Memory] Passing on a deletion failed: ${firstLine(err)}`);
      }
    }
  };
  const entries = createEntries({ files: used, gate, now, isOptedOut, makeId, forgetNotice });

  const api = {
    ...entries,
    ...createNoticeRecords({ files: used, gate, now, maxNotices }),

    /**
     * Removes expired entries from every server's file, including servers nobody has written to
     * for a long time (an expired entry is never shown, but it must not sit on disk either).
     * @returns {{checked: number, failed: number, listFailed: boolean}}  servers looked at; servers whose file could not be changed; whether the folder could not be listed
     */
    sweep() {
      // Nothing to change: commit removes what has expired, and saves only if that, or a leftover entry, changed the file.
      const { checked, failed, listFailed } = commitEverywhere(used, () => undefined);
      return { checked, failed, listFailed };
    },

    /** Forgets a server completely, its setting too (Chester has left it). @returns {boolean} whether its file is gone */
    drop(guildId) {
      erased({ guildId: String(guildId) });
      return files.drop(String(guildId));
    },

    /**
     * Drops what is still waiting to be written for a server, and writes nothing: for clearing one that holds
     * nothing yet, where there is nothing to delete but there may be a conversation on its way in.
     */
    discardWaiting(guildId) {
      erased({ guildId: String(guildId) });
    },

    /** As in memoryEntries.js; switching memory off also drops what has not been written yet. */
    setOn(guildId, on) {
      if (!on) erased({ guildId: String(guildId) });
      return entries.setOn(guildId, on);
    },

    clear(guildId) {
      erased({ guildId: String(guildId) });
      return entries.clear(guildId);
    },

    forgetMember(userId) {
      erased({ userId: String(userId) });
      return entries.forgetMember(userId);
    },

    /**
     * Calls `listener({ guildId })` or `listener({ userId })` when a server's, or a person's, memories are deleted.
     * @returns {Function} stops listening
     */
    onErase(listener) {
      erasureListeners.add(listener);
      return () => erasureListeners.delete(listener);
    },

    /** How much a server holds (expired entries are not counted). `readable` is false, and the counts zero, if its file cannot be read. */
    counts(guildId) {
      const held = api.list(guildId);
      if (held === null) return { readable: false, on: false, notes: 0, facts: 0, summaries: 0, total: 0 };
      return {
        readable: true,
        on: api.isOn(guildId),
        notes: held.filter((e) => e.kind === KIND.NOTE).length,
        facts: held.filter((e) => e.kind === KIND.FACT).length,
        summaries: held.filter((e) => e.kind === KIND.SUMMARY).length,
        total: held.length,
      };
    },

    /**
     * `enabled`: the operator's switch. `persistent`: whether memory is kept on disk (false: in memory only).
     * `unreadable`: the servers whose file could not be read when last looked at, and not yet looked at again.
     */
    health: () => ({
      enabled: Boolean(gate()),
      persistent: files.persistent,
      unreadable: files.unreadable(),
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
  shared ??= createMemory({ isOptedOut: defaultIsOptedOut });
  return shared;
}

/** For tests: forget the shared store so the next getMemory() re-reads the environment. */
function _resetShared() {
  shared = null;
}

module.exports = {
  KIND,
  KINDS,
  ADMIN_KINDS,
  LIMITS,
  REASONS,
  TTL_DAYS,
  TTL_MS,
  REMIND_DAYS,
  REMIND_MS,
  MAX_NOTICES,
  ENTRY_ID_LENGTH,
  isReminderDue,
  isEnabled,
  isEntryId,
  allForgotten,
  defaultDir,
  createMemory,
  startSweeping,
  getMemory,
  defaultIsOptedOut,
  _resetShared,
};
