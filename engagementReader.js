/**
 * engagementReader.js
 *
 * Reading a channel for a look: the last dozen messages (one REST call), as the model will be
 * shown them. Only people's messages, nothing from anybody who opted out, nothing addressed to
 * Chester, and every id in the text turned into a name or hidden. Nothing is written anywhere, and
 * nothing about what was said is kept past the look.
 */

'use strict';

const chatContext = require('./chatContext');
const { isAddressed, isPerson, isNewer, newestMessage, newestId } = require('./engagementChannel');
const { FETCH_LIMIT, MAX_TARGET_AGE_MS } = require('./engagementLimits');

/**
 * @param {RunnerContext} ctx   what this part uses of it: client and store
 * @returns {{readChannel: Function}}
 */
function createReader({ client, store }) {
  /**
   * The recent messages as the model will see them: people only, nobody opted out, nothing addressed
   * to him. `fresh` marks the ones he may respond to: not seen before, not already reacted to or
   * replied to by him, and not too old. `seenThrough` is the newest message id already considered
   * (null: none, as when looking for a starter, which does not use `fresh`). `newestAuthorId` is
   * who wrote the newest message of all, whether or not it is shown.
   *
   * @returns {Promise<{rows: {message: object, name: string, text: string, fresh: boolean}[], book: {names: Map<string, string>},
   *   botId: string|undefined, newestId: string|null, newestAuthorId: string|undefined}>}
   */
  async function readChannel(channel, seenThrough, t) {
    const fetched = await channel.messages.fetch({ limit: FETCH_LIMIT });
    const sorted = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    const book = chatContext.newNameBook({ canFetch: false });   // names already known, and no REST calls for the rest
    const botId = client.user?.id;
    // What he has already replied to (a restart forgets his own record; Discord keeps the replies).
    const answered = new Set(sorted
      .filter((m) => botId && m.author?.id === botId && m.reference?.messageId)
      .map((m) => String(m.reference.messageId)));
    const rows = [];
    for (const message of sorted) {
      if (!isPerson(message) || isAddressed(message, client) || store.isOptedOut(message.author.id)) continue;
      // Somebody who opted out is not named to the model either, even when someone else mentions them.
      const text = await chatContext.readableText(message, botId, book, { hide: (id) => store.isOptedOut(id) });
      if (!text) continue;   // attachments, embeds or stickers with no text
      const name = await chatContext.displayNameOf(message.guild, message.author, message.member, book);
      const unseen = seenThrough === null || isNewer(message.id, seenThrough);
      const handled = answered.has(String(message.id)) || message.reactions?.cache?.some?.((reaction) => reaction.me) === true;
      rows.push({ message, name, text, fresh: unseen && !handled && t - message.createdTimestamp < MAX_TARGET_AGE_MS });
    }
    return { rows, book, botId, newestId: newestId(sorted), newestAuthorId: newestMessage(sorted)?.author?.id };
  }

  return { readChannel };
}

module.exports = { createReader };
