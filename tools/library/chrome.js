'use strict';
/** Thin wrapper around a locally installed Chrome/Chromium/Edge in headless mode. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');

/** Run `fn` with a new temporary directory, removed afterwards however `fn` ends. */
async function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* a file still held open: leave it to the OS */ }
  }
}

function findChrome() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const c = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  const hit = c.find((p) => fs.existsSync(p));
  if (!hit) throw new Error('No Chrome/Chromium found. Set CHROME_PATH to build PDFs and covers.');
  return hit;
}

function run(args, timeout = 180000) {
  return withTempDir('chester-chrome-', (profile) => new Promise((resolve, reject) => {
    const full = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
      `--user-data-dir=${profile}`, ...args];
    execFile(findChrome(), full, { timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`chrome failed: ${err.message}\n${stderr.slice(-400)}`)); else resolve(stdout);
    });
  }));
}

const fileUrl = (p) => pathToFileURL(path.resolve(p)).href;

async function screenshot(htmlFile, pngFile, w, h) {
  await run([`--screenshot=${path.resolve(pngFile)}`, `--window-size=${w},${h}`, '--force-device-scale-factor=1',
    '--virtual-time-budget=4000', fileUrl(htmlFile)]);
}
/** Re-encode a PNG as JPEG using a canvas in headless Chrome (no image libraries needed). */
async function pngToJpeg(pngFile, jpgFile, quality = 0.86) {
  await withTempDir('chester-jpg-', async (tmp) => {
    fs.copyFileSync(pngFile, path.join(tmp, 'in.png'));
    fs.writeFileSync(path.join(tmp, 'x.html'), `<!DOCTYPE html><body><pre id="o"></pre><script>
const i=new Image();i.onload=()=>{const c=document.createElement('canvas');c.width=i.width;c.height=i.height;
const x=c.getContext('2d');x.drawImage(i,0,0);document.getElementById('o').textContent='JPEGDATA:'+c.toDataURL('image/jpeg',${quality});};
i.src='in.png';</script></body>`);
    // the one page that must read a local file back through a canvas; no page made from a book's text gets this
    const out = await run(['--allow-file-access-from-files', '--dump-dom', '--virtual-time-budget=5000', fileUrl(path.join(tmp, 'x.html'))]);
    const m = /JPEGDATA:data:image\/jpeg;base64,([A-Za-z0-9+/=]+)/.exec(out);
    if (!m) throw new Error('JPEG conversion failed');
    fs.writeFileSync(jpgFile, Buffer.from(m[1], 'base64'));
  });
}

async function printPdf(htmlFile, pdfFile) {
  await run(['--no-pdf-header-footer', '--generate-pdf-document-outline', '--export-tagged-pdf',
    `--print-to-pdf=${path.resolve(pdfFile)}`, '--virtual-time-budget=60000', fileUrl(htmlFile)], 600000);
}

module.exports = { findChrome, screenshot, printPdf, pngToJpeg, fileUrl, withTempDir };
