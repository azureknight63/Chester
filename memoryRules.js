/**
 * memoryRules.js
 *
 * The rules of the per-server memory that need no files and keep no state: the numbers (how long an
 * entry lives, how many are kept, how long an entry may be, how many due reminders are handed back at a
 * time), the kinds and the reasons a request is refused, the operator's switch, when a deletion counts as
 * complete, and what a valid entry, a valid privacy-notice record and a valid entry text are (also what is
 * read back from a file: nothing in a file is trusted).
 *
 * Callers use the constants and the small tests (`isEnabled`, `isEntryId`, `allForgotten`) through
 * memoryStore.js, which is the door; the rest of the memory files (memoryFiles.js, memoryEntries.js,
 * memoryNoticeRecords.js) use what else is here (`DAY_MS` and `DUE_NOTICES_LIMIT` among it: they are not
 * exported by the door). See memoryStore.js for the rules the memory as a whole keeps.
 */

'use strict';

const engagement = require('./engagement');
const judge = require('./engagementJudge');
const { DAY_MS } = require('./engagementLimits');

const TTL_DAYS = 90;
const TTL_MS = TTL_DAYS * DAY_MS;            // an entry is forgotten this long after it was written
const REMIND_DAYS = 90;
const REMIND_MS = REMIND_DAYS * DAY_MS;      // a member is sent the privacy notice again this long after the last time, unless they asked not to be
const MAX_NOTICES = 5000;                    // how many members' notice records one server's file keeps (the oldest go first)
const DUE_NOTICES_LIMIT = 50;                // how many due reminders `dueNotices` hands back unless asked for another number
const MAX_FUTURE_MS = DAY_MS;                // an entry in a file dated later than this from now is not believed (a clock gone wrong would keep it forever)
const MAX_ID_ATTEMPTS = 10;
const ID_BYTES = 4;
const ENTRY_ID_LENGTH = ID_BYTES * 2;        // an entry's id is this many hex digits
const ENTRY_ID = new RegExp(`^[0-9a-f]{${ENTRY_ID_LENGTH}}$`);
const MAX_TOPICS = 15;                       // topic words kept with one entry
const TOPIC = /^\p{L}[\p{L}'-]{1,28}\p{L}$/u;   // a single word of 3 to 30 letters

/** The kinds of entry, by name (use these, not the words: a misspelt word is a silently wrong comparison). */
const KIND = Object.freeze({ NOTE: 'note', FACT: 'fact', SUMMARY: 'summary' });
const KINDS = Object.freeze(Object.values(KIND));
/** The kinds an admin may see, and may delete one at a time (a member's own facts are shown only to that member, and go only with `removeOwn`, `clear` or `forgetMember`). */
const ADMIN_KINDS = Object.freeze([KIND.NOTE, KIND.SUMMARY]);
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
  chars: Object.freeze({ [KIND.NOTE]: 300, [KIND.FACT]: 200, [KIND.SUMMARY]: 500 }),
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
 * An entry. `about` is everyone whose words went into it (a fact has exactly one person).
 * @typedef {object} MemoryEntry
 * @property {string}   id
 * @property {'note'|'fact'|'summary'} kind   one of `KIND`
 * @property {string}   text
 * @property {string[]} about
 * @property {number}   at     when it was written (epoch ms)
 * @property {string}   [channel]  the channel the conversation it came from was in, which limits where it may be repeated
 * @property {string[]} [topics]   words somebody might use when speaking of the same thing (see memoryRelevance.js)
 */

/** Whether the operator has switched memory on (`MEMORY=on`, also 1, true, yes). */
function isEnabled(env = process.env) {
  return engagement.isSwitchedOn(env.MEMORY);   // the same words as for ENGAGEMENT
}

const SPOILER_OR_CODE_MARKS = /\|\||`/;

const { isPlainObject } = engagement;

/** Whether `value` is written as an entry's id is. */
const isEntryId = (value) => typeof value === 'string' && ENTRY_ID.test(value);

/**
 * Whether what `forgetMember` answered means everything is gone: every server's file was changed, and the
 * folder could be listed. Only then may anyone be told that all of it was deleted.
 */
const allForgotten = ({ failed, listFailed }) => failed === 0 && !listFailed;

/** Whether an entry is still held at time `t`: it expires `TTL_MS` after it was written. */
const isLive = (entry, t) => t - entry.at < TTL_MS;

/** Whether a member's privacy-notice record says a reminder is due at time `t`: not stopped, and told long enough ago. */
const isReminderDue = (notice, t) => !notice.stop && t - notice.at >= REMIND_MS;

/** Who an entry may list: one to 25 people, and a fact is about exactly one. */
const isValidAbout = (kind, about) => Array.isArray(about)
  && about.length >= 1
  && about.length <= LIMITS.aboutPerEntry
  && about.every(engagement.isSnowflake)
  && (kind !== KIND.FACT || about.length === 1);

/**
 * The text of an entry made safe to keep and to show: the rules for a reply (one line, no link, no
 * ping, no hidden characters, not too long), and no spoiler or code marks, which could hide
 * text from an admin or break the list it is shown in. Null if there is nothing safe to keep.
 */
function cleanEntryText(text, kind) {
  if (typeof text !== 'string') return null;
  const reply = (words) => judge.cleanReply(words, {}, { maxChars: LIMITS.chars[kind] });
  const clean = reply(text.replace(/\|\|/g, '').replace(/`/g, "'"));
  // cleanReply itself removes things (hidden characters, angle brackets, a <think> block) that can bring the two
  // halves of a mark, or of a label it takes off, together again ("|<|", "Con{}text:"). Text that still has a mark,
  // or that another cleaning would change, is refused, not stored (it would be rejected, and erased, the next time
  // the file was read).
  return clean !== null && !SPOILER_OR_CODE_MARKS.test(clean) && reply(clean) === clean ? clean : null;
}

