/**
 * commandReply.js
 *
 * How the feature commands (/engage, /quiet, /memory, /mymemory, /forgetme) answer an interaction, so
 * that the rules every one of them must follow are written once instead of five times:
 *
 *   - An answer is private to the person who asked (ephemeral) and cannot ping anyone (`allowedMentions`
 *     parses nothing: a channel link still renders, nobody is notified).
 *   - A text is cut to what Discord accepts, at a line break, rather than refused outright.
 *   - The text is worked out inside a try, but the reply is sent outside it. A reply that cannot be sent
 *     (the interaction expired, Discord refused it) is not a failure of the work, so it is never answered
 *     with a second, wrong "could not save" reply; it comes out of the command, and chester.js logs it.
 *   - A subcommand nobody registered is answered, not ignored.
 *
 * What each command says, and what it logs when something goes wrong, stays with the command.
 */

'use strict';

const { MessageFlags } = require('discord.js');

const MAX_MESSAGE_CHARS = 2000;   // Discord refuses a longer message outright
const ELLIPSIS = '…';

/** Said for a subcommand that has no handler. */
const UNKNOWN_SUBCOMMAND = 'I do not know that subcommand.';

/** A reply that fits in a Discord message, cut at a line break rather than in the middle of an entry. */
function fit(text) {
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  const room = text.slice(0, MAX_MESSAGE_CHARS - 2);
  const lineBreak = room.lastIndexOf('\n');
  const cut = (lineBreak > 0 ? room.slice(0, lineBreak) : room).replace(/[\uD800-\uDBFF]$/, '');   // never half of a pair
  return `${cut.trimEnd()}\n${ELLIPSIS}`;
}

/** The options for a reply that only the person who asked sees, and that cannot ping anyone. */
const privateReply = (content) => ({
  content: fit(content),
  flags: MessageFlags.Ephemeral,
  allowedMentions: { parse: [] },
});

/** Answers the interaction with `content`, privately. Resolves when Discord has taken the reply, and rejects when it has not. */
const replyPrivately = (interaction, content) => interaction.reply(privateReply(content));

/**
 * Answers privately with the text `compose()` gives, or, if that throws or rejects, with what
 * `whenFailed(err)` gives (the place to log the error and to choose what the person is told).
 * The reply is sent after the try, not inside it: if sending fails, that failure comes out of here
 * unchanged, `whenFailed` is not called for it, and no second reply is attempted.
 *
 * @param {object} interaction
 * @param {() => string|Promise<string>} compose
 * @param {(err: unknown) => string} whenFailed
 * @returns {Promise<unknown>} what `interaction.reply` resolved with
 */
async function answerPrivately(interaction, compose, whenFailed) {
  let content;
  try {
    content = await compose();
  } catch (err) {
    content = whenFailed(err);
  }
  return replyPrivately(interaction, content);
}

/**
 * The text the handler registered under `key` gives, or UNKNOWN_SUBCOMMAND when there is none.
 * `makeContext` builds what the handler is called with, and is called only when there is a handler,
 * so a subcommand nobody knows is answered without touching the store.
 *
 * @param {Map<string, (context: object) => string|Promise<string>>} handlers
 * @param {string} key
 * @param {() => object} makeContext
 * @returns {Promise<string>}
 */
async function dispatch(handlers, key, makeContext) {
  const handler = handlers.get(key);
  return handler ? handler(makeContext()) : UNKNOWN_SUBCOMMAND;
}

module.exports = {
  MAX_MESSAGE_CHARS,
  UNKNOWN_SUBCOMMAND,
  fit,
  privateReply,
  replyPrivately,
  answerPrivately,
  dispatch,
};
