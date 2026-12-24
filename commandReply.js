/**
 * commandReply.js
 *
 * How the feature commands (/engage, /quiet, /memory, /mymemory, /forgetme) answer an interaction, so
 * that the rules every one of them must follow are written once instead of five times:
 *
 *   - An answer is private to the person who asked (ephemeral) and cannot ping anyone (NO_PINGS: a channel
 *     link still renders, nobody is notified).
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

const { ActionRowBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { firstLine } = require('./engagementLog');

const MAX_MESSAGE_CHARS = 2000;   // Discord refuses a longer message outright
const ELLIPSIS = '…';

/** Said for a subcommand that has no handler. */
const UNKNOWN_SUBCOMMAND = 'I do not know that subcommand.';

// Discord's limits for the suggestions as an option is typed: at most 25, each name and value at most 100 characters.
// A select menu (the one /mymemory list has) has the same limits for its options (label, description and value), so it takes these too.
const MAX_CHOICES = 25;
const MAX_CHOICE_CHARS = 100;

/** Allowed mentions that notify nobody: no user, no role, not @everyone (a mention in a text still renders). */
const NO_PINGS = Object.freeze({ parse: Object.freeze([]) });

/** `text` without the first half of a surrogate pair at its end: a cut must never leave one. */
const dropHalfPair = (text) => text.replace(/[\uD800-\uDBFF]$/, '');

/** A reply that fits in a Discord message, cut at a line break rather than in the middle of an entry. */
function fit(text) {
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  const room = text.slice(0, MAX_MESSAGE_CHARS - 2);
  const lineBreak = room.lastIndexOf('\n');
  const kept = dropHalfPair(lineBreak > 0 ? room.slice(0, lineBreak) : room);
  return `${kept.trimEnd()}\n${ELLIPSIS}`;
}

/** The options for a reply that only the person who asked sees, and that cannot ping anyone. */
const privateReply = (content) => ({
  content: fit(content),
  flags: MessageFlags.Ephemeral,
  allowedMentions: NO_PINGS,
});

/**
 * The options for changing a private message that is already out (a press, or the timer that takes
 * controls away): the new text (left as it is when `content` is undefined), the controls it has from now
 * on (none to take them all away), and nobody pinged.
 */
const editedReply = (content, components) => ({
  ...(content === undefined ? {} : { content: fit(content) }),
  components,
  allowedMentions: NO_PINGS,
});

/** Answers the interaction with `content`, privately. Resolves when Discord has taken the reply, and rejects when it has not. */
const replyPrivately = (interaction, content) => interaction.reply(privateReply(content));

/** Whether what a handler gave is a text with controls (see withControls) rather than a text. */
const isWithControls = (answer) => answer !== null && typeof answer === 'object'
  && typeof answer.content === 'string' && Array.isArray(answer.components);

/**
 * Answers privately with the text `compose()` gives, or, if that throws or rejects, with what
 * `whenFailed(err)` gives (the place to log the error and to choose what the person is told).
 * The reply is sent after the try, not inside it: if sending fails, that failure comes out of here
 * unchanged, `whenFailed` is not called for it, and no second reply is attempted.
 *
 * `compose` may give, instead of a text, a text with controls (see withControls), and the reply then
 * carries them until they run out. Controls belong on a private reply only (see "Controls" below).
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
  if (isWithControls(content)) return replyWithControls(interaction, content);
  return replyPrivately(interaction, content);
}

/**
 * What the handler registered under `key` gives (a text, or a text with controls), or UNKNOWN_SUBCOMMAND when there is none.
 * `makeContext` builds what the handler is called with, and is called only when there is a handler,
 * so a subcommand nobody knows is answered without touching the store.
 *
 * @param {Map<string, (context: object) => string|WithControls|Promise<string|WithControls>>} handlers
 * @param {string} key
 * @param {() => object} makeContext
 * @returns {Promise<string|WithControls>}
 */
async function dispatch(handlers, key, makeContext) {
  const handler = handlers.get(key);
  return handler ? handler(makeContext()) : UNKNOWN_SUBCOMMAND;
}

/**
 * Whether the person may manage the server here: Manage Server, in a server the bot has cached. One rule
 * for every command that is for admins, and the one to ask again on every press and every suggestion, since Discord
 * applies a command's default permission to running it, not to its buttons or to what is suggested as an option is typed.
 */
