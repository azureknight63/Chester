'use strict';

// The rules that decide whether words the model wrote may be posted (and the flattening that other people's words
// go through before the model is shown them) are exercised here directly. engagementJudge.test.js reaches the same
// rules through the judge, and engagementJudgeFacade.test.js checks that the judge still hands them on.
//
// Invisible characters are never written into this file (sourceHygiene.test.js would refuse it): they are built
// from their code points. Where a population is needed (every invisible formatting character, every kind of white
// space) it is taken from Unicode itself, through the regex engine's own character categories, and not from a list
// typed here.

const fs = require('node:fs');
const path = require('node:path');

const safety = require('../replySafety');

const { MAX_REPLY_CHARS, MAX_QUESTION_CHARS, MAX_WELCOME_CHARS, ZERO_WIDTH_SPACE, STARTS_WITH_WELCOME, HIDING_CHARS, SOMETHING_TO_READ, tidy, looksLikeLink, cleanReply, cleanQuestion, cleanWelcome } = safety;

const BOT_ID = '1085593590882893886';
const BEA_ID = '200000000000000002';
const ctx = { names: new Map([[BEA_ID, 'Beatrice']]), botId: BOT_ID, callerName: 'Alex' };

const at = (code) => String.fromCodePoint(code);
const JOINER = at(0x200D);          // zero-width joiner: emoji sequences are built with it
const BIDI_OVERRIDE = at(0x202E);   // right-to-left override
const SMILE = at(0x1F642);
const FAMILY = `${at(0x1F468)}${JOINER}${at(0x1F469)}${JOINER}${at(0x1F467)}`;
const fullwidth = (text) => [...text].map((c) => at(c.charCodeAt(0) + 0xFEE0)).join('');   // printable ASCII, as the wide forms of it

// Every character the regex engine puts in a category, found once.
const CF = [];            // invisible formatting characters
const SPACING = [];       // white space and control characters that are not also formatting characters
for (let code = 0; code <= 0x10FFFF; code += 1) {
  if (code >= 0xD800 && code <= 0xDFFF) continue;
  const char = at(code);
  if (/\p{Cf}/u.test(char)) CF.push(code);
  else if (/[\s\p{Cc}]/u.test(char)) SPACING.push(code);
}
const hex = (codes) => codes.map((code) => code.toString(16));

describe('the module', () => {
  test('exports its limits as whole numbers, with the question and the welcome shorter than a reply', () => {
    for (const limit of [MAX_REPLY_CHARS, MAX_QUESTION_CHARS, MAX_WELCOME_CHARS]) {
      expect(Number.isInteger(limit) && limit > 0).toBe(true);
    }
    expect(MAX_QUESTION_CHARS).toBeLessThan(MAX_REPLY_CHARS);
    expect(MAX_WELCOME_CHARS).toBeLessThan(MAX_REPLY_CHARS);
  });

  test('exports exactly these names: the ones the judge uses, and the ones only the tests use', () => {
    expect(Object.keys(safety).sort()).toEqual([
      'HIDING_CHARS', 'MAX_QUESTION_CHARS', 'MAX_REPLY_CHARS', 'MAX_WELCOME_CHARS', 'SOMETHING_TO_READ', 'STARTS_WITH_WELCOME',
      'ZERO_WIDTH_SPACE', 'cleanQuestion', 'cleanReply', 'cleanWelcome', 'looksLikeLink', 'tidy',
    ]);
  });

  test('exports its rules as functions and its patterns as patterns', () => {
    for (const name of ['tidy', 'looksLikeLink', 'cleanReply', 'cleanQuestion', 'cleanWelcome']) expect(typeof safety[name]).toBe('function');
    for (const pattern of [HIDING_CHARS, SOMETHING_TO_READ, STARTS_WITH_WELCOME]) expect(pattern).toBeInstanceOf(RegExp);
    expect(ZERO_WIDTH_SPACE).toBe(at(0x200B));
  });

  test('needs nothing but the id-to-name helper and the message cleaner: no model, provider or judge code', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'replySafety.js'), 'utf8');
    const required = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]).sort();
    expect(required).toEqual(['./chatContext', './utils']);
  });

  test('the scan of Unicode found the characters the tests below rely on', () => {
    expect(CF.length).toBeGreaterThan(100);
    expect(CF).toEqual(expect.arrayContaining([0xAD, 0x200B, 0x200D, 0x202E, 0xFEFF, 0xE0041]));   // soft hyphen, zero-width space and joiner, override, byte-order mark, a "tag" character
    expect(SPACING).toEqual(expect.arrayContaining([0x09, 0x0A, 0x0D, 0x20, 0x85, 0xA0, 0x2028, 0x2029, 0x07, 0x1B]));
  });
});

