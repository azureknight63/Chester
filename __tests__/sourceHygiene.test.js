'use strict';

// Characters you cannot see in an editor are a trap in source code: a zero-width space inside a string
// looks identical to the string without it, and a direction override can make code read differently from
// how it runs. Write them as escapes (\u200b), where a reader can see them.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SKIPPED_FOLDERS = new Set(['node_modules', '.git', 'coverage']);

// Zero-width characters and joiners, direction marks and overrides, line and paragraph separators,
// invisible operators, and a byte-order mark. (Emoji variation selectors, U+FE0F, are legitimate and not listed.)
const INVISIBLE = /[\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\ufeff]/;
const INVISIBLE_EVERYWHERE = new RegExp(INVISIBLE.source, 'g');

function sourceFiles(dir = ROOT) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIPPED_FOLDERS.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

describe('the source files', () => {
  const files = sourceFiles();
  const relative = (file) => path.relative(ROOT, file).split(path.sep).join('/');

  test('the scan sees the code it is meant to guard (so an empty scan cannot pass)', () => {
    const seen = files.map(relative);
    expect(seen.length).toBeGreaterThan(20);
    for (const expected of ['chester.js', 'engagement.js', 'engagementJudge.js', 'engagementRunner.js', 'commands/engage.js', '__tests__/sourceHygiene.test.js']) {
      expect(seen).toContain(expected);
    }
    expect(seen.some((f) => f.startsWith('node_modules/'))).toBe(false);
  });

  test('the detector finds each kind of invisible character, and not ordinary text', () => {
    for (const hidden of ['\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u2028', '\u2029', '\u202a', '\u202e', '\u2060', '\u2064', '\ufeff']) {
      expect(INVISIBLE.test(`a${hidden}b`)).toBe(true);
    }
    for (const visible of ['plain', 'caf\u00e9', 'curly \u201cquotes\u201d', '\u{1F44D}', '\u2764\uFE0F', 'tab\tand space ', 'line\r\nbreak']) {
      expect(INVISIBLE.test(visible)).toBe(false);
    }
  });

  test('none contains one', () => {
    const offenders = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        const found = line.match(INVISIBLE_EVERYWHERE);
        if (found) offenders.push(`${relative(file)}:${i + 1} has ${found.map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join(', ')}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
