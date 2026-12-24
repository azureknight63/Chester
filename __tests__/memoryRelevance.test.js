'use strict';

const { isRelevant, asksWhatHeRemembers } = require('../memoryRelevance');

const CELLO = { text: 'Is learning the cello.', topics: ['cello', 'music', 'instrument', 'practice', 'strings', 'learning', 'playing'] };
const BOOKS = { text: 'Rebuilt seventeen books in the library this week.', topics: ['books', 'library', 'reading', 'shelves', 'repair'] };
const bears = (message) => [CELLO, BOOKS].filter((entry) => isRelevant(entry, message));

describe('a message that has nothing to do with what is held', () => {
  // The messages of the live test on 2026-12-24, when he worked his notes into most of his replies.
  test.each([
    'check 4', 'check 5', 'good morning!', 'what is 7 times 8?', 'tell me a joke', 'why do you like paradoxes?',
    'what do you make of the weather?', 'hello there, how are you today?', 'that sounds good to me, thanks', '', 'shall we play a game?', 'I want to learn something',
    'how did you start your day?',
  ])('"%s" brings up nothing', (message) => {
    expect(bears(message)).toEqual([]);
  });
});

describe('the words an account of a conversation is put in', () => {
  // Seen live on 2026-12-24: "what we are talking about" brought up a memory of somebody who likes talking.
  const TALKER = { text: 'Enjoys talking about any subject endlessly, loves to discuss it, and mentioned this topic.' };

  test.each([
    'I like it best when you only bring up what has to do with what we are talking about.',
    'what subjects do you enjoy?', 'he talked and talked', 'she loves that topic', 'nobody mentioned it', 'shall we discuss it?',
  ])('"%s" is not about that', (message) => {
    expect(isRelevant(TALKER, message)).toBe(false);
  });
});

describe('a message about the same subject', () => {
  test.each([
    ['in the words of the entry', 'my cello needs new strings', [CELLO]],
    ['in another form of a word', 'how are the cellos? I love a good library', [CELLO, BOOKS]],
    ['only in its topic words', 'any advice for my music practice?', [CELLO]],
    ['only in its topic words, again', 'my repairs to your shelves are done, what should I read first?', [BOOKS]],
    ['in capitals', 'CELLO!', [CELLO]],
    ['with an apostrophe', "the cello's bridge", [CELLO]],
  ])('%s', (_how, message, expected) => {
    expect(bears(message)).toEqual(expected);
  });

  test('an entry saved without topic words is found by its own', () => {
    expect(isRelevant({ text: 'Keeps bees.' }, 'how do I start with a hive?')).toBe(false);
    expect(isRelevant({ text: 'Keeps bees.' }, 'the bees are swarming')).toBe(true);
  });

  test('a short word must be the same word, not the start of another', () => {
    expect(isRelevant({ text: 'Likes tea.' }, 'two teas please')).toBe(true);
    expect(isRelevant({ text: 'Likes tea.' }, 'the team won')).toBe(false);
  });
});

describe('a question about what he remembers', () => {
  test.each([
    'what do you remember about me?', 'Do you remember what I play?', 'what did I tell you about myself?', 'remember me?',
    'what do you know about me', 'can you recall when we spoke of Dickens?', 'don’t you remember?', 'what have we talked about?',
  ])('"%s" brings up everything', (message) => {
    expect(asksWhatHeRemembers(message)).toBe(true);
    expect(bears(message)).toEqual([CELLO, BOOKS]);
  });

  test.each([
    'please remember this about me: I keep bees.', 'remember that the test word is paradox',
    'did you know that owls cannot roll their eyes?', 'what did the Romans ever do for us?', 'what do you know about paradoxes?',
  ])('"%s" is not one', (message) => {
    expect(asksWhatHeRemembers(message)).toBe(false);
  });
});