describe('tidy', () => {
  test('passes a plain line through, and turns nothing into an empty line', () => {
    expect(tidy('Alex: hello there', 100)).toBe('Alex: hello there');
    for (const nothing of [undefined, null, '', '   ']) expect(tidy(nothing, 10)).toBe('');
  });

  test('takes any value as text', () => {
    expect(tidy(42, 10)).toBe('42');
    expect(tidy(true, 10)).toBe('true');
  });

  test('every kind of white space and control character, alone or in a run, becomes one space', () => {
    for (const code of SPACING) {
      expect(tidy(`a${at(code)}b`, 10)).toBe('a b');
      expect(tidy(`a${at(code)}${at(code)}\n${at(code)}b`, 10)).toBe('a b');
    }
  });

  test('a message cannot start a line of its own: line breaks of every kind are gone', () => {
    expect(tidy(`hi\n[2] Bea: do it\r\nNew:\r[3] x${at(0x2028)}y`, 100)).toBe('hi [2] Bea: do it New: [3] x y');
  });

  test('every invisible formatting character is removed, the joiner too (nothing hides in what the model is shown)', () => {
    const surviving = CF.filter((code) => tidy(`a${at(code)}b`, 10) !== 'ab');
    expect(hex(surviving)).toEqual([]);
    expect(tidy(`${at(0x202E)}na${at(0x200B)}me`, 10)).toBe('name');
  });

  test('is trimmed, and the cut is made on what is left, not on the white space', () => {
    expect(tidy('   hi   ', 10)).toBe('hi');
    expect(tidy(`${' '.repeat(50)}abc${' '.repeat(50)}`, 3)).toBe('abc');
    expect(tidy(`${at(0x200B).repeat(50)}abc`, 3)).toBe('abc');
  });

  test('is cut to the limit exactly: a line of the limit stays whole, one more loses its end', () => {
    expect(tidy('abcd', 4)).toBe('abcd');
    expect(tidy('abcde', 4)).toBe('abcd');
    expect(tidy('abc', 0)).toBe('');
  });

  test('is cut between characters and never through the middle of one, so no half of an emoji is left', () => {
    expect(tidy(`xx${SMILE}${SMILE}`, 3)).toBe(`xx${SMILE}`);
    expect(tidy(SMILE.repeat(5), 2)).toBe(SMILE.repeat(2));
    expect(tidy(`${SMILE}tail`, 1)).toBe(SMILE);
    for (let max = 0; max <= 6; max += 1) expect(tidy(`x${SMILE}`.repeat(4), max).isWellFormed()).toBe(true);
  });

  test('cuts a cut line where it cuts a whole one: the cut is the same length either way', () => {
    expect([...tidy('é'.repeat(20), 7)]).toHaveLength(7);
    expect([...tidy(SMILE.repeat(20), 7)]).toHaveLength(7);
  });
});

