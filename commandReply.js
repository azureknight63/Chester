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
 *   - Buttons and menus on a reply (see "Controls" below) are for the person who ran the command only,
 *     run out after a while, and a press that cannot be answered never throws out of its handler or
 *     logs more than one line (a Discord error's url holds the interaction's token).
 *   - Suggestions as an option is typed are at most 25, each name and value at most 100 characters.
 *
 * What each command says, and what it logs when something goes wrong, stays with the command.
 */

'use strict';

const { ActionRowBuilder, MessageFlags } = require('discord.js');
const { firstLine } = require('./engagementLog');

const MAX_MESSAGE_CHARS = 2000;   // Discord refuses a longer message outright
const ELLIPSIS = '…';

/** Said for a subcommand that has no handler. */
const UNKNOWN_SUBCOMMAND = 'I do not know that subcommand.';

const MAX_CHOICES = 25;           // Discord's limit for autocomplete suggestions
const MAX_CHOICE_CHARS = 100;     // and for the name and the value of each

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
 * `compose` may give, instead of a text, a text with controls: `{ content, components, ttlMs }`
 * (see withControls), and the reply then carries them until they run out.
 *
 * @param {object} interaction
 * @param {() => string|WithControls|Promise<string|WithControls>} compose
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
  if (content !== null && typeof content === 'object') return replyWithControls(interaction, content);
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

// ---------------------------------------------------------------------------
// Controls: buttons and menus on a private reply
// ---------------------------------------------------------------------------
//
// A control's custom id is `<command>:v1:<action>:<the id of the person who ran the command>[:<more>]`.
// chester.js hands a press to the command named first (its handleComponent); the version lets a later
// change of shape turn old controls away cleanly, and the person's id is there because the controls act on
// that person's own data, or on a server with that person's permission, and nobody else may use them.

const COMPONENT_VERSION = 'v1';

/** Said, privately, to someone who presses a control that was laid out for someone else. */
const NOT_YOURS = 'Sorry, those were laid out for whoever ran the command, so they do nothing for you. Run it yourself, if you would.';
/** Said in place of controls that ran out of time. Nothing they offered was done. */
const EXPIRED = 'Sorry, these have run out of time, so nothing was changed. Run the command again, if you would.';
/** Said, privately, to a second press of a control that does its thing once. */
const ALREADY_DONE = 'Sorry, that has been seen to already.';

/** `memory:v1:clear:<user id>`. */
const componentId = (command, action, userId, ...more) => [command, COMPONENT_VERSION, action, userId, ...more].join(':');

/** What a custom id of `command` holds, or null if it is not one of its controls of this version. */
function readComponentId(customId, command) {
  const [name, version, action, userId, ...more] = String(customId ?? '').split(':');
  if (name !== command || version !== COMPONENT_VERSION || !action || !userId) return null;
  return { action, userId, more };
}

/**
 * What a handler gives answerPrivately to send controls with its text: they run out after `ttlMs`,
 * which must be shorter than the 15 minutes an interaction's token lasts.
 * @typedef {{ content: string, components: object[], ttlMs: number }} WithControls
 */
const withControls = (content, components, ttlMs) => ({ content, components, ttlMs });

/** Copies of the rows of controls, each one disabled: what is left on a reply whose controls ran out. */
const disabledRows = (rows) => rows.map((row) => {
  const copy = ActionRowBuilder.from(typeof row.toJSON === 'function' ? row.toJSON() : row);
  copy.components.forEach((control) => control.setDisabled(true));
  return copy;
});

// Replies whose controls are still out, by message id: the timer that will disable them.
const openTimers = new Map();
// Controls that do their thing once and were used, by message id (kept as long as they could be pressed).
const usedOnce = new Set();

/**
 * Sends a private reply with controls, and disables them after `ttlMs` unless a once-only one was used
 * first. A reply that cannot be sent rejects, as replyPrivately does; the timer never throws.
 */
