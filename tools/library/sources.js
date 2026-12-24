'use strict';
/** Fetch (and cache) Project Gutenberg sources: HTML edition, plain text and illustrations. */
const fs = require('fs');
const path = require('path');

const CACHE = path.join(__dirname, '.cache');
const BASE = 'https://www.gutenberg.org/cache/epub';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function download(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'ChesterLibraryBuilder/1.0 (personal Discord bot; polite crawler)' } });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      await sleep(600); // be polite to gutenberg.org
      return dest;
    } catch (e) {
      // a 404 is permanent: asking again only costs time
      if (e.status === 404 || attempt === 3) throw Object.assign(new Error(`${url}: ${e.message}`), { status: e.status });
      await sleep(1500 * attempt);
    }
  }
  return dest;
}

const htmlPath = (id) => path.join(CACHE, 'html', `pg${id}.html`);
const getHtml = async (id) => fs.readFileSync(await download(`${BASE}/${id}/pg${id}-images.html`, htmlPath(id)), 'utf8');
const getTextFile = (id) => download(`${BASE}/${id}/pg${id}.txt`, path.join(CACHE, 'txt', `pg${id}.txt`));

/**
 * Download an illustration referenced from the HTML (relative `images/...` paths). Returns the local file, or null
 * where there is none to be had: an absolute URL, a path that leaves the book's cache folder, or a 404.
 * Any other failure throws, so that a book is never written short of pictures because the network faltered.
 */
async function getImage(id, src) {
  if (/^https?:/i.test(src)) return null;
  const folder = path.join(CACHE, 'img', String(id));
  const rel = src.replace(/^\.?\//, '');
  const dest = path.resolve(folder, rel); // `src` comes from downloaded HTML: it must not name a file elsewhere
  if (!dest.startsWith(folder + path.sep)) return null;
  try {
    return await download(`${BASE}/${id}/${rel}`, dest);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

module.exports = { CACHE, getHtml, getTextFile, getImage };
