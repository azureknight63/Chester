/**
 * replySafety.js
 *
 * The rules that decide whether words the model wrote may be posted, and the one-line flattening
 * that words other people wrote go through before the model is shown them. No Discord client, no
 * network and no model here: text in, safe text (or null, meaning do not post) out.
 *
 * What the model answers is untrusted, however it was asked. What can be made safe is made safe:
 * ids it wrote are turned back into names, characters that hide or reorder text are dropped, line
 * breaks of every kind become a space, `@everyone` and `@here` are broken, and a leading label such
 * as "Chester:" is dropped. What cannot be made safe is refused rather than patched up: a link or
 * web address in any spelling, text that is empty, has no letter or digit in it, or is too long.
 * A refused reply is simply not posted. These are the limits the prompts in engagementJudge.js
 * tell the model about, so the caps live here, with the checks that enforce them.
 */

'use strict';

const chatContext = require('./chatContext');
const { cleanMessageContent } = require('./utils');

const MAX_REPLY_CHARS = 600;
const MAX_QUESTION_CHARS = 240;   // of the question that goes with a quotation
const MAX_WELCOME_CHARS = 280;    // of the words that follow "Welcome <names>!"
const ZERO_WIDTH_SPACE = '\u200b';   // written as an escape: it cannot be seen
const STARTS_WITH_WELCOME = /^[^\p{L}\p{N}]*welcome\b/iu;   // "Welcome", "**Welcome**", "\u201CWelcome" (not "Welcomed")

// Every kind of line break, other white space and control character. A run of them becomes one space, in what the
// model is shown (tidy) and in what is posted (cleanReply) alike. A global pattern: use it with replace() only.
const LINE_BREAKS_AND_CONTROLS = /[\s\u0085\p{Cc}]+/gu;

// Invisible characters are the formatting ones (\p{Cf}: zero-width, bidirectional controls, soft hyphens, "tag"
// characters) and the ones Unicode says are not to be shown (\p{Default_Ignorable_Code_Point}: variation selectors,
// fillers, the combining grapheme joiner). They are dropped in three places, and the three patterns differ on purpose,
// so do not make them one:
//   tidy()          all of them, the zero-width joiner too: what it cleans only goes to the model, and no emoji
//                   sequence needs to stay whole there;
//   looksLikeLink() all of them and the backslash, on a plainer copy that is only looked at and never posted, so
//                   that an address or a scheme cannot be broken up with them;
//   HIDING_CHARS    all but the zero-width joiner and the emoji variation selector (U+FE0F), on the text that is
//                   posted: emoji such as hearts and the family sequences are built with them, and must come through whole.

// ---------------------------------------------------------------------------
// Words on their way to the model
// ---------------------------------------------------------------------------

/**
 * One line of text: no line breaks of any kind (so a message cannot forge another one), no invisible
 * formatting or bidirectional-control characters (the joiner too: see above), trimmed and cut.
 */
function tidy(value, max) {
  const flat = String(value ?? '')
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(LINE_BREAKS_AND_CONTROLS, ' ')
    .trim();
  // Cut by characters, not by UTF-16 units: a cut between the two halves of an emoji would leave half of one, which some providers refuse.
  return flat.length <= max ? flat : [...flat].slice(0, max).join('');
}

// ---------------------------------------------------------------------------
// Words on their way to the channel
// ---------------------------------------------------------------------------

// Anything that looks like a link, an invite or a web address (discord.gg/x, www.x.org and free-nitro.shop
// are all just "name.ending"). A reply to a conversation has no need of one, and this is the shape of
// the damage a message that talks the model round could do. It is checked on a plainer copy of the
// text (see looksLikeLink), and it is deliberately jumpy: a reply that trips it is simply not posted.
const LINK_SCHEME = /https?:|[a-z0-9+.-]:\/\//i;   // http: in any form, and anything://
const MASKED_LINK = /\]\(/;   // [words](target): the words hide where it goes
const WEB_ADDRESS = /[\p{L}\p{N}-]+(?:\.|\[\.\]|\(\.\))\p{L}{2,}/u;   // name.ending, with the dot written plainly or in brackets
// The ideographic full stop, which browsers read as the dot of a host name. It ends every Chinese and Japanese sentence,
// so only Latin letters after it make an address.
const IDEOGRAPHIC_DOT_ADDRESS = /[\p{L}\p{N}-]\u3002[a-z]{2,}/iu;

/**
 * Whether text looks like it holds a link or a web address, however it is spelled: fullwidth or
 * look-alike forms are folded to plain ones, invisible characters and backslashes are dropped first.
 */
function looksLikeLink(text) {
  const plain = text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\\]/gu, '');
  return [LINK_SCHEME, MASKED_LINK, WEB_ADDRESS, IDEOGRAPHIC_DOT_ADDRESS].some((shape) => shape.test(plain));
}

