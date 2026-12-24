'use strict';
/** tools/library: Gutenberg HTML -> blocks -> chapters -> EPUB/PDF. No network and no Chrome. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');
const { convertHtml, plain } = require('../tools/library/convert');
const { buildSections } = require('../tools/library/structure');
const { renderBlocks } = require('../tools/library/render');
const { buildEpub } = require('../tools/library/epub');
const { buildHtml } = require('../tools/library/pdf');

const blocksOf = (body, css = '') => convertHtml(`<html><head><style>${css}</style></head><body>${body}</body></html>`).blocks;
const lineHtml = (verse) => verse.lines.map((l) => (l ? l.html : null));

const h = (level, text) => ({ t: 'h', level, html: text.replace(/&/g, '&amp;'), text });
const p = (html) => ({ t: 'p', html, cls: '' });
const verse = (...lines) => ({ t: 'verse', lines: lines.map((html) => (html === null ? null : { html, level: 0 })) });
const list = (...items) => ({ t: 'list', ordered: false, items });
const sectionsOf = (blocks, opts = {}, meta = { title: 'A Book' }) => buildSections(blocks, meta, opts).sections;
const titles = (sections) => sections.filter((s) => s.kind !== 'front').map((s) => s.title);

const savedExitCode = process.exitCode;
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  process.exitCode = savedExitCode;
});

describe('conversion: Gutenberg HTML to blocks', () => {
  test('a drop capital drawn as a picture is still the first letter of its word', () => {
    expect(blocksOf('<p><span><img alt="O" src="images/o.jpg"></span>N this question</p>')[0].html).toBe('ON this question');
    const poem = blocksOf('<div class="poem"><p><img alt="“" src="q.png">Come,<br>away</p></div>');
    expect(lineHtml(poem[0])).toEqual(['“Come,', 'away']);
    expect(blocksOf('<p>a <img alt="hs" src="x.jpg">b</p>')[0].html).toBe('a b'); // any other alt is not text
  });

  test('two <br> in a row are a stanza break', () => {
    const [v] = blocksOf('<p>one<br>\ntwo<br>\n<br>\nthree<br></p>');
    expect(lineHtml(v)).toEqual(['one', 'two', null, 'three']);
  });

  test('verse formats as prose does: bold from the stylesheet, and no "toc" back-links', () => {
    const [v] = blocksOf('<div class="poem"><span class="b">bold</span><br>end <a href="#c">[toc]</a><a href="#c">toc</a></div>',
      '.b { font-weight: bold }');
    expect(lineHtml(v)).toEqual(['<strong>bold</strong>', 'end [toc]']);
  });

  test('indent before an inline element in <pre> counts, and the space between two of them stays', () => {
    const [v] = blocksOf('<pre>     <i>first</i>\n     second\n       <i>third</i> <i>fourth</i></pre>');
    expect(lineHtml(v)).toEqual(['<em>first</em>', 'second', '<em>third fourth</em>']); // one run of italics, space intact
    expect(v.lines.map((l) => l.level)).toEqual([0, 0, 1]);
  });

  test('a one-cell table is unwrapped from the row that has the words, not from an empty spacer row', () => {
    const got = blocksOf('<table><tr><td> </td></tr><tr><td><p>The prose.</p></td></tr></table>');
    expect(got).toEqual([{ t: 'p', html: 'The prose.', cls: '' }]);
  });

  test('a picture set beside its caption becomes a captioned picture; other tables stay tables', () => {
    const img = '<img alt="" src="images/a.jpg">';
    expect(blocksOf(`<table><tr><td>A PORTRAIT</td><td>${img}</td></tr></table>`))
      .toEqual([{ t: 'img', src: 'images/a.jpg', alt: '', caption: 'A PORTRAIT' }]);
    expect(blocksOf(`<table><tr><td>${img}</td><td>one</td><td>two</td></tr></table>`)[0].t).toBe('table');
  });

  test('a figure keeps every picture, with the caption once', () => {
    const got = blocksOf('<figure><img src="a.jpg"><img src="b.jpg"><figcaption>Two views</figcaption></figure>');
    expect(got.map((b) => [b.src, b.caption])).toEqual([['a.jpg', ''], ['b.jpg', 'Two views']]);
  });

  test('a figure that also holds other words keeps them', () => {
    const got = blocksOf('<figure><img src="a.jpg"><p>Words beside it.</p><figcaption>Cap</figcaption></figure>');
    expect(got.map((b) => b.src || b.html)).toEqual(['a.jpg', 'Words beside it.', 'Cap']);
  });

  test('plain() undoes escaping exactly once', () => {
    expect(plain('<em>a &amp;lt; b</em>  &amp; c')).toBe('a &lt; b & c');
  });
});

describe('structure: blocks to chapters', () => {
  test('number and title headings join, rename and dropSections apply, ids run in order', () => {
    const got = sectionsOf([
      h(2, 'IV'), h(2, 'THE FLAG OF THE WORLD'), p('a'),
      h(2, 'CHAPTER TWO: THE END'), p('b'),
      h(2, 'ADVERTS'), p('c'),
      h(2, 'OLD NAME'), p('d'),
    ], { rename: { '^Old Name$': 'New Name' }, dropSections: ['^Adverts$'] });
    expect(got.map((s) => [s.id, s.num, s.title])).toEqual([
      ['s001', 'IV', 'The Flag of the World'], ['s002', 'Chapter Two', 'The End'], ['s003', '', 'New Name'],
    ]);
  });

  test('a capitals title holding "&" is still recased, and stays escaped', () => {
    const got = sectionsOf([h(2, 'MESSRS CHAPMAN & HALL'), p('a'), h(2, 'SECOND'), p('b')]);
    expect(titles(got)).toEqual(['Messrs Chapman &amp; Hall', 'Second']);
  });

  test('a list that ends the book (its index) is kept when the printer\'s line after it is cut', () => {
    const got = sectionsOf([h(2, 'One'), p('a'), h(2, 'Index'), list('Zeal, 5'), p('Printed by A. N. Other')]);
    expect(got[got.length - 1].blocks).toEqual([list('Zeal, 5')]);
  });

  test('the transcriber\'s note is left out, however it is marked up', () => {
    for (const note of [[p('Transcriber’s Notes'), list('Typos fixed.')], [list('Transcriber’s Notes: typos fixed.')]]) {
      const got = sectionsOf([h(2, 'One'), p('a'), h(2, 'Two'), p('b'), { t: 'hr' }, ...note]);
      expect(got.map((s) => s.blocks)).toEqual([[p('a')], [p('b')]]);
    }
  });

  test('skipping a contents list stops at a poem that follows a rule', () => {
    const got = sectionsOf([h(2, 'Note'), p('thanks'), h(2, 'CONTENTS'), p('the list'), { t: 'hr' }, verse('opening poem'), h(2, 'Two'), p('b')]);
    expect(got[0].blocks.map((b) => b.t)).toEqual(['p', 'verse']);
    const listed = sectionsOf([h(2, 'Note'), p('thanks'), h(2, 'CONTENTS'), verse('a list set as verse'), h(2, 'Two'), p('b')]);
    expect(listed[0].blocks).toEqual([p('thanks')]);
  });

  test('a byline is not a chapter, but a title that begins "By" is', () => {
    const got = sectionsOf([h(2, 'Note'), p('a'), h(2, 'BY THE BABE UNBORN'), verse('If trees'), h(2, 'By G. K. Chesterton'), p('b')]);
    expect(titles(got)).toEqual(['Note', 'By the Babe Unborn']);
  });

  test('a deeper heading after a numbered part\'s name starts the text, not the title', () => {
    const [s] = sectionsOf([h(3, 'II'), h(3, 'WAR POEMS'), h(4, 'LEPANTO'), verse('White founts')], { level: 3 });
    expect([s.num, s.title]).toEqual(['II', 'War Poems']);
    expect(s.blocks[0]).toEqual(h(4, 'LEPANTO'));
  });

  const body = [h(2, 'One'), p('a'), h(2, 'Two'), p('b')];

  test('a bare "To" keeps the dedicatee that follows it, however long', () => {
    const dedicatee = verse('FATHER JOHN O\'CONNOR OF ST. CUTHBERT\'S, BRADFORD', 'WHOSE TRUTH IS STRANGER THAN FICTION WITH A GRATITUDE');
    expect(sectionsOf([p('To'), dedicatee, ...body])[0].blocks.map((b) => b.t)).toEqual(['p', 'verse']);
  });

  test('a dedication set as several short paragraphs keeps them all', () => {
    const got = sectionsOf([p('To my friend'), p('who saw it'), p('when others'), p('did not'), ...body]);
    expect(got[0].blocks.map((b) => b.html)).toEqual(['To my friend', 'who saw it', 'when others', 'did not']);
  });
});

describe('rendering and the two bindings', () => {
  const author = 'G. K. Chesterton';
  const entry = { id: 1, title: 'A Book' };
  const sections = [{ id: 's001', kind: 'chapter', num: '', title: 'One', plainTitle: 'One', blocks: [p('x')] }];
  const epubArgs = { entry, author, sections, images: new Map(), coverImg: Buffer.from('jpg'), when: '2026-12-18T00:00:00Z' };

  test('the first paragraph of a quotation has its own class, at any depth', () => {
    const html = renderBlocks([p('a'), { t: 'quote', blocks: [p('b'), { t: 'quote', blocks: [p('c')] }] }, p('d')]);
    expect(html).toBe('<p class="first">a</p>\n<blockquote><p class="qfirst">b</p>\n<blockquote><p class="qfirst">c</p></blockquote></blockquote>\n<p class="first">d</p>');
  });

  test('the EPUB has no folder entries (JSZip would date them "now") and every file has the build date', async () => {
    const zip = await JSZip.loadAsync(await buildEpub(epubArgs));
    expect(Object.values(zip.files).filter((f) => f.dir).map((f) => f.name)).toEqual([]);
    expect(new Set(Object.values(zip.files).map((f) => f.date.toISOString()))).toEqual(new Set(['2026-12-18T00:00:00.000Z']));
  });

  test('the style sheet goes in with the same line endings whatever the checkout has', async () => {
    const read = fs.readFileSync;
    jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => (String(file).endsWith('epub.css')
      ? 'p {\r\n}\r\n' : read.call(fs, file, ...rest)));
    let isolated;
    jest.isolateModules(() => { isolated = require('../tools/library/epub'); });
    const zip = await JSZip.loadAsync(await isolated.buildEpub(epubArgs));
    expect(await zip.file('OEBPS/style.css').async('string')).toBe('p {\n}\n');
  });

  test('characters XML cannot hold are stripped from every part', async () => {
    const bad = { ...entry, title: 'A\u0001 Bo\uFFFFok\uFFFE' };
    const zip = await JSZip.loadAsync(await buildEpub({ ...epubArgs, entry: bad }));
    for (const name of ['OEBPS/content.opf', 'OEBPS/toc.ncx', 'OEBPS/title.xhtml']) {
      expect(await zip.file(name).async('string')).toContain('A Book');
    }
  });

  test('the running head is escaped as a CSS string, not as HTML', () => {
    const html = buildHtml({ entry, author, sections: [], images: new Map(), runhead: 'Wine & <Song> \\ "x"' });
    expect(html).toContain(String.raw`content: "Wine & \3C Song> \\ \"x\"";`);
  });
});

describe('downloads', () => {
  const { getImage } = require('../tools/library/sources');
  const BOOK = 999999999; // never in the cache
  const realFetch = global.fetch;
  beforeEach(() => {
    jest.spyOn(fs, 'mkdirSync').mockImplementation(() => {});
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    jest.useFakeTimers();
  });
  afterEach(() => { global.fetch = realFetch; });

  const answer = (status) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: status === 200, status, arrayBuffer: async () => new ArrayBuffer(1) });
  };
  async function settle(promise) {
    const done = promise.then((value) => ({ value }), (error) => ({ error }));
    await jest.advanceTimersByTimeAsync(20000);
    return done;
  }

  test('an image name in the HTML cannot write outside the book\'s own cache folder', async () => {
    answer(200);
    for (const src of ['../../elsewhere.js', 'images/../../1/x.jpg']) {
      expect(await settle(getImage(BOOK, src))).toEqual({ value: null });
    }
    expect(global.fetch).not.toHaveBeenCalled();
    expect((await settle(getImage(BOOK, 'images/a.jpg'))).value).toMatch(/999999999[\\/]images[\\/]a\.jpg$/);
  });

  test('a picture Gutenberg does not have is asked for once, and is null', async () => {
    answer(404);
    expect(await settle(getImage(BOOK, 'images/a.jpg'))).toEqual({ value: null });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('any other failure is retried, then thrown: the book must not be written without the picture', async () => {
    answer(503);
    const { error } = await settle(getImage(BOOK, 'images/a.jpg'));
    expect(error.message).toMatch(/999999999\/images\/a\.jpg: HTTP 503/);
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });
});

describe('the build script', () => {
  let tmp;
  let build;
  let sources;
  let cover;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-build-test-'));
    const text = path.join(tmp, 'pg.txt');
    fs.writeFileSync(text, 'the plain text');
    sources = {
      CACHE: path.join(tmp, 'cache'),
      getHtml: jest.fn().mockResolvedValue('<html><body><p class="toc">Contents</p><h2>One</h2><p>a</p></body></html>'),
      getTextFile: jest.fn().mockResolvedValue(text),
      getImage: jest.fn(),
    };
    cover = { makeCover: jest.fn() };
    jest.isolateModules(() => {
      jest.doMock('../tools/library/sources', () => sources);
      jest.doMock('../tools/library/cover', () => cover);
      build = require('../tools/library/build');
    });
  });
  afterEach(() => {
    jest.dontMock('../tools/library/sources');
    jest.dontMock('../tools/library/cover');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('the options are read, and anything it does not know is refused', () => {
    expect(build.args(['--only', '130,204', '--no-pdf'])).toMatchObject({ only: [130, 204], pdf: false, epub: true });
    for (const bad of [['--only=130'], ['--only'], ['--only', 'Orthodoxy'], ['--out'], ['--nopdf']]) {
      expect(() => build.args(bad)).toThrow();
    }
  });

  test('--report prints what the conversion dropped', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await build.main(['--only', '130', '--no-pdf', '--no-epub', '--report', '--out', tmp]);
    expect(log.mock.calls.flat().join('\n')).toContain('dropped: {"toc-p":1}');
  });

  test('a text-only build draws no cover (which would need Chrome)', async () => {
    await build.buildOne({ id: 1, folder: 'B', title: 'B' }, { out: tmp, epub: false, pdf: false });
    expect(cover.makeCover).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(tmp, 'B', 'B.txt'), 'utf8')).toBe('the plain text');
  });

  test('a picture there is none of is warned about once, fails the run, and is not asked for again', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    sources.getImage.mockResolvedValue(null);
    const img = (src) => ({ t: 'img', src });
    process.exitCode = 0;
    await build.prepareImages(7, [{ blocks: [img('https://example.org/a.png')] }]);
    expect(process.exitCode).toBe(0); // links to elsewhere are left out on purpose
    sources.getImage.mockClear();
    const got = await build.prepareImages(7, [{ blocks: [img('images/a.jpg'), img('images/a.jpg')] }]);
    expect(got.size).toBe(0);
    expect(sources.getImage).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/7.*images\/a\.jpg/);
    expect(process.exitCode).toBe(1);
  });
});

describe('headless Chrome', () => {
  const savedPath = process.env.CHROME_PATH;
  afterEach(() => {
    jest.dontMock('child_process');
    if (savedPath === undefined) delete process.env.CHROME_PATH; else process.env.CHROME_PATH = savedPath;
  });

  /** Every temporary folder made while `action` runs. */
  async function foldersMadeBy(action) {
    const make = fs.mkdtempSync;
    const made = [];
    const spy = jest.spyOn(fs, 'mkdtempSync').mockImplementation((...a) => { const d = make.apply(fs, a); made.push(d); return d; });
    try { await action(); } finally { spy.mockRestore(); }
    return made;
  }

  test('a file name with "#", "?" or "%" is still that file in the address', () => {
    const { fileUrl } = require('../tools/library/chrome');
    expect(fileUrl(path.join(os.tmpdir(), 'a #1?%', 'x.html'))).toMatch(/^file:\/\/\/.*\/a%20%231%3F%25\/x\.html$/);
  });

  test('only the JPEG re-encoding page may read local files', async () => {
    process.env.CHROME_PATH = process.execPath;
    const execFile = jest.fn((file, args, opts, done) => done(null, 'JPEGDATA:data:image/jpeg;base64,AAAA', ''));
    let chrome;
    jest.isolateModules(() => {
      jest.doMock('child_process', () => ({ execFile }));
      chrome = require('../tools/library/chrome');
    });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-flag-test-'));
    try {
      fs.writeFileSync(path.join(tmp, 'a.png'), 'png');
      await chrome.screenshot(path.join(tmp, 'a.html'), path.join(tmp, 'b.png'), 8, 8);
      await chrome.printPdf(path.join(tmp, 'a.html'), path.join(tmp, 'b.pdf'));
      await chrome.pngToJpeg(path.join(tmp, 'a.png'), path.join(tmp, 'b.jpg'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    expect(execFile.mock.calls.map((c) => c[1].includes('--allow-file-access-from-files'))).toEqual([false, false, true]);
  });

  test('the browser profile is removed even when no Chrome is found', async () => {
    delete process.env.CHROME_PATH;
    const { screenshot } = require('../tools/library/chrome');
    jest.spyOn(fs, 'existsSync').mockReturnValue(false);
    const made = await foldersMadeBy(() => expect(screenshot('a.html', 'a.png', 8, 8)).rejects.toThrow('No Chrome'));
    jest.restoreAllMocks();
    expect(made).toHaveLength(1);
    expect(fs.existsSync(made[0])).toBe(false);
  });

  test('the cover\'s folder is removed even when its page cannot be written', async () => {
    const { makeCover } = require('../tools/library/cover');
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('disk full'); });
    const made = await foldersMadeBy(() => expect(makeCover({ id: 1, title: 'T' }, 'A', 'x.jpg')).rejects.toThrow('disk full'));
    expect(made).toHaveLength(1);
    expect(fs.existsSync(made[0])).toBe(false);
  });
});
