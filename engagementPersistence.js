/**
 * engagementPersistence.js
 *
 * The settings file on disk, and what is done when it cannot be trusted. writeDurably is the crash-safe
 * write, and writeFileAtomically the whole of replacing a file with it (a flushed temporary file, then a rename).
 * createSettingsFile is the document behind the store: read on first use, written atomically, a
 * damaged file kept aside before anything is written over it, every change refused (and opt-outs counted
 * as in force) while the file cannot be read, and a change that could not be saved undone. It knows the
 * shape of the document (the servers, and the list of opt-outs: see engagementRecords.js) and keeps the
 * opt-outs as a Set for the per-message lookup, but not what a setting means: that is engagementStore.js.
 *
 * Outside the store these are used too, through engagement.js: by engagementWelcomed.js (writeFileAtomically,
 * removeQuietly and withoutBom), memoryFiles.js (writeFileAtomically and removeQuietly) and dailyQuotes.js
 * (writeFileAtomically).
 */

'use strict';

const fs = require('fs');
const { ERROR_CODES } = require('./engagementConfig');
const { emptyData, fromSaved, salvageOptOut } = require('./engagementRecords');

const STORE_VERSION = 1;   // written for a future migration; nothing reads it yet
const OWNER_ONLY = 0o600;  // the settings file is for the bot's own user
const RETRY_AFTER_TROUBLE_MS = 5000;   // how long an unreadable file is left alone before looking again

function saveError(cause) {
  const err = new Error('Could not save the engagement settings.', { cause });
  err.code = ERROR_CODES.SAVE;
  return err;
}

/** The text without the byte-order mark a Windows editor puts at the start of a file. */
const withoutBom = (text) => text.replace(/^\uFEFF/, '');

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

/**
 * Replaces `file` with `text` so that a crash leaves the old file or the new one, never half of either: the text is written
 * durably to `<file>.tmp` and renamed over it. Throws if it cannot, and leaves no temporary file behind.
 */
function writeFileAtomically(file, text) {
  const tmp = `${file}.tmp`;
  try {
    writeDurably(tmp, text);
    fs.renameSync(tmp, file);
  } catch (err) {
    removeQuietly(tmp);
    throw err;
  }
}

/**
 * The settings of one file. Nothing is read until the first call that needs them.
 *
 * @param {object} [options]
 * @param {string|null} [options.file]     Where to persist; null, or left out, keeps it in memory only.
 * @param {object}      [options.log]      console-like: only error() is used. Defaults to console.
 * @param {number}      [options.retryMs]  How long (ms) to leave an unreadable file alone before looking again. Defaults to 5000.
 * @returns {{
 *   load: function(): object,                    the settings (the file is read here, on first use)
 *   commit: function(function(object): *): *,    runs a change on them and saves it; undoes it and throws if it cannot
 *   problem: function(): (string|null),          why they cannot be trusted or written right now, if so
 *   recoveredFrom: function(): (string|null),    where a damaged file, or a copy of a partly understood one, was kept
 *   optOutIds: function(): (Set<string>|null),   the opt-outs as a Set, for the per-message lookup; see below
 *   persistent: boolean,                         false when the settings are kept in memory only
 * }}
 *
 * optOutIds() is null whenever there are no settings to answer from: before load() has read them, and while
 * they cannot be trusted (problem() is set). The caller must treat null as "everyone has opted out", never
 * as "nobody has". Otherwise it is the live Set the lookup is kept in, rebuilt after every change: read it,
 * do not change it, and do not keep it across a change.
 */
function createSettingsFile({ file = null, log = console, retryMs = RETRY_AFTER_TROUBLE_MS } = {}) {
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

  /** Keeps the file that could not be fully understood: moved away (nothing in it can be used) or copied (something can). */
  const keepAside = (move) => {
    const aside = `${file}.corrupt-${Date.now()}`;
    if (move) fs.renameSync(file, aside);
    else fs.copyFileSync(file, aside);
    return aside;
  };

  /** Atomic write: a flushed temporary file, then a rename. Throws if it cannot. */
  const persist = () => {
    if (!file) return;
    // The opt-outs go first: if the file is ever cut short, the part that matters most is the part most likely
    // to be whole (salvageOptOut reads them from a file that is no longer valid JSON).
    const { optOut, ...rest } = data;
    writeFileAtomically(file, JSON.stringify({ version: STORE_VERSION, optOut, ...rest }, null, 2));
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
      const recovered = salvageOptOut(text);
      // With opt-outs to carry over, the damaged file is copied, not moved: it stays where it is until the atomic save below
      // has replaced it, so a save that fails (a full disk) does not leave the next start with no file and no opt-outs.
      const move = recovered.length === 0;
      let aside;
      try {
        aside = keepAside(move);
      } catch (asideError) {
        return refuse(move ? 'move' : 'copy', `${file} is not valid JSON and could not be ${move ? 'moved' : 'copied'} aside (${asideError.message})`, 'that is fixed');
      }
      recoveredFrom = aside;
      setData({ ...emptyData(), optOut: recovered });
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

  return {
    load,
    commit,
    problem: () => trouble,
    recoveredFrom: () => recoveredFrom,
    // null while there is nothing to answer from: trouble only exists while data is null (see the invariant above)
    optOutIds: () => (data === null ? null : (optOutSet ??= new Set(data.optOut))),
    persistent: Boolean(file),   // the same test persist() and load() make: no file name (null, '') is memory only
  };
}

module.exports = {
  writeDurably,
  writeFileAtomically,
  removeQuietly,
  withoutBom,
  createSettingsFile,
};
