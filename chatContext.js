/**
 * chatContext.js
 *
 * Turns Discord messages into the plain-text lines Chester sends to the LLM.
 *
 * Discord delivers a mention as `<@1085593590882893886>`. The character prompts
 * tell the model to address "the Discord user" named in the message, so when it
 * was handed that raw token it greeted the number - usually Chester's own
 * mention - instead of the person speaking. Everything the model sees here is
 * therefore resolved to the names people actually see in the server (nickname,
 * else display name, else username), Chester's own mention is dropped, and
 * mentions of anyone else become `@Name`. A raw numeric id never reaches the model.
 *
 * The history is laid out as conversation turns (see buildChatPrompt), so that the model can tell
 * what it said itself from what others said, and which message it is answering.
 */

'use strict';

const { cleanContent, PermissionFlagsBits } = require('discord.js');

// A guild member fetch is one REST call; cap them so a busy channel can't turn
// one mention into dozens. Members are cached once fetched, so later chats are free.
const MAX_MEMBER_FETCHES = 15;

// What Chester shows while he composes an answer. Another mention answered at the same time would read it
// back as something he had said, so it is left out of the history.
const THINKING_TEXT = '*Chester is thinking…*';

// A model expects the history to begin with somebody else speaking; this stands in when the oldest
// message is Chester's own (a daily quotation, say).
const EARLIER_TEXT = '(earlier in this channel)';

// What marks the message to answer, in LAYOUT_NOTE and in the last turn alike.
const REPLY_MARKER = 'Now reply to this';

// Appended to the character prompt, which on its own says nothing about how the conversation is laid out.
const LAYOUT_NOTE = 'How this conversation is laid out: it comes from one Discord channel, oldest first. '
  + 'Each line written by a member starts with their name and a colon. Your own earlier messages are your earlier turns, with no name. '
  + `Answer only the message marked "${REPLY_MARKER}", using the rest as background, and do not begin your answer with your own name.`;

const USER_MENTION = /<@!?(\d+)>/g;
// Discord snowflakes are 17-20 digits.
const SNOWFLAKE_IN_REPLY = /<@!?(\d{17,20})>|@(\d{17,20})\b/g;
// Every kind of line break, other white space and control character (as replySafety.js, which imports this file, has it).
const LINE_BREAKS_AND_CONTROLS = /[\s\u0085\p{Cc}]+/gu;

/** One line, so that nothing in a message or a name can pass for a line from somebody else. */
const oneLine = (text) => String(text).replace(LINE_BREAKS_AND_CONTROLS, ' ').trim();

/**
 * Per-prompt lookup of id -> display name, with a budget for member fetches. Background work
 * passes `canFetch: false` to start with the budget spent: it uses the names already cached
 * and never makes a REST call for one.
 */
function newNameBook({ canFetch = true } = {}) {
  return { names: new Map(), fetches: canFetch ? 0 : MAX_MEMBER_FETCHES };
}

/**
 * The name this user goes by in the message's server: nickname, else global
 * display name, else username. Fetches the guild member when it isn't cached.
 */
async function displayNameOf(guild, user, knownMember, book, { canFetch = true } = {}) {
  if (!user) return 'someone';
  const cached = book.names.get(user.id);
  if (cached) return cached;

  let member = knownMember ?? guild?.members?.cache?.get(user.id) ?? null;
  if (!member && guild && canFetch && book.fetches < MAX_MEMBER_FETCHES) {
    book.fetches += 1;
    try {
      member = await guild.members.fetch(user.id);
    } catch {
      member = null;   // left the server, or Discord refused: fall back to the account name
    }
  }

  const name = oneLine(member?.displayName ?? user.displayName ?? user.globalName ?? user.username ?? '') || 'someone';
  book.names.set(user.id, name);
  return name;
}

/** Whether a channel written as `<#id>` may be named: one of this server's, that the message's author can see. */
function mayNameChannel(msg, id) {
  const channel = msg.guild?.channels?.cache?.get(id);
  const who = msg.member ?? msg.author;
  return Boolean(who && channel?.permissionsFor?.(who)?.has(PermissionFlagsBits.ViewChannel));
}

/** Looks up everyone the prompt will name at once, so that a mention does not wait for one fetch after another. */
async function prefetchNames(messages, botId, book) {
  const wanted = new Map();
  const want = (id, guild, user, member) => {
    if (user && id !== botId && !wanted.has(id)) wanted.set(id, [guild, user, member]);
  };
  for (const m of messages) {
    if (!m.webhookId) want(m.author?.id, m.guild, m.author, m.member);   // a webhook's author is not a member
    for (const [, id] of (m.content ?? '').matchAll(USER_MENTION)) {
      want(id, m.guild, m.mentions?.users?.get(id), m.mentions?.members?.get(id));
    }
  }
  await Promise.all([...wanted.values()].map(([guild, user, member]) => displayNameOf(guild, user, member, book)));
}

/**
 * A message's text as a person would read it: Chester's own mention removed,
 * other users' mentions as @Name, roles/channels/emoji by name, no raw ids.
 * `hide(id)` may name users who must not be named (they show as @someone).
 */
