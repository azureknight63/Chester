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

const MORE_LINE_RESERVE = 60;     // room kept for the "...and N more" line

/**
 * The phrase for which entries a member's commands reach, to follow "that" ("everything he held that
 * came from you or from a chat you were in"). An entry lists the people whose words went into it, and
 * only those people can see it, delete it or are covered by /quiet. Someone who is merely named in a
 * chat they were not in is not listed, and the commands must not say otherwise.
 */
const CAME_FROM_YOU = 'came from you or from a chat you were in';

/** Said by /forgetme and /quiet: what their promise does not reach. */
const NAMED_ONLY = 'A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.';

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

const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

/** One line: `id` (kind, date) text. */
const entryLine = (e) => `\`${e.id}\` (${e.kind}, ${dayOf(e.at)}) ${e.text}`;

/**
 * Entries as a list for a reply: as many whole entries as fit (leaving `reserve` characters for
 * whatever the caller adds after it), then how many were left out. The text of an entry is
 * already one plain line (see memoryStore), so it cannot break the list.
 * @param {{id: string, kind: string, text: string, at: number}[]} entries
 * @param {{reserve?: number}} [options]
 * @returns {string}
 */
function formatEntries(entries, { reserve = 0 } = {}) {
  const budget = MAX_MESSAGE_CHARS - reserve - MORE_LINE_RESERVE;
  const lines = [];
  let used = 0;
  for (const entry of entries) {
    const line = entryLine(entry);
    if (used + line.length + 1 > budget) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length < entries.length) lines.push(`...and ${entries.length - lines.length} more not shown here.`);
  return lines.join('\n');
}

const PLURALS = { summary: 'summaries', entry: 'entries' };

/** "3 notes", "1 fact", "0 summaries", "2 entries". */
const countOf = (n, noun) => policy.plural(n, noun, PLURALS[noun]);

module.exports = {
  MAX_MESSAGE_CHARS,
  CAME_FROM_YOU,
  NAMED_ONLY,
  CANNOT_READ,
  CANNOT_CHANGE,
  ADMIN_CANNOT_REMOVE,
  fit,
  privateReply,
  failedText,
  refusedText,
  entryLine,
  formatEntries,
  countOf,
};
