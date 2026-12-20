/**
 * memoryView.js
 *
 * How the memory commands show entries and talk about what exists. No Discord objects here: it is
 * only text, so the three commands (/memory, /mymemory, /forgetme) say the same things the same way.
 */

'use strict';

const MAX_REPLY_CHARS = 2000;   // Discord refuses a longer message outright
const MAX_LISTED = 15;          // entries shown in one reply
const ELLIPSIS = '…';

/** A reply cut to what Discord accepts. */
const fit = (text) => (text.length <= MAX_REPLY_CHARS ? text : `${text.slice(0, MAX_REPLY_CHARS - 1)}${ELLIPSIS}`);

const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

/** One line: `id` (kind, date) text. */
const entryLine = (e) => `\`${e.id}\` (${e.kind}, ${dayOf(e.at)}) ${e.text}`;

/**
 * Entries as a list for a reply, at most MAX_LISTED, and how many were left out. The text is
 * already one plain line (see memoryStore), so it cannot break the list.
 * @param {{id: string, kind: string, text: string, at: number}[]} entries
 * @returns {string}
 */
function formatEntries(entries) {
  const shown = entries.slice(0, MAX_LISTED).map(entryLine);
  if (entries.length > MAX_LISTED) shown.push(`...and ${entries.length - MAX_LISTED} more.`);
  return shown.join('\n');
}

const PLURALS = { summary: 'summaries', entry: 'entries' };

/** "3 notes", "1 fact", "0 summaries", "2 entries". */
const countOf = (n, kind) => `${n} ${n === 1 ? kind : (PLURALS[kind] ?? `${kind}s`)}`;

module.exports = { MAX_REPLY_CHARS, MAX_LISTED, fit, entryLine, formatEntries, countOf };