const mayManageServer = (interaction) => interaction.inCachedGuild?.() === true
  && interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) === true;

// ---------------------------------------------------------------------------
// Controls: buttons and menus on a private reply
// ---------------------------------------------------------------------------
//
// A control's custom id is `<command>:v1:<action>:<the id of the person who ran the command>[:<more>]`.
// chester.js hands a press to the command named first (its handleComponent, which is handlePress below); the version
// lets a later change of shape turn old controls away cleanly, and the person's id is there because the controls act on
// that person's own data, or on a server with that person's permission, and nobody else may use them.
//
// Controls belong on EPHEMERAL replies only. A press whose id cannot be read, or that has run out of time, is
// answered by changing the message itself, before anything is known of who pressed: that is safe only because nobody
// but the person who ran the command can see the message. (/library has its own controls, on a public reply: see there.)

const COMPONENT_VERSION = 'v1';
const COMMAND_OF_ID = /^([a-z0-9_-]{1,32}):v\d+:/;

const CONFIRM_TTL_MS = 60_000;          // how long a question ("Clear them all?", "Undo that?") waits for an answer
const BROWSE_TTL_MS = 10 * 60_000;      // how long page buttons and menus last
// An interaction's token works for 15 minutes, and taking controls away at the end needs it: they must run out
// well before. withControls refuses a longer time than this (a minute short of the token's).
const TOKEN_LIFETIME_MS = 14 * 60_000;

// The two kinds of control. A confirmation's numbers are stated twice (where the control is made and in its PressAction),
// and the two must agree: `withControls(text, rows, CONFIRM.ttlMs, CONFIRM)` and `{ ...CONFIRM, run }`, likewise BROWSE.
const CONFIRM = Object.freeze({ ttlMs: CONFIRM_TTL_MS, once: true });
const BROWSE = Object.freeze({ ttlMs: BROWSE_TTL_MS });

/** Said, privately, to someone who presses a control that was laid out for someone else. */
const NOT_YOURS = 'Sorry, those were laid out for whoever ran the command, so they do nothing for you. Run it yourself, if you would.';
/** Said in place of controls that were pressed after their time ran out, and of confirmations that ran out unanswered. Nothing they offered was done. */
const EXPIRED = 'Sorry, these have run out of time, so nothing was changed. Run the command again, if you would.';
/** Said in place of a control this version of the bot does not know (an action it has no handler for, or an id it cannot read). It did nothing. */
const UNKNOWN_CONTROL = 'Sorry, I do not recognise that control, so it did nothing. Run the command again, if you would.';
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
 * The name of the command a custom id belongs to (`library` for `library:v1:pick:pdf:1`), whatever its version,
 * or null if it is not laid out like one of the commands' ids. This is how chester.js knows whose press it is.
 */
const componentCommand = (customId) => COMMAND_OF_ID.exec(String(customId ?? ''))?.[1] ?? null;

/**
 * What a handler gives answerPrivately to send controls with its text. They run out after `ttlMs`, which must be
 * shorter than TOKEN_LIFETIME_MS (this throws if it is not), and then:
 *   - `once` (a confirmation: its controls do their thing once, and the first press uses them up): they are
 *     disabled, and the text says nothing was done (EXPIRED);
 *   - otherwise (browsing: page buttons, a menu): whichever controls are on the message at that time are
 *     disabled, and the text is left exactly as it is, with nothing said about what was or was not changed.
 * @typedef {{ content: string, components: object[], ttlMs: number, once: boolean }} WithControls
 * @param {string} content
 * @param {object[]} components  rows of controls
 * @param {number} ttlMs
 * @param {{ once?: boolean }} [options]
 * @returns {WithControls}
 */
function withControls(content, components, ttlMs, { once = false } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs >= TOKEN_LIFETIME_MS) {
    throw new RangeError(`Controls must run out in less than ${TOKEN_LIFETIME_MS} ms, before the token of the interaction does (not ${ttlMs}).`);
  }
  return { content, components, ttlMs, once };
}

/** Copies of the rows of controls, each one disabled: what is left on a reply whose controls ran out. */
const disabledRows = (rows) => rows.map((row) => {
  const copy = ActionRowBuilder.from(typeof row.toJSON === 'function' ? row.toJSON() : row);
  copy.components.forEach((control) => control.setDisabled(true));
  return copy;
});

