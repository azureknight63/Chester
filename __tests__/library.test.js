const fs = require('fs');
const os = require('os');
const path = require('path');
const library = require('../commands/library');

const { normalize, loadLibrary, findMatches, pickFile, chunkLines, listBooks } = library._internal;
const { suggestions, TEXT, PICK_ID, PICK_TTL_MS, MAX_CHOICES, MAX_CHOICE_CHARS, MAX_TITLE_INPUT, MAX_LISTED } = library._internal;

function makeLibrary(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-lib-test-'));
  for (const [folder, files] of Object.entries(spec)) {
    fs.mkdirSync(path.join(dir, folder));
    for (const [name, size] of Object.entries(files)) fs.writeFileSync(path.join(dir, folder, name), 'x'.repeat(size));
  }
  return dir;
}

describe('library command: lookup helpers', () => {
  let dir;
  beforeAll(() => {
    dir = makeLibrary({
      Orthodoxy: { 'Orthodoxy.pdf': 10, 'Orthodoxy.epub': 10, 'Orthodoxy.txt': 10 },
      Whats_Wrong_With_The_World: { 'Whats_Wrong_With_The_World.pdf': 10 },
      The_Wisdom_of_Father_Brown: { 'a.epub': 10, 'a.txt': 10 },
      The_Secret_of_Father_Brown: { 'b.pdf': 10 },
      Charles_Dickens: { 'c.pdf': 10 },
      Appreciations_of_Charles_Dickens: { 'd.pdf': 10 },
      Empty_Folder: { 'notes.md': 5 },
    });
    fs.writeFileSync(path.join(dir, 'stray-file.txt'), 'ignore me');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('normalize ignores case, punctuation and underscores', () => {
    expect(normalize("What's Wrong_With  THE World!")).toBe('whats wrong with the world');
  });

  test('loadLibrary finds each book and its formats, skipping stray files and bookless folders', () => {
    const books = loadLibrary(dir);
    expect(books.map((b) => b.folder)).toEqual([
      'Appreciations_of_Charles_Dickens', 'Charles_Dickens', 'Orthodoxy',
      'The_Secret_of_Father_Brown', 'The_Wisdom_of_Father_Brown', 'Whats_Wrong_With_The_World',
    ]);
    const ortho = books.find((b) => b.folder === 'Orthodoxy');
    expect(Object.keys(ortho.files).sort()).toEqual(['epub', 'pdf', 'txt']);
    expect(ortho.title).toBe('Orthodoxy');
  });

  test('findMatches: exact title wins over partial matches', () => {
    const books = loadLibrary(dir);
    expect(findMatches(books, 'charles dickens').map((b) => b.folder)).toEqual(['Charles_Dickens']);
  });

  test('findMatches: partial, multi-word, punctuation-insensitive', () => {
    const books = loadLibrary(dir);
    expect(findMatches(books, 'whats wrong').map((b) => b.folder)).toEqual(['Whats_Wrong_With_The_World']);
    expect(findMatches(books, "what's wrong").map((b) => b.folder)).toEqual(['Whats_Wrong_With_The_World']);
    expect(findMatches(books, 'father brown')).toHaveLength(2);
    expect(findMatches(books, 'wisdom brown').map((b) => b.folder)).toEqual(['The_Wisdom_of_Father_Brown']);
  });

  test('findMatches: nothing for unknown or empty terms', () => {
    const books = loadLibrary(dir);
    expect(findMatches(books, 'moby dick')).toEqual([]);
    expect(findMatches(books, '   ')).toEqual([]);
  });

  test('pickFile gives the requested format, or falls back when the book lacks it', () => {
    const books = loadLibrary(dir);
    const ortho = books.find((b) => b.folder === 'Orthodoxy');
    expect(pickFile(ortho, 'epub')).toMatchObject({ fmt: 'epub', substituted: false });
    const wisdom = books.find((b) => b.folder === 'The_Wisdom_of_Father_Brown');
    expect(pickFile(wisdom, 'pdf')).toMatchObject({ fmt: 'epub', substituted: true });
  });

  test('pickFile skips a format that exceeds the upload limit and reports when none fit', () => {
    const big = makeLibrary({ Big_Book: { 'Big_Book.pdf': 50, 'Big_Book.epub': 5 } });
    try {
      const [book] = loadLibrary(big);
      expect(pickFile(book, 'pdf', 20)).toMatchObject({ fmt: 'epub', substituted: true });
      const none = pickFile(book, 'pdf', 2);
      expect(none.file).toBeNull();
      expect(none.tooBig.sort()).toEqual(['epub', 'pdf']);
    } finally { fs.rmSync(big, { recursive: true, force: true }); }
  });

  test('chunkLines keeps every message under the Discord limit', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `${i + 1}: A Fairly Long Title Indeed Number ${i}`);
    const chunks = chunkLines('Header\n\n', lines);
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((c) => expect(c.length).toBeLessThanOrEqual(2000));
    expect(chunks.join('\n')).toContain('200: A Fairly');
  });

  test('listBooks numbers titles from one', () => {
    expect(listBooks([{ title: 'A' }, { title: 'B' }])).toEqual(['1: A', '2: B']);
  });
});