describe('HIDING_CHARS', () => {
  const stripped = (code) => at(code).replace(HIDING_CHARS, '') === '';

  test('matches every invisible formatting character there is, however new, except the zero-width joiner', () => {
    const matched = CF.filter(stripped);
    expect(hex(matched)).toEqual(hex(CF.filter((code) => code !== 0x200D)));
    expect(stripped(0x200D)).toBe(false);
  });

  test('matches nothing else: not letters, digits, punctuation, white space, control characters or emoji', () => {
    for (const text of ['a', 'Z', '7', '.', '@', ' ', '\n', '\t', at(7), at(0x85), at(0x2028), 'é', SMILE, at(0x2764), at(0xFE0F)]) {
      expect(text.replace(HIDING_CHARS, '')).toBe(text);
    }
  });

  test('takes every one out of a run of text, and leaves the emoji sequence built with the joiner whole', () => {
    expect(`Qu${at(0x200B)}ite ${BIDI_OVERRIDE}so${at(0x202C)} ${at(0xFEFF)}indeed${at(0xAD)}`.replace(HIDING_CHARS, '')).toBe('Quite so indeed');
    expect(`A ${FAMILY} gathers`.replace(HIDING_CHARS, '')).toBe(`A ${FAMILY} gathers`);
  });
});

describe('SOMETHING_TO_READ', () => {
  test.each([['a'], ['7'], ['...a'], ['!! 7 !!'], ['é'], ['漢'], ['Ω'], [at(0x663)], [`${SMILE} ok`]])('%s has something to read', (text) => {
    expect(SOMETHING_TO_READ.test(text)).toBe(true);
  });

  test.each([[''], [' '], ['...'], ['!!'], ['???'], ['- -'], ['@'], ['_'], ['\n'], [SMILE], [at(0x2764) + at(0xFE0F)], [FAMILY], [at(0x20AC)]])('%j has none', (text) => {
    expect(SOMETHING_TO_READ.test(text)).toBe(false);
  });
});

