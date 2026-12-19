'use strict';
/** Typeset a structured book to PDF (5.5 x 8.5in) via headless Chrome's paged-media support. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { esc } = require('./convert');
const { renderSection } = require('./render');
const { titlePageHtml, colophonHtml } = require('./epub');
const { printPdf } = require('./chrome');

const PRINT_CSS = fs.readFileSync(path.join(__dirname, 'style', 'print.css'), 'utf8');

function shortRunhead(title) {
  const t = title.length > 44 ? title.slice(0, 41).replace(/\s+\S*$/, '') + '…' : title;
  return t.replace(/"/g, '');
}

function buildHtml({ entry, author, sections, images, runhead }) {
  const imageHref = (src) => (images.has(src) ? `images/${images.get(src).name}` : null);
  const strip = (h) => h.replace(/\s+epub:type="[^"]*"/g, '');
  const body = sections.map((s) => strip(renderSection(s, { imageHref }))).join('\n');

  const nav = sections.filter((s) => s.kind !== 'front' && s.plainTitle);
  const contents = nav.length ? `<section class="contents"><h1>Contents</h1><ol>
${nav.map((s) => `<li class="${s.kind === 'part' ? 'part' : 'ch'}"><a href="#${s.id}">${s.num ? `<span class="n">${esc(s.num)}</span> ` : ''}${s.plainTitle === s.num ? '' : s.title}</a></li>`).join('\n')}
</ol></section>` : '';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(entry.title)}</title>
<style>${PRINT_CSS.split('__RUNHEAD__').join(esc(runhead).replace(/\\/g, '\\\\'))}
</style></head><body>
<section class="cover"><img src="cover.jpg" alt=""/></section>
<section class="halftitle"><p>${esc(entry.title)}</p></section>
${strip(titlePageHtml(entry, author)).replace('<section class="titlepage"', '<section class="titlepage"')}
${strip(colophonHtml(entry, author))}
${contents}
${body}
</body></html>`;
}

async function buildPdf({ entry, author, sections, images, coverImg, outPdf, keepHtml }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-pdf-'));
  try {
    fs.mkdirSync(path.join(tmp, 'images'));
    fs.copyFileSync(coverImg, path.join(tmp, 'cover.jpg'));
    for (const [, im] of images) fs.copyFileSync(im.file, path.join(tmp, 'images', im.name));
    const file = path.join(tmp, 'book.html');
    fs.writeFileSync(file, buildHtml({ entry, author, sections, images, runhead: shortRunhead(entry.title) }));
    if (keepHtml) fs.copyFileSync(file, keepHtml);
    await printPdf(file, outPdf);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return outPdf;
}

module.exports = { buildPdf, buildHtml };
