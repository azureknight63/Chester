'use strict';
/**
 * Block list  ->  book structure: front matter, chapters (with number/title split), parts.
 *
 * Per-book overrides come from catalog.json:
 *   skip         number of leading blocks to drop (Gutenberg title page / transcriber junk)
 *   level        heading level that marks a chapter (default: auto)
 *   dropTo       drop everything before the first heading whose text matches this regex
 *   cut          array of regexes: drop blocks whose plain text matches one of them
 */
const { esc } = require('./convert');

const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\s+/g, ' ').trim();

const SMALL = new Set(['a', 'an', 'the', 'and', 'but', 'or', 'nor', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by',
  'from', 'as', 'vs', 'vs.', 'is', 'upon', 'into', 'over', 'out', 'off', 'up', 'per', 'via']);

/** "THE FLAG OF THE WORLD" -> "The Flag of the World"; leaves mixed-case text alone. */
function titleCase(text) {
  const letters = text.replace(/[^A-Za-z]/g, '');
  if (!letters || letters !== letters.toUpperCase()) return text;
  const words = text.toLowerCase().split(/(\s+|—|–|-)/);
  let first = true;
  const out = words.map((w, i) => {
    if (!w.trim() || /^(—|–|-)$/.test(w)) return w;
    const core = w.replace(/^[^a-z']+/, '');
    const isLast = !words.slice(i + 1).some((x) => x.trim() && !/^(—|–|-)$/.test(x));
    let r;
    if (/^(mr|mrs|dr|st|ms|messrs)\.?$/.test(core.replace(/[^\w.]/g, ''))) r = w.replace(/[a-z]/, (c) => c.toUpperCase());
    else if (/^([a-z]{1,2}\.)+[a-z]?\.?[,;:]?$/.test(core)) r = w.toUpperCase();
    else if (/^[ivxlc]+[.,:;]?$/.test(core) && /^(ii|iii|iv|vi|vii|viii|ix|xi|xii|xiii|xiv|xv|xvi|xvii|xviii|xix|xx)[.,:;]?$/.test(core)) r = w.toUpperCase();
    else if (!first && !isLast && SMALL.has(core.replace(/[^a-z]/g, ''))) r = w;
    else r = w.replace(/[a-z]/, (c) => c.toUpperCase());
    // apostrophes: O'Brien style, but not "man's" -> "Man'S"
    r = r.replace(/(^|[^a-z])([a-z])'([a-z])/gi, (m, a, b, c) => (a === '' && b.length === 1 && /^[ob]$/i.test(b) ? `${a}${b.toUpperCase()}'${c.toUpperCase()}` : m));
    first = false;
    return r;
  });
  return out.join('');
}

function titleCaseHtml(html) {
  // apply to text segments only
  return html.split(/(<[^>]+>)/).map((seg) => (seg.startsWith('<') ? seg : titleCase(seg))).join('');
}

const NUM_WORDS = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty';
const NUM = `(?:[IVXLCDM]+|\\d+|(?:${NUM_WORDS})(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?)`;
const LABEL = '(?:chapter|book|part|section|canto|letter|essay|number|no\\.)';
const RE_ONLY_NUM = new RegExp(`^(?:${LABEL}\\s+)?${NUM}\\.?$`, 'i');
const RE_LEADING_NUM = new RegExp(`^((?:${LABEL}\\s+)?${NUM})(?:\\s*[.:—–-]\\s*|\\s+)(.+)$`, 'i');

function splitNumber(text) {
  const t = text.trim();
  if (RE_ONLY_NUM.test(t)) return { num: t.replace(/\.$/, ''), title: '' };
  const m = RE_LEADING_NUM.exec(t);
  if (m) {
    // "I INTRODUCTION ..." ok; but guard against ordinary titles like "Ten Thousand Things" / "Book of ..."
    const label = m[1];
    const isRoman = /^(?:chapter\s+|book\s+|part\s+)?[IVXLCDM]+$/i.test(label) && label === label.toUpperCase() || /^(chapter|book|part|section|canto|letter|essay)\b/i.test(label);
    const isDigit = /^\d+$/.test(label) || /\s\d+$/.test(label);
    const isWord = new RegExp(`^(?:${NUM_WORDS})$`, 'i').test(label) && /[—–:.-]/.test(t.slice(label.length, label.length + 4));
    if (isRoman || isDigit || isWord) return { num: label.replace(/\.$/, ''), title: m[2].trim() };
  }
  return { num: '', title: t };
}

function formatNum(num) {
  if (!num) return '';
  const m = new RegExp(`^(${LABEL})\\s+(.+)$`, 'i').exec(num);
  const label = m ? m[1] : '';
  const n = m ? m[2] : num;
  const nn = /^[ivxlcdm]+$/i.test(n) ? n.toUpperCase() : (/^\d+$/.test(n) ? n : n.replace(/^./, (c) => c.toUpperCase()).toLowerCase().replace(/^./, (c) => c.toUpperCase()));
  return label ? `${label[0].toUpperCase()}${label.slice(1).toLowerCase()} ${nn}` : nn;
}

const isContentsHeading = (t) => /^(the\s+)?(table\s+of\s+|list\s+of\s+)?contents\.?$/i.test(t) || /^list of (illustrations|plates)\.?$/i.test(t);

const textOfBlock = (x) => (x.t === 'h' || x.t === 'p' ? plain(x.html) : '');
const DEFAULT_TAIL = /^(printed (in|by|at)\b|the (arden|plimpton|riverside|knickerbocker) press|glasgow: |london: (hodder|methuen|chatto|duckworth)|methuen (&|and) co|methuen.s |hodder (&|and) stoughton|spottiswoode|billing and sons|butler (&|and) tanner|r\. clay|advertisements?$|by the same author|some delightful books|send twopence|general preface|the popular library of art|the calvert series|the bookman|new novels|recent novels|a few notices|dodd, mead|g\.p\. putnam|\*?\s*an edition in cloth)/i;
const normText = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Drop the Gutenberg/title-page furniture at the very start (title, "by", author, year, edition lines...). */
function trimFront(blocks, meta) {
  const title = normText(meta.title);
  const junkRe = /(^by\b|chesterton|author of|^\d{4}$|edition|etext|e-text|proofread|transcrib|copyright|published|publisher|illustrat|^\W*$|john lane|methuen|dodd, mead|new york|london:|\bpp?\.\s|^with\b|net\b|bentley|scanned by|compared against|digitized|produced by)/i;
  let i = 0;
  const isJunk = (b) => {
    if (b.t === 'hr' || b.t === 'img') return true;
    if (b.t === 'verse' && !b.lines.some(Boolean)) return true;
    if (b.t === 'quote') return false;
    const text = b.t === 'h' || b.t === 'p' ? plain(b.html) : (b.t === 'verse' ? plain(b.lines.filter(Boolean).map((l) => l.html).join(' ')) : '');
    if (!text) return false;
    const n = normText(text);
    const sub = normText(meta.subtitle || '');
    if (n && sub && (n === sub || n === title + sub || n === normText('a ' + (meta.subtitle || '')))) return true;
    if (n && title && (n === title || (n.length > 3 && title.includes(n)) || (title.length > 3 && n.includes(title) && text.length < title.length + 30))) return true;
    if (isContentsHeading(text)) return false;
    if (/^by\b/i.test(text) && text.length < 400) return true;
    return text.length < 110 && junkRe.test(text);
  };
  while (i < blocks.length && i < 30 && isJunk(blocks[i])) i++;
  return blocks.slice(i);
}

/** Clean/trim blocks: contents, junk hr, empty verse. */
function tidy(blocks, opts) {
  let b = blocks.slice();
  if (opts.dropTo) {
    const re = new RegExp(opts.dropTo, 'i');
    const i = b.findIndex((x) => x.t === 'h' && re.test(x.text));
    if (i > 0) b = b.slice(i);
  }
  if (opts.skip) b = b.slice(opts.skip);
  else if (!opts.dropTo) b = trimFront(b, opts.meta || {});
  if (opts.cutBetween) {
    const [a, z] = opts.cutBetween.map((r) => new RegExp(r, 'i'));
    const i = b.findIndex((x) => a.test(textOfBlock(x)));
    if (i >= 0) { const j = b.findIndex((x, k) => k > i && z.test(textOfBlock(x))); if (j > i) b = b.slice(0, i).concat(b.slice(j)); }
  }
  b = b.filter((x) => !(x.t === 'p' && /^transcriber['’]?s?\s+notes?\b/i.test(plain(x.html))));
  const tn = b.findIndex((x) => x.t === 'h' && /^transcriber['’]?s?\s+notes?\b/i.test(x.text));
  if (tn > 0) b = b.slice(0, tn);
  if (opts.cutTail) {
    const re = new RegExp(opts.cutTail, 'i');
    const i = b.findIndex((x, k) => k > 3 && (x.t === 'h' || x.t === 'p' || x.t === 'verse') && re.test(x.t === 'verse' ? plain((x.lines.find(Boolean) || { html: '' }).html) : textOfBlock(x)));
    if (i > 0) b = b.slice(0, i);
  }
  {
    // generic back-of-book clean-up: printer's imprint, publisher's adverts, "by the same author" lists
    const from = Math.floor(b.length * 0.6);
    const verseText = (x) => plain((x.lines.find(Boolean) || { html: '' }).html);
    const i = b.findIndex((x, k) => k >= from && (x.t === 'h' || x.t === 'p' || x.t === 'verse')
      && (x.t === 'verse' ? verseText(x) : textOfBlock(x)).length < 160
      && DEFAULT_TAIL.test(x.t === 'verse' ? verseText(x) : textOfBlock(x)));
    if (i > 0) b = b.slice(0, i);
    while (b.length && ['hr', 'list', 'table', 'img'].includes(b[b.length - 1].t)) b.pop();
  }
  if (opts.fold) {
    const fre = new RegExp(opts.fold, 'i');
    b = b.map((x) => (x.t === 'h' && fre.test(x.text) ? { ...x, level: 6 } : x));
  }
  const cuts = (opts.cut || []).map((r) => new RegExp(r, 'i'));
  const textOf = (x) => (x.t === 'h' || x.t === 'p' ? plain(x.html) : '');
  b = b.filter((x) => !(cuts.length && cuts.some((re) => re.test(textOf(x)))));
  // drop "Contents" headings / paragraphs and whatever list follows them
  const out = [];
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const txt = textOf(x);
    if ((x.t === 'h' || x.t === 'p') && isContentsHeading(txt) && (x.t === 'h' || txt.length < 30)) {
      let j = i + 1;
      while (j < b.length && b[j].t !== 'h' && !(b[j].t === 'p' && plain(b[j].html).length > 160)) j++;
      i = j - 1;
      continue;
    }
    if (x.t === 'verse' && !x.lines.some(Boolean)) continue;
    out.push(x);
  }
  // hr next to headings, doubled hr
  const res = [];
  for (let i = 0; i < out.length; i++) {
    const x = out[i];
    if (x.t === 'hr') {
      const prev = res[res.length - 1];
      const next = out[i + 1];
      if (!prev || prev.t === 'hr' || prev.t === 'h' || !next || next.t === 'h' || next.t === 'hr') continue;
    }
    res.push(x);
  }
  return res;
}

function chooseLevel(blocks, forced) {
  if (forced) return forced;
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0 };
  blocks.forEach((b) => { if (b.t === 'h' && counts[b.level] !== undefined) counts[b.level]++; });
  // the most numerous level among 1-3; ties go to the shallower one
  let best = 2; let bc = -1;
  for (const l of [1, 2, 3]) if (counts[l] > bc + (l === 2 ? 0 : 0) && counts[l] >= 2) { if (counts[l] > bc) { best = l; bc = counts[l]; } }
  return bc < 0 ? 2 : best;
}

/** From a pile of front-matter blocks keep epigraphs (quotes) and a short "To ..." dedication. */
function keepDedication(blocks) {
  const keep = [];
  const short = (b) => (b.t === 'p' || b.t === 'verse') && plain(b.t === 'p' ? b.html : b.lines.filter(Boolean).map((l) => l.html).join(' ')).length < 90;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.t === 'quote') { keep.push(b); continue; }
    const text = b.t === 'p' ? plain(b.html) : '';
    if (b.t === 'p' && /^[“"‘']?(to|for|dedicated\s+to|in\s+memory\s+of)\b/i.test(text) && short(b) && !/^to be\b/i.test(text)) {
      keep.push({ ...b, cls: b.cls || 'center' });
      for (let k = 1; k <= 3 && blocks[i + k] && short(blocks[i + k]) && !/^by the same author/i.test(textOfBlock(blocks[i + k])); k++) {
        keep.push(blocks[i + k].t === 'p' ? { ...blocks[i + k], cls: 'center' } : blocks[i + k]); i++;
      }
      break;
    }
  }
  return keep;
}

function buildSections(rawBlocks, meta, opts = {}) {
  const blocks = tidy(rawBlocks, Object.assign({ meta }, opts));
  const level = chooseLevel(blocks, opts.level);
  const sections = [];
  let cur = { kind: 'front', title: '', num: '', blocks: [] };
  const mk = (kind, h) => ({ kind, level: h.level, rawTitle: h.text, num: '', title: '', blocks: [] });

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.t === 'h' && b.level <= level) {
      // a title heading identical to the book title is not a chapter
      const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (/^by\b/i.test(b.text)) continue;
      sections.push(cur);
      cur = mk('chapter', b);
      // gather directly-following headings of deeper level into this title
      const parts = [b];
      const numberOnly = !splitNumber(b.text).title;
      const colonEnd = /[:—–-]\s*$/.test(b.text);
      while ((numberOnly || colonEnd) && blocks[i + 1] && blocks[i + 1].t === 'h' && !isContentsHeading(blocks[i + 1].text) && (colonEnd || !splitNumber(blocks[i + 1].text).num)) {
        i++; parts.push(blocks[i]);
        if (parts.length >= 3) break;
      }
      let num = ''; let title = '';
      if (parts.length === 1) { const s = splitNumber(parts[0].text); num = s.num; title = s.title; }
      else {
        const first = splitNumber(parts[0].text);
        const rest = parts.slice(1).map((p) => p.html);
        if (first.num && !first.title) { num = first.num; title = rest.join(' — '); }
        else { title = [parts[0].html, ...rest].join(' — '); }
        if (first.num && first.title) { num = first.num; title = [esc(first.title), ...rest].join(' — '); }
        cur.titleIsHtml = true;
      }
      cur.num = formatNum(num);
      title = title.replace(/^(\s|—|–|-|\.)+/, '');
      cur.title = title;
      cur.htmlTitle = !!cur.titleIsHtml || parts.length === 1;
      if (parts.length === 1) cur.title = esc(title);
      continue;
    }
    cur.blocks.push(b);
  }
  sections.push(cur);

  // Front matter: imprint pages, advert lists, Gutenberg furniture. Keep only epigraphs and a dedication.
  const hasChapters = sections.some((s) => s.kind !== 'front' && s.blocks.length);
  const front = sections[0] && sections[0].kind === 'front' ? sections[0] : null;
  if (front) {
    if (!hasChapters) {
      // a single essay/pamphlet: the "front" is the book
      front.kind = 'chapter'; front.num = ''; front.title = esc(meta.title); front.htmlTitle = true;
    } else if (!opts.keepFront) {
      front.blocks = keepDedication(front.blocks);
    }
  }

  // finalize titles
  const out = [];
  for (const s of sections) {
    if (s.kind === 'front') { if (s.blocks.length) { s.title = ''; out.push(s); } continue; }
    s.title = titleCaseHtml(s.title);
    // s.num was already normalised by formatNum()
    s.plainTitle = plain(s.title) || s.num;
    if (!s.blocks.length) s.kind = 'part';
    if (s.kind === 'part' && !s.num && normText(s.plainTitle) === normText(meta.title)) continue;
    out.push(s);
  }
  // a "Charles Dickens / BY ..." pseudo-chapter that merely repeats the book title
  for (let i = out.length - 1; i >= 0; i--) {
    const s = out[i];
    if (s.kind === 'chapter' && s.blocks.length <= 4 && normText(s.plainTitle) === normText(meta.title) && /^by\b/i.test(textOfBlock(s.blocks[0] || { t: '' }) || (s.blocks[0] && s.blocks[0].t === 'verse' ? plain(s.blocks[0].lines.filter(Boolean).map((l) => l.html).join(' ')) : ''))) out.splice(i, 1);
    else if (s.kind === 'part' && out[i + 1] && normText(out[i + 1].plainTitle) === normText(s.plainTitle)) out.splice(i, 1);
  }
  if (opts.rename) {
    for (const s of out) for (const [re, to] of Object.entries(opts.rename)) if (new RegExp(re, 'i').test(s.plainTitle)) { s.title = esc(to); s.plainTitle = to; }
  }
  if (opts.dropSections) {
    const res = opts.dropSections.map((r) => new RegExp(r, 'i'));
    for (let i = out.length - 1; i >= 0; i--) if (out[i].kind !== 'front' && res.some((re) => re.test(out[i].plainTitle))) out.splice(i, 1);
  }
  // ids and nav nesting (a "part" page contains the chapters that follow it)
  let n = 0;
  out.forEach((s) => { s.id = `s${String(++n).padStart(3, '0')}`; });
  return { sections: out, level };
}

module.exports = { buildSections, titleCase, plain, splitNumber };