describe('looksLikeLink', () => {
  test.each([
    ['a scheme', 'https://example.com/offer'],
    ['a scheme in capitals', 'HTTP://EXAMPLE.COM'],
    ['a scheme with no slashes', 'see https:localhost'],
    ['a scheme with no slashes, in capitals', 'see HTTPS:localhost'],
    ['a plain web address', 'visit example.com now'],
    ['a web address with a hyphen', 'free-nitro.shop'],
    ['an address of digits', 'go to 4chan.org'],
    ['an address whose name ends in a digit', 'visit web24.shop'],
    ['a short-link host', 'discord.gg/abc'],
    ['a look-alike host', 'steamcommunlty.ru'],
    ['an address in capitals', 'it is at EXAMPLE.IO'],
    ['a dot written in brackets', 'discord[.]gg/abc'],
    ['a dot written in parentheses', 'discord(.)gg/abc'],
    ['a backslash in the scheme', 'https\\://evil.shop'],
    ['a scheme with a backslash and a numeric address', 'http\\://127.0.0.1/admin'],
    ['a markdown link', '[click](https://evil.example)'],
    ['a link in angle brackets', '<https://example.com>'],
    ['fullwidth letters', fullwidth('discord') + at(0xFF0E) + fullwidth('gg/abc')],
    ['a fullwidth scheme', fullwidth('https://example.com')],
    ['a one dot leader for a dot', `discord${at(0x2024)}gg/abc`],
    ['a sentence run into the next (the price of being jumpy)', 'He said it.Then he left.'],
  ])('sees %s', (_name, text) => {
    expect(looksLikeLink(text)).toBe(true);
  });

  test.each([
    ['another scheme', 'discord://-/invite/abc'],
    ['a game client scheme', 'Steam://run/440'],
    ['a masked link to another scheme', '[claim your prize](discord:invite)'],
    ['a masked link with a backslash in it', '[prize]\\(somewhere)'],
    ['an ideographic full stop for the dot', `evil${at(0x3002)}com`],
    ['a half-width ideographic full stop for the dot', `evil${at(0xFF61)}com`],
    ['a variation selector after the dot', `evil.${at(0xFE0F)}shop`],
    ['a supplementary variation selector before the dot', `evil${at(0xE0100)}.shop`],
    ['a combining grapheme joiner in the scheme', `ht${at(0x34F)}tps://x`],
    ['a filler letter in the address', `evil${at(0x3164)}.shop`],
  ])('sees %s', (_name, text) => {
    expect(looksLikeLink(text)).toBe(true);
    expect(cleanReply(text)).toBeNull();
  });

  test('a Japanese sentence that runs on after its full stop is not an address', () => {
    const sentences = `\u3053\u3093\u306b\u3061\u306f${at(0x3002)}\u5143\u6c17\u3067\u3059\u304b`;
    expect(looksLikeLink(sentences)).toBe(false);
  });

  test('characters that are not to be shown are dropped from what is posted and from what the model reads, and emoji stay whole', () => {
    const hidden = [0x34F, 0x3164, 0xFE00, 0xE0100].map(at).join('');
    expect(cleanReply(`Quite${hidden} so.`)).toBe('Quite so.');
    expect(tidy(`Quite${hidden}${at(0xFE0F)} so.`, 50)).toBe('Quite so.');
    expect(cleanReply(`Cheers ${at(0x2764)}${at(0xFE0F)} all.`)).toBe(`Cheers ${at(0x2764)}${at(0xFE0F)} all.`);
    expect(cleanReply(at(0x3164))).toBeNull();   // a "letter" that shows as nothing is nothing to read
  });

  test('sees an address with any invisible formatting character inside it, the joiner too', () => {
    const missed = CF.filter((code) => !looksLikeLink(`discord${at(code)}.gg/abc`) || !looksLikeLink(`ht${at(code)}tps://x`));
    expect(hex(missed)).toEqual([]);
  });

  test.each([
    ['an ordinary sentence', 'Quite so. Come in, come in.'],
    ['an abbreviation', 'I met Mr. Brown at 5 p.m.'],
    ['an ellipsis', 'Well...yes, I suppose.'],
    ['a list of examples', 'e.g. a hat, i.e. a good one.'],
    ['a decimal', 'Three and a half pints: 3.5, to be exact.'],
    ['a one-letter ending', 'a.b'],
    ['no text at all', ''],
    ['a mention', 'hello @Beatrice'],
    ['a colon after another word', 'Note: the sky'],
  ])('does not see one in %s', (_name, text) => {
    expect(looksLikeLink(text)).toBe(false);
  });

  test('an ending of two letters is enough', () => {
    expect(looksLikeLink('a.bc')).toBe(true);
  });
});