// Characters that hide or reorder text: every invisible one (zero-width, bidirectional controls, soft hyphens, the
// "tag" characters and variation selectors that can carry a hidden message), however new. The zero-width joiner and
// U+FE0F are left in, because emoji are built with them. The control characters are dealt with with the white space,
// below. A global pattern (/g) keeps its place between uses: use it with replace() only, never with test() or exec().
const HIDING_CHARS = /(?![\u200D\uFE0F])[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const SOMETHING_TO_READ = /[\p{L}\p{N}]/u;   // text with no letter or digit in it ("...", "!!", an emoji alone) says nothing
// What a model may put in front of its words, any number of times over: its own name ("Chester:", "G. K. Chesterton:"),
// the "[2]" numbering the messages it was shown, and the "#" marks of a heading (the sayings are stored as headings).
const LEADING_LABELS = /^(?:(?:Chester|G\.?\s?K\.?\s?Chesterton)\s*:\s*|\[\d{1,3}\]\s*|#+\s*)+/i;

/**
 * The text of a reply, made safe to post, or null if it should not be posted at all.
 * In order: ids the model wrote are turned back into names; cleanMessageContent (utils.js) removes
 * <think> blocks, angle brackets (which disarms a raw <@id> or <@&id> mention: do not drop this),
 * "Context: x:" spans and curly braces, and unwraps an answer written as JSON; characters that hide or
 * reorder text are dropped; white space becomes single spaces; leading labels ("Chester:", "[2]",
 * heading marks) are dropped; `@everyone` and `@here` are broken (the message is also sent so that
 * nothing notifies anyone). A reply with a link or web address in it, or one that is empty or too long,
 * is refused.
 *
 * @param {string} text
 * @param {{ names?: Map<string, string>, botId?: string, callerName?: string }} [ctx]  As for chatContext.humanizeIds
 * @param {{ maxChars?: number }} [limits]
 * @returns {string|null}
 */
function cleanReply(text, ctx = {}, { maxChars = MAX_REPLY_CHARS } = {}) {
  if (typeof text !== 'string') return null;
  const cleaned = cleanMessageContent(chatContext.humanizeIds(text, ctx))
    .replace(HIDING_CHARS, '')
    .replace(LINE_BREAKS_AND_CONTROLS, ' ')
    .trim()
    .replace(LEADING_LABELS, '')
    .replace(/@(everyone|here)/gi, `@${ZERO_WIDTH_SPACE}$1`);   // last, so nothing above can strip the break
  if (!cleaned || cleaned.length > maxChars || !SOMETHING_TO_READ.test(cleaned) || looksLikeLink(cleaned)) return null;
  return cleaned;
}

/** The question that goes after a saying, made safe like a reply (and shorter), or null if it is not a question or not safe. */
function cleanQuestion(text, ctx = {}) {
  const cleaned = cleanReply(text, ctx, { maxChars: MAX_QUESTION_CHARS });
  return cleaned && cleaned.includes('?') ? cleaned : null;
}

/**
 * The welcome the model wrote, made safe like a reply (no link, no mention, one line, not too long);
 * or null if there is none, or if it begins with "Welcome" after all (the code adds that word, and
 * cutting it off would leave a ragged sentence: a fixed welcome is used instead). The model is
 * never shown anybody's id, so there is no one for the reply rules to protect by name.
 */
function cleanWelcome(text) {
  const cleaned = cleanReply(text, {}, { maxChars: MAX_WELCOME_CHARS });
  return cleaned && !STARTS_WITH_WELCOME.test(cleaned) ? cleaned : null;
}

module.exports = {
  MAX_REPLY_CHARS,
  MAX_QUESTION_CHARS,
  MAX_WELCOME_CHARS,
  tidy,
  cleanReply,
  cleanQuestion,
  cleanWelcome,
  // Only the tests use these. HIDING_CHARS is a global pattern: use it with replace() only.
  ZERO_WIDTH_SPACE,
  STARTS_WITH_WELCOME,
  HIDING_CHARS,
  SOMETHING_TO_READ,
  looksLikeLink,
};
