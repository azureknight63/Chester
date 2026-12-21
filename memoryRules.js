/**
 * memoryRules.js
 *
 * The rules of the per-server memory that need no files and keep no state: the numbers (how long an
 * entry lives, how many are kept, how long an entry may be), the kinds and the reasons a request is
 * refused, the operator's switch, and what a valid entry, a valid privacy-notice record and a valid
 * entry text are (also what is read back from a file: nothing in a file is trusted).
 *
 * Callers use the constants and `isEnabled` through memoryStore.js, which is the door; the rest of the
 * memory files (memoryFiles.js, memoryEntries.js, memoryNotices.js) use what else is here. See
 * memoryStore.js for the rules the memory as a whole keeps.
 */

'use strict';

const engagement = require('./engagement');
const judge = require('./engagementJudge');

const DAY_MS = 24 * 60 * 60_000;
const TTL_DAYS = 90;
const TTL_MS = TTL_DAYS * DAY_MS;            // an entry is forgotten this long after it was written
const REMIND_DAYS = 90;
const REMIND_MS = REMIND_DAYS * DAY_MS;      // a member is sent the privacy notice again this long after the last time, unless they asked not to be
const MAX_NOTICES = 5000;                    // how many members' notice records one server's file keeps (the oldest go first)
const MAX_FUTURE_MS = DAY_MS;                // an entry in a file dated later than this from now is not believed (a clock gone wrong would keep it forever)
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

const SPOILER_OR_CODE_MARKS = /\|\||`/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether an entry is still held at time `t`: it expires `TTL_MS` after it was written. */
const isLive = (entry, t) => t - entry.at < TTL_MS;

/** Whether a member's privacy-notice record says a reminder is due at time `t`: not stopped, and told long enough ago. */
const isReminderDue = (notice, t) => !notice.stop && t - notice.at >= REMIND_MS;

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

/**
 * An entry as read from a file, or null if it is not one this version understands. Nothing is trusted: the
 * text must already be what `add` would have kept.
 * @param {*} raw
 * @param {Function} now  () => epoch milliseconds
 */
function readEntry(raw, now) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !ENTRY_ID.test(raw.id) || !KINDS.includes(raw.kind)) return null;
  if (!isValidAbout(raw.kind, raw.about) || !Number.isFinite(raw.at) || raw.at > now() + MAX_FUTURE_MS) return null;
  if (cleanEntryText(raw.text, raw.kind) !== raw.text) return null;
  return { id: raw.id, kind: raw.kind, text: raw.text, about: [...raw.about], at: raw.at };
}

/**
 * A notice record as read from a file, or null if it is not one this version understands.
 * @param {*} raw
 * @param {Function} now  () => epoch milliseconds
 */
function readNotice(raw, now) {
  if (!isPlainObject(raw) || !Number.isFinite(raw.at) || raw.at < 0 || raw.at > now() + MAX_FUTURE_MS) return null;
  if (raw.stop !== undefined && typeof raw.stop !== 'boolean') return null;
  return { at: raw.at, stop: raw.stop === true };
}

module.exports = {
  TTL_DAYS,
  TTL_MS,
  REMIND_DAYS,
  REMIND_MS,
  MAX_NOTICES,
  MAX_ID_ATTEMPTS,
  ID_BYTES,
  ENTRY_ID_LENGTH,
  KINDS,
  ADMIN_KINDS,
  LIMITS,
  REASONS,
  UNAVAILABLE,
  BEHAVIOURS,
  isEnabled,
  isPlainObject,
  isLive,
  isReminderDue,
  isValidAbout,
  cleanEntryText,
  readEntry,
  readNotice,
};
