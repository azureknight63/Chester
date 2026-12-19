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
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
      await sleep(600); // be polite to gutenberg.org
      return dest;
    } catch (e) {
      if (attempt === 3) throw new Error(`${url}: ${e.message}`);
      await sleep(1500 * attempt);
    }
  }
  return dest;
}

const htmlPath = (id) => path.join(CACHE, 'html', `pg${id}.html`);
const getHtml = async (id) => fs.readFileSync(await download(`${BASE}/${id}/pg${id}-images.html`, htmlPath(id)), 'utf8');
const getText = (id) => download(`${BASE}/${id}/pg${id}.txt`, path.join(CACHE, 'txt', `pg${id}.txt`));

/** Download an illustration referenced from the HTML (relative `images/...` paths). Returns the local file or null. */
async function getImage(id, src) {
  if (/^https?:/i.test(src)) return null;
  const rel = src.replace(/^\.?\//, '');
  const dest = path.join(CACHE, 'img', String(id), rel);
  try { return await download(`${BASE}/${id}/${rel}`, dest); } catch (e) { return null; }
}

module.exports = { CACHE, getHtml, getText, getImage };
