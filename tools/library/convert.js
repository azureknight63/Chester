'use strict';
/**
 * Project Gutenberg HTML  ->  neutral block model.
 *
 * Gutenberg's HTML editions are hand-marked-up and wildly inconsistent, so this walks the
 * DOM generically and uses the book's own stylesheet (via jsdom's computed style) to learn
 * what each class means (centred, indented, small caps, ...).
 *
 * Block model (all `html` fields are already-escaped inline XHTML):
 *   { t:'h',     level, html, text }
 *   { t:'p',     html, cls }                 cls: '' | 'center' | 'right' | 'block'
 *   { t:'verse', lines:[{html, level}|null] }  null = stanza break
 *   { t:'quote', blocks:[...] }
 *   { t:'hr' }
 *   { t:'img',   src, alt, caption }
 *   { t:'list',  ordered, items:[html] }
 *   { t:'table', rows:[[{html, head}]] }
 */
const { JSDOM } = require('jsdom');

const BLOCK_TAGS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', 'ul', 'ol',
  'li', 'table', 'hr', 'figure', 'section', 'article', 'header', 'footer', 'aside', 'dl', 'dt', 'dd',
  'center', 'address', 'nav', 'figcaption', 'tr', 'td', 'th', 'tbody', 'thead']);
const SKIP_TAGS = new Set(['script', 'style', 'head', 'meta', 'link', 'title', 'noscript', 'svg']);
const VERSE_CLASS = /(^|[\s_-])(poem|poetry|stanza|verse|linegroup|lg)([\s_-]|$)/i;
const VERSE_LINE_CLASS = /(^|[\s_-])(line|l)([\s_-]|$)/i;
const STANZA_BREAK_CLASS = /stanza|linegroup|group|poem-?stanza/i;
const SKIP_CLASS = /(^|\s)(pagenum|pagenumber|pg-boilerplate|pgheader|pgfooter|transnote|x-ebookmaker-drop|pleasehide|totoc|pgmonospaced-x)(\s|$)/i;

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const collapse = (s) => s.replace(/[ \t\r\n\f]+/g, ' ');