describe('library command: slash command definition', () => {
  test('offers a title and a format option with the three bindings', () => {
    const json = library.data.toJSON();
    expect(json.name).toBe('library');
    const fmt = json.options.find((o) => o.name === 'format');
    expect(fmt.choices.map((c) => c.value)).toEqual(['pdf', 'epub', 'txt']);
    const title = json.options.find((o) => o.name === 'title');
    // long enough for every title on the shelves, so a suggestion picked from the list is never refused
    expect(title.max_length).toBe(MAX_TITLE_INPUT);
    expect(Math.max(...loadLibrary().map((b) => b.title.length))).toBeLessThanOrEqual(title.max_length);
    expect(title.autocomplete).toBe(true);
    expect(json.description.length).toBeLessThanOrEqual(100);
    json.options.forEach((o) => expect(o.description.length).toBeLessThanOrEqual(100));
  });
});

describe('library command: execute (real library folder)', () => {
  function fakeInteraction(opts) {
    return {
      options: { getString: (n) => opts[n] ?? null },
      attachmentSizeLimit: 25 * 1024 * 1024,
      reply: jest.fn().mockResolvedValue(),
      followUp: jest.fn().mockResolvedValue(),
      deferReply: jest.fn().mockResolvedValue(),
      editReply: jest.fn().mockResolvedValue({ id: `reply-${Math.random()}` }),
      user: { id: '100000000000000001' },
      id: `interaction-${Math.random()}`,
    };
  }

  test("'all' lists the whole collection", async () => {
    const i = fakeInteraction({});
    await library.execute(i);
    expect(i.reply).toHaveBeenCalledTimes(1);
    const sent = [i.reply.mock.calls[0][0], ...i.followUp.mock.calls.map((c) => c[0])].join('\n');
    expect(sent).toContain('Orthodoxy');
    expect(sent).toContain('The Man Who Was Thursday');
    [i.reply.mock.calls[0][0], ...i.followUp.mock.calls.map((c) => c[0])].forEach((m) => expect(m.length).toBeLessThanOrEqual(2000));
  });

  test('sends the requested EPUB as an attachment', async () => {
    const i = fakeInteraction({ title: 'Orthodoxy', format: 'epub' });
    await library.execute(i);
    const arg = i.editReply.mock.calls.at(-1)[0];
    expect(arg.content).toMatch(/Orthodoxy.*EPUB/);
    expect(arg.files).toHaveLength(1);
    expect(arg.files[0].attachment).toMatch(/Orthodoxy\.epub$/);
  });

  test('defaults to PDF', async () => {
    const i = fakeInteraction({ title: 'heretics' });
    await library.execute(i);
    expect(i.editReply.mock.calls.at(-1)[0].files[0].attachment).toMatch(/Heretics\.pdf$/);
  });

  test('asks for precision when a term names several books', async () => {
    const i = fakeInteraction({ title: 'father brown' });
    await library.execute(i);
    const msg = i.editReply.mock.calls.at(-1)[0];
    expect(msg.content).toMatch(/Several volumes/);
    expect(msg.content).toContain('The Innocence Of Father Brown');
    expect(msg.files).toBeUndefined();   // nothing is sent until one is chosen
  });

  test('apologises for an unknown title', async () => {
    const i = fakeInteraction({ title: 'moby dick' });
    await library.execute(i);
    expect(i.editReply.mock.calls.at(-1)[0]).toMatch(/could not find/);
  });
});

const TOKEN = 'SECRET-INTERACTION-TOKEN';
/** What discord.js throws when Discord refuses a reply: the url holds the interaction's token. */
const refused = () => Object.assign(new Error('Unknown interaction'), {
  code: 10062, url: `https://discord.com/api/v10/webhooks/1/${TOKEN}/messages/@original`,
});

