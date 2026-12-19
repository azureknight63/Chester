'use strict';
/** Typographic bookcloth cover: gilt double rule, small caps title, a little fleuron. Rendered to PNG by headless Chrome. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { esc } = require('./convert');
const { screenshot, pngToJpeg } = require('./chrome');

// bookcloth colours: [cloth, deeper cloth]
const CLOTHS = [
  ['#5a1f1f', '#3a1111'], // oxblood
  ['#1f3d2e', '#10241b'], // bottle green
  ['#1d2d4d', '#0f1a31'], // navy
  ['#4a3322', '#2c1d12'], // umber
  ['#3d2347', '#24142b'], // aubergine
  ['#2b4a4d', '#172c2f'], // teal slate
  ['#5a3a16', '#352108'], // tan
];

function coverHtml(entry, author) {
  const [c1, c2] = CLOTHS[entry.id % CLOTHS.length];
  const t = entry.title;
  const size = t.length > 46 ? 50 : t.length > 30 ? 62 : t.length > 18 ? 76 : 92;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}html,body{margin:0;width:800px;height:1200px;overflow:hidden}
body{background:radial-gradient(ellipse at 50% 40%, ${c1} 0%, ${c2} 100%);
 font-family:"Goudy Old Style",Garamond,"Palatino Linotype",Georgia,serif;position:relative}
.cloth{position:absolute;inset:0;opacity:.35;background:
 repeating-linear-gradient(0deg,rgba(255,255,255,.05) 0 1px,transparent 1px 3px),
 repeating-linear-gradient(90deg,rgba(0,0,0,.10) 0 1px,transparent 1px 3px)}
.gold{background:linear-gradient(180deg,#f3dc9a 0%,#c9a24b 45%,#8e6a22 55%,#e3c06f 100%);-webkit-background-clip:text;background-clip:text;color:transparent}
.frame{position:absolute;inset:46px;border:4px solid #c9a24b;border-radius:2px;box-shadow:inset 0 0 0 1px rgba(0,0,0,.35)}
.frame2{position:absolute;inset:62px;border:1.5px solid #c9a24b;opacity:.9}
.corner{position:absolute;width:26px;height:26px;border:2px solid #c9a24b;transform:rotate(45deg);background:${c2}}
.tl{left:49px;top:49px;margin:-13px}.tr{right:49px;top:49px;margin:-13px}.bl{left:49px;bottom:49px;margin:-13px}.br{right:49px;bottom:49px;margin:-13px}
.author{position:absolute;top:150px;left:0;right:0;text-align:center;font-size:34px;letter-spacing:.34em;font-variant:small-caps;padding-left:.34em}
.title{position:absolute;top:330px;left:90px;right:90px;text-align:center;font-size:${size}px;line-height:1.1;font-variant:small-caps;letter-spacing:.04em;}
.sub{margin-top:34px;font-size:38px;font-style:italic;letter-spacing:.02em;font-variant:normal;line-height:1.2}
.rule{position:absolute;left:0;right:0;top:${entry.subtitle ? 800 : 760}px;display:flex;align-items:center;justify-content:center;gap:18px}
.rule i{display:block;height:2px;width:150px;background:linear-gradient(90deg,transparent,#c9a24b)}
.rule i:last-child{background:linear-gradient(270deg,transparent,#c9a24b)}
.rule b{display:block;width:16px;height:16px;border:2px solid #c9a24b;transform:rotate(45deg)}
.foot{position:absolute;bottom:128px;left:0;right:0;text-align:center;font-size:24px;letter-spacing:.38em;font-variant:small-caps;padding-left:.38em}
</style></head><body><div class="cloth"></div><div class="frame"></div><div class="frame2"></div>
<div class="corner tl"></div><div class="corner tr"></div><div class="corner bl"></div><div class="corner br"></div>
<div class="author gold">${esc(author)}</div>
<div class="title gold">${esc(t)}${entry.subtitle ? `<div class="sub">${esc(entry.subtitle)}</div>` : ''}</div>
<div class="rule"><i></i><b></b><i></i></div>
<div class="foot gold">Chester’s Library</div>
</body></html>`;
}

/** Write an 800x1200 JPEG cover to `outJpg`. */
async function makeCover(entry, author, outJpg) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-cover-'));
  const file = path.join(tmp, 'cover.html');
  fs.writeFileSync(file, coverHtml(entry, author));
  try {
    const png = path.join(tmp, 'cover.png');
    await screenshot(file, png, 800, 1200);
    await pngToJpeg(png, outJpg);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  return outJpg;
}

module.exports = { makeCover };
