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

const { cleanContent } = require('discord.js');

// A guild member fetch is one REST call; cap them so a busy channel can't turn
// one mention into dozens. Members are cached once fetched, so later chats are free.
const MAX_MEMBER_FETCHES = 15;

// What Chester shows while he composes an answer. Another mention answered at the same time would read it
// back as something he had said, so it is left out of the history.
const THINKING_TEXT = '*Chester is thinking…*';

// A model expects the history to begin with somebody else speaking; this stands in when the oldest
// message is Chester's own (a daily quotation, say).
const EARLIER_TEXT = '(earlier in this channel)';

// Appended to the character prompt, which on its own says nothing about how the conversation is laid out.
const LAYOUT_NOTE = 'How this conversation is laid out: it comes from one Discord channel, oldest first. '
  + 'Each line written by a member starts with their name and a colon. Your own earlier messages are your earlier turns, with no name. '
  + 'Answer only the message marked "Now reply to this", using the rest as background, and do not begin your answer with your own name.';

const USER_MENTION = /<@!?(\d+)>/g;
// Discord snowflakes are 17-20 digits.
const SNOWFLAKE_IN_REPLY = /<@!?(\d{17,20})>|@(\d{17,20})\b/g;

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

  const name = member?.displayName ?? user.displayName ?? user.globalName ?? user.username ?? 'someone';
  book.names.set(user.id, name);
  return name;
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

  // Roles, channels, emoji and slash-command mentions.
  if (msg.channel) {
    try { text = cleanContent(text, msg.channel); } catch { /* keep what we have */ }
  }
  // Anything still raw (an unknown role, say) must not be shown as an id.
  text = text.replace(USER_MENTION, '@someone').replace(/<@&\d+>/g, '@a role').replace(/<#\d+>/g, '#a channel');

  return text.replace(/[ \t]{2,}/g, ' ').trim();
}

/** A member's words on one line, so that nothing in a message can pass for a line from somebody else. */
const oneLine = (text) => text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');

/**
 * Builds the conversation turns for the model: the channel's recent messages, oldest first, with
 * Chester's own as his turns and everyone else's as named lines, then the message to answer.
 *
 * @param {object} message   The message that mentioned Chester. It is left out of the history.
 * @param {Iterable<object>} recent  Recent channel messages, oldest first (a Collection or an array).
 * @param {object} botUser   Chester's own user (client.user).
 * @returns {Promise<{turns: {role: 'user'|'assistant', content: string}[], callerName: string, callerText: string, names: Map<string,string>}>}
 *   Turns alternate and end with the user. `callerText` is the caller's message as a person would
 *   read it (empty when it was only a mention). `names` maps every id seen to its display name.
 */
async function buildChatPrompt(message, recent, botUser) {
  const book = newNameBook();
  const botId = botUser?.id;
  if (botId) {
    book.names.set(botId, message.guild?.members?.me?.displayName ?? botUser.displayName ?? botUser.username ?? 'Chester');
  }

  const callerName = await displayNameOf(message.guild, message.author, message.member, book);
  const callerText = await readableText(message, botId, book);

  const turns = [];
  const say = (role, text) => {
    const last = turns[turns.length - 1];
    if (last?.role === role) last.content += `\n${text}`;
    else turns.push({ role, content: text });
  };

  for (const m of [...(recent?.values?.() ?? recent ?? [])]) {
    if (m.id !== undefined && m.id === message.id) continue;   // the message being answered: it goes last
    const own = Boolean(botId) && m.author?.id === botId;
    if (own && m.content === THINKING_TEXT) continue;
    const text = await readableText(m, botId, book);
    if (!text) continue;   // attachments, embeds or stickers with no text
    if (own) {
      say('assistant', text);
      continue;
    }
    // Webhook authors aren't guild members, so don't try to fetch them.
    const name = await displayNameOf(m.guild, m.author, m.member, book, { canFetch: !m.webhookId });
    say('user', `${name}: ${oneLine(text)}`);
  }

  if (turns[0]?.role === 'assistant') turns.unshift({ role: 'user', content: EARLIER_TEXT });
  say('user', `Now reply to this:\n${callerName}: ${oneLine(callerText) || '(no message, only a mention of you)'}`);

  return { turns, callerName, callerText, names: book.names };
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
