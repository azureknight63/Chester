/**
 * memoryFiles.js
 *
 * Where each server's memory is kept, and the one rule for changing it: one file per server
 * (`memory/<server id>.json`), read on first use and held in memory after that, changed only through
 * `commit` (which drops what has expired, saves atomically, and undoes the change in memory if it
 * cannot be saved), and a file that cannot be read left exactly as it is. What the entries in a file
 * must look like is memoryRules.js; what is done to them, memoryEntries.js and memoryNotices.js.
 *
 * Everything that is held (the servers read so far, the ones in trouble, the ones that need rewriting)
 * belongs to the one `createServerFiles` call that made it, so each memory has its own, and nothing
 * here is shared between memories.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const engagement = require('./engagement');
const { firstLine, createComplainer } = require('./engagementLog');
const { UNAVAILABLE, isPlainObject, isLive, readEntry, readNotice } = require('./memoryRules');

const RETRY_AFTER_TROUBLE_MS = 60_000;       // a file that could not be read is looked at again after this
const MAX_FILE_BYTES = 2 * 1024 * 1024;      // far more than 200 entries need; a larger file is not one of ours
const STORE_VERSION = 1;
const PRIVATE_DIR = 0o700;                   // the folder, like the files in it, is for the bot's own user
const JSON_EXT = '.json';
const TEMP_EXT = '.tmp';

/**
 * Where the files live: `memory/` beside the app, or MEMORY_DIR (relative paths are from the app
 * folder). `MEMORY_DIR=off` keeps everything in memory only, which is for tests.
 */
function defaultDir(env = process.env, base = __dirname) {
  const configured = String(env.MEMORY_DIR ?? '').trim();
  if (configured.toLowerCase() === 'off') return null;
  return path.resolve(base, configured || 'memory');
}

const emptyServer = () => ({ version: STORE_VERSION, on: false, entries: [], notices: {} });

/** The server a file name stands for, or null if the name is not one of a server's files. */
const serverIdOfFile = (name) => {
  if (!name.endsWith(JSON_EXT)) return null;
  const id = name.slice(0, -JSON_EXT.length);
  return engagement.isSnowflake(id) ? id : null;
};

/** A file a crash left between writing and renaming: it holds a copy of a server's entries. */
const isStrayTemp = (name) => name.endsWith(TEMP_EXT) && serverIdOfFile(name.slice(0, -TEMP_EXT.length)) !== null;

/**
 * @param {object}   options
 * @param {string|null} options.dir   where to keep the files; null keeps them in memory only
 * @param {Function} options.now      () => epoch milliseconds
 * @param {object}   options.log      console-like: warn
 */
function createServerFiles({ dir, now, log }) {
  const servers = new Map();      // server id -> its loaded data (only ever a value that was read or made, never a guess)
  const troubled = new Map();     // server id -> when its file may be looked at again, while it cannot be read
  const dirty = new Set();        // servers whose file holds something that was left out of what was loaded, so it is rewritten at the next change
  const complain = createComplainer({ log });

  const fileOf = (guildId) => path.join(dir, `${guildId}${JSON_EXT}`);

  const fileProblem = (guildId, reason) => {
    troubled.set(guildId, now() + RETRY_AFTER_TROUBLE_MS);
    complain(`file:${guildId}`, `[Memory] Server ${guildId}: ${reason}. Its memory is left as it is, and counts as off until the file can be read.`, now());
    return null;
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
    const entries = parsed.entries.map((entry) => readEntry(entry, now)).filter((e) => e && !seen.has(e.id) && seen.add(e.id));
    const rawNotices = Object.entries(parsed.notices ?? {});
    const notices = {};
    for (const [userId, raw] of rawNotices) {
      const notice = engagement.isSnowflake(userId) ? readNotice(raw, now) : null;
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

  const expire = (data) => { data.entries = data.entries.filter((e) => isLive(e, now())); };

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

  /** Forgets a server completely: what is held, and its file (Chester has left it). @returns {boolean} whether its file is gone */
  function drop(guildId) {
    servers.delete(guildId);
    troubled.delete(guildId);
    dirty.delete(guildId);
    if (dir === null || !engagement.isSnowflake(guildId)) return true;
    try {
      fs.rmSync(fileOf(guildId), { force: true });
      fs.rmSync(`${fileOf(guildId)}${TEMP_EXT}`, { force: true });
      return true;
    } catch (err) {
      complain(`drop:${guildId}`, `[Memory] Server ${guildId}: its file could not be deleted (${firstLine(err)}).`, now());
      return false;
    }
  }

  /** The servers whose file could not be read when last looked at, and not yet looked at again. */
  const unreadable = () => [...troubled.keys()].filter((id) => now() < troubled.get(id));

  return { load, commit, knownServerIds, drop, unreadable };
}

module.exports = {
  defaultDir,
  createServerFiles,
};
