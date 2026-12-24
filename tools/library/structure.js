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
const { esc, plain, unesc } = require('./convert');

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
  // apply to text segments only, unescaped so that the "amp" of "&amp;" is not read as lower-case letters
  return html.split(/(<[^>]+>)/).map((seg) => (seg.startsWith('<') ? seg : esc(titleCase(unesc(seg))))).join('');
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
    const isBareRoman = /^[IVXLCDM]+$/.test(label);
    const hasLabelWord = /^(chapter|book|part|section|canto|letter|essay)\b/i.test(label);
    const isDigit = /^\d+$/.test(label) || /\s\d+$/.test(label);
    const isWord = new RegExp(`^(?:${NUM_WORDS})$`, 'i').test(label) && /[—–:.-]/.test(t.slice(label.length, label.length + 4));
    if (isBareRoman || hasLabelWord || isDigit || isWord) return { num: label.replace(/\.$/, ''), title: m[2].trim() };
  }
  return { num: '', title: t };
}

const capitalise = (s) => s[0].toUpperCase() + s.slice(1).toLowerCase();
/** "iv" -> "IV", "12" -> "12", "TWO" -> "Two". */
function formatNumeral(n) {
  if (/^[ivxlcdm]+$/i.test(n)) return n.toUpperCase();
  if (/^\d+$/.test(n)) return n;
  return capitalise(n);
}
function formatNum(num) {
  if (!num) return '';
  const m = new RegExp(`^(${LABEL})\\s+(.+)$`, 'i').exec(num);
  return m ? `${capitalise(m[1])} ${formatNumeral(m[2])}` : formatNumeral(num);
}

const isContentsHeading = (t) => /^(the\s+)?(table\s+of\s+|list\s+of\s+)?contents\.?$/i.test(t) || /^list of (illustrations|plates)\.?$/i.test(t);