/**
 * The topic words to keep with an entry, from whatever was offered: single lower-case words, so that no
 * number, address or sentence is carried along, each once.
 */
function cleanTopics(topics) {
  if (!Array.isArray(topics)) return [];
  const words = topics.filter((t) => typeof t === 'string').map((t) => t.trim().toLowerCase()).filter((t) => TOPIC.test(t));
  return [...new Set(words)].slice(0, MAX_TOPICS);
}

/** Whether topic words read from a file are ones `add` would have kept (or there are none). */
function areKeptTopics(topics) {
  if (topics === undefined) return true;
  const kept = cleanTopics(topics);
  return kept.length > 0 && kept.length === topics.length && kept.every((word, i) => word === topics[i]);
}

/**
 * An entry as read from a file, or null if it is not one this version understands. Nothing is trusted: the
 * text must already be what `add` would have kept.
 * @param {*} raw
 * @param {Function} now  () => epoch milliseconds
 */
function readEntry(raw, now) {
  if (!isPlainObject(raw) || !isEntryId(raw.id) || !KINDS.includes(raw.kind)) return null;
  if (!isValidAbout(raw.kind, raw.about) || !Number.isFinite(raw.at) || raw.at > now() + MAX_FUTURE_MS) return null;
  if (cleanEntryText(raw.text, raw.kind) !== raw.text) return null;
  if (raw.channel !== undefined && !engagement.isSnowflake(raw.channel)) return null;
  if (!areKeptTopics(raw.topics)) return null;
  const entry = { id: raw.id, kind: raw.kind, text: raw.text, about: [...raw.about], at: raw.at };
  if (raw.channel !== undefined) entry.channel = raw.channel;
  if (raw.topics !== undefined) entry.topics = [...raw.topics];
  return entry;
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
  DAY_MS,
  TTL_DAYS,
  TTL_MS,
  REMIND_DAYS,
  REMIND_MS,
  MAX_NOTICES,
  DUE_NOTICES_LIMIT,
  MAX_ID_ATTEMPTS,
  ID_BYTES,
  ENTRY_ID_LENGTH,
  KIND,
  KINDS,
  ADMIN_KINDS,
  LIMITS,
  REASONS,
  UNAVAILABLE,
  isEnabled,
  isEntryId,
  allForgotten,
  isPlainObject,
  isLive,
  isReminderDue,
  isValidAbout,
  cleanEntryText,
  cleanTopics,
  readEntry,
  readNotice,
};
