/**
 * engagementWelcomed.js
 *
 * The record of who was welcomed when: what the greeter (engagementGreeter.js) asks before it names someone,
 * and what lets a welcome outlast a restart (the greeter's "late path"). It is kept in memory and, when the
 * settings are kept on disk, in a file beside them (engagement.json -> engagement.welcomed.json) that holds a
 * server id, a member id and a time per welcome, and nothing else. The file is read once and rewritten whole.
 *
 * `since` is when the record began to be kept: a member who joined before that may have been welcomed by a run
 * that did not write it down. It moves up when the cap has to forget the oldest welcome, so that nobody whose
 * welcome was forgotten can look new. Everything fails closed, because a missed welcome is better than a second
 * one: whenever the record cannot be trusted there is no late path at all (`coversJoin` is false), though the
 * greeter goes on welcoming people as they join.
 *
 *   - No file (the settings are kept in memory only): nothing outlasts a restart, so `since` stays unset.
 *   - `unreadable`: the file exists but could not be read (permission, a busy disk). It is left exactly as it is,
 *     never written over, and the late path is off for the rest of the run.
 *   - `unsaved`: a write failed, so the file may lack welcomes that were posted. The file is removed (deleting
 *     works on a full disk), so that after a restart there is none, `since` is the restart time, and the late
 *     path fails closed; the next write that succeeds rewrites the whole record and clears this.
 *   - A file that is there but cannot be understood (damaged, too large, another version, the wrong shape) is
 *     started afresh with `since` now, and said so in the log.
 *
 * The file is checked as it is read: entries from the future (beyond the clock margin) and expired ones are
 * dropped, and the file written back if anything was. It is also swept once an hour while the bot runs, so that an
 * id does not stay on disk much past KEEP_WELCOMED_MS (about three days) for want of a new welcome to rewrite it.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const engagement = require('./engagement');
const { CLOCK_SKEW_MS } = require('./engagementJoins');
const { HOUR_MS } = require('./engagementLimits');
const { firstLine } = require('./engagementLog');

// How many welcomes are remembered at most. One server can add 500 an hour (everyone present is recorded: 50 waiting,
// MAX_WAITING, times 10 posts, MAX_WELCOMES_PER_HOUR, engagementGreeter.js), so a raid that goes on can fill this before
// anything expires. When the oldest has to go, `since` moves up to its time, so that nobody whose welcome was forgotten
// can be welcomed again.
const MAX_WELCOMED_KEPT = 20_000;
const WELCOMED_FILE_VERSION = 1;
const MAX_FILE_BYTES = 4 * 1024 * 1024;   // a full record is about a megabyte: a larger file is not one of ours
const SWEEP_EVERY_MS = HOUR_MS;           // how often the record is looked through for welcomes that have expired
const KEY_PATTERN = /^\d+:\d+$/;          // "<server id>:<member id>"
const UNREADABLE = Symbol('unreadable');   // what readSaved gives when the file is there and could not be read...
const NOTHING = Symbol('nothing');         // ...and when there is nothing in it to use (it is not there, is too large, or is not JSON)

/** Where the record is kept: beside the settings file (engagement.json -> engagement.welcomed.json), or nowhere. */
function welcomedFileFor(settingsFile) {
  if (!settingsFile) return null;
  const { dir, name } = path.parse(settingsFile);
  return path.join(dir, `${name}.welcomed.json`);
}

/** Whether what was read is a record of this version, with a `since` that can be believed and a table of welcomes. */
function isUsableRecord(saved, t) {
  if (!saved || typeof saved !== 'object' || saved.version !== WELCOMED_FILE_VERSION) return false;
  if (!Number.isFinite(saved.since) || saved.since > t + CLOCK_SKEW_MS) return false;
  return Boolean(saved.welcomed) && typeof saved.welcomed === 'object' && !Array.isArray(saved.welcomed);
}

/** Whether a welcome made at `when` has been remembered long enough at time `t`. */
const isExpired = (when, t, keepMs) => t - when >= keepMs;

/** Whether one saved welcome is believed and still wanted at `t`: a well-formed key, a time that is not from the future, and not expired. */
const isKeptEntry = (key, when, t, keepMs) => KEY_PATTERN.test(key) && Number.isFinite(when) && when <= t + CLOCK_SKEW_MS && !isExpired(when, t, keepMs);

/**
 * @param {object}   options
 * @param {string|null} options.file   where to keep the record on disk; null keeps it in memory only
 * @param {Function} options.now       () => epoch milliseconds
 * @param {object}   options.log       console-like: error
 * @param {number}   options.keepMs    how long a welcome is remembered
 * @param {number}   [options.maxKept] how many welcomes to remember at most (the tests make it small)
 */
