/**
 * memoryRelevance.js
 *
 * Whether something Chester remembers bears on what is being said to him. He is shown only the memories that
 * do: told to use them "only where it fits", a model still worked them into most replies that had nothing to
 * do with them (10 of 14 in a trial on the live model, 6 of 14 with firmer wording).
 *
 * An entry bears on a message when the two share a word, either one of the entry's own or one of the topic
 * words saved with it (see memoryWriter.js: that is how "music practice" finds "Is learning the cello."), or
 * when the message asks what he remembers. No model is asked here.
 */

'use strict';

/** Words too ordinary to show that two sentences are about the same thing. */
const ORDINARY = new Set(`
  about after again all also always and another any anyone anything are back bad because been before being best
  better between big bit both but came can chat chester come could day did discord does doing done each even
  evening ever every everyone everything feel few first for from fun get give going good got great had has have
  hello help here hey how into its just know last let like little look lot love made make man many maybe month
  more morning most much need never new next nice not now off okay old one only other our out over own people
  perhaps please quite really right said same say see server should small some someone something sometimes sound
  sounds still such sure take tell than thank thanks that the their them then there these they thing things
  think this those though time today told tomorrow tonight too try two under use very want was way week weekend
  well went were what when where which while who why will with work working would yeah year yes yesterday yet
  you your
  answer ask asked call called end find found keep keeps kept learn learned learning learns mean means meant
  mind name part place play played playing plays point put question set start started turn watch word words
  asks asking bring brings brought chats chatting describe described describes describing discuss discussed
  discusses discussing enjoy enjoyed enjoying enjoys knew knowing knows liked likes liking loved loves loving
  mention mentioned mentioning mentions prefer preferred prefers says saying share shared shares sharing speak
  speaking speaks spoke spoken subject subjects talk talked talking talks tells telling thinking thinks thought
  topic topics wanted wanting wants
`.trim().split(/\s+/));

const APOSTROPHES = /[\u2018\u2019]/g;   // a phone types these
const wordsOf = (text) => (String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
  .filter((word) => word.length >= 3 && !ORDINARY.has(word));

// Two words are one when they differ only in their endings ("book", "books"; "rebuild", "rebuilt";
// "library", "libraries"): a start of four letters or more, with no more than three left over on either.
// A shorter word must match exactly or as a plural, so that "tea" is not found in "team".
const SHARED_START = 4;
const ENDING = 3;

function sameWord(a, b) {
  if (a === b || `${a}s` === b || `${b}s` === a) return true;
  let shared = 0;
  while (shared < a.length && a[shared] === b[shared]) shared += 1;
  return shared >= SHARED_START && a.length - shared <= ENDING && b.length - shared <= ENDING;
}

// A question about what he remembers, not a request to remember something ("remember that ...").
const ASKS = new RegExp([
  String.raw`\b(do|did|can|could|don't|didn't) (you|u) (\w+ )?(remember|recall)\b`,
  String.raw`\bwhat (do|did|have|can) (you|u) (\w+ )?(remember|recall|know about (me|us))\b`,
  String.raw`\bwhat (did|have) (i|we) (\w+ )?(tell|told|say|said|mention(ed)?|talk(ed)?)\b`,
  String.raw`\b(remember|recall) (me|us|when|what)\b`,
].join('|'), 'i');

/** Whether the message asks what he remembers, in which case everything that may be said here bears on it. */
const asksWhatHeRemembers = (message) => ASKS.test(String(message ?? '').replace(APOSTROPHES, "'"));

/**
 * @param {{text: string, topics?: string[]}} entry
 * @param {string} message  what was said to him, as a person reads it
 */
function isRelevant(entry, message) {
  if (asksWhatHeRemembers(message)) return true;
  const held = wordsOf(`${entry.text} ${(entry.topics ?? []).join(' ')}`);
  return wordsOf(message).some((word) => held.some((other) => sameWord(word, other)));
}

module.exports = { isRelevant, asksWhatHeRemembers };
