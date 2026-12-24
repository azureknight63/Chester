#!/usr/bin/env node
'use strict';
/**
 * Build Chester's Library: for every book in catalog.json produce
 *   library/<Folder>/<Folder>.epub   typeset e-book (EPUB 3)
 *   library/<Folder>/<Folder>.pdf    typeset 5.5 x 8.5in book
 *   library/<Folder>/<Folder>.txt    the Project Gutenberg plain text, untouched
 *
 * Usage:  node tools/library/build.js [--only 130,204] [--out <dir>] [--no-pdf] [--no-epub] [--report]
 *         --report also prints, for each book, the counts of what the conversion dropped (contents tables etc.)
 * Sources are downloaded from gutenberg.org once and cached in tools/library/.cache (git-ignored).
 * PDFs and covers need a local Chrome/Chromium/Edge (set CHROME_PATH if it is not found).
 */
const fs = require('fs');
const path = require('path');
const { convertHtml } = require('./convert');
const { buildSections } = require('./structure');
const { buildEpub, validateEpub } = require('./epub');
const { buildPdf } = require('./pdf');
const { makeCover } = require('./cover');
const { CACHE, getHtml, getTextFile, getImage } = require('./sources');

const ROOT = path.resolve(__dirname, '..', '..');
const WHEN = process.env.LIBRARY_BUILD_DATE || '2026-12-18T00:00:00Z'; // fixed => reproducible output
const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'catalog.json'), 'utf8'));

function args(a = process.argv.slice(2)) {
  const o = { only: null, out: path.join(ROOT, 'library'), pdf: true, epub: true, report: false };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--only') {
      const ids = (a[++i] || '').split(',');
      if (!ids.every((id) => /^\d+$/.test(id.trim()))) throw new Error('--only needs Gutenberg ids, e.g. --only 130,204');
      o.only = ids.map(Number);
    } else if (a[i] === '--out') {
      if (!a[i + 1]) throw new Error('--out needs a folder');
      o.out = path.resolve(a[++i]);
    } else if (a[i] === '--no-pdf') o.pdf = false;
    else if (a[i] === '--no-epub') o.epub = false;
    else if (a[i] === '--report') o.report = true;
    // a misspelt option must not quietly rebuild every book over library/
    else throw new Error(`unknown argument: ${a[i]}`);
  }
  return o;
}

function collectImages(blocks, into = []) {
  for (const b of blocks) {
    if (b.t === 'img') into.push(b);
    else if (b.t === 'quote') collectImages(b.blocks, into);
  }
  return into;
}

async function prepareImages(id, sections) {
  const images = new Map();
  const seen = new Set();
  const missing = new Set();
  for (const s of sections) {
    for (const b of collectImages(s.blocks)) {
      if (images.has(b.src) || missing.has(b.src) || /cover/i.test(b.src)) continue;
      const file = await getImage(id, b.src);
      if (!file) {
        missing.add(b.src);
        if (!/^https?:/i.test(b.src)) { // links to elsewhere are left out on purpose
          console.warn(`warn ${id}: no illustration at ${b.src}; the book is written without it`);
          process.exitCode = 1;
        }
        continue;
      }
      let name = path.basename(b.src).replace(/[^\w.-]/g, '_');
      if (seen.has(name)) name = `${images.size}_${name}`;
      seen.add(name);
      images.set(b.src, { file, name });
    }
  }
  return images;
}

async function buildOne(entry, o) {
  const author = catalog.author;
  const html = await getHtml(entry.id);
  const { blocks, stats } = convertHtml(html);
  const { sections } = buildSections(blocks, { title: entry.title, subtitle: entry.subtitle }, entry);
  const images = await prepareImages(entry.id, sections);

  const dir = path.join(o.out, entry.folder);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, entry.folder);

  const coverImg = path.join(CACHE, 'covers', `${entry.id}.jpg`);
  if (o.epub || o.pdf) { // only they carry the cover, and drawing it needs Chrome
    fs.mkdirSync(path.dirname(coverImg), { recursive: true });
    await makeCover(entry, author, coverImg);
  }

  const result = { id: entry.id, title: entry.title, sections: sections.length, images: images.size, dropped: stats.dropped };
  if (o.epub) {
    const buf = await buildEpub({ entry, author, sections, images, coverImg: fs.readFileSync(coverImg), when: WHEN });
    const problems = await validateEpub(buf);
    if (problems.length) throw new Error(`EPUB problems for ${entry.title}:\n  ${problems.slice(0, 8).join('\n  ')}`);
    fs.writeFileSync(`${base}.epub`, buf);
    result.epubKB = Math.round(buf.length / 1024);
  }
  if (o.pdf) {
    await buildPdf({ entry, author, sections, images, coverImg, outPdf: `${base}.pdf` });
    result.pdfKB = Math.round(fs.statSync(`${base}.pdf`).size / 1024);
  }
  // Plain text: Gutenberg's own file, byte for byte.
  const txt = await getTextFile(entry.id);
  fs.copyFileSync(txt, `${base}.txt`);

  // retire differently-named leftovers (e.g. the old "Whats Wrong With The World.pdf")
  for (const f of fs.readdirSync(dir)) {
    if (/\.(pdf|epub|txt)$/i.test(f) && !['.pdf', '.epub', '.txt'].map((e) => entry.folder + e).includes(f)) fs.rmSync(path.join(dir, f));
  }
  return result;
}

async function main(argv) {
  let o;
  try {
    o = args(argv);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
    return;
  }
  const books = catalog.books.filter((b) => !o.only || o.only.includes(b.id));
  const t0 = Date.now();
  for (const entry of books) {
    const t = Date.now();
    try {
      const r = await buildOne(entry, o);
      console.log(`ok   ${String(entry.id).padStart(6)} ${entry.title.padEnd(44).slice(0, 44)} sec=${String(r.sections).padStart(3)} img=${String(r.images).padStart(2)} epub=${r.epubKB ?? '-'}KB pdf=${r.pdfKB ?? '-'}KB ${((Date.now() - t) / 1000).toFixed(1)}s`);
      if (o.report) console.log(`     dropped: ${JSON.stringify(r.dropped)}`);
    } catch (e) {
      console.error(`FAIL ${entry.id} ${entry.title}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

if (require.main === module) main();

module.exports = { args, prepareImages, buildOne, main };