async function replyWithControls(interaction, { content, components, ttlMs }, log = console) {
  const response = await interaction.reply({ ...privateReply(content), components, withResponse: true });
  const messageId = response?.resource?.message?.id;
  if (messageId && components.length > 0) {
    const timer = setTimeout(() => {
      openTimers.delete(messageId);
      interaction.editReply({ content: fit(EXPIRED), components: disabledRows(components), allowedMentions: { parse: [] } })
        .catch((err) => log.error('[Discord] Controls that ran out could not be disabled:', firstLine(err)));
    }, ttlMs);
    timer.unref?.();
    openTimers.set(messageId, timer);
  }
  return response;
}

/**
 * Changes the private message a control is on: new text, and the given controls (none by default).
 * Never throws: a press that cannot be answered is logged as one line.
 */
async function answerPress(interaction, content, components = [], log = console) {
  try {
    await interaction.update({ content: fit(content), components, allowedMentions: { parse: [] } });
  } catch (err) {
    log.error('[Discord] A control could not be answered:', firstLine(err));
  }
}

/** Answers a press with a new private reply (the message the control is on is left as it is). Never throws. */
async function answerPressApart(interaction, content, log = console) {
  try {
    await replyPrivately(interaction, content);
  } catch (err) {
    log.error('[Discord] A control could not be answered:', firstLine(err));
  }
}

/**
 * Whether this press may go ahead. If not, it has been answered here, and false is returned:
 *   - someone other than `userId` pressed it: told privately, the message left alone;
 *   - `once` and it was used already (a double click): told privately;
 *   - the message is older than `ttlMs` (its timer did not run: the bot restarted): the controls are taken off.
 * With `once`, a press that goes ahead marks the message used, and its controls are no longer disabled later
 * (the handler replaces them).
 */
async function admitPress(interaction, { userId, ttlMs, once = false, now = Date.now, log = console }) {
  const messageId = interaction.message?.id ?? interaction.customId;
  if (interaction.user?.id !== userId) {
    await answerPressApart(interaction, NOT_YOURS, log);
    return false;
  }
  if (once && usedOnce.has(messageId)) {
    await answerPressApart(interaction, ALREADY_DONE, log);
    return false;
  }
  const sentAt = interaction.message?.createdTimestamp;
  if (!Number.isFinite(sentAt) || now() - sentAt > ttlMs) {
    await answerPress(interaction, EXPIRED, [], log);
    return false;
  }
  if (once) {
    usedOnce.add(messageId);
    setTimeout(() => usedOnce.delete(messageId), ttlMs).unref?.();
    clearTimeout(openTimers.get(messageId));
    openTimers.delete(messageId);
  }
  return true;
}

/** A text cut to `max` characters, never half of a surrogate pair. */
const cut = (text, max) => {
  const s = String(text);
  return s.length <= max ? s : `${s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}${ELLIPSIS}`;
};

/** Offers suggestions as an option is typed: at most MAX_CHOICES, each name and value cut to what Discord takes. */
const offerChoices = (interaction, choices) => interaction.respond(choices.slice(0, MAX_CHOICES).map(({ name, value }) => ({
  name: cut(name, MAX_CHOICE_CHARS),
  value: typeof value === 'string' ? cut(value, MAX_CHOICE_CHARS) : value,
})));

module.exports = {
  MAX_MESSAGE_CHARS,
  MAX_CHOICES,
  MAX_CHOICE_CHARS,
  UNKNOWN_SUBCOMMAND,
  NOT_YOURS,
  EXPIRED,
  ALREADY_DONE,
  fit,
  cut,
  privateReply,
  replyPrivately,
  answerPrivately,
  dispatch,
  componentId,
  readComponentId,
  withControls,
  disabledRows,
  replyWithControls,
  answerPress,
  answerPressApart,
  admitPress,
  offerChoices,
};