describe('library command: suggestions for the title option', () => {
  const books = loadLibrary();

  test('with nothing typed: "all" first, then titles, never more than Discord takes', () => {
    const got = suggestions(books, '');
    expect(got[0]).toEqual({ name: TEXT.allChoice, value: 'all' });
    expect(got).toHaveLength(MAX_CHOICES);
    expect(got.slice(1).map((c) => c.value)).toEqual(books.slice(0, MAX_CHOICES - 1).map((b) => b.title));
  });

  test('a partial title gives the matching books, and each value runs the command to that one book', () => {
    const got = suggestions(books, 'father brown');
    expect(got.map((c) => c.value)).toEqual(findMatches(books, 'father brown').map((b) => b.title));
    expect(got.length).toBeGreaterThan(1);
    for (const c of got) expect(findMatches(books, c.value)).toHaveLength(1);
  });

  test('"all" is offered only while it could be what is being typed', () => {
    expect(suggestions(books, 'al')[0].value).toBe('all');
    expect(suggestions(books, 'orthodoxy').map((c) => c.value)).toEqual(['Orthodoxy']);
    expect(suggestions(books, 'moby dick')).toEqual([]);
  });

  test('names and values stay inside Discord\'s 100 characters, even for a book with a very long title', () => {
    const long = { folder: 'x', title: 'A'.repeat(MAX_CHOICE_CHARS + 1), key: 'a'.repeat(MAX_CHOICE_CHARS + 1), files: { pdf: 'x' } };
    const got = suggestions([...books, long], 'a');
    expect(got.length).toBeLessThanOrEqual(MAX_CHOICES);
    for (const c of got) {
      expect(c.name.length).toBeLessThanOrEqual(MAX_CHOICE_CHARS);
      expect(c.value.length).toBeLessThanOrEqual(MAX_CHOICE_CHARS);
    }
    expect(suggestions([long], 'aaa')).toEqual([]);
  });

  test('autocomplete answers with the suggestions for the title, and with nothing for any other option', async () => {
    const respond = jest.fn().mockResolvedValue();
    await library.autocomplete({ options: { getFocused: () => ({ name: 'title', value: 'thursday' }) }, respond });
    expect(respond).toHaveBeenCalledWith([{ name: 'The Man Who Was Thursday', value: 'The Man Who Was Thursday' }]);
    await library.autocomplete({ options: { getFocused: () => ({ name: 'format', value: 'p' }) }, respond });
    expect(respond).toHaveBeenLastCalledWith([]);
  });
});