function createWelcomedRecord({ file, now, log, keepMs, maxKept = MAX_WELCOMED_KEPT }) {
  // Both maps are in the order the welcomes were noted. That is time order unless the clock was stepped back, when an
  // entry may sit behind a younger one and go a little late; the hourly sweep looks at every entry, so none is kept for good.
  const at = new Map();         // "<server id>:<member id>" -> when welcomed
  const replaced = new Map();   // the same keys -> the time an earlier welcome had, for a welcome noted again over it
  let since = null;
  let loaded = false;
  let unreadable = false;
  let unsaved = false;
  let sweptAt = -Infinity;

  const keyOf = (guildId, id) => `${guildId}:${id}`;
  const trusted = () => Boolean(file) && !unreadable && !unsaved;   // there is a record on disk, and it is sound
  const drop = (key) => { at.delete(key); replaced.delete(key); };

  function save() {
    if (!file || unreadable) return;   // what could not be read is left as it is: the record in memory is not a reason to replace it
    try {
      engagement.writeFileAtomically(file, JSON.stringify({ version: WELCOMED_FILE_VERSION, since, welcomed: Object.fromEntries(at) }));
      unsaved = false;
    } catch (err) {
      engagement.removeQuietly(file);   // see the header
      if (!unsaved) log.error('[Engagement] The record of welcomes could not be saved, so it is removed and members seen after a restart are not welcomed until it can be saved again:', firstLine(err));
      unsaved = true;
    }
  }

  /** What the file holds, as parsed (whatever JSON it is), or NOTHING, or UNREADABLE. */
  function readSaved() {
    let text;
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) {
        log.error('[Engagement] The record of welcomes is larger than any record could be, so it is not read; it is started afresh.');
        return NOTHING;
      }
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return NOTHING;
      log.error('[Engagement] The record of welcomes could not be read, so it is left as it is and members seen after a restart are not welcomed:', firstLine(err));
      return UNREADABLE;
    }
    try {
      return JSON.parse(engagement.withoutBom(text));
    } catch {
      log.error('[Engagement] The record of welcomes could not be understood; it is started afresh.');
      return NOTHING;
    }
  }

  /** Reads the record (once), and writes it back at once if it was started afresh or anything in it was dropped. */
  function load() {
    if (loaded) return;
    loaded = true;
    if (!file) return;
    const t = now();
    const saved = readSaved();
    if (saved === UNREADABLE) {
      unreadable = true;
      return;
    }
    const usable = isUsableRecord(saved, t);
    if (saved !== NOTHING && !usable) log.error('[Engagement] The record of welcomes is not in a form this version understands; it is started afresh.');
    since = usable ? saved.since : t;
    let dropped = false;
    if (usable) {
      const entries = Object.entries(saved.welcomed);
      const kept = entries.filter(([key, when]) => isKeptEntry(key, when, t, keepMs));
      dropped = kept.length < entries.length;
      for (const [key, when] of kept.sort((a, b) => a[1] - b[1])) at.set(key, when);
    }
    if (!usable || dropped) save();   // so that `since` is fixed from now on, and nothing that has expired is left on disk
  }

  /** Drops the welcomes that have expired, oldest first, and the oldest beyond the cap. */
  function prune(t) {
    for (const [key, when] of at) {
      if (!isExpired(when, t, keepMs)) break;   // oldest first: the rest are younger
      drop(key);
    }
    while (at.size > maxKept) {
      const [key, when] = at.entries().next().value;
      drop(key);
      since = Math.max(since ?? when, when);
    }
  }

  return {
    /** Reads the record now, so that `since` is when the greeter started, not when it is first asked something. */
    begin: load,

    /** Whether they were welcomed less than `ms` before `t`. */
    within(guildId, id, t, ms) {
      load();
      const when = at.get(keyOf(guildId, id));
      return when !== undefined && t - when < ms;
    },

    /** Notes that they are being welcomed now, and writes it down. */
    add(guildId, ids, t) {
      load();
      for (const id of ids) {
        const key = keyOf(guildId, id);
        const was = at.get(key);
        at.delete(key);   // so that it counts as the newest
        at.set(key, t);
        if (was !== undefined) replaced.set(key, was);
      }
      prune(t);
      save();
    },

    /**
     * Takes back what `add` noted at `whenAdded`, for a welcome that was not posted after all: a member welcomed before
     * has that welcome back, not none. The time is the token: a welcome noted again since is not touched.
     */
    forget(guildId, ids, whenAdded) {
      load();
      let changed = false;
      for (const id of ids) {
        const key = keyOf(guildId, id);
        if (at.get(key) !== whenAdded) continue;
        const was = replaced.get(key);
        drop(key);
        if (was !== undefined) at.set(key, was);   // at the end of the Map though older: see the top of this function
        changed = true;
      }
      if (changed) save();
    },

    /** Once an hour: lets go of every welcome that has expired, and writes the record again if there were any, or if the last write failed. */
    sweep(t) {
      load();
      if (t - sweptAt < SWEEP_EVERY_MS) return;
      sweptAt = t;
      let dropped = false;
      for (const [key, when] of at) {
        if (!isExpired(when, t, keepMs)) continue;
        drop(key);
        dropped = true;
      }
      if (dropped || unsaved) save();   // a write that failed for a passing reason is made good here, not only by the next welcome
    },

    /**
     * Whether a member seen after a restart may be welcomed: the record is on disk and sound, and they joined after it
     * began (by the clock margin, since the clock it began by may be a little ahead of Discord's).
     */
    coversJoin(joinedAt) {
      load();
      // `since` is not enough: the cap moves it up whether or not there is a record on disk to rely on.
      return trusted() && Number.isFinite(since) && joinedAt >= since + CLOCK_SKEW_MS;
    },

    /** For the tests. */
    status() {
      load();
      return { since, kept: at.size, trouble: !trusted() };
    },
  };
}

module.exports = {
  MAX_WELCOMED_KEPT,
  WELCOMED_FILE_VERSION,
  welcomedFileFor,
  createWelcomedRecord,
};
