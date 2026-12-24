'use strict';
/** Package a structured book as EPUB 3 (with an NCX for older readers). */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const { JSDOM } = require('jsdom');
const { esc } = require('./convert');
const { renderSection, tocSections, isNumberOnlyTitle, imageHrefFor } = require('./render');

// line endings as committed, whatever the checkout did to them, so that rebuilds match
const CSS = fs.readFileSync(path.join(__dirname, 'style', 'epub.css'), 'utf8').replace(/\r\n/g, '\n');
const XML_BAD = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g; // characters XML cannot hold
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml' };

function uuidFor(id) {
  const h = crypto.createHash('sha1').update(`chester-library:gutenberg:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function page(title, bodyHtml, bodyClass = '') {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">
<head>
<meta charset="utf-8"/>
<title>${esc(title)}</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body${bodyClass ? ` class="${bodyClass}"` : ''}>
${bodyHtml}
</body>
</html>
`;
}

const PG_SENTENCE = 'This eBook is for the use of anyone anywhere in the United States and most other parts of the world at no cost and with almost no restrictions whatsoever. You may copy it, give it away or re-use it under the terms of the Project Gutenberg License included with this eBook or online at <a href="https://www.gutenberg.org/policy/license.html">www.gutenberg.org</a>. If you are not located in the United States, you will have to check the laws of the country where you are located before using this eBook.';

function titlePageHtml(entry, author) {
  return `<section class="titlepage" epub:type="titlepage">
<p class="tp-author">${esc(author)}</p>
<h1 class="tp-title">${esc(entry.title)}</h1>
${entry.subtitle ? `<p class="tp-sub">${esc(entry.subtitle)}</p>` : ''}
<p class="tp-imprint">Chester’s Library</p>
</section>`;
}
function colophonHtml(entry, author) {
  return `<section class="colophon" epub:type="copyright-page">
<p><em>${esc(entry.title)}</em><br/>by ${esc(author)}</p>
<p>The text of this edition is in the public domain in the United States. It was prepared from Project Gutenberg eBook #${entry.id} and set for Chester’s Library, the collection kept by Chester, the Discord bot.</p>
<p>${PG_SENTENCE}</p>
</section>`;
}

/** Contents entries for the sections, a "part" holding the chapters that follow it. */
function buildNavTree(sections) {
  const tree = [];
  let curPart = null;
  for (const s of tocSections(sections)) {
    const label = (s.num ? `${s.num}. ` : '') + (isNumberOnlyTitle(s) ? '' : s.plainTitle);
    const item = { file: `${s.id}.xhtml`, label: label.replace(/\.\s*$/, '').trim() || s.plainTitle, kids: [] };
    if (s.kind === 'part') { curPart = item; tree.push(item); }
    else if (curPart) curPart.kids.push(item);
    else tree.push(item);
  }
  return tree;
}

function navXhtml(tree, entry, startFile) {
  const li = (t) => `<li><a href="${t.file}">${esc(t.label)}</a>${t.kids.length ? `\n<ol>\n${t.kids.map(li).join('\n')}\n</ol>` : ''}</li>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">
<head><meta charset="utf-8"/><title>Contents</title><link rel="stylesheet" type="text/css" href="style.css"/>
<style>nav ol{list-style:none;margin:0 0 0 1.2em;padding:0}nav>ol{margin-left:0}nav li{margin:.35em 0;text-indent:0}nav a{text-decoration:none;color:inherit}nav h1{text-align:center;font-weight:normal;font-variant:small-caps;letter-spacing:.1em;font-size:1.5em;margin:1em 0 1.2em}</style></head>
<body>
<nav epub:type="toc" id="toc"><h1>Contents</h1>
<ol>
${tree.length ? tree.map(li).join('\n') : `<li><a href="${startFile}">${esc(entry.title)}</a></li>`}
</ol>
</nav>
<nav epub:type="landmarks" hidden="hidden"><ol>
<li><a epub:type="cover" href="cover.xhtml">Cover</a></li>
<li><a epub:type="titlepage" href="title.xhtml">Title page</a></li>
<li><a epub:type="bodymatter" href="${startFile}">Start of text</a></li>
</ol></nav>
</body>
</html>
`;
}

/** NCX (EPUB 2 readers / older Kindle tooling). */
function ncxXml(tree, entry, startFile) {
  let play = 0;
  const point = (t) => `<navPoint id="n${++play}" playOrder="${play}"><navLabel><text>${esc(t.label)}</text></navLabel><content src="${t.file}"/>${(t.kids || []).map(point).join('')}</navPoint>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="urn:uuid:${uuidFor(entry.id)}"/><meta name="dtb:depth" content="2"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>
<docTitle><text>${esc(entry.title)}</text></docTitle>
<navMap>${(tree.length ? tree : [{ label: entry.title, file: startFile }]).map(point).join('')}</navMap>
</ncx>`;
}

function opfXml({ entry, author, when, manifest, spine, startFile }) {
  const fullTitle = entry.subtitle ? `${entry.title}: ${entry.subtitle}` : entry.title;
  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="en">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="bookid">urn:uuid:${uuidFor(entry.id)}</dc:identifier>
<dc:title>${esc(fullTitle)}</dc:title>
<dc:creator id="creator">${esc(author)}</dc:creator>
<meta refines="#creator" property="file-as">Chesterton, G. K.</meta>
<meta refines="#creator" property="role" scheme="marc:relators">aut</meta>
<dc:language>en</dc:language>
<dc:source>https://www.gutenberg.org/ebooks/${entry.id}</dc:source>
<dc:rights>Public domain in the USA. Text from Project Gutenberg.</dc:rights>
<dc:publisher>Chester’s Library</dc:publisher>
<meta property="dcterms:modified">${when.replace(/\.\d+Z$/, 'Z')}</meta>
<meta name="cover" content="cover-image"/>
</metadata>
<manifest>
${manifest.join('\n')}
</manifest>
<spine toc="ncx">
${spine.join('\n')}
</spine>
<guide><reference type="cover" title="Cover" href="cover.xhtml"/><reference type="text" title="Start" href="${startFile}"/></guide>
</package>`;
}

/**
 * @param entry     catalog entry {id,title,subtitle,...}
 * @param author    display author
 * @param sections  from structure.buildSections
 * @param images    Map(src -> {file, name})  (only images that were downloaded)
 * @param coverImg  Buffer (JPEG)
 * @param when      ISO timestamp (kept constant for reproducible output)
 * @returns Buffer  EPUB file
 */
async function buildEpub({ entry, author, sections, images, coverImg, when }) {
  const zip = new JSZip();
  const date = new Date(when);
  // No folder entries: JSZip would date them "now", and no two builds would be alike.
  const add = (p, data, opts = {}) => zip.file(p, typeof data === 'string' ? data.replace(XML_BAD, '') : data,
    { date, createFolders: false, ...opts });

  add('mimetype', 'application/epub+zip', { compression: 'STORE' });
  add('META-INF/container.xml', `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`);

  const manifest = []; const spine = [];
  const addDoc = (file, title, body, props = '', cls = '') => {
    add(`OEBPS/${file}`, page(title, body, cls));
    const id = file.replace(/\W/g, '_');
    manifest.push(`<item id="${id}" href="${file}" media-type="application/xhtml+xml"${props ? ` properties="${props}"` : ''}/>`);
    spine.push(`<itemref idref="${id}"/>`);
    return id;
  };

  add('OEBPS/style.css', CSS);
  manifest.push('<item id="css" href="style.css" media-type="text/css"/>');
  add('OEBPS/cover.jpg', coverImg, { compression: 'STORE' });
  manifest.push('<item id="cover-image" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>');

  addDoc('cover.xhtml', 'Cover', '<section class="cover" epub:type="cover"><img src="cover.jpg" alt="Cover of ' + esc(entry.title).replace(/"/g, '&quot;') + '"/></section>', '', 'cover');
  addDoc('title.xhtml', entry.title, titlePageHtml(entry, author));
  addDoc('colophon.xhtml', 'Colophon', colophonHtml(entry, author));

  // images
  let n = 0;
  for (const [, im] of images) {
    add(`OEBPS/images/${im.name}`, fs.readFileSync(im.file), { compression: 'STORE' });
    manifest.push(`<item id="img${++n}" href="images/${im.name}" media-type="${MIME[path.extname(im.name).toLowerCase()] || 'image/jpeg'}"/>`);
  }

  // body
  const ctx = { imageHref: imageHrefFor(images) };
  for (const s of sections) addDoc(`${s.id}.xhtml`, s.plainTitle || entry.title, renderSection(s, ctx));

  const tree = buildNavTree(sections);
  const startFile = `${(sections.find((s) => s.kind !== 'front') || sections[0] || {}).id}.xhtml`;
  add('OEBPS/nav.xhtml', navXhtml(tree, entry, startFile));
  manifest.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
  add('OEBPS/toc.ncx', ncxXml(tree, entry, startFile));
  manifest.push('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>');
  add('OEBPS/content.opf', opfXml({ entry, author, when, manifest, spine, startFile }));

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 }, platform: 'UNIX' });
}

/** Well-formedness check of every XML part in an EPUB buffer. Returns a list of problems. */
async function validateEpub(buf) {
  const zip = await JSZip.loadAsync(buf);
  const problems = [];
  const names = Object.keys(zip.files).filter((n) => /\.(xhtml|opf|ncx|xml)$/.test(n));
  const pages = [];
  for (const n of names) {
    const txt = await zip.file(n).async('string');
    if (n.endsWith('.xhtml')) pages.push([n, txt]);
    try { new JSDOM(txt, { contentType: n.endsWith('.xhtml') ? 'application/xhtml+xml' : 'application/xml' }); }
    catch (e) { problems.push(`${n}: ${e.message.split('\n')[0]}`); }
  }
  // every manifest href exists
  const opf = await zip.file('OEBPS/content.opf').async('string');
  for (const m of opf.matchAll(/<item [^>]*href="([^"]+)"/g)) if (!zip.file(`OEBPS/${m[1]}`)) problems.push(`missing ${m[1]}`);
  // every xhtml image reference exists
  for (const [n, txt] of pages) {
    for (const m of txt.matchAll(/<img [^>]*src="([^"]+)"/g)) if (!zip.file(`OEBPS/${m[1]}`)) problems.push(`${n}: missing image ${m[1]}`);
  }
  return problems;
}

module.exports = { buildEpub, validateEpub, colophonHtml, titlePageHtml, uuidFor };