describe('library command: the menu offered when several books match', () => {
  const OWNER = '100000000000000001';
  const OTHER = '100000000000000002';
  const NOW = 1_800_000_000_000;
  const now = () => NOW;
  let seq = 0;
  let errors;

  beforeEach(() => {
    errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  /** A choice made in the menu: by `user`, of the book in folder `value`, on a message `age` ms old. */
  function pick({ user = OWNER, owner = OWNER, value = 'The_Wisdom_of_Father_Brown', fmt = 'epub', age = 60_000, messageId } = {}) {
    seq += 1;
    return {
      id: `pick-${seq}`,
      customId: `${PICK_ID}:${fmt}:${owner}`,
      isStringSelectMenu: () => true,
      user: { id: user },
      values: [value],
      message: { id: messageId ?? `message-${seq}`, createdTimestamp: NOW - age },
      attachmentSizeLimit: 25 * 1024 * 1024,
      reply: jest.fn().mockResolvedValue(),
      update: jest.fn().mockResolvedValue(),
      deferUpdate: jest.fn().mockResolvedValue(),
      editReply: jest.fn().mockResolvedValue(),
    };
  }

  test('the reply offers a menu of the matches, whose id names the person who asked and the format', async () => {
    const i = {
      options: { getString: (n) => ({ title: 'father brown', format: 'txt' })[n] ?? null },
      user: { id: OWNER }, id: 'i-1',
      reply: jest.fn(), followUp: jest.fn(), deferReply: jest.fn().mockResolvedValue(), editReply: jest.fn().mockResolvedValue({ id: 'm-x' }),
    };
    await library.execute(i);
    const { components } = i.editReply.mock.calls[0][0];
    const menu = components[0].toJSON().components[0];
    expect(menu.custom_id).toBe(`${PICK_ID}:txt:${OWNER}`);
    expect(menu.options.map((o) => o.value)).toEqual(findMatches(loadLibrary(), 'father brown').map((b) => b.folder));
    for (const o of menu.options) expect(o.label.length).toBeLessThanOrEqual(MAX_CHOICE_CHARS);
  });

  test('more matches than a menu can hold: the menu has Discord\'s 25, and the reply says it holds only the first', async () => {
    const i = {
      options: { getString: (n) => ({ title: 'the' })[n] ?? null },
      user: { id: OWNER }, id: 'i-2',
      reply: jest.fn(), followUp: jest.fn(), deferReply: jest.fn().mockResolvedValue(), editReply: jest.fn().mockResolvedValue({ id: 'm-y' }),
    };
    expect(findMatches(loadLibrary(), 'the').length).toBeGreaterThan(MAX_CHOICES);   // so this is the case it claims to be
    await library.execute(i);
    const { content, components } = i.editReply.mock.calls[0][0];
    expect(components[0].toJSON().components[0].options).toHaveLength(MAX_CHOICES);
    expect(content).toContain(TEXT.chooseFirst(MAX_CHOICES));
    expect(content).toContain(`...and ${findMatches(loadLibrary(), 'the').length - MAX_LISTED} more.`);
    expect(content.length).toBeLessThanOrEqual(2000);
  });

  test('the person who asked gets the book they chose, in the format they asked for, and the menu goes', async () => {
    const i = pick();
    await library.handleComponent(i, { now });
    expect(i.deferUpdate).toHaveBeenCalledTimes(1);
    const sent = i.editReply.mock.calls[0][0];
    expect(sent.components).toEqual([]);
    expect(sent.content).toMatch(/The Wisdom of Father Brown.*EPUB/);
    expect(sent.files[0].attachment).toMatch(/\.epub$/);
  });

  test('a format the id does not know is not trusted: the default is sent', async () => {
    const i = pick({ fmt: 'exe' });
    await library.handleComponent(i, { now });
    expect(i.editReply.mock.calls[0][0].files[0].attachment).toMatch(/\.pdf$/);
  });

  test('someone else pressing it is told so, privately, and nothing is sent or changed', async () => {
    const i = pick({ user: OTHER });
    await library.handleComponent(i, { now });
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: TEXT.notYours, flags: expect.any(Number) }));
    expect(i.reply.mock.calls[0][0].flags & 64).toBe(64);   // MessageFlags.Ephemeral
    expect(i.deferUpdate).not.toHaveBeenCalled();
    expect(i.update).not.toHaveBeenCalled();
    expect(i.editReply).not.toHaveBeenCalled();
  });

  test('a menu older than its time is put away, not used', async () => {
    const i = pick({ age: PICK_TTL_MS + 1 });
    await library.handleComponent(i, { now });
    expect(i.update).toHaveBeenCalledWith({ content: TEXT.stale, components: [] });
    expect(i.editReply).not.toHaveBeenCalled();
    const fresh = pick({ age: PICK_TTL_MS - 1 });
    await library.handleComponent(fresh, { now });
    expect(fresh.editReply.mock.calls[0][0].files).toHaveLength(1);
  });

  test('a double click sends the book once; the second is told it is coming', async () => {
    const first = pick({ messageId: 'double' });
    const second = pick({ messageId: 'double' });
    await Promise.all([library.handleComponent(first, { now }), library.handleComponent(second, { now })]);
    expect(first.editReply).toHaveBeenCalledTimes(1);
    expect(second.editReply).not.toHaveBeenCalled();
    expect(second.deferUpdate).not.toHaveBeenCalled();
    expect(second.reply).toHaveBeenCalledWith(expect.objectContaining({ content: TEXT.alreadyComing }));
  });

  test('a book no longer on the shelves: the menu goes, and the person is told', async () => {
    const i = pick({ value: 'Not_A_Real_Book' });
    await library.handleComponent(i, { now });
    expect(i.update).toHaveBeenCalledWith({ content: TEXT.gone, components: [] });
  });

  test('a control of some other shape is refused privately', async () => {
    const i = { ...pick(), customId: `${PICK_ID}:pdf:` };
    await library.handleComponent(i, { now });
    expect(i.reply).toHaveBeenCalledWith(expect.objectContaining({ content: TEXT.unknownControl }));
    const button = { ...pick(), isStringSelectMenu: () => false };
    await library.handleComponent(button, { now });
    expect(button.reply).toHaveBeenCalledWith(expect.objectContaining({ content: TEXT.unknownControl }));
  });

  test('a failing upload does not throw: the person is told it slipped, and the log has one line, no token', async () => {
    const i = pick();
    i.editReply.mockRejectedValueOnce(refused()).mockResolvedValueOnce();
    await expect(library.handleComponent(i, { now })).resolves.toBeUndefined();
    expect(i.editReply).toHaveBeenLastCalledWith({ content: TEXT.slipped, components: [] });
    const logged = errors.mock.calls.flat().map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
    expect(logged).toMatch(/Unknown interaction/);
    expect(logged).not.toContain(TOKEN);
  });

  test('and when the apology is refused as well, it still does not throw', async () => {
    const i = pick();
    i.editReply.mockRejectedValue(refused());
    await expect(library.handleComponent(i, { now })).resolves.toBeUndefined();
  });

  test('when the click cannot be acknowledged, the menu is not marked as used: a second try works', async () => {
    const first = pick({ messageId: 'retry' });
    first.deferUpdate.mockRejectedValue(refused());
    await expect(library.handleComponent(first, { now })).rejects.toThrow('Unknown interaction');
    const again = pick({ messageId: 'retry' });
    await library.handleComponent(again, { now });
    expect(again.editReply.mock.calls[0][0].files).toHaveLength(1);
  });
});

