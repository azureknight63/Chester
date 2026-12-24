/**
 * memoryView.js
 *
 * How the memory commands (/memory, /mymemory, /forgetme, and /quiet's part) show entries and talk
 * about what exists, so that they say the same things the same way: the list of entries, the counts,
 * the one phrase that says whose entries are whose, and what is said when something goes wrong. How a
 * reply is sent (private, cut to fit, pinging nobody) is commandReply.js's business; `fit`,
 * `privateReply` and `MAX_MESSAGE_CHARS` are re-exported from there, so there is one of each.
 */

'use strict';

const policy = require('./engagementPolicy');
const { MAX_MESSAGE_CHARS, fit, privateReply } = require('./commandReply');

// Room kept in a message beside the entries: for the "...and N more" line, or for "Page 2 of 3." (what follows the lines).
const TRAILER_RESERVE = 60;

/** The longest id an admin or member may type: an id is 8 hex digits (memoryStore.ENTRY_ID_LENGTH), with room for stray spaces. */
const MAX_ID_INPUT = 32;

/**
 * The phrase for which entries a member's commands reach, to follow "that" ("everything he held that
 * came from you or from a chat you were in"). An entry lists the people whose words went into it, and
 * only those people can see it, delete it or are covered by /quiet. Someone who is merely named in a
 * chat they were not in is not listed, and the commands must not say otherwise.
 */
const CAME_FROM_YOU = 'came from you or from a chat you were in';

/** Said by /forgetme and /quiet: what their promise does not reach. */
const NAMED_ONLY = 'A note or summary from a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.';

const CANNOT_READ = 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.';
const CANNOT_CHANGE = 'I could not change that just now, so nothing was changed. Please try again later.';

/** Said by /memory remove when the id is a member's own fact, which an admin does not pick out one by one (memoryStore refuses it). */
const ADMIN_CANNOT_REMOVE = 'That is a member\'s own fact: they can delete it with /mymemory forget, or you can delete everything with /memory clear.';

/**
 * What a memory command says when it failed in a way nobody planned for. A command that only reads
 * (`readOnly` holds those subcommands) changed nothing, so it says it could not read; any other says it
 * could not change anything.
 * @param {Set<string>} readOnly
 * @param {string|undefined} subcommand  undefined when it could not even be read
 */
const failedText = (readOnly, subcommand) => (readOnly.has(subcommand) ? CANNOT_READ : CANNOT_CHANGE);

/**
 * What a memory command says when the store refused a change (a result with `ok: false`): what `known`
 * has for the reason, and for any other reason, or none, that nothing was changed. A reason itself is
 * never shown to anyone.
 * @param {{ok: false, reason?: string}} result
 * @param {Object<string, string>} [known]  reason -> what to say for it
 */
const refusedText = (result, known = {}) => (Object.hasOwn(known, result.reason) ? known[result.reason] : CANNOT_CHANGE);

/** The day of `at` (epoch ms) as 2026-06-01, in UTC. */
const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

/**
 * How an entry starts, in the one shape every place that shows one uses: its id, then in brackets its kind and
 * the day it was kept (the day is left out where it is not known, or where `dated` is false).
 *   - by default, for a reply: the id as code, the day as a Discord timestamp, which each reader sees in their
 *     own calendar and language (`<t:1780315200:d>`), with the words around it as they were;
 *   - `plain`, for where Discord shows no markup (a suggestion, a menu): the id as it is, the day as 2026-06-01.
 * @param {{id: string, kind: string, at?: number}} e
 * @param {{plain?: boolean, dated?: boolean}} [options]
 */
function entryHead(e, { plain = false, dated = true } = {}) {
  const id = plain ? e.id : `\`${e.id}\``;
  if (!dated || !Number.isFinite(e.at)) return `${id} (${e.kind})`;
  const day = plain ? dayOf(e.at) : `<t:${Math.floor(e.at / 1000)}:d>`;
  return `${id} (${e.kind}, ${day})`;
}

/** One line: `id` (kind, date) text. */
const entryLine = (e) => `${entryHead(e)} ${e.text}`;

/** The same in plain text, for the suggestions of /memory remove (Discord shows no markup there): `id (kind, 2026-06-01) text`. */
const entryLabel = (e) => `${entryHead(e, { plain: true })} ${e.text}`;

/**
 * Entries as a list for a reply: as many whole entries as fit (leaving `reserve` characters for
 * whatever the caller adds after it), then how many were left out. The text of an entry is
 * already one plain line (see memoryStore), so it cannot break the list. `shown` is the entries that
 * are in the text, newest first as they were given: what a menu to pick one of them must offer.
 * @param {{id: string, kind: string, text: string, at: number}[]} entries
 * @param {{reserve?: number}} [options]
 * @returns {{ shown: object[], text: string }}
 */
function firstPage(entries, { reserve = 0 } = {}) {
  const [shown] = pagesOf(entries, { reserve });
  const lines = shown.map(entryLine);
  if (shown.length < entries.length) lines.push(`...and ${entries.length - shown.length} more not shown here.`);
  return { shown, text: lines.join('\n') };
}

/** The text of firstPage, for a caller that needs nothing else. */
const formatEntries = (entries, options) => firstPage(entries, options).text;

/**
 * Entries cut into pages that each fit in a reply with `reserve` characters to spare and room for a
 * "Page 2 of 3." line. The budget is measured on the lines as sent, date markup included, so a longer
 * date does not push a page past what Discord takes. An entry too long for any page has a page of its own
 * (and is cut by fit when it is sent).
 * @returns {object[][]} at least one page (an empty one when there are no entries)
 */
function pagesOf(entries, { reserve = 0 } = {}) {
  const budget = MAX_MESSAGE_CHARS - reserve - TRAILER_RESERVE;
  const pages = [[]];
  let used = 0;
  for (const entry of entries) {
    const size = entryLine(entry).length + 1;
    const page = pages[pages.length - 1];
    if (page.length > 0 && used + size > budget) {
      pages.push([entry]);
      used = size;
    } else {
      page.push(entry);
      used += size;
    }
  }
  return pages;
}

/** `page` (counted from 0, however it came: a number, a text, nothing) brought within the `pages` there are. */
const clampPage = (page, pages) => Math.min(Math.max(0, Math.trunc(Number(page) || 0)), pages - 1);

/**
 * One page of entries as a reply's text: the lines, then "Page 2 of 3." when there is more than one.
 * `page` is counted from 0 and brought within range (the list may have shrunk since it was shown).
 * @returns {{ text: string, page: number, pages: number }}
 */
function pageText(entries, page, { reserve = 0 } = {}) {
  const pages = pagesOf(entries, { reserve });
  const at = clampPage(page, pages.length);
  const lines = pages[at].map(entryLine);
  if (pages.length > 1) lines.push(`Page ${at + 1} of ${pages.length}.`);
  return { text: lines.join('\n'), page: at, pages: pages.length };
}

const PLURALS = { summary: 'summaries', entry: 'entries' };

/** "3 notes", "1 fact", "0 summaries", "2 entries". */
const countOf = (n, noun) => policy.plural(n, noun, PLURALS[noun]);

module.exports = {
  MAX_MESSAGE_CHARS,
  MAX_ID_INPUT,
  CAME_FROM_YOU,
  NAMED_ONLY,
  CANNOT_READ,
  CANNOT_CHANGE,
  ADMIN_CANNOT_REMOVE,
  fit,
  privateReply,
  failedText,
  refusedText,
  dayOf,
  entryHead,
  entryLine,
  entryLabel,
  firstPage,
  formatEntries,
  pagesOf,
  pageText,
  countOf,
};