async function readableText(msg, botId, book, { hide = () => false } = {}) {
  let text = msg.content ?? '';
  if (botId) text = text.replace(new RegExp(`<@!?${botId}>`, 'g'), ' ');

  const ids = [...new Set([...text.matchAll(USER_MENTION)].map((m) => m[1]))];
  for (const id of ids) {
    const user = msg.mentions?.users?.get(id);
    const name = hide(id)
      ? 'someone'
      : user
        ? await displayNameOf(msg.guild, user, msg.mentions?.members?.get(id), book)
        : (book.names.get(id) ?? 'someone');
    // A name is written by its owner and is put into text that discord.js then reads for mentions: one with angle
    // brackets in it could spell the mention of somebody who must not be named (cleanContent would put their name
    // in), so they are taken out. A function, not a string: "$&" in a name would otherwise be filled in.
    const shown = String(name).replace(/[<>]/g, '');
    text = text.replaceAll(new RegExp(`<@!?${id}>`, 'g'), () => `@${shown}`);
  }

  // Every mention that was written has been replaced, so one that is left was spelled by a name and the text around
  // it. It goes now: cleanContent would put in the name of whoever it points at.
  text = text.replace(USER_MENTION, '@someone');
  // A channel is named only if this author could see it: cleanContent knows every channel of every server.
  text = text.replace(/<#(\d+)>/g, (raw, id) => (mayNameChannel(msg, id) ? raw : '#a channel'));

  // Roles, channels, emoji and slash-command mentions.
  if (msg.channel) {
    try { text = cleanContent(text, msg.channel); } catch { /* keep what we have */ }
  }
  // Anything still raw (an unknown role, say) must not be shown as an id.
  text = text.replace(USER_MENTION, '@someone').replace(/<@&\d+>/g, '@a role').replace(/<#\d+>/g, '#a channel');

  return text.replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * Builds the conversation turns for the model: the channel's recent messages, oldest first, with
 * Chester's own as his turns and everyone else's as named lines, then the message to answer.
 *
 * @param {object} message   The message that mentioned Chester. It is left out of the history.
 * @param {Iterable<object>} recent  Recent channel messages, oldest first (a Collection or an array).
 * @param {object} botUser   Chester's own user (client.user).
 * @param {object} [options]
 * @param {(userId: string) => boolean} [options.hide]  who must not be named in `keptText`
 * @returns {Promise<{turns: {role: 'user'|'assistant', content: string}[], callerName: string, callerText: string, keptText: string, names: Map<string,string>}>}
 *   Turns alternate and end with the user. `callerText` is the caller's message as a person would
 *   read it (empty when it was only a mention), and `keptText` the same as it may be written down:
 *   without the names of those `hide` names. `names` maps every id seen to its display name.
 */
async function buildChatPrompt(message, recent, botUser, { hide } = {}) {
  const book = newNameBook();
  const botId = botUser?.id;
  if (botId) {
    book.names.set(botId, oneLine(message.guild?.members?.me?.displayName ?? botUser.displayName ?? botUser.username ?? '') || 'Chester');
  }

  const history = [...(recent?.values?.() ?? recent ?? [])];
  await prefetchNames([message, ...history], botId, book);
  const callerName = await displayNameOf(message.guild, message.author, message.member, book);
  const callerText = await readableText(message, botId, book);
  const keptText = hide ? await readableText(message, botId, book, { hide }) : callerText;

  const turns = [];
  const say = (role, text) => {
    const last = turns[turns.length - 1];
    if (last?.role === role) last.content += `\n${text}`;
    else turns.push({ role, content: text });
  };

  for (const m of history) {
    if (m.id !== undefined && m.id === message.id) continue;   // the message being answered: it goes last
    const own = Boolean(botId) && m.author?.id === botId;
    if (own && m.content === THINKING_TEXT) continue;
    const text = await readableText(m, botId, book);
    if (!text) continue;   // attachments, embeds or stickers with no text
    if (own) {
      say('assistant', text);
      continue;
    }
    // A webhook can speak under many names with one id (a bridge to another chat, say): each message keeps its own.
    const name = m.webhookId && m.webhookId === m.author?.id
      ? oneLine(m.author.username ?? '') || 'someone'
      : await displayNameOf(m.guild, m.author, m.member, book, { canFetch: !m.webhookId });
    say('user', `${name}: ${oneLine(text)}`);
  }

  if (turns[0]?.role === 'assistant') turns.unshift({ role: 'user', content: EARLIER_TEXT });
  say('user', `${REPLY_MARKER}:\n${callerName}: ${oneLine(callerText) || '(no message, only a mention of you)'}`);

  return { turns, callerName, callerText, keptText, names: book.names };
}

/**
 * Safety net for the reply: if the model still writes a raw id, show the name.
 * Chester's own id means the model addressed itself, so it becomes the caller.
 *
 * @param {string} text
 * @param {{names?: Map<string,string>, botId?: string, callerName?: string}} [ctx]
 */
function humanizeIds(text, { names, botId, callerName } = {}) {
  if (typeof text !== 'string' || !names) return text;
  return text.replace(SNOWFLAKE_IN_REPLY, (match, a, b) => {
    const id = a ?? b;
    const name = id === botId && callerName ? callerName : names.get(id);
    return name ? `@${name}` : match;
  });
}

module.exports = {
  buildChatPrompt, humanizeIds, readableText, displayNameOf, newNameBook, MAX_MEMBER_FETCHES,
  THINKING_TEXT, EARLIER_TEXT, LAYOUT_NOTE,
};