function convertHtml(html, opts = {}) {
  const dom = new JSDOM(html);
  const win = dom.window;
  const doc = win.document;
  const stats = { dropped: {}, images: 0 };
  const drop = (why) => { stats.dropped[why] = (stats.dropped[why] || 0) + 1; };

  // Remove Gutenberg boilerplate wrappers up front.
  doc.querySelectorAll('#pg-header, #pg-footer, section.pg-boilerplate, header.pg-boilerplate, footer.pg-boilerplate, #pg-start-separator, #pg-end-separator')
    .forEach((n) => n.remove());

  // ---- style helpers (memoised by tag+class, since styles come from the book's own classes) ----
  const styleCache = new Map();
  function style(el) {
    const key = el.tagName + '.' + (el.getAttribute('class') || '') + '|' + (el.getAttribute('style') || '');
    let s = styleCache.get(key);
    if (!s) {
      let cs;
      try { cs = win.getComputedStyle(el); } catch (e) { cs = null; }
      const g = (p) => (cs ? (cs.getPropertyValue(p) || '') : '');
      s = {
        align: g('text-align'), ml: g('margin-left'), pl: g('padding-left'), ti: g('text-indent'),
        mr: g('margin-right'), variant: g('font-variant') + ' ' + g('font-variant-caps'),
        fstyle: g('font-style'), fweight: g('font-weight'), display: g('display'),
      };
      styleCache.set(key, s);
    }
    return s;
  }
  const em = (v) => {
    if (!v) return 0;
    const m = /^(-?[\d.]+)\s*(em|rem|%|px|pt|ex)?$/.exec(v.trim());
    if (!m) return 0;
    const n = parseFloat(m[1]);
    switch (m[2]) { case '%': return n * 0.3; case 'px': return n / 16; case 'pt': return n / 12; case 'ex': return n / 2; default: return n; }
  };
  const firstLineIndent = (s) => em(s.ml) + em(s.pl) + em(s.ti);

  // ---- inline serialisation ----
  function isSkipped(el) {
    const cls = el.getAttribute('class') || '';
    return SKIP_TAGS.has(el.tagName.toLowerCase()) || (cls && SKIP_CLASS.test(cls));
  }
  function inline(node, o = {}) {
    if (node.nodeType === 3) {
      let t = node.data;
      if (!o.pre) t = collapse(t);
      return esc(t);
    }
    if (node.nodeType !== 1) return '';
    if (isSkipped(node)) return '';
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') return '<br/>';
    if (tag === 'img') return '';
    if (tag === 'a') {
      if (/^toc$/i.test(node.textContent.trim())) return '';
      return kids(node, o);
    }
    const inner = () => kids(node, o);
    let out;
    switch (tag) {
      case 'i': case 'em': case 'cite': case 'var': case 'dfn': out = wrap('em', inner()); break;
      case 'b': case 'strong': out = wrap('strong', inner()); break;
      case 'sup': out = wrap('sup', inner()); break;
      case 'sub': out = wrap('sub', inner()); break;
      case 'u': case 'ins': out = inner(); break;
      case 'small': out = inner(); break;
      case 'code': case 'tt': case 'kbd': case 'samp': out = inner(); break;
      default: {
        let s = inner();
        if (node.hasAttribute('class') || node.hasAttribute('style')) {
          const st = style(node);
          if (/small-caps/.test(st.variant)) s = wrap('span class="sc"', s, 'span');
          if (st.fstyle === 'italic' || st.fstyle === 'oblique') s = wrap('em', s);
          if (st.fweight === 'bold' || parseInt(st.fweight, 10) >= 600) s = wrap('strong', s);
        }
        out = s;
      }
    }
    return out;
  }
  function wrap(open, s, close) {
    if (!s || !s.replace(/<br\/>|\s/g, '')) return s;
    return `<${open}>${s}</${close || open}>`;
  }
  function kids(node, o) {
    let s = '';
    for (const c of node.childNodes) s += inline(c, o);
    return s;
  }
  function clean(html) {
    return html
      .replace(/(\s*<br\/>\s*)+$/g, '')
      .replace(/^(\s*<br\/>\s*)+/g, '')
      .replace(/\s*<br\/>\s*/g, '<br/>')
      .replace(/ {2,}/g, ' ')
      .replace(/<(em|strong)>\s*<\/\1>/g, '')
      .replace(/<\/em>(\s*)<em>/g, '$1')
      .trim();
  }
  const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();

  // ---- classification helpers ----
  const isBlockEl = (el) => BLOCK_TAGS.has(el.tagName.toLowerCase());
  function hasBlockChild(el) {
    for (const c of el.children) {
      if (isBlockEl(c) || (c.tagName.toLowerCase() === 'a' && c.querySelector('img'))) return true;
      if (c.tagName.toLowerCase() === 'img') return true;
      if (!isSkipped(c) && c.children.length && hasBlockChild(c)) return true;
    }
    return false;
  }
  const internalLinks = (el) => [...el.querySelectorAll('a[href^="#"]')];
  function looksLikeToc(el) {
    const links = internalLinks(el);
    if (links.length < 3) return false;
    const total = el.textContent.replace(/\s+/g, '').length;
    const linked = links.reduce((n, a) => n + a.textContent.replace(/\s+/g, '').length, 0);
    return total > 0 && linked / total > 0.6;
  }
  const isVerseEl = (el) => {
    const cls = el.getAttribute('class') || '';
    return VERSE_CLASS.test(cls);
  };

  // ---- verse ----
  function verseBlock(root) {
    const lines = [];
    let cur = null;
    const fmt = []; // open inline formatting carried across line breaks
    const open = () => fmt.map((f) => `<${f.open}>`).join('');
    const close = () => fmt.slice().reverse().map((f) => `</${f.close}>`).join('');
    const startLine = (ind) => { if (!cur) cur = { html: open(), ind, sp: 0 }; };
    const endLine = () => {
      if (cur) {
        const h = cur.html + close();
        if (plain(h)) lines.push({ html: clean(h), ind: cur.ind, sp: cur.sp });
        cur = null;
      }
    };
    const blank = () => { endLine(); if (lines.length && lines[lines.length - 1] !== null) lines.push(null); };

    function visit(node, ind, inPre) {
      if (node.nodeType === 3) {
        if (inPre) {
          const parts = node.data.split('\n');
          parts.forEach((seg, i) => {
            if (i > 0) endLine();
            if (!seg.trim()) {
              if (i > 0 && i < parts.length - 1) blank(); // an empty line inside <pre> is a stanza gap
              return;
            }
            if (!cur) {
              startLine(ind);
              cur.sp = /^ */.exec(seg)[0].length;
              seg = seg.replace(/^ +/, '');
            }
            cur.html += esc(seg);
          });
        } else {
          const t = collapse(node.data);
          if (t.trim() || (cur && t)) { startLine(ind); cur.html += esc(cur.html === open() ? t.replace(/^ /, '') : t); }
        }
        return;
      }
      if (node.nodeType !== 1 || isSkipped(node)) return;
      const tag = node.tagName.toLowerCase();
      if (tag === 'br') { endLine(); return; }
      if (tag === 'img') return;
      const cls = node.getAttribute('class') || '';
      const st = (node.hasAttribute('class') || node.hasAttribute('style')) ? style(node) : null;
      const delta = st ? firstLineIndent(st) : 0;
      if (isBlockEl(node)) {
        const brk = STANZA_BREAK_CLASS.test(cls) && !VERSE_LINE_CLASS.test(cls);
        endLine();
        if (brk) blank();
        // an empty div/p is a stanza gap
        if (!node.textContent.trim() && !node.querySelector('img')) { blank(); return; }
        const childInd = ind + (tag === 'pre' ? 0 : delta);
        for (const c of node.childNodes) visit(c, childInd, inPre || tag === 'pre');
        endLine();
        if (brk) blank();
        return;
      }
      // inline element
      const f = inlineFmt(node, st);
      const pushed = [];
      if (f) { for (const x of f) { fmt.push(x); pushed.push(x); if (cur) cur.html += `<${x.open}>`; } }
      const lineInd = ind + delta;
      for (const c of node.childNodes) {
        if (c.nodeType === 3 && !cur && !c.data.trim()) continue;
        if (!cur && c.nodeType === 3) startLine(lineInd);
        visit(c, lineInd, inPre);
      }
      for (let i = pushed.length - 1; i >= 0; i--) { if (cur) cur.html += `</${pushed[i].close}>`; fmt.pop(); }
    }
    function inlineFmt(node, st) {
      const tag = node.tagName.toLowerCase();
      const out = [];
      if (['i', 'em', 'cite', 'var', 'dfn'].includes(tag)) out.push({ open: 'em', close: 'em' });
      else if (['b', 'strong'].includes(tag)) out.push({ open: 'strong', close: 'strong' });
      else if (tag === 'sup' || tag === 'sub') out.push({ open: tag, close: tag });
      else if (st) {
        if (/small-caps/.test(st.variant)) out.push({ open: 'span class="sc"', close: 'span' });
        if (st.fstyle === 'italic' || st.fstyle === 'oblique') out.push({ open: 'em', close: 'em' });
      }
      return out.length ? out : null;
    }
    visit(root, 0, root.tagName.toLowerCase() === 'pre');
    endLine();
    while (lines.length && lines[lines.length - 1] === null) lines.pop();
    while (lines.length && lines[0] === null) lines.shift();

    // Normalise indents: <pre> uses leading spaces; others use em. Quantise to levels.
    const real = lines.filter(Boolean);
    const minSp = real.length ? Math.min(...real.map((l) => l.sp)) : 0;
    real.forEach((l) => { l.raw = l.ind + (l.sp - minSp) / 2; });
    const minRaw = real.length ? Math.min(...real.map((l) => l.raw)) : 0;
    const distinct = [...new Set(real.map((l) => Math.round((l.raw - minRaw) * 2) / 2))].sort((a, b) => a - b);
    real.forEach((l) => { l.level = Math.min(5, distinct.indexOf(Math.round((l.raw - minRaw) * 2) / 2)); });
    return { t: 'verse', lines: lines.map((l) => (l ? { html: l.html, level: l.level } : null)) };
  }

  // ---- paragraphs ----
  function paraClass(el) {
    let cls = '';
    for (let e = el; e && e !== doc.body; e = e.parentElement) {
      if (!(e.hasAttribute('class') || e.hasAttribute('style'))) continue;
      const st = style(e);
      if (!cls && (st.align === 'center')) cls = 'center';
      else if (!cls && (st.align === 'right')) cls = 'right';
      else if (!cls && e === el && (em(st.ml) >= 1.5 || em(st.pl) >= 1.5) && em(st.mr) >= 1.5) cls = 'block';
      if (cls) break;
    }
    return cls;
  }
  function paragraph(el) {
    const html = clean(kids(el, {}));
    if (!plain(html)) return null;
    return { t: 'p', html, cls: paraClass(el) };
  }
  function brLines(el) {
    // <p> with several <br>: poem, address, letter head ...
    const brs = el.querySelectorAll('br').length;
    if (brs < 2) return false;
    const parts = kids(el, {}).split('<br/>').map((s) => plain(s));
    const nonEmpty = parts.filter(Boolean);
    if (nonEmpty.length < 3) return false;
    const avg = nonEmpty.reduce((n, s) => n + s.length, 0) / nonEmpty.length;
    return avg < 55;
  }

  // ---- image ----
  function imageBlock(img, captionEl) {
    const src = img.getAttribute('src');
    if (!src || /^data:/.test(src)) return null;
    stats.images++;
    return { t: 'img', src, alt: img.getAttribute('alt') || '', caption: captionEl ? clean(kids(captionEl, {})) : '' };
  }

  // ---- tables / lists ----
  function tableBlock(el) {
    if (looksLikeToc(el)) { drop('toc-table'); return null; }
    const rows = [];
    for (const tr of el.querySelectorAll('tr')) {
      const cells = [...tr.children].filter((c) => /^t[dh]$/i.test(c.tagName)).map((c) => ({
        html: clean(kids(c, {})), head: c.tagName.toLowerCase() === 'th', img: c.querySelector('img'),
      }));
      if (cells.some((c) => c.html || c.img)) rows.push(cells);
    }
    if (!rows.length) return null;
    // a table that is just one cell of prose: unwrap
    if (rows.length === 1 && rows[0].length === 1) {
      const c = [...el.querySelectorAll('td, th')][0];
      return walk(c);
    }
    const imgs = [...el.querySelectorAll('img')];
    if (imgs.length && rows.every((r) => r.every((c) => !c.html || c.img))) {
      return imgs.map((i) => imageBlock(i)).filter(Boolean);
    }
    return { t: 'table', rows: rows.map((r) => r.map((c) => ({ html: c.html, head: c.head }))) };
  }
  function listBlock(el) {
    if (looksLikeToc(el)) { drop('toc-list'); return null; }
    const items = [...el.children].filter((c) => c.tagName.toLowerCase() === 'li')
      .map((li) => clean(kids(li, {}))).filter((h) => plain(h));
    if (!items.length) return null;
    return { t: 'list', ordered: el.tagName.toLowerCase() === 'ol', items };
  }

  // ---- main walk ----
  const out = [];
  const push = (b) => { if (!b) return; if (Array.isArray(b)) b.forEach(push); else out.push(b); };

  function walk(parent) {
    const res = [];
    const add = (b) => { if (!b) return; if (Array.isArray(b)) b.forEach(add); else res.push(b); };
    let buf = [];
    const flush = () => {
      if (!buf.length) return;
      let html = '';
      for (const n of buf) html += inline(n, {});
      html = clean(html);
      if (plain(html)) add({ t: 'p', html, cls: '' });
      buf = [];
    };
    for (const n of parent.childNodes) {
      if (n.nodeType === 3) { buf.push(n); continue; }
      if (n.nodeType !== 1) continue;
      if (isSkipped(n)) { continue; }
      const tag = n.tagName.toLowerCase();
      const isBlk = isBlockEl(n) || tag === 'img' || (tag === 'a' && n.querySelector('img'));
      if (!isBlk) { buf.push(n); continue; }
      flush();
      add(block(n));
    }
    flush();
    return res;
  }

  function block(el) {
    const tag = el.tagName.toLowerCase();
    const cls = el.getAttribute('class') || '';
    if (tag === 'hr') return { t: 'hr' };
    if (tag === 'img') return imageBlock(el);
    if (tag === 'a') { const i = el.querySelector('img'); return i ? imageBlock(i) : null; }
    if (/^h[1-6]$/.test(tag)) {
      const html = clean(kids(el, {}).replace(/<br\/>/g, ' '));
      const text = plain(html);
      if (!text) return null;
      return { t: 'h', level: parseInt(tag[1], 10), html, text };
    }
    if (tag === 'pre') return verseBlock(el);
    if (tag === 'table') return tableBlock(el);
    if (tag === 'ul' || tag === 'ol') return listBlock(el);
    if (tag === 'blockquote') {
      if (isVerseEl(el)) return verseBlock(el);
      const inner = walk(el);
      if (!inner.length) return null;
      return { t: 'quote', blocks: inner };
    }
    if (tag === 'figure' || /fig|illustration|image/i.test(cls) && el.querySelector('img') && !hasTextOutsideCaption(el)) {
      const img = el.querySelector('img');
      if (img) {
        const cap = el.querySelector('figcaption, .caption, .figcaption');
        return imageBlock(img, cap);
      }
    }
    if (tag === 'p') {
      if (looksLikeToc(el) || /(^|\s)toc(\s|$)/i.test(cls)) { drop('toc-p'); return null; }
      const img = el.querySelector('img');
      if (img && !el.textContent.trim()) return [...el.querySelectorAll('img')].map((i) => imageBlock(i)).filter(Boolean);
      if (isVerseEl(el)) return verseBlock(el);
      if (brLines(el)) return verseBlock(el);
      return paragraph(el);
    }
    if (tag === 'li' || tag === 'dd' || tag === 'dt' || tag === 'figcaption' || tag === 'td' || tag === 'th') {
      return paragraph(el);
    }
    // generic container
    if (looksLikeToc(el)) { drop('toc-div'); return null; }
    if (isVerseEl(el) || (el.querySelector(':scope > .stanza, :scope > .verse, :scope > .line'))) return verseBlock(el);
    if (!hasBlockChild(el)) {
      const img = el.querySelector('img');
      if (img && !el.textContent.trim()) return [...el.querySelectorAll('img')].map((i) => imageBlock(i)).filter(Boolean);
      if (brLines(el)) return verseBlock(el);
      return paragraph(el);
    }
    // if the container has "text-align:center" or class hints, children inherit via paraClass()
    return walk(el);
  }
  function hasTextOutsideCaption(el) {
    const c = el.cloneNode(true);
    c.querySelectorAll('figcaption, .caption, .figcaption, img').forEach((n) => n.remove());
    return c.textContent.trim().length > 0;
  }

  push(walk(doc.body));

  // Post-process: collapse repeated hr, drop leading/trailing hr.
  const blocks = [];
  for (const b of out) {
    if (b.t === 'hr' && (!blocks.length || blocks[blocks.length - 1].t === 'hr')) continue;
    blocks.push(b);
  }
  while (blocks.length && blocks[blocks.length - 1].t === 'hr') blocks.pop();
  return { blocks, stats };
}

module.exports = { convertHtml, esc };