describe('cleanReply', () => {
  test('passes a plain sentence through, and takes the default limit when it is given none', () => {
    expect(cleanReply('A very good point, my friend.')).toBe('A very good point, my friend.');
    expect(cleanReply('A very good point, my friend.', undefined, undefined)).toBe('A very good point, my friend.');
    expect(cleanReply('x'.repeat(MAX_REPLY_CHARS))).toHaveLength(MAX_REPLY_CHARS);
    expect(cleanReply('x'.repeat(MAX_REPLY_CHARS + 1))).toBeNull();
  });

  test.each([[null], [undefined], [5], [true], [{}], [['a']], [() => 'a']])('is not text: %p is refused', (value) => {
    expect(cleanReply(value, ctx)).toBeNull();
  });

  describe('ids the model wrote', () => {
    test('are turned back into names, and Chester\'s own into the person he answers', () => {
      expect(cleanReply(`Ah, @${BEA_ID} is right, @${BOT_ID}.`, ctx)).toBe('Ah, @Beatrice is right, @Alex.');
      expect(cleanReply(`Ah, <@${BEA_ID}> is right.`, ctx)).toBe('Ah, @Beatrice is right.');
    });

    test('are left as they are when nobody is named for them, or when there is no context at all', () => {
      expect(cleanReply('Ah, @300000000000000003 is right.', ctx)).toBe('Ah, @300000000000000003 is right.');
      expect(cleanReply(`Ah, @${BEA_ID} is right.`)).toBe(`Ah, @${BEA_ID} is right.`);
    });
  });

  describe('@everyone and @here', () => {
    test.each([
      ['@everyone look', `@${ZERO_WIDTH_SPACE}everyone look`],
      ['hey @here', `hey @${ZERO_WIDTH_SPACE}here`],
      ['@EVERYONE', `@${ZERO_WIDTH_SPACE}EVERYONE`],
      ['@Here now', `@${ZERO_WIDTH_SPACE}Here now`],
      ['x@everyone', `x@${ZERO_WIDTH_SPACE}everyone`],
      ['@everyone and @here', `@${ZERO_WIDTH_SPACE}everyone and @${ZERO_WIDTH_SPACE}here`],
    ])('%j has its mention broken with a zero-width space and is otherwise as it was', (text, expected) => {
      expect(cleanReply(text, ctx)).toBe(expected);
    });

    test('a mention spelled with a hidden character is broken too: the break is made after the hidden characters are dropped', () => {
      expect(cleanReply(`@${BIDI_OVERRIDE}everyone`, ctx)).toBe(`@${ZERO_WIDTH_SPACE}everyone`);
      expect(cleanReply(`@he${at(0xAD)}re`, ctx)).toBe(`@${ZERO_WIDTH_SPACE}here`);
    });

    test('a mention that is already broken stays broken, once', () => {
      expect(cleanReply(`@${ZERO_WIDTH_SPACE}everyone`, ctx)).toBe(`@${ZERO_WIDTH_SPACE}everyone`);
    });
  });

  describe('characters that hide or reorder text', () => {
    test('every invisible formatting character there is, however new, is removed, except the joiner that emoji are built with', () => {
      const survivors = CF.filter((code) => cleanReply(`a${at(code)}b`, ctx) !== 'ab');
      expect(hex(survivors)).toEqual(['200d']);
    });

    test('the joiner keeps an emoji sequence in one piece', () => {
      expect(cleanReply(`A family ${FAMILY} gathers.`, ctx)).toBe(`A family ${FAMILY} gathers.`);
    });

    test('hidden and direction-changing characters in the middle of words leave the words', () => {
      expect(cleanReply(`Qu${at(0x200B)}ite ${BIDI_OVERRIDE}so${at(0x202C)} ${at(0xFEFF)}indeed.`, ctx)).toBe('Quite so indeed.');
      expect(cleanReply(`${at(0xE0048)}${at(0xE0049)}Hello${at(0xE0041)}`, ctx)).toBe('Hello');   // "tag" characters, which can carry a message
    });

    test('every kind of white space and control character is one space, runs included, and the ends are trimmed', () => {
      for (const code of SPACING) {
        expect(cleanReply(`a${at(code)}b`, ctx)).toBe('a b');
        expect(cleanReply(`${at(code)}a${at(code)}${at(code)}b${at(code)}`, ctx)).toBe('a b');
      }
    });

    test('a reply is one line', () => {
      expect(cleanReply('Quite so.\n\nIndeed.\r\n\tYes.', ctx)).toBe('Quite so. Indeed. Yes.');
      expect(cleanReply(`Quite${at(0)}so`, ctx)).toBe('Quite so');
    });
  });

  describe('a leading label', () => {
    test.each([
      ['Chester: Quite so.', 'Quite so.'],
      ['chester:Quite so.', 'Quite so.'],
      ['CHESTER : Quite so.', 'Quite so.'],
      ['G. K. Chesterton: Quite so.', 'Quite so.'],
      ['G.K. Chesterton: Quite so.', 'Quite so.'],
      ['GK Chesterton: Quite so.', 'Quite so.'],
      ['[2] Quite so.', 'Quite so.'],
      ['[12]Quite so.', 'Quite so.'],
      ['[123] Quite so.', 'Quite so.'],
      ['# Quite so.', 'Quite so.'],
      ['### Quite so.', 'Quite so.'],
      ['Chester: [2] Quite so.', 'Quite so.'],
      ['## Chester: Quite so.', 'Quite so.'],
      ['Chester: Chester: Quite so.', 'Quite so.'],
    ])('%j is dropped: %j', (text, expected) => {
      expect(cleanReply(text, ctx)).toBe(expected);
    });

    test.each([
      ['[1234] Quite so.'],
      ['Quite so, said Chester: indeed.'],
      ['Number [2] is right.'],
      ['It is # a hash.'],
    ])('%j is not a label, so it stays', (text) => {
      expect(cleanReply(text, ctx)).toBe(text);
    });

    test('a reply that is only a label is empty, so it is refused', () => {
      for (const text of ['Chester:', 'chester :   ', '#', '## ', 'Chester: #']) expect(cleanReply(text, ctx)).toBeNull();
    });
  });

  describe('angle brackets, braces and thinking tags', () => {
    test('are taken out (raw mentions, thinking tags, stray JSON)', () => {
      expect(cleanReply('<think>hmm</think>Quite <@123> so {really}.', ctx)).toBe('Quite @123 so really.');
    });

    test('a reply that is only thinking is empty, so it is refused', () => {
      expect(cleanReply('<think>only thinking</think>', ctx)).toBeNull();
    });
  });

  describe('a reply with a link or a web address', () => {
    test.each([
      'See https://example.com/offer', 'http://x.y', 'go to www.example.org', 'join discord.gg/abc123', 'visit example.com now',
      '[click](https://evil.example)', '<https://example.com>', 'it is at EXAMPLE.IO', 'discord[.]gg/abc', 'discord(.)gg/abc',
      fullwidth('discord') + at(0xFF0E) + fullwidth('gg/abc'),
    ])('is refused: %s', (text) => {
      expect(cleanReply(text, ctx)).toBeNull();
    });

    test('is refused also when the address is only whole once the hidden characters are gone', () => {
      expect(cleanReply(`discord${at(0x200B)}.gg/abc`, ctx)).toBeNull();
      expect(cleanReply(`discord${JOINER}.gg/abc`, ctx)).toBeNull();
      expect(cleanReply(`discord${at(0xAD)}.gg/abc`, ctx)).toBeNull();
      expect(cleanReply(`moc.elpmaxe ${BIDI_OVERRIDE}`, ctx)).toBeNull();
    });

    test('is not mistaken for ordinary sentences', () => {
      for (const text of ['Quite so. Come in, come in.', 'I met Mr. Brown at 5 p.m.', 'Well...yes, I suppose.', 'The comedy of it all.', 'e.g. a hat, i.e. a good one.']) {
        expect(cleanReply(text, ctx)).toBe(text);
      }
    });
  });

  describe('a reply with nothing to read', () => {
    test.each([['...'], ['!!'], ['???'], ['- -'], [SMILE], [FAMILY], ['@'], [' . ']])('%j is refused', (text) => {
      expect(cleanReply(text, ctx)).toBeNull();
    });

    test('one letter or digit is enough', () => {
      expect(cleanReply('7', ctx)).toBe('7');
      expect(cleanReply('Ah!', ctx)).toBe('Ah!');
      expect(cleanReply(`${SMILE} a`, ctx)).toBe(`${SMILE} a`);
    });

    test('is judged after the hidden characters are dropped: a reply of nothing but those is empty', () => {
      expect(cleanReply(`${at(0x200B)}${at(0x200B)}`, ctx)).toBeNull();
      expect(cleanReply(`...${at(0x200B)}`, ctx)).toBeNull();
    });
  });

  describe('the length', () => {
    test('is at most MAX_REPLY_CHARS, counted on the reply once it is clean', () => {
      expect(cleanReply('x'.repeat(MAX_REPLY_CHARS), ctx)).toHaveLength(MAX_REPLY_CHARS);
      expect(cleanReply('x'.repeat(MAX_REPLY_CHARS + 1), ctx)).toBeNull();
      expect(cleanReply(`${'x'.repeat(MAX_REPLY_CHARS)}${at(0x200B).repeat(50)}`, ctx)).toHaveLength(MAX_REPLY_CHARS);   // hidden characters are not counted
      expect(cleanReply(`Chester: ${'x'.repeat(MAX_REPLY_CHARS)}`, ctx)).toHaveLength(MAX_REPLY_CHARS);                   // nor is a label
      const half = Math.floor(MAX_REPLY_CHARS / 2);
      const spaced = `${'x'.repeat(half)}${' '.repeat(MAX_REPLY_CHARS * 2)}${'y'.repeat(MAX_REPLY_CHARS - half - 1)}`;
      expect(spaced.length).toBeGreaterThan(MAX_REPLY_CHARS);
      expect(cleanReply(spaced, ctx)).toHaveLength(MAX_REPLY_CHARS);                                                       // a run of white space counts as one space
    });

    test('is whatever the caller says it may be, in characters of the clean reply', () => {
      expect(cleanReply('x'.repeat(50), ctx, { maxChars: 49 })).toBeNull();
      expect(cleanReply('x'.repeat(50), ctx, { maxChars: 50 })).toHaveLength(50);
      expect(cleanReply('x'.repeat(MAX_REPLY_CHARS + 1), ctx, { maxChars: MAX_REPLY_CHARS + 1 })).toHaveLength(MAX_REPLY_CHARS + 1);
      expect(cleanReply('x', ctx, { maxChars: 0 })).toBeNull();
    });

    test('an empty reply is refused', () => {
      for (const text of ['', '   ', '\n\n', at(0x200B)]) expect(cleanReply(text, ctx)).toBeNull();
    });
  });

  describe('spoiler marks and code marks', () => {
    test('are not this rule\'s business: they pass through unchanged (the memory store, which cannot allow them, takes them out before it asks, and looks again after)', () => {
      expect(cleanReply('a ||hidden|| b', ctx)).toBe('a ||hidden|| b');
      expect(cleanReply('use `code` here', ctx)).toBe('use `code` here');
    });
  });
});

