/**
 * memoryEntries.js
 *
 * The methods of a memory that work on what it holds: switching it on for a server, adding an entry
 * (which is where an identical one is only renewed and the caps push the oldest out), listing, recalling,
 * and the four ways an entry is deleted (an admin's `remove`, a member's `removeOwn`, `clear`, and
 * `forgetMember`, which also deletes the record of when the person was last sent the privacy notice, so
 * that nothing about them is kept: how a record is deleted is memoryNoticeRecords.js's `forgetNotice`, handed
 * in by `createMemory` so that this file need not require that one). memoryStore.js puts them in the memory
 * `createMemory` returns; the files they change are kept by memoryFiles.js, and what an entry may be is
 * memoryRules.js.
 *
 * Whoever holds a copy of what is about to be deleted is told by `createMemory` (memoryStore.js), which wraps
 * the methods here that delete in bulk (`setOn` off, `clear`, `forgetMember`). A new one needs the same there.
 */

'use strict';

const engagement = require('./engagement');
const {
  KIND, KINDS, ADMIN_KINDS, LIMITS, REASONS, MAX_ID_ATTEMPTS,
  isLive, isValidAbout, cleanEntryText, cleanTopics,
} = require('./memoryRules');
const { commitEverywhere } = require('./memoryFiles');

/** The most of each kind that a server keeps; for a fact, the most about one member. */
const KEPT = Object.freeze({ [KIND.NOTE]: LIMITS.notes, [KIND.SUMMARY]: LIMITS.summaries, [KIND.FACT]: LIMITS.factsPerMember });

const copy = (e) => ({ ...e, about: [...e.about], ...(e.topics && { topics: [...e.topics] }) });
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

const sameEntry = (e, kind, text, about, channel) => e.kind === kind && e.text === text && e.channel === channel
  && e.about.length === about.length && about.every((id) => e.about.includes(id));

/**
 * @param {object}   options
 * @param {Pick<import('./memoryFiles').ServerFiles, 'load'|'commit'|'knownServerIds'>} options.files   what this part uses of what createServerFiles made for this memory
 * @param {Function} options.gate         () => boolean, the operator's switch
 * @param {Function} options.now          () => epoch milliseconds
 * @param {Function} options.isOptedOut   (userId) => boolean
 * @param {Function} options.makeId       () => an entry id
 * @param {(data: import('./memoryFiles').ServerData, userId: string) => boolean} options.forgetNotice   deletes a person's privacy-notice record from a server's data (memoryNoticeRecords.js's); `forgetMember` needs it
 */