const textOfBlock = (x) => (x.t === 'h' || x.t === 'p' ? plain(x.html) : '');
/** A verse's whole text on one line, and its first line alone. */
const verseText = (x) => plain(x.lines.filter(Boolean).map((l) => l.html).join(' '));
const firstLineText = (x) => plain((x.lines.find(Boolean) || { html: '' }).html);
/** The text of a heading, paragraph or verse ('' for other blocks): all of it, or as far as a verse's first line. */
const flatText = (x) => (x.t === 'verse' ? verseText(x) : textOfBlock(x));
const openingText = (x) => (x.t === 'verse' ? firstLineText(x) : textOfBlock(x));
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
    const text = flatText(b);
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
  // the transcriber's note: its title line, and the list under that line or carrying the title itself
  const noteTitle = (x) => x && (x.t === 'p' || x.t === 'list') && /^transcriber['’]?s?\s+notes?\b/i.test(plain(x.t === 'p' ? x.html : x.items[0]));
  b = b.filter((x, i) => !(noteTitle(x) || (x.t === 'list' && noteTitle(b[i - 1]))));
  const tn = b.findIndex((x) => x.t === 'h' && /^transcriber['’]?s?\s+notes?\b/i.test(x.text));
  if (tn > 0) b = b.slice(0, tn);
  if (opts.cutTail) {
    const re = new RegExp(opts.cutTail, 'i');
    const i = b.findIndex((x, k) => k > 3 && (x.t === 'h' || x.t === 'p' || x.t === 'verse') && re.test(openingText(x)));
    if (i > 0) b = b.slice(0, i);
  }
  {
    // generic back-of-book clean-up: printer's imprint, publisher's adverts, "by the same author" lists
    const from = Math.floor(b.length * 0.6);
    const i = b.findIndex((x, k) => k >= from && openingText(x).length < 160 && DEFAULT_TAIL.test(openingText(x)));
    if (i > 0) b = b.slice(0, i);
    // lists and tables stay: a book's index ends it (advert lists are cut by the patterns above, or `cutTail`)
    while (b.length && ['hr', 'img'].includes(b[b.length - 1].t)) b.pop();
  }
  if (opts.fold) {
    const fre = new RegExp(opts.fold, 'i');
    b = b.map((x) => (x.t === 'h' && fre.test(x.text) ? { ...x, level: 6 } : x));
  }
  const cuts = (opts.cut || []).map((r) => new RegExp(r, 'i'));
  b = b.filter((x) => !(cuts.length && cuts.some((re) => re.test(textOfBlock(x)))));
  // drop "Contents" headings / paragraphs and whatever list follows them
  const out = [];
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    const txt = textOfBlock(x);
    if ((x.t === 'h' || x.t === 'p') && isContentsHeading(txt) && (x.t === 'h' || txt.length < 30)) {
      let j = i + 1;
      // the list ends at a heading or real prose, or at verse after a rule (a poem that opens the book)
      while (j < b.length && b[j].t !== 'h' && !(b[j].t === 'p' && plain(b[j].html).length > 160)
        && !(b[j].t === 'verse' && b[j - 1].t === 'hr' && b[j].lines.some(Boolean))) j++;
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
  // the most numerous level among 1-3 that occurs at least twice; ties go to the shallower one
  let best = 2; let bc = -1;
  for (const l of [1, 2, 3]) if (counts[l] >= 2 && counts[l] > bc) { best = l; bc = counts[l]; }
  return best;
}

/** From a pile of front-matter blocks keep epigraphs (quotes) and a short "To ..." dedication. */
function keepDedication(blocks) {
  const keep = [];
  const short = (b) => (b.t === 'p' || b.t === 'verse') && flatText(b).length < 90;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.t === 'quote') { keep.push(b); continue; }
    const text = b.t === 'p' ? plain(b.html) : '';
    if (b.t === 'p' && /^[“"‘']?(to|for|dedicated\s+to|in\s+memory\s+of)\b/i.test(text) && short(b) && !/^to be\b/i.test(text)) {
      keep.push({ ...b, cls: b.cls || 'center' });
      const bareTo = /^[“"‘']?(to|dedicated\s+to)\s*[:—–-]?$/i.test(text); // the dedicatee follows, however long
      for (let k = 1; k <= 3; k++) {
        const next = blocks[i + k];
        const wanted = next && (short(next) || (bareTo && k === 1 && (next.t === 'p' || next.t === 'verse')));
        if (!wanted || /^by the same author/i.test(textOfBlock(next))) break;
        keep.push(next.t === 'p' ? { ...next, cls: 'center' } : next);
      }
      break;
    }
  }
  return keep;
}

/** A heading that is only the author's line ("BY", "By G. K. Chesterton"), not a title such as "By the Babe Unborn". */
const BYLINE = /^by(\s*$|\s+(g\.\s*k\.|gilbert))/i;

/** The heading at blocks[i] and those directly after it that finish its title ("IV" + "THE FLAG OF THE WORLD"). */
function headingParts(blocks, i) {
  const head = blocks[i];
  const numberOnly = !splitNumber(head.text).title;
  const colonEnd = /[:—–-]\s*$/.test(head.text);
  const parts = [head];
  while ((numberOnly || colonEnd) && parts.length < 3) {
    const next = blocks[i + parts.length];
    if (!next || next.t !== 'h' || isContentsHeading(next.text) || (!colonEnd && splitNumber(next.text).num)) break;
    if (parts.length > 1 && next.level > parts[1].level) break; // a deeper heading starts the text
    parts.push(next);
  }
  return parts;
}

/** The chapter number and the title (escaped HTML) that a chapter's headings spell. */
function joinHeadingTitle(parts) {
  const first = splitNumber(parts[0].text);
  const rest = parts.slice(1).map((p) => p.html);
  let title;
  if (!rest.length) title = first.title; // plain text, escaped below
  else if (!first.num) title = [parts[0].html, ...rest].join(' — ');
  else if (first.title) title = [esc(first.title), ...rest].join(' — ');
  else title = rest.join(' — ');
  title = title.replace(/^(\s|—|–|-|\.)+/, '');
  return { num: formatNum(first.num), title: rest.length ? title : esc(title) };
}

/** Cut the blocks at every heading of chapter level. What comes before the first is the front matter. */
function splitIntoSections(blocks, level) {
  const sections = [{ kind: 'front', title: '', num: '', blocks: [] }];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.t !== 'h' || b.level > level) { sections[sections.length - 1].blocks.push(b); continue; }
    if (BYLINE.test(b.text)) continue;
    const parts = headingParts(blocks, i);
    i += parts.length - 1;
    sections.push({ kind: 'chapter', level: b.level, ...joinHeadingTitle(parts), blocks: [] });
  }
  return sections;
}

/**
 * Front matter is imprint pages, advert lists and Gutenberg furniture: keep only epigraphs and a dedication.
 * With no chapters at all (a single essay or pamphlet) the front matter is the book.
 */
function handleFrontMatter(sections, meta, keepFront) {
  const front = sections[0];
  if (!sections.some((s) => s.kind !== 'front' && s.blocks.length)) Object.assign(front, { kind: 'chapter', title: esc(meta.title) });
  else if (!keepFront) front.blocks = keepDedication(front.blocks);
}

/** Case the titles, tell parts from chapters, and drop sections that only repeat the book's title. */
function finishSections(sections, meta) {
  const bookTitle = normText(meta.title);
  const out = [];
  for (const s of sections) {
    if (s.kind === 'front') { if (s.blocks.length) out.push(s); continue; }
    s.title = titleCaseHtml(s.title);
    // s.num was already normalised by formatNum()
    s.plainTitle = plain(s.title) || s.num;
    if (!s.blocks.length) s.kind = 'part';
    if (s.kind === 'part' && !s.num && normText(s.plainTitle) === bookTitle) continue;
    out.push(s);
  }
  // a "Charles Dickens / BY ..." pseudo-chapter that merely repeats the book title, or a part page
  // followed by a section of the same name
  for (let i = out.length - 1; i >= 0; i--) {
    const s = out[i];
    const byline = s.kind === 'chapter' && s.blocks.length <= 4 && normText(s.plainTitle) === bookTitle
      && /^by\b/i.test(flatText(s.blocks[0] || { t: '' }));
    const doubled = s.kind === 'part' && out[i + 1] && normText(out[i + 1].plainTitle) === normText(s.plainTitle);
    if (byline || doubled) out.splice(i, 1);
  }
  return out;
}

/** The catalogue's `rename` and `dropSections` overrides. */
function applySectionOverrides(sections, opts) {
  for (const s of sections) {
    for (const [re, to] of Object.entries(opts.rename || {})) {
      if (new RegExp(re, 'i').test(s.plainTitle)) { s.title = esc(to); s.plainTitle = to; }
    }
  }
  const drop = (opts.dropSections || []).map((r) => new RegExp(r, 'i'));
  return sections.filter((s) => s.kind === 'front' || !drop.some((re) => re.test(s.plainTitle)));
}

function buildSections(rawBlocks, meta, opts = {}) {
  const blocks = tidy(rawBlocks, Object.assign({ meta }, opts));
  const level = chooseLevel(blocks, opts.level);
  const sections = splitIntoSections(blocks, level);
  handleFrontMatter(sections, meta, opts.keepFront);
  const out = applySectionOverrides(finishSections(sections, meta), opts);
  // ids and nav nesting (a "part" page contains the chapters that follow it)
  out.forEach((s, i) => { s.id = `s${String(i + 1).padStart(3, '0')}`; });
  return { sections: out, level };
}

module.exports = { buildSections, titleCase, plain, splitNumber };