/** What a message is called in the two tables below, on the side that sends it and on the side that is pressed: its id, or null. */
const keyOf = (message) => (message?.id ? String(message.id) : null);

// Replies whose controls are still out, by message: the timer that will take them away, and the rows the message has NOW
// (a press that replaces the controls replaces them here, and one that takes them all away takes the timer too).
const controlsOut = new Map();
// Once-only controls that were pressed, by message: until when a second press is told so (after that its age refuses it anyway).
// Entries are dropped by admitPress as they run out: nothing sets a timer for each press.
const usedOnce = new Map();

/** Stops the timer of the controls on the message `key`, if one is running: there is nothing left for it to take away. */
function stopExpiry(key) {
  const open = controlsOut.get(key);
  if (!open) return;
  clearTimeout(open.timer);
  controlsOut.delete(key);
}

/** Records what the message `key` shows after a press changed it: other controls, or (none) no controls at all. */
function noteOnScreen(key, rows) {
  const open = key === null ? undefined : controlsOut.get(key);
  if (!open) return;
  if (rows.length === 0) stopExpiry(key);
  else open.rows = rows;
}

/** Starts the timer that takes the controls of the message `key` away (see withControls for what that does). Never throws. */
function startExpiry(interaction, key, { components, ttlMs, once }, log) {
  // Pressed before Discord's answer to the reply came back: the press has seen to these, and a timer armed now would
  // later write over what it said.
  if (once && usedOnce.has(key)) return;
  const open = { rows: components, timer: undefined };
  open.timer = setTimeout(async () => {
    controlsOut.delete(key);
    if (open.rows.length === 0) return;
    try {
      const rows = disabledRows(open.rows);
      await interaction.editReply(once ? editedReply(EXPIRED, rows) : editedReply(undefined, rows));
    } catch (err) {
      log.error('[Discord] Controls that ran out could not be disabled:', firstLine(err));
    }
  }, ttlMs);
  open.timer.unref?.();
  controlsOut.set(key, open);
}

/**
 * Sends a private reply with controls, and takes them away after `ttlMs` unless they were used or replaced first
 * (see withControls for how). A reply that cannot be sent rejects, as replyPrivately does; the timer never throws.
 */
async function replyWithControls(interaction, { content, components, ttlMs, once = false }, log = console) {
  const response = await interaction.reply({ ...privateReply(content), components, withResponse: true });
  if (components.length > 0) {
    const key = keyOf(response?.resource?.message);
    if (key === null) log.warn('[Discord] A reply with controls came back without its message, so its controls cannot be taken away when they run out.');
    else startExpiry(interaction, key, { components, ttlMs, once }, log);
  }
  return response;
}

/**
 * Changes the private message a control is on (answerPressApart leaves it as it is): `answer` is the new text, or
 * a text with controls; else `components` are the controls it has now, none by default.
 * Never throws: a press that cannot be answered is logged as one line.
 */
async function answerPress(interaction, answer, components = [], log = console) {
  const [content, rows] = isWithControls(answer) ? [answer.content, answer.components] : [answer, components];
  try {
    await interaction.update(editedReply(content, rows));
  } catch (err) {
    log.error('[Discord] A control could not be answered:', firstLine(err));
    return;
  }
  noteOnScreen(keyOf(interaction.message), rows);
}

/** Answers a press with a NEW private reply, and leaves the message the control is on as it is (answerPress changes that message instead). Never throws. */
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
 *   - the message has no id, is of no known age, or is older than `ttlMs` (its timer did not run: the bot restarted),
 *     or newer than `ttlMs` (the bot's clock is behind Discord's by more than the time allowed): the controls are taken off;
 *   - `once` and it was used already (a double click): told privately.
 * With `once`, a press that goes ahead marks the message used and stops the timer that would take its controls away
 * (the handler replaces them).
 */
async function admitPress(interaction, { userId, ttlMs, once = false, now = Date.now, log = console }) {
  const t = now();
  for (const [used, until] of usedOnce) if (until < t) usedOnce.delete(used);
  if (interaction.user?.id !== userId) {
    await answerPressApart(interaction, NOT_YOURS, log);
    return false;
  }
  const key = keyOf(interaction.message);
  if (key === null) {
    await answerPress(interaction, EXPIRED, [], log);
    return false;
  }
  if (once && usedOnce.has(key)) {
    await answerPressApart(interaction, ALREADY_DONE, log);
    return false;
  }
  const sentAt = interaction.message.createdTimestamp;
  if (!Number.isFinite(sentAt) || t - sentAt > ttlMs || t - sentAt < -ttlMs) {
    await answerPress(interaction, EXPIRED, [], log);
    return false;
  }
  if (once) {
    usedOnce.set(key, sentAt + ttlMs);
    stopExpiry(key);
  }
  return true;
}

