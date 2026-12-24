'use strict';
/** Block model -> XHTML fragments (shared by the EPUB and PDF builds). */
const { esc } = require('./convert');
const { plain } = require('./structure');
const attr = (s) => esc(s).replace(/"/g, '&quot;');

const DROPCAP_START = /^(?:<[^>]+>)*[“"‘'(\[]?(?:<[^>]+>)*[A-Za-z]/;

/** The sections that Contents lists, in the EPUB and the PDF alike. */
const tocSections = (sections) => sections.filter((s) => s.kind !== 'front' && s.plainTitle);
/** A section known only by its number ("IV"), which Contents then shows once. */
const isNumberOnlyTitle = (s) => s.plainTitle === s.num;
/** Maps an illustration's `src` to its place inside the book, or null for one that was not downloaded. */
const imageHrefFor = (images) => (src) => (images.has(src) ? `images/${images.get(src).name}` : null);

function renderBlocks(blocks, ctx = {}) {
  const out = [];
  const firstClass = ctx.firstClass || 'first'; // quotations have their own, without the drop cap
  let first = true; // next paragraph opens a section / follows a break => no indent, drop cap
  for (const b of blocks) {
    switch (b.t) {
      case 'h': {
        const lvl = Math.min(6, Math.max(3, b.level + 1));
        out.push(`<h${lvl} class="sub">${b.html}</h${lvl}>`);
        first = true;
        break;
      }
      case 'p': {
        const cls = [b.cls || ''];
        if (first && !b.cls) cls.push(firstClass);
        out.push(`<p${cls.join(' ').trim() ? ` class="${cls.join(' ').trim()}"` : ''}>${b.html}</p>`);
        first = false;
        break;
      }
      case 'verse': {
        const stanzas = [[]];
        for (const l of b.lines) { if (l === null) stanzas.push([]); else stanzas[stanzas.length - 1].push(l); }
        const inner = stanzas.filter((s) => s.length).map((s) =>
          `<div class="stanza">${s.map((l) => `<p class="l i${l.level}">${l.html}</p>`).join('')}</div>`).join('\n');
        out.push(`<div class="verse">${inner}</div>`);
        first = true;
        break;
      }
      case 'quote':
        out.push(`<blockquote>${renderBlocks(b.blocks, { ...ctx, firstClass: 'qfirst' })}</blockquote>`);
        first = true;
        break;
      case 'hr':
        out.push('<p class="orn" role="separator">· · ·</p>');
        first = true;
        break;
      case 'img': {
        const href = ctx.imageHref && ctx.imageHref(b.src);
        if (!href) break;
        const alt = attr(plain(b.caption || b.alt || 'Illustration'));
        out.push(`<figure><img src="${attr(href)}" alt="${alt}"/>${b.caption ? `<figcaption>${b.caption}</figcaption>` : ''}</figure>`);
        first = true;
        break;
      }
      case 'list':
        out.push(`<${b.ordered ? 'ol' : 'ul'}>${b.items.map((i) => `<li>${i}</li>`).join('')}</${b.ordered ? 'ol' : 'ul'}>`);
        first = true;
        break;
      case 'table':
        out.push(`<table>${b.rows.map((r) => `<tr>${r.map((c) => `<${c.head ? 'th' : 'td'}>${c.html}</${c.head ? 'th' : 'td'}>`).join('')}</tr>`).join('')}</table>`);
        first = true;
        break;
      default: break;
    }
  }
  return out.join('\n');
}

const blockLength = (b) => {
  if (b.t === 'p') return plain(b.html).length;
  if (b.t === 'verse') return b.lines.reduce((n, l) => n + (l ? plain(l.html).length + 1 : 1), 0);
  if (b.t === 'quote') return b.blocks.reduce((n, x) => n + blockLength(x), 0);
  if (b.t === 'h') return plain(b.html).length;
  return 100;
};
/** 'short' pieces (a poem, a brief essay) flow on the page; 'plate' pieces (a verse + its drawing) fill one page. */
function sectionKind(s, ctx) {
  const len = s.blocks.reduce((n, b) => n + blockLength(b), 0);
  const hasImg = s.blocks.some((b) => b.t === 'img' && ctx.imageHref && ctx.imageHref(b.src));
  if (hasImg && len < 1500) return ' plate';
  if (!hasImg && len < 2400) return ' short';
  return '';
}

/** One chapter/part/front-matter section as an XHTML <section>. */
function renderSection(s, ctx) {
  const body = renderBlocks(s.blocks, ctx);
  if (s.kind === 'front') {
    return `<section id="${s.id}" class="front" epub:type="frontmatter">\n${body}\n</section>`;
  }
  if (s.kind === 'part') {
    return `<section id="${s.id}" class="part" epub:type="part">\n<header class="phead">\n${s.title && s.num ? `<p class="num">${esc(s.num)}</p>\n` : ''}<h1 class="ptitle">${s.title || esc(s.num)}</h1>\n<p class="orn" role="presentation">· · ·</p>\n</header>\n</section>`;
  }
  const head = `<header class="chead">\n${s.num ? `<p class="num">${esc(s.num)}</p>\n` : ''}${s.title ? `<h2 class="ctitle">${s.title}</h2>\n` : ''}<p class="orn" role="presentation">· · ·</p>\n</header>`;
  return `<section id="${s.id}" class="chapter${sectionKind(s, ctx)}" epub:type="chapter">\n${head}\n${body}\n</section>`;
}

module.exports = { renderBlocks, renderSection, tocSections, isNumberOnlyTitle, imageHrefFor };