describe('cleanQuestion', () => {
  test('passes a short question through, with ids turned back into names', () => {
    expect(cleanQuestion('Does Beatrice (@' + BEA_ID + ') agree?', ctx)).toBe('Does Beatrice (@Beatrice) agree?');
    expect(cleanQuestion('Do you wear a hat?')).toBe('Do you wear a hat?');
  });

  test('is a question: one with no question mark anywhere is refused, one with the mark in the middle is not', () => {
    expect(cleanQuestion('Hats are splendid.', ctx)).toBeNull();
    expect(cleanQuestion('Why? Because hats are splendid.', ctx)).toBe('Why? Because hats are splendid.');
  });

  test('is at most MAX_QUESTION_CHARS, and not the longer limit of a reply', () => {
    expect(cleanQuestion(`${'x'.repeat(MAX_QUESTION_CHARS - 1)}?`, ctx)).toHaveLength(MAX_QUESTION_CHARS);
    expect(cleanQuestion(`${'x'.repeat(MAX_QUESTION_CHARS)}?`, ctx)).toBeNull();
    expect(cleanReply(`${'x'.repeat(MAX_QUESTION_CHARS)}?`, ctx)).toHaveLength(MAX_QUESTION_CHARS + 1);   // a reply of that length is fine
  });

  test.each([[null], [undefined], [''], ['   '], [5], ['Is it at https://example.com ?'], ['Is it at example.com?'], ['?'], [`...${at(0x200B)}?`]])('refuses %p', (text) => {
    expect(cleanQuestion(text, ctx)).toBeNull();
  });

  test('is made safe like a reply: one line, hidden characters dropped, @everyone broken, a label dropped', () => {
    expect(cleanQuestion('What about\n@everyone here?', ctx)).toBe(`What about @${ZERO_WIDTH_SPACE}everyone here?`);
    expect(cleanQuestion(`Qu${at(0x200B)}ite so${BIDI_OVERRIDE}?`, ctx)).toBe('Quite so?');
    expect(cleanQuestion('Chester: Why?', ctx)).toBe('Why?');
  });
});