/**
 * What an action of a command's controls does when it is pressed.
 * @typedef {{ interaction: object, action: string, userId: string, more: string[] }} Press
 *   `userId` is the person who pressed (interaction.user.id: admitPress has seen it is the one the controls were laid out for);
 *   `more` is what follows it in the custom id
 * @typedef {{ ttlMs: number, once?: boolean, run: (press: Press) => string|WithControls|Promise<string|WithControls> }} PressAction
 *   `ttlMs` how long the control may be pressed; `once` that it is a confirmation (the first press uses it up); `run` what it does,
 *   and gives the new text, or text with controls. Of controls it gives, only the text and the rows are used: their `ttlMs`
 *   and `once` are ignored. They stay under the timer of the controls that were pressed, and a `once` press has stopped that
 *   timer and used the message up, so a `once` action must not give controls (nothing would take them away, and a `once`
 *   one among them would be refused as done already).
 */

/**
 * A press of one of `command`'s controls, from reading its id to answering it, written once:
 *   - an id that is not one of `command`'s, or whose action is not in `actions`, or has nothing to run, is put away
 *     with UNKNOWN_CONTROL and nothing is run. An action is reached by being found by name in the table, and by nothing else:
 *     there is no "whichever of the allowed ones is left" branch for a new action to fall into by mistake;
 *   - admitPress decides who may press and for how long, with the action's `ttlMs` and `once`;
 *   - `run(press)` gives the answer; if it throws, `whenFailed(err, press)` gives it instead (and is the place to log: one line,
 *     since a Discord error's url holds a token). Without `whenFailed` the error comes out of here, for chester.js to log;
 *   - the message is changed to the answer (answerPress): its text, and the controls it has from now on.
 * It never throws for a press that cannot be answered: that is logged as one line.
 *
 * @param {object} interaction
 * @param {string} command  the name the custom ids start with
 * @param {{ actions: Object<string, PressAction>, whenFailed?: (err: unknown, press: Press) => string, now?: () => number, log?: object }} options
 * @returns {Promise<undefined>}
 */
async function handlePress(interaction, command, { actions, whenFailed, now = Date.now, log = console }) {
  const parsed = readComponentId(interaction.customId, command);
  const action = parsed !== null && Object.hasOwn(actions, parsed.action) ? actions[parsed.action] : null;
  if (typeof action?.run !== 'function') {
    await answerPress(interaction, UNKNOWN_CONTROL, [], log);
    return undefined;
  }
  if (!await admitPress(interaction, { userId: parsed.userId, ttlMs: action.ttlMs, once: action.once === true, now, log })) return undefined;
  const press = { interaction, action: parsed.action, userId: interaction.user.id, more: parsed.more };
  let answer;
  try {
    answer = await action.run(press);
  } catch (err) {
    if (typeof whenFailed !== 'function') throw err;
    answer = whenFailed(err, press);
  }
  await answerPress(interaction, answer, [], log);
  return undefined;
}

/** A text cut to `max` characters, never half of a surrogate pair. */
const cut = (text, max) => {
  const s = String(text);
  return s.length <= max ? s : `${dropHalfPair(s.slice(0, max - 1))}${ELLIPSIS}`;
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
  CONFIRM_TTL_MS,
  BROWSE_TTL_MS,
  CONFIRM,
  BROWSE,
  TOKEN_LIFETIME_MS,
  NO_PINGS,
  UNKNOWN_SUBCOMMAND,
  NOT_YOURS,
  EXPIRED,
  UNKNOWN_CONTROL,
  ALREADY_DONE,
  fit,
  cut,
  privateReply,
  editedReply,
  replyPrivately,
  answerPrivately,
  dispatch,
  mayManageServer,
  componentId,
  readComponentId,
  componentCommand,
  isWithControls,
  withControls,
  disabledRows,
  replyWithControls,
  answerPress,
  answerPressApart,
  admitPress,
  handlePress,
  offerChoices,
};