function createEntries({ files, gate, now, isOptedOut, makeId, forgetNotice }) {
  const { load, commit } = files;

  function newId(data) {
    for (let i = 0; i < MAX_ID_ATTEMPTS; i++) {
      const id = makeId();
      if (!data.entries.some((e) => e.id === id)) return id;
    }
    throw new Error('could not make a unique entry id');
  }

  return {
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
     * @param {{kind: string, text: string, about: string[], channel?: string, topics?: string[]}} entry  `about`: everyone whose words
     *   went into it; `channel`: where the conversation was, if it came from one; `topics`: words for finding it again (see cleanTopics)
     * @returns {{ok: true, entry: import('./memoryRules').MemoryEntry, renewed: boolean} | {ok: false, reason: 'off'|'opted-out'|'invalid'|'unavailable'}}
     */
    add(guildId, { kind, text, about, channel, topics } = {}) {
      const id = String(guildId);
      if (!engagement.isSnowflake(id) || !KINDS.includes(kind) || !Array.isArray(about)) return { ok: false, reason: REASONS.INVALID };
      if (channel !== undefined && !engagement.isSnowflake(channel)) return { ok: false, reason: REASONS.INVALID };
      const people = [...new Set(about.map(String))];
      // Every entry lists someone, or /forgetme and /quiet could never find it.
      if (!isValidAbout(kind, people)) return { ok: false, reason: REASONS.INVALID };
      if (!gate()) return { ok: false, reason: REASONS.OFF };
      if (people.some((person) => isOptedOut(person))) return { ok: false, reason: REASONS.OPTED_OUT };
      const clean = cleanEntryText(text, kind);
      if (!clean) return { ok: false, reason: REASONS.INVALID };
      const words = cleanTopics(topics);
      const result = commit(id, (data) => {
        if (!data.on) return { ok: false, reason: REASONS.OFF };
        const held = data.entries.find((e) => sameEntry(e, kind, clean, people, channel));
        if (held) {
          held.at = now();
          if (words.length) held.topics = words;
          return { ok: true, entry: copy(held), renewed: true };
        }
        const entry = {
          id: newId(data), kind, text: clean, about: people, at: now(),
          ...(channel === undefined ? {} : { channel }), ...(words.length ? { topics: words } : {}),
        };
        data.entries.push(entry);
        dropOldest(data, (e) => e.kind === kind && (kind !== KIND.FACT || involves(e, people[0])), KEPT[kind]);
        dropOldest(data, () => true, LIMITS.entriesPerServer);
        return { ok: true, entry: copy(entry), renewed: false };
      });
      return result.ok ? result.value : result;
    },

    /**
     * What is held for a server, newest first, whatever the switches say (for showing and deleting).
     * @param {string} guildId
     * @param {{kind?: string, userId?: string}} [filter]  only this kind; only entries listing this person
     * @returns {import('./memoryRules').MemoryEntry[]|null}  null if the server's file cannot be read (so "nothing held" is never said of it)
     */
    list(guildId, { kind, userId } = {}) {
      const data = load(String(guildId));
      if (!data) return null;
      return newestFirst(data.entries
        .filter((e) => isLive(e, now()) && (kind === undefined || e.kind === kind) && (userId === undefined || involves(e, String(userId)))))
        .map(copy);
    },

    /**
     * What may be put in front of the model for a reply: this server's notes and summaries, and the facts about
     * `userIds` (the people in the conversation), newest first, at most `limit`; nothing that lists anyone who has opted out.
     * Empty unless memory is on, and whenever anything is in doubt.
     * This does not look at where an entry came from: a caller that puts these in front of the model must also
     * apply the channel rule (`mayRepeat` in memoryRecall.js), or a closed channel's words are repeated elsewhere.
     * @returns {import('./memoryRules').MemoryEntry[]}
     */
    recall(guildId, { userIds = [], limit = LIMITS.recall } = {}) {
      const id = String(guildId);
      if (!gate() || limit < 1) return [];
      const data = load(id);
      if (!data?.on) return [];
      const present = new Set(userIds.map(String));
      return newestFirst(data.entries
        .filter((e) => isLive(e, now())
          && (e.kind !== KIND.FACT || present.has(e.about[0]))
          && !e.about.some((person) => isOptedOut(person))))
        .slice(0, limit)
        .map(copy);
    },

    /**
     * Deletes one entry of a server (an admin's act, /memory remove). Only an entry of a kind in `ADMIN_KINDS`
     * goes. An id that names a member's own fact is refused with 'not-allowed' and deletes nothing: that fact
     * goes with `removeOwn`, `clear` or `forgetMember`.
     * @returns {{ok: true, removed: boolean}|{ok: false, reason: 'not-allowed'|'unavailable'}}  removed: whether there was such an entry
     */
    remove(guildId, entryId) {
      const result = commit(String(guildId), (data) => {
        const held = data.entries.find((e) => e.id === entryId);
        if (!held) return { ok: true, removed: false };
        // The refusal tells the caller that a fact with this id exists, which an admin cannot list. That is accepted on
        // purpose: ids are random (32 bits) and the command is rate limited, and the check this replaced said the same.
        if (!ADMIN_KINDS.includes(held.kind)) return { ok: false, reason: REASONS.NOT_ALLOWED };
        return { ok: true, removed: deleteWhere(data, (e) => e === held) > 0 };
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
     * Deletes every entry that lists a person, in every server, and the record of when they were last sent the privacy notice.
     * @returns {{removed: number, failed: number, listFailed: boolean}}  entries deleted; servers whose file could not be changed; whether the folder could not be listed (so some servers may not have been looked at)
     */
    forgetMember(userId) {
      const who = String(userId);
      const { values, failed, listFailed } = commitEverywhere(files, (data) => {
        forgetNotice(data, who);   // the note of when they were last told goes too: nothing about them is kept
        return deleteWhere(data, (e) => involves(e, who));
      });
      return { removed: values.reduce((sum, n) => sum + n, 0), failed, listFailed };
    },
  };
}

module.exports = {
  createEntries,
};