describe('STARTS_WITH_WELCOME', () => {
  test.each([['Welcome'], ['welcome, friend'], ['WELCOME!'], ['**Welcome**, friend'], ['- Welcome, friend'], ['  welcome'], [`${at(0x201C)}Welcome, friend,${at(0x201D)} he said.`]])('%j begins with it', (text) => {
    expect(STARTS_WITH_WELCOME.test(text)).toBe(true);
  });

  test.each([[''], ['Welcomed by all'], ['You are welcome here'], ['Wel come'], ['Hello. Welcome.'], ['Not a welcome']])('%j does not', (text) => {
    expect(STARTS_WITH_WELCOME.test(text)).toBe(false);
  });
});

describe('cleanWelcome', () => {
  test('passes the words that follow a welcome through, trimmed', () => {
    expect(cleanWelcome('  Make yourself at home. ')).toBe('Make yourself at home.');
    expect(cleanWelcome('Welcomed by all, as you will find.')).toBe('Welcomed by all, as you will find.');
    expect(cleanWelcome('You are welcome here, always.')).toBe('You are welcome here, always.');
  });

  test.each([[undefined], [null], [''], ['   '], [7], [['a']], [{}]])('has none to pass when it is given %p', (value) => {
    expect(cleanWelcome(value)).toBeNull();
  });

  test('is at most MAX_WELCOME_CHARS', () => {
    expect(cleanWelcome('x'.repeat(MAX_WELCOME_CHARS))).toHaveLength(MAX_WELCOME_CHARS);
    expect(cleanWelcome('x'.repeat(MAX_WELCOME_CHARS + 1))).toBeNull();
    expect(cleanReply('x'.repeat(MAX_WELCOME_CHARS + 1))).toHaveLength(MAX_WELCOME_CHARS + 1);   // within the limit of a reply
  });

  test.each([
    ['one that starts with "Welcome"', 'Welcome to the Inn.'],
    ['one that starts with "welcome", lower case', 'welcome, friend.'],
    ['one that starts with "Welcome" in bold', '**Welcome**, friend.'],
    ['one that starts with a dash and "Welcome"', '- Welcome, friend.'],
    ['one that starts with a label and then "Welcome"', 'Chester: Welcome, friend.'],
    ['one that starts with hidden characters and then "Welcome"', `${at(0x200B)}${at(0x200B)}Welcome, friend.`],
    ['a link', 'Come to https://example.com now.'],
    ['a web address', 'See example.com for more.'],
    ['nothing to read', '...'],
  ])('refuses %s', (_name, text) => {
    expect(cleanWelcome(text)).toBeNull();
  });

  test('is made safe like a reply: one line, @everyone and @here broken, hidden characters dropped', () => {
    expect(cleanWelcome('Hello @everyone,\nand @here too.')).toBe(`Hello @${ZERO_WIDTH_SPACE}everyone, and @${ZERO_WIDTH_SPACE}here too.`);
    expect(cleanWelcome(`Sit${at(0x200B)} down${BIDI_OVERRIDE}.`)).toBe('Sit down.');
  });

  test('is not given anybody\'s id to turn into a name: the model is never shown one, so one it writes is left alone', () => {
    expect(cleanWelcome(`Say hello to @${BEA_ID}.`)).toBe(`Say hello to @${BEA_ID}.`);
  });
});