describe('library command: an unused menu is put away when its time is up', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  function ask(messageId) {
    return {
      options: { getString: (n) => ({ title: 'father brown' })[n] ?? null },
      user: { id: '100000000000000001' }, id: `i-${messageId}`,
      reply: jest.fn(), followUp: jest.fn(), deferReply: jest.fn().mockResolvedValue(),
      editReply: jest.fn().mockResolvedValue({ id: messageId }),
    };
  }

  test('nobody chose: the reply is edited to say so and the menu goes', async () => {
    const i = ask('expire-1');
    await library.execute(i);
    await jest.advanceTimersByTimeAsync(PICK_TTL_MS - 1);
    expect(i.editReply).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(i.editReply).toHaveBeenLastCalledWith({ content: TEXT.stale, components: [] });
  });

  test('a book was chosen: the reply is left as it is (the book is not replaced by the notice)', async () => {
    const i = ask('expire-2');
    await library.execute(i);
    const chosen = {
      customId: `${PICK_ID}:pdf:100000000000000001`, isStringSelectMenu: () => true, user: { id: '100000000000000001' },
      values: ['Orthodoxy'], message: { id: 'expire-2', createdTimestamp: Date.now() },
      reply: jest.fn(), update: jest.fn(), deferUpdate: jest.fn().mockResolvedValue(), editReply: jest.fn().mockResolvedValue(),
    };
    await library.handleComponent(chosen);
    await jest.advanceTimersByTimeAsync(PICK_TTL_MS * 2);
    expect(i.editReply).toHaveBeenCalledTimes(1);
  });

  test('a click that could not be acknowledged, and is not repeated: the menu is still put away in its time', async () => {
    const i = ask('expire-4');
    await library.execute(i);
    const chosen = {
      customId: `${PICK_ID}:pdf:100000000000000001`, isStringSelectMenu: () => true, user: { id: '100000000000000001' },
      values: ['Orthodoxy'], message: { id: 'expire-4', createdTimestamp: Date.now() },
      reply: jest.fn(), update: jest.fn(), deferUpdate: jest.fn().mockRejectedValue(refused()), editReply: jest.fn(),
    };
    await expect(library.handleComponent(chosen)).rejects.toThrow('Unknown interaction');
    await jest.advanceTimersByTimeAsync(PICK_TTL_MS);
    expect(i.editReply).toHaveBeenLastCalledWith({ content: TEXT.stale, components: [] });
  });

  test('a refused edit at that point is logged as one line, without the token, and does not throw', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const i = ask('expire-3');
    i.editReply.mockResolvedValueOnce({ id: 'expire-3' }).mockRejectedValueOnce(refused());
    await library.execute(i);
    await jest.advanceTimersByTimeAsync(PICK_TTL_MS);
    const logged = errors.mock.calls.flat().map(String).join('\n');
    expect(logged).toMatch(/could not be put away[\s\S]*Unknown interaction/);
    expect(logged).not.toContain(TOKEN);
  });
});
