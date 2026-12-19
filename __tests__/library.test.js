const fs = require('fs');
const os = require('os');
const path = require('path');
const library = require('../commands/library');

const { normalize, loadLibrary, findMatches, pickFile, chunkLines, listBooks } = library._internal;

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
    expect(json.options.find((o) => o.name === 'title').max_length).toBe(50);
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
      editReply: jest.fn().mockResolvedValue(),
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
    expect(typeof msg).toBe('string');
    expect(msg).toMatch(/Several volumes/);
    expect(msg).toContain('The Innocence Of Father Brown');
  });

  test('apologises for an unknown title', async () => {
    const i = fakeInteraction({ title: 'moby dick' });
    await library.execute(i);
    expect(i.editReply.mock.calls.at(-1)[0]).toMatch(/could not find/);
  });
});
