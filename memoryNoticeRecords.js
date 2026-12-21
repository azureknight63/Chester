/**
 * memoryNoticeRecords.js
 *
 * The record of who was sent the privacy notice, kept beside a server's entries in its file: when each
 * member was last told, and whether they asked not to be reminded. This is the record only: it is NOT the
 * notifier (memoryNotice.js sends the notice and decides who is sent it, and uses these methods to know).
 * That is bookkeeping, not memory: `/memory clear` leaves it, but it goes with the server (`drop`) and
 * with the person (`forgetMember`), and is capped per server.
 *
 * These are the methods of a memory that work on those records; memoryStore.js puts them in the memory
 * `createMemory` returns. What a record must look like when it is read back is memoryRules.js.
 * `forgetNotice` is the one place that knows how a record is deleted: `removeNotice` uses it here, and
 * `forgetMember` (memoryEntries.js, which deletes everything about a person) is handed it by `createMemory`
 * rather than requiring this file.
 */

'use strict';

const engagement = require('./engagement');
const { REASONS, UNAVAILABLE, DUE_NOTICES_LIMIT, isReminderDue } = require('./memoryRules');

/**
 * Removes one person's record from a server's data.
 * @param {import('./memoryFiles').ServerData} data
 * @param {string} who   a user id, already a string
 * @returns {boolean} whether there was a record
 */
function forgetNotice(data, who) {
  const had = Object.hasOwn(data.notices, who);
  delete data.notices[who];
  return had;
}

/**
 * @param {object}   options
 * @param {Pick<import('./memoryFiles').ServerFiles, 'load'|'commit'|'knownServerIds'>} options.files   what this part uses of what createServerFiles made
 * @param {Function} options.gate         () => boolean, the operator's switch
 * @param {Function} options.now          () => epoch milliseconds
 * @param {number}   options.maxNotices   how many privacy-notice records one server keeps (`createMemory` passes MAX_NOTICES unless it is given another number)
 */
function createNoticeRecords({ files, gate, now, maxNotices }) {
  const { load, commit, knownServerIds } = files;

  /** Whether a person has asked, in any server whose file can be read, not to be reminded. */
  function stoppedAnywhere(who) {
    for (const guildId of knownServerIds().ids) if (load(guildId)?.notices[who]?.stop === true) return true;
    return false;
  }

  return {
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
     * records go when a server has more than `maxNotices` (MAX_NOTICES unless `createMemory` was given another number).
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
      const result = commit(String(guildId), (data) => forgetNotice(data, who));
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
  };
}

module.exports = {
  createNoticeRecords,
  forgetNotice,
};
