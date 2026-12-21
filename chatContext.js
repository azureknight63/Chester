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
 */

'use strict';

const { cleanContent } = require('discord.js');

// A guild member fetch is one REST call; cap them so a busy channel can't turn
// one mention into dozens. Members are cached once fetched, so later chats are free.
const MAX_MEMBER_FETCHES = 15;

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

/**
 * Builds the user-message lines for the model.
 *
 * @param {object} message   The message that mentioned Chester.
 * @param {Iterable<object>} recent  Recent channel messages, oldest first (a Collection or an array).
 * @param {object} botUser   Chester's own user (client.user).
 * @returns {Promise<{promptLines: string[], callerName: string, names: Map<string,string>}>}
 *   promptLines[0] is the caller's message labelled with their name; the rest are
 *   "Context: Name: text" lines. `names` maps every id seen to its display name.
 */
async function buildChatPrompt(message, recent, botUser) {
  const book = newNameBook();
  const botId = botUser?.id;
  if (botId) {
    book.names.set(botId, message.guild?.members?.me?.displayName ?? botUser.displayName ?? botUser.username ?? 'Chester');
  }

  const callerName = await displayNameOf(message.guild, message.author, message.member, book);
  const callerText = (await readableText(message, botId, book)) || '(no message, only a mention of you)';
  const promptLines = [`${callerName}: ${callerText}`];

  for (const m of [...(recent?.values?.() ?? recent ?? [])]) {
    const text = await readableText(m, botId, book);
    if (!text) continue;   // attachments, embeds or stickers with no text
    // Webhook authors aren't guild members, so don't try to fetch them.
    const name = await displayNameOf(m.guild, m.author, m.member, book, { canFetch: !m.webhookId });
    promptLines.push(`Context: ${name}: ${text}`);
  }

  return { promptLines, callerName, names: book.names };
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

module.exports = { buildChatPrompt, humanizeIds, readableText, displayNameOf, newNameBook, MAX_MEMBER_FETCHES };
