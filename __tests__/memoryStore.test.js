'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');
const judge = require('../engagementJudge');

const { createMemory, KINDS, LIMITS, TTL_MS, TTL_DAYS, isReminderDue } = memoryStore;

const G = '300000000000000001';
const G2 = '300000000000000002';
const ALEX = '200000000000000001';
const BO = '200000000000000002';
const CY = '200000000000000003';
const DAY = 24 * 60 * 60_000;

let clock;
let optedOut;
let gateOn;
let log;
let dir;

const make = (over = {}) => createMemory({
  dir,
  now: () => clock,
  log,
  isOptedOut: (id) => optedOut.has(id),
  gate: () => gateOn,
  ...over,
});

/** A store with memory switched on for G. */
const on = (over) => {
  const mem = make(over);
  expect(mem.setOn(G, true)).toEqual({ ok: true, on: true });
  return mem;
};

const fact = (text, who = ALEX) => ({ kind: 'fact', text, about: [who] });
const note = (text, about = [ALEX]) => ({ kind: 'note', text, about });
const summary = (text, about = [ALEX, BO]) => ({ kind: 'summary', text, about });

beforeEach(() => {
  clock = Date.UTC(2026, 11, 20, 12, 0, 0);
  optedOut = new Set();
  gateOn = true;
  log = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };   // the store complains through warn, at most once an hour per problem
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-memory-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the operator switch and the server switch', () => {
  test.each([
    ['on', true], ['ON', true], [' on ', true], ['true', true], ['1', true], ['yes', true], ['off', false], ['no', false], ['', false], [undefined, false],
  ])('MEMORY=%j is %s', (value, expected) => {
    expect(memoryStore.isEnabled({ MEMORY: value })).toBe(expected);
  });

  test('is off for a server until it is switched on', () => {
    const mem = make();
    expect(mem.isOn(G)).toBe(false);
    expect(mem.add(G, fact('Likes tea.'))).toEqual({ ok: false, reason: 'off' });
    expect(mem.recall(G, { userIds: [ALEX] })).toEqual([]);
  });

  test('nothing is stored or recalled while the operator switch is off, even where the server switched it on', () => {
    const mem = on();
    expect(mem.add(G, fact('Likes tea.')).ok).toBe(true);
    gateOn = false;
    expect(mem.isOn(G)).toBe(false);
    expect(mem.add(G, fact('Likes coffee.'))).toEqual({ ok: false, reason: 'off' });
    expect(mem.recall(G, { userIds: [ALEX] })).toEqual([]);
    expect(mem.setOn(G, true)).toEqual({ ok: false, reason: 'gate-off' });
  });

  test('a server can still be switched off while the operator switch is off, and it stays off when that comes back', () => {
    const mem = on();
    gateOn = false;
    expect(mem.setOn(G, false)).toEqual({ ok: true, on: false });
    gateOn = true;
    expect(mem.isOn(G)).toBe(false);
  });

  test('says whether the operator switch is on', () => {
    const mem = make();
    expect(mem.health().enabled).toBe(true);
    gateOn = false;
    expect(mem.health().enabled).toBe(false);
  });

  test('the operator switch off does not stop anyone listing or deleting', () => {
    const mem = on();
    const { entry } = mem.add(G, fact('Likes tea.'));
    gateOn = false;
    expect(mem.list(G, { userId: ALEX })).toHaveLength(1);
    expect(mem.removeOwn(G, ALEX, entry.id)).toEqual({ ok: true, removed: true });
    expect(mem.list(G)).toEqual([]);
  });

  test('switching a server off keeps what is there, and on again brings it back', () => {
    const mem = on();
    mem.add(G, fact('Likes tea.'));
    expect(mem.setOn(G, false)).toEqual({ ok: true, on: false });
    expect(mem.recall(G, { userIds: [ALEX] })).toEqual([]);
    expect(mem.list(G)).toHaveLength(1);
    expect(mem.add(G, fact('Likes coffee.'))).toEqual({ ok: false, reason: 'off' });
    mem.setOn(G, true);
    expect(mem.recall(G, { userIds: [ALEX] })).toHaveLength(1);
  });

  test.each([['nonsense'], [''], ['12'], [undefined], [null]])('refuses to switch on a server called %j', (id) => {
    expect(make().setOn(id, true)).toEqual({ ok: false, reason: 'invalid' });
  });

  test('the default folder is memory/ beside the app, MEMORY_DIR moves it and MEMORY_DIR=off keeps it in memory', () => {
    expect(memoryStore.defaultDir({})).toBe(path.resolve(__dirname, '..', 'memory'));       // beside the app, not beside wherever it was started
    const app = path.join(os.tmpdir(), 'some-app-folder');
    expect(memoryStore.defaultDir({}, app)).toBe(path.join(app, 'memory'));
    expect(memoryStore.defaultDir({ MEMORY_DIR: ' elsewhere ' }, app)).toBe(path.join(app, 'elsewhere'));
    expect(memoryStore.defaultDir({ MEMORY_DIR: path.join(os.tmpdir(), 'abs') }, app)).toBe(path.join(os.tmpdir(), 'abs'));
    expect(memoryStore.defaultDir({ MEMORY_DIR: 'OFF' })).toBeNull();
  });
});

describe('what may be stored', () => {
  test('stores an entry and gives back a copy of it', () => {
    const mem = on();
    const result = mem.add(G, fact('Likes tea.'));
    expect(result).toMatchObject({ ok: true, renewed: false, entry: { kind: 'fact', text: 'Likes tea.', about: [ALEX], at: clock } });
    expect(result.entry.id).toMatch(/^[0-9a-f]{8}$/);
    result.entry.text = 'changed';
    result.entry.about.push(BO);
    expect(mem.list(G)[0]).toMatchObject({ text: 'Likes tea.', about: [ALEX] });
  });

  test.each([
    ['no kind', { text: 'x', about: [ALEX] }],
    ['an unknown kind', { kind: 'secret', text: 'x', about: [ALEX] }],
    ['no people', { kind: 'note', text: 'x', about: [] }],
    ['about not a list', { kind: 'note', text: 'x', about: ALEX }],
    ['about missing', { kind: 'note', text: 'x' }],
    ['a person who is not an id', { kind: 'note', text: 'x', about: ['Alex'] }],
    ['a fact about nobody', { kind: 'fact', text: 'x', about: [] }],
    ['a fact about two people', { kind: 'fact', text: 'x', about: [ALEX, BO] }],
    ['no text', { kind: 'note', about: [ALEX] }],
    ['empty text', { kind: 'note', text: '   ', about: [ALEX] }],
    ['text that is not text', { kind: 'note', text: 42, about: [ALEX] }],
  ])('refuses %s', (_name, entry) => {
    expect(on().add(G, entry)).toEqual({ ok: false, reason: 'invalid' });
  });

  test('refuses a missing entry, and a server that is not an id', () => {
    const mem = on();
    expect(mem.add(G)).toEqual({ ok: false, reason: 'invalid' });
    expect(mem.add('nope', note('x'))).toEqual({ ok: false, reason: 'invalid' });
  });

  test('an entry lists each person once', () => {
    const mem = on();
    expect(mem.add(G, summary('Talked.', [ALEX, BO, ALEX])).entry.about).toEqual([ALEX, BO]);
  });

  test('refuses an entry listing more people than can be forgotten exactly', () => {
    const mem = on();
    const many = (n) => Array.from({ length: n }, (_, i) => `4000000000000${String(10000 + i)}`);
    expect(mem.add(G, summary('Big chat.', many(LIMITS.aboutPerEntry))).ok).toBe(true);
    expect(mem.add(G, summary('Bigger chat.', many(LIMITS.aboutPerEntry + 1)))).toEqual({ ok: false, reason: 'invalid' });
  });

  test.each([
    ['a link', 'See https://example.com for more.'],
    ['a web address', 'Reads example.com daily.'],
    ['a long text', 'x'.repeat(LIMITS.chars.fact + 1)],
  ])('refuses text with %s', (_name, text) => {
    expect(on().add(G, fact(text))).toEqual({ ok: false, reason: 'invalid' });
  });

  test('stores text as one plain line, with hidden characters and ping breaks handled like a reply', () => {
    const mem = on();
    const { entry } = mem.add(G, note('Line one.\n\nLine two\u200b with @everyone and \u202eodd.'));
    expect(entry.text).not.toMatch(/\n/);
    expect(entry.text).not.toMatch(/\u202e/);
    expect(entry.text).toContain('@\u200beveryone');
    expect(entry.text.replace('@\u200beveryone', '')).not.toMatch(/\u200b/);   // the one break that stops the ping is the only one left
  });

  test('each kind has its own length limit, and the limit is the longest allowed', () => {
    const mem = on();
    for (const kind of KINDS) {
      const max = LIMITS.chars[kind];
      expect(mem.add(G, { kind, text: 'a'.repeat(max), about: [ALEX] }).ok).toBe(true);
      expect(mem.add(G, { kind, text: 'a'.repeat(max + 1), about: [ALEX] }).ok).toBe(false);
    }
    expect(new Set(KINDS.map((k) => LIMITS.chars[k])).size).toBeGreaterThan(1);
  });

  test('refuses anyone who has opted out, and stores nothing of the entry', () => {
    optedOut.add(BO);
    const mem = on();
    expect(mem.add(G, summary('A chat with Bo.', [ALEX, BO]))).toEqual({ ok: false, reason: 'opted-out' });
    expect(mem.add(G, fact('Bo likes tea.', BO))).toEqual({ ok: false, reason: 'opted-out' });
    expect(mem.list(G)).toEqual([]);
    expect(mem.add(G, summary('A chat with Alex.', [ALEX])).ok).toBe(true);
  });

  test('asks about opt-outs for every person listed, not only the first', () => {
    const asked = [];
    const mem = on({ isOptedOut: (id) => { asked.push(id); return false; } });
    mem.add(G, summary('Three of them.', [ALEX, BO, CY]));
    expect(asked).toEqual(expect.arrayContaining([ALEX, BO, CY]));
  });

  test('a store that is given no way to tell who opted out stores nothing about anybody', () => {
    const mem = createMemory({ dir, now: () => clock, log, gate: () => true });
    mem.setOn(G, true);
    expect(mem.add(G, fact('Likes tea.'))).toEqual({ ok: false, reason: 'opted-out' });
  });

  test('an id that is already taken is not used again', () => {
    const ids = ['aaaaaaaa', 'aaaaaaaa', 'bbbbbbbb'];
    const mem = on({ makeId: () => ids.shift() });
    expect(mem.add(G, note('One.')).entry.id).toBe('aaaaaaaa');
    expect(mem.add(G, note('Two.')).entry.id).toBe('bbbbbbbb');
  });

  test('if no free id can be found, nothing is stored and it says so', () => {
    const mem = on({ makeId: () => 'cccccccc' });
    mem.add(G, note('One.'));
    expect(mem.add(G, note('Two.'))).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.list(G).map((e) => e.text)).toEqual(['One.']);
  });

  test('an identical entry only renews the one already held', () => {
    const mem = on();
    const first = mem.add(G, fact('Likes tea.'));
    clock += DAY;
    const again = mem.add(G, fact('Likes tea.'));
    expect(again).toMatchObject({ ok: true, renewed: true, entry: { id: first.entry.id, at: clock } });
    again.entry.text = 'changed';
    again.entry.about.push(BO);
    expect(mem.list(G)[0]).toMatchObject({ text: 'Likes tea.', about: [ALEX] });   // a renewed entry is handed out as a copy too
    expect(mem.list(G)).toHaveLength(1);
    expect(mem.add(G, fact('Likes tea.', BO)).renewed).toBe(false);          // same words, different person
    expect(mem.add(G, { kind: 'note', text: 'Likes tea.', about: [ALEX] }).renewed).toBe(false);   // same words, different kind
    expect(mem.add(G, summary('Likes tea.', [ALEX, BO])).renewed).toBe(false);
    expect(mem.add(G, summary('Likes tea.', [BO, ALEX])).renewed).toBe(true);   // same people in another order
    mem.add(G, summary('Two of them.', [ALEX, BO]));
    expect(mem.add(G, summary('Two of them.', [ALEX])).renewed).toBe(false);    // fewer people is another entry
    expect(mem.add(G, summary('Two of them.', [ALEX, BO, CY])).renewed).toBe(false);   // and so is more
  });
});

describe('limits and expiry', () => {
  test('entries expire after 90 days, and not a moment sooner', () => {
    expect(TTL_DAYS).toBe(90);
    expect(TTL_MS).toBe(90 * DAY);
    const mem = on();
    mem.add(G, fact('Likes tea.'));
    clock += TTL_MS - 1;
    expect(mem.list(G)).toHaveLength(1);
    expect(mem.recall(G, { userIds: [ALEX] })).toHaveLength(1);
    clock += 1;
    expect(mem.list(G)).toEqual([]);
    expect(mem.recall(G, { userIds: [ALEX] })).toEqual([]);
    expect(mem.counts(G).total).toBe(0);
  });

  test('renewing an entry restarts its 90 days', () => {
    const mem = on();
    mem.add(G, fact('Likes tea.'));
    clock += 60 * DAY;
    mem.add(G, fact('Likes tea.'));
    clock += 60 * DAY;
    expect(mem.list(G)).toHaveLength(1);
  });

  test('expired entries are removed from the file at the next change', () => {
    const mem = on();
    mem.add(G, fact('Old.'));
    clock += TTL_MS + 1;
    mem.add(G, fact('New.', BO));
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8'));
    expect(onDisk.entries.map((e) => e.text)).toEqual(['New.']);
  });

  test('an entry exactly 90 days old is removed from the file at the next change', () => {
    const mem = on();
    mem.add(G, note('Exactly old.'));
    clock += TTL_MS;
    mem.add(G, note('New.', [BO]));
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8'));
    expect(onDisk.entries.map((e) => e.text)).toEqual(['New.']);
  });

  test('keeps at most 40 notes, dropping the oldest', () => {
    const mem = on();
    for (let i = 0; i < LIMITS.notes + 5; i++) { mem.add(G, note(`Note ${i}.`)); clock += 1000; }
    const notes = mem.list(G, { kind: 'note' });
    expect(notes).toHaveLength(LIMITS.notes);
    expect(notes.map((n) => n.text)).not.toContain('Note 0.');
    expect(notes[0].text).toBe(`Note ${LIMITS.notes + 4}.`);
    expect(notes.at(-1).text).toBe('Note 5.');
  });

  test('keeps at most 30 summaries, dropping the oldest', () => {
    const mem = on();
    for (let i = 0; i < LIMITS.summaries + 3; i++) { mem.add(G, summary(`Chat ${i}.`)); clock += 1000; }
    const summaries = mem.list(G, { kind: 'summary' });
    expect(summaries).toHaveLength(LIMITS.summaries);
    expect(summaries.map((s) => s.text)).not.toContain('Chat 2.');
    expect(summaries.map((s) => s.text)).toContain('Chat 3.');
  });

  test('keeps at most 10 facts about one member, without touching another member', () => {
    const mem = on();
    mem.add(G, fact('Bo fact.', BO));
    for (let i = 0; i < LIMITS.factsPerMember + 4; i++) { mem.add(G, fact(`Alex fact ${i}.`)); clock += 1000; }
    const alexes = mem.list(G, { kind: 'fact', userId: ALEX });
    expect(alexes).toHaveLength(LIMITS.factsPerMember);
    expect(alexes.map((f) => f.text)).not.toContain('Alex fact 0.');
    expect(mem.list(G, { kind: 'fact', userId: BO })).toHaveLength(1);
  });

  test('a note or summary does not count against the facts limit, nor a fact against theirs', () => {
    const mem = on();
    for (let i = 0; i < LIMITS.factsPerMember; i++) { mem.add(G, fact(`Fact ${i}.`)); clock += 1000; }
    mem.add(G, note('A note.'));
    mem.add(G, summary('A chat.', [ALEX]));
    expect(mem.list(G, { kind: 'fact', userId: ALEX })).toHaveLength(LIMITS.factsPerMember);
    expect(mem.counts(G)).toMatchObject({ notes: 1, summaries: 1, facts: LIMITS.factsPerMember });
  });

  test('keeps at most 200 entries in all, dropping the oldest of any kind', () => {
    const mem = on();
    const people = Array.from({ length: 25 }, (_, i) => `5000000000000${String(10000 + i)}`);
    let n = 0;
    for (let i = 0; i < LIMITS.entriesPerServer + 10; i++) {
      const who = people[i % people.length];
      mem.add(G, { kind: 'fact', text: `Fact number ${n++}.`, about: [who] });
      clock += 1000;
    }
    const all = mem.list(G);
    expect(all).toHaveLength(LIMITS.entriesPerServer);
    expect(all.map((e) => e.text)).not.toContain('Fact number 0.');
    expect(all[0].text).toBe(`Fact number ${LIMITS.entriesPerServer + 9}.`);
  });

  test('at a cap it is the entry written longest ago that goes, even when an earlier one in the file was renewed since', () => {
    const mem = on();
    for (let i = 0; i < LIMITS.notes; i++) { mem.add(G, note(`Note ${i}.`)); clock += 1000; }
    mem.add(G, note('Note 0.'));                       // renewed: still first in the file, but now the newest in time
    clock += 1000;
    mem.add(G, note('One more.'));
    const texts = mem.list(G).map((e) => e.text);
    expect(texts).toHaveLength(LIMITS.notes);
    expect(texts).toContain('Note 0.');
    expect(texts).not.toContain('Note 1.');
  });

  test('the limits are the ones the design note lists', () => {
    expect(LIMITS).toEqual({
      chars: { note: 300, fact: 200, summary: 500 }, notes: 40, summaries: 30, factsPerMember: 10, entriesPerServer: 200, aboutPerEntry: 25, recall: 8,
    });
    expect(Object.isFrozen(LIMITS)).toBe(true);
    expect(Object.isFrozen(LIMITS.chars)).toBe(true);
  });
});

describe('recall', () => {
  test('returns the server\'s notes and summaries, and facts only about the people in the conversation', () => {
    const mem = on();
    mem.add(G, note('The server plays chess on Fridays.', [ALEX]));
    clock += 1000;
    mem.add(G, summary('They discussed Dickens.', [ALEX, BO]));
    clock += 1000;
    mem.add(G, fact('Alex likes tea.', ALEX));
    clock += 1000;
    mem.add(G, fact('Bo likes coffee.', BO));
    clock += 1000;
    mem.add(G, fact('Cy likes cocoa.', CY));
    const texts = (userIds) => mem.recall(G, { userIds }).map((e) => e.text);
    expect(texts([ALEX])).toEqual(['Alex likes tea.', 'They discussed Dickens.', 'The server plays chess on Fridays.']);
    expect(texts([ALEX, CY])).toContain('Cy likes cocoa.');
    expect(texts([ALEX, CY])).not.toContain('Bo likes coffee.');
    expect(texts([])).toEqual(['They discussed Dickens.', 'The server plays chess on Fridays.']);
    expect(mem.recall(G).map((e) => e.text)).toEqual(['They discussed Dickens.', 'The server plays chess on Fridays.']);
  });

  test('never returns anything that lists someone who has opted out since it was written', () => {
    const mem = on();
    mem.add(G, summary('A chat with Bo.', [ALEX, BO]));
    mem.add(G, fact('Bo likes coffee.', BO));
    mem.add(G, note('Alex only.', [ALEX]));
    optedOut.add(BO);
    const texts = mem.recall(G, { userIds: [ALEX, BO] }).map((e) => e.text);
    expect(texts).toEqual(['Alex only.']);
    expect(mem.list(G, { userId: BO })).toHaveLength(2);     // still held until deleted, and /mymemory still shows them
  });

  test('stops at the limit, newest first, and a limit below one returns nothing', () => {
    const mem = on();
    for (let i = 0; i < 12; i++) { mem.add(G, note(`Note ${i}.`)); clock += 1000; }
    expect(mem.recall(G, { limit: 3 }).map((e) => e.text)).toEqual(['Note 11.', 'Note 10.', 'Note 9.']);
    expect(mem.recall(G)).toHaveLength(8);
    expect(mem.recall(G, { limit: 0 })).toEqual([]);
    expect(mem.recall(G, { limit: -1 })).toEqual([]);
  });

  test('a list gives copies too', () => {
    const mem = on();
    mem.add(G, note('A note.'));
    const [got] = mem.list(G);
    got.text = 'changed';
    got.about.push(BO);
    expect(mem.list(G)[0]).toMatchObject({ text: 'A note.', about: [ALEX] });
  });

  test('gives copies, so the caller cannot change what is held', () => {
    const mem = on();
    mem.add(G, note('A note.'));
    const [got] = mem.recall(G);
    got.text = 'changed';
    got.about.push(BO);
    expect(mem.recall(G)[0]).toMatchObject({ text: 'A note.', about: [ALEX] });
  });

  test('a server given as something other than a string of digits is never read from or written to disk', () => {
    const mem = on();
    expect(mem.add('../escape', note('x'))).toEqual({ ok: false, reason: 'invalid' });
    expect(mem.setOn('../escape', true)).toEqual({ ok: false, reason: 'invalid' });
    expect(fs.readdirSync(dir)).toEqual([`${G}.json`]);
  });
});

describe('servers are kept apart', () => {
  test('what one server holds is never listed, recalled, counted or cleared from another', () => {
    const mem = on();
    mem.setOn(G2, true);
    mem.add(G, note('First server note.'));
    mem.add(G2, note('Second server note.'));
    expect(mem.list(G).map((e) => e.text)).toEqual(['First server note.']);
    expect(mem.recall(G2).map((e) => e.text)).toEqual(['Second server note.']);
    expect(mem.counts(G2).total).toBe(1);
    expect(mem.clear(G)).toEqual({ ok: true, removed: 1 });
    expect(mem.list(G2)).toHaveLength(1);
  });

  test('each server has its own file, and each switch is its own', () => {
    const mem = on();
    mem.add(G, note('First server note.'));
    expect(mem.isOn(G2)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([`${G}.json`]);
    mem.setOn(G2, true);
    expect(fs.readdirSync(dir).sort()).toEqual([`${G}.json`, `${G2}.json`]);
    expect(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8')).not.toContain('Second');
  });

  test('a member\'s facts in one server are not recalled in another', () => {
    const mem = on();
    mem.setOn(G2, true);
    mem.add(G, fact('Likes tea.'));
    expect(mem.recall(G2, { userIds: [ALEX] })).toEqual([]);
  });
});

describe('listing, showing and deleting', () => {
  test('lists newest first, and can be narrowed by kind and by person', () => {
    const mem = on();
    mem.add(G, fact('Alex fact.', ALEX)); clock += 1000;
    mem.add(G, fact('Bo fact.', BO)); clock += 1000;
    mem.add(G, note('A note.', [ALEX])); clock += 1000;
    expect(mem.list(G).map((e) => e.text)).toEqual(['A note.', 'Bo fact.', 'Alex fact.']);
    expect(mem.list(G, { kind: 'fact' }).map((e) => e.text)).toEqual(['Bo fact.', 'Alex fact.']);
    expect(mem.list(G, { userId: ALEX }).map((e) => e.text)).toEqual(['A note.', 'Alex fact.']);
    expect(mem.list(G, { kind: 'note', userId: BO })).toEqual([]);
  });

  test('of two entries written in the same millisecond the later one comes first, in a list and in a recall', () => {
    const mem = on();
    mem.add(G, note('First.'));
    mem.add(G, note('Second.'));
    mem.add(G, note('Third.'));
    expect(mem.list(G).map((e) => e.text)).toEqual(['Third.', 'Second.', 'First.']);
    expect(mem.recall(G).map((e) => e.text)).toEqual(['Third.', 'Second.', 'First.']);
  });

  test('when a limit forces something out, of entries written in the same millisecond the earlier one goes', () => {
    const mem = on();
    for (let i = 0; i < LIMITS.notes + 1; i++) mem.add(G, note(`Note ${i}.`));
    const kept = mem.list(G).map((e) => e.text);
    expect(kept).not.toContain('Note 0.');
    expect(kept).toContain(`Note ${LIMITS.notes}.`);
  });

  test('lists nothing for a server it knows nothing of', () => {
    expect(make().list(G)).toEqual([]);
    expect(make().counts(G)).toEqual({ readable: true, on: false, notes: 0, facts: 0, summaries: 0, total: 0 });
  });

  test('an admin can remove any note or summary, a member only their own entries', () => {
    const mem = on();
    const bo = mem.add(G, note('Bo note.', [BO])).entry;
    const alex = mem.add(G, fact('Alex fact.', ALEX)).entry;
    expect(mem.removeOwn(G, ALEX, bo.id)).toEqual({ ok: true, removed: false });
    expect(mem.list(G)).toHaveLength(2);
    expect(mem.remove(G, bo.id)).toEqual({ ok: true, removed: true });
    expect(mem.list(G).map((e) => e.id)).toEqual([alex.id]);       // only that one went
    expect(mem.remove(G, bo.id)).toEqual({ ok: true, removed: false });
    expect(mem.removeOwn(G, ALEX, alex.id)).toEqual({ ok: true, removed: true });
    expect(mem.removeOwn(G, ALEX, alex.id)).toEqual({ ok: true, removed: false });
    expect(mem.list(G)).toEqual([]);
  });

  test('a member can delete a summary that lists them, and one that does not list them is out of reach', () => {
    const mem = on();
    const s = mem.add(G, summary('Alex and Bo talked.', [ALEX, BO])).entry;
    expect(mem.removeOwn(G, CY, s.id)).toEqual({ ok: true, removed: false });
    expect(mem.removeOwn(G, BO, s.id)).toEqual({ ok: true, removed: true });
  });

  describe('an admin removing one entry (remove) is held to ADMIN_KINDS by the store itself', () => {
    test('what an admin may remove one at a time is notes and summaries, and not a member\'s own fact', () => {
      expect(memoryStore.ADMIN_KINDS).toEqual(['note', 'summary']);
      expect(KINDS.filter((kind) => !memoryStore.ADMIN_KINDS.includes(kind))).toEqual(['fact']);
    });

    test('a member\'s own fact is refused, with a typed result, and nothing is changed or written', () => {
      const mem = on();
      const { entry } = mem.add(G, fact('Alex secret fact.'));
      const file = path.join(dir, `${G}.json`);
      const before = fs.readFileSync(file, 'utf8');
      expect(mem.remove(G, entry.id)).toEqual({ ok: false, reason: 'not-allowed' });
      expect(memoryStore.REASONS.NOT_ALLOWED).toBe('not-allowed');
      expect(mem.list(G).map((e) => e.id)).toEqual([entry.id]);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);                      // not even rewritten
      expect(make().list(G).map((e) => e.id)).toEqual([entry.id]);             // and a restart still finds it
    });

    test('a note and a summary are removed, whoever they list', () => {
      const mem = on();
      const n = mem.add(G, note('A note.', [BO])).entry;
      const s = mem.add(G, summary('A summary.', [ALEX, BO])).entry;
      expect(mem.remove(G, n.id)).toEqual({ ok: true, removed: true });
      expect(mem.remove(G, s.id)).toEqual({ ok: true, removed: true });
      expect(mem.list(G)).toEqual([]);
    });

    test.each(KINDS)('a %s: removed if it is a kind an admin may see, and refused (and kept) if not, whatever kinds there are', (kind) => {
      const mem = on();
      const { entry } = mem.add(G, { kind, text: `An entry of kind ${kind}.`, about: [ALEX] });
      const allowed = memoryStore.ADMIN_KINDS.includes(kind);
      expect(mem.remove(G, entry.id)).toEqual(allowed ? { ok: true, removed: true } : { ok: false, reason: memoryStore.REASONS.NOT_ALLOWED });
      expect(mem.list(G).map((e) => e.id)).toEqual(allowed ? [] : [entry.id]);
    });

    test('refusing one fact leaves every other entry alone, and an id that is held by nobody is still just "not held"', () => {
      const mem = on();
      const f = mem.add(G, fact('Alex fact.')).entry;
      const n = mem.add(G, note('A note.')).entry;
      expect(mem.remove(G, f.id)).toEqual({ ok: false, reason: 'not-allowed' });
      expect(mem.remove(G, 'ffffffff')).toEqual({ ok: true, removed: false });
      expect(mem.list(G).map((e) => e.id).sort()).toEqual([f.id, n.id].sort());
    });

    test('the operator switch being off changes neither the refusal nor the removal', () => {
      const mem = on();
      const f = mem.add(G, fact('Alex fact.')).entry;
      const n = mem.add(G, note('A note.')).entry;
      gateOn = false;
      expect(mem.remove(G, f.id)).toEqual({ ok: false, reason: 'not-allowed' });
      expect(mem.remove(G, n.id)).toEqual({ ok: true, removed: true });
      expect(mem.list(G).map((e) => e.id)).toEqual([f.id]);
    });

    test('a fact is refused in the server that holds it, and the same id in another server is not touched', () => {
      const mem = on();
      mem.setOn(G2, true);
      const f = mem.add(G, fact('Alex fact.')).entry;
      expect(mem.remove(G2, f.id)).toEqual({ ok: true, removed: false });
      expect(mem.remove(G, f.id)).toEqual({ ok: false, reason: 'not-allowed' });
    });

    test('the id of a member\'s fact that has expired is just "not held": the refusal does not outlive the fact', () => {
      const mem = on();
      const { entry } = mem.add(G, fact('Alex old fact.'));
      clock += TTL_MS + 1;
      expect(mem.remove(G, entry.id)).toEqual({ ok: true, removed: false });
    });

    test('only the entry named goes: every other entry is kept as it was, in the order it was stored', () => {
      const mem = on();
      const first = mem.add(G, note('First.')).entry;
      const aFact = mem.add(G, fact('A fact.')).entry;
      const second = mem.add(G, note('Second.')).entry;
      const aSummary = mem.add(G, summary('A summary.')).entry;
      const stored = () => JSON.parse(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8')).entries;
      expect(mem.remove(G, second.id)).toEqual({ ok: true, removed: true });
      expect(stored()).toEqual([first, aFact, aSummary]);
      expect(mem.remove(G, aSummary.id)).toEqual({ ok: true, removed: true });
      expect(stored()).toEqual([first, aFact]);
    });
  });

  describe('the other ways to delete are not held to ADMIN_KINDS', () => {
    test.each(KINDS)('a member can delete their own %s (removeOwn)', (kind) => {
      const mem = on();
      const { entry } = mem.add(G, { kind, text: `An entry of kind ${kind}.`, about: [ALEX] });
      expect(mem.removeOwn(G, ALEX, entry.id)).toEqual({ ok: true, removed: true });
      expect(mem.list(G)).toEqual([]);
    });

    test('clear empties a server of every kind, a member\'s own facts too', () => {
      const mem = on();
      for (const kind of KINDS) mem.add(G, { kind, text: `An entry of kind ${kind}.`, about: [ALEX] });
      expect(mem.list(G)).toHaveLength(KINDS.length);
      expect(mem.clear(G)).toEqual({ ok: true, removed: KINDS.length });
      expect(mem.list(G)).toEqual([]);
    });

    test('forgetMember deletes a person\'s entries of every kind', () => {
      const mem = on();
      for (const kind of KINDS) mem.add(G, { kind, text: `An entry of kind ${kind}.`, about: [ALEX] });
      expect(mem.forgetMember(ALEX)).toEqual({ removed: KINDS.length, failed: 0, listFailed: false });
      expect(mem.list(G)).toEqual([]);
    });
  });

  test('removing in one server does not remove the same id in another', () => {
    const mem = on();
    mem.setOn(G2, true);
    const a = mem.add(G, note('Same.')).entry;
    mem.add(G2, note('Same.'));
    mem.remove(G2, a.id);
    expect(mem.list(G)).toHaveLength(1);
  });

  test('clear empties a server but keeps its switch, and says how many went', () => {
    const mem = on();
    mem.add(G, note('One.')); mem.add(G, note('Two.'));
    expect(mem.clear(G)).toEqual({ ok: true, removed: 2 });
    expect(mem.isOn(G)).toBe(true);
    expect(mem.clear(G)).toEqual({ ok: true, removed: 0 });
  });

  test('counts say how much is held by kind', () => {
    const mem = on();
    mem.add(G, note('N1.')); mem.add(G, fact('F1.')); mem.add(G, fact('F2.')); mem.add(G, summary('S1.'));
    expect(mem.counts(G)).toEqual({ readable: true, on: true, notes: 1, facts: 2, summaries: 1, total: 4 });
  });
});

describe('forgetting a person', () => {
  test('deletes every entry that lists them, in every server, and nobody else\'s', () => {
    const mem = on();
    mem.setOn(G2, true);
    mem.add(G, fact('Alex likes tea.', ALEX));
    mem.add(G, summary('Alex and Bo talked.', [ALEX, BO]));
    mem.add(G, fact('Bo likes coffee.', BO));
    mem.add(G2, note('Alex in another server.', [ALEX]));
    mem.add(G2, note('Cy only.', [CY]));
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 3, failed: 0, listFailed: false });
    expect(mem.list(G).map((e) => e.text)).toEqual(['Bo likes coffee.']);
    expect(mem.list(G2).map((e) => e.text)).toEqual(['Cy only.']);
  });

  test('finds a person wherever they are listed, not only first', () => {
    const mem = on();
    mem.add(G, summary('Bo and Alex talked.', [BO, ALEX]));
    mem.add(G, summary('Bo and Cy talked.', [BO, CY]));
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 1, failed: 0, listFailed: false });
    expect(mem.list(G).map((e) => e.text)).toEqual(['Bo and Cy talked.']);
  });

  test('also reaches servers whose files have not been read yet in this run', () => {
    const first = on();
    first.setOn(G2, true);
    first.add(G, fact('Alex likes tea.', ALEX));
    first.add(G2, fact('Alex likes cake.', ALEX));
    const restarted = make();
    expect(restarted.forgetMember(ALEX)).toEqual({ removed: 2, failed: 0, listFailed: false });
    expect(make().list(G)).toEqual([]);
    expect(make().list(G2)).toEqual([]);
  });

  test('forgets even where the server switch or the operator switch is off', () => {
    const mem = on();
    mem.add(G, fact('Alex likes tea.', ALEX));
    mem.setOn(G, false);
    gateOn = false;
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 1, failed: 0, listFailed: false });
  });

  test('a person with nothing held loses nothing, and no file is created or rewritten', () => {
    const mem = on();
    mem.add(G, fact('Bo likes coffee.', BO));
    const file = path.join(dir, `${G}.json`);
    const before = fs.statSync(file).mtimeMs;
    clock += 1000;
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 0, failed: 0, listFailed: false });
    expect(fs.statSync(file).mtimeMs).toBe(before);
    expect(fs.readdirSync(dir)).toEqual([`${G}.json`]);
  });

  test('works with no folder yet, and with other files in the folder', () => {
    fs.rmSync(dir, { recursive: true, force: true });
    expect(make().forgetMember(ALEX)).toEqual({ removed: 0, failed: 0, listFailed: false });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a server');
    fs.writeFileSync(path.join(dir, 'abc.json'), '{}');
    expect(make().forgetMember(ALEX)).toEqual({ removed: 0, failed: 0, listFailed: false });
    expect(fs.readFileSync(path.join(dir, 'abc.json'), 'utf8')).toBe('{}');
  });

  test('says which servers it could not change, and changes the others', () => {
    const mem = on();
    mem.setOn(G2, true);
    mem.add(G, fact('Alex likes tea.', ALEX));
    mem.add(G2, fact('Alex likes cake.', ALEX));
    fs.rmSync(path.join(dir, `${G2}.json`));
    fs.mkdirSync(path.join(dir, `${G2}.json`));        // a folder where a file should be: it can be neither read nor replaced
    const restarted = make();
    expect(restarted.forgetMember(ALEX)).toEqual({ removed: 1, failed: 1, listFailed: false });
    expect(restarted.list(G)).toEqual([]);
  });

  test('carries on past a server it could not change, wherever in the order it comes', () => {
    const first = on();
    first.setOn(G2, true);
    first.add(G, fact('Alex likes tea.', ALEX));
    first.add(G2, fact('Alex likes cake.', ALEX));
    fs.rmSync(path.join(dir, `${G}.json`));
    fs.mkdirSync(path.join(dir, `${G}.json`));         // the first server's file cannot be read
    expect(make().forgetMember(ALEX)).toEqual({ removed: 1, failed: 1, listFailed: false });
    expect(make().list(G2)).toEqual([]);
  });

  test('says so when the folder cannot be listed', () => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, 'a file where the folder should be');
    expect(make().forgetMember(ALEX)).toEqual({ removed: 0, failed: 0, listFailed: true });
    expect(log.warn).toHaveBeenCalled();
  });

  test('still tries the servers it already knows when the folder cannot be listed, and says which it could not change', () => {
    const mem = on();
    mem.add(G, fact('Alex likes tea.', ALEX));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, 'a file where the folder should be');
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 0, failed: 1, listFailed: true });
    expect(mem.list(G)).toHaveLength(1);                // the disk refused, so nothing was changed, in memory either
    fs.rmSync(dir, { force: true });
    fs.mkdirSync(dir);
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 1, failed: 0, listFailed: false });   // and it works once the disk does
  });

  test('works in memory only too', () => {
    const mem = createMemory({ dir: null, now: () => clock, log, isOptedOut: () => false, gate: () => true });
    mem.setOn(G, true);
    mem.add(G, fact('Alex likes tea.', ALEX));
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 1, failed: 0, listFailed: false });
  });
});

describe('dropping a server', () => {
  test('forgets the server completely, its setting too, and deletes its file', () => {
    const mem = on();
    mem.add(G, note('A note.'));
    expect(mem.drop(G)).toBe(true);
    expect(fs.existsSync(path.join(dir, `${G}.json`))).toBe(false);
    expect(mem.isOn(G)).toBe(false);
    expect(mem.list(G)).toEqual([]);
  });

  test('leaves other servers alone, and is fine for a server with no file', () => {
    const mem = on();
    mem.setOn(G2, true);
    mem.add(G2, note('Kept.'));
    expect(mem.drop(G)).toBe(true);
    expect(mem.drop('300000000000000009')).toBe(true);
    expect(mem.list(G2)).toHaveLength(1);
  });

  test('says so when the file cannot be deleted', () => {
    const mem = make();
    fs.mkdirSync(path.join(dir, `${G}.json`));
    fs.writeFileSync(path.join(dir, `${G}.json`, 'inside'), 'x');
    expect(mem.drop(G)).toBe(false);
    expect(log.warn).toHaveBeenCalled();
  });

  test('refuses to build a path from something that is not an id', () => {
    const mem = make();
    const outside = path.join(dir, '..', 'x.json');
    fs.writeFileSync(outside, '{}');
    try {
      expect(mem.drop('../x')).toBe(true);
      expect(fs.existsSync(dir)).toBe(true);
      expect(fs.existsSync(outside)).toBe(true);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });
});

describe('the files on disk', () => {
  test('the folder is asked to be private to the bot\'s user when it is made', () => {
    fs.rmSync(dir, { recursive: true, force: true });
    const spy = jest.spyOn(fs, 'mkdirSync');
    let calls;
    try {
      on().add(G, note('Kept.'));
      calls = [...spy.mock.calls];
    } finally {
      spy.mockRestore();
    }
    expect(calls).toContainEqual([dir, { recursive: true, mode: 0o700 }]);
  });

  test('are private to the bot\'s user, written whole, and leave no temporary file behind', () => {
    const mem = on();
    mem.add(G, note('A note.'));
    const file = path.join(dir, `${G}.json`);
    expect(fs.readdirSync(dir)).toEqual([`${G}.json`]);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved).toMatchObject({ version: 1, on: true, entries: [{ kind: 'note', text: 'A note.', about: [ALEX] }] });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  test('survive a restart', () => {
    on().add(G, fact('Likes tea.'));
    const restarted = make();
    expect(restarted.isOn(G)).toBe(true);
    expect(restarted.recall(G, { userIds: [ALEX] }).map((e) => e.text)).toEqual(['Likes tea.']);
  });

  test('a change that is not saved is not kept in memory either', () => {
    const mem = on();
    mem.add(G, note('Kept.'));
    const file = path.join(dir, `${G}.json`);
    fs.rmSync(file);
    fs.mkdirSync(file);                                  // now the file cannot be replaced
    expect(mem.add(G, note('Lost.'))).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.list(G).map((e) => e.text)).toEqual(['Kept.']);
    expect(fs.readdirSync(dir)).toEqual([`${G}.json`]);  // and no temporary file is left
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('could not be updated'));
  });

  test('a failed save of a deletion keeps what was to be deleted, and says so to the caller', () => {
    const mem = on();
    const { entry } = mem.add(G, note('Kept.'));
    const file = path.join(dir, `${G}.json`);
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(mem.remove(G, entry.id)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.removeOwn(G, ALEX, entry.id)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.clear(G)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.list(G)).toHaveLength(1);
  });

  test('work in memory only when there is no folder, and say so', () => {
    const mem = createMemory({ dir: null, now: () => clock, log, isOptedOut: () => false, gate: () => true });
    mem.setOn(G, true);
    mem.add(G, note('Held.'));
    expect(mem.list(G)).toHaveLength(1);
    expect(mem.health()).toEqual({ enabled: true, persistent: false, unreadable: [] });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('what add accepts is still there when the file is read again', () => {
  test.each([
    'Con{}text: note: hello',                    // the braces go first, and what is left looks like a label
    'Context: note: hello',
    'Re{}ply: hi there',
    'An ordinary note.',
  ])('%j', (text) => {
    const added = on().add(G, note(text));
    const kept = added.ok ? [added.entry.text] : [];
    expect(make().list(G).map((e) => e.text)).toEqual(kept);       // a second memory reads the file afresh
  });
});

describe('dropping a server whose file cannot be deleted', () => {
  test('still deletes the leftover temporary copy of its entries, and says it was not all deleted', () => {
    const file = path.join(dir, `${G}.json`);
    fs.mkdirSync(file);                                             // a folder in its place: it cannot be removed as a file
    fs.writeFileSync(`${file}.tmp`, 'a copy of the entries');
    expect(make().drop(G)).toBe(false);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe('a file that cannot be understood is left alone', () => {
  const write = (text, name = `${G}.json`) => fs.writeFileSync(path.join(dir, name), text);

  test.each([
    ['not JSON', 'not json'],
    ['an array', '[]'],
    ['null', 'null'],
    ['another version', JSON.stringify({ version: 2, on: true, entries: [] })],
    ['no version', JSON.stringify({ on: true, entries: [] })],
    ['an on that is not a boolean', JSON.stringify({ version: 1, on: 'yes', entries: [] })],
    ['entries that are not a list', JSON.stringify({ version: 1, on: true, entries: {} })],
  ])('%s: nothing is read, nothing is written over it, and the server counts as off', (_name, text) => {
    write(text);
    const mem = make();
    expect(mem.isOn(G)).toBe(false);
    expect(mem.list(G)).toBeNull();                      // not [], which would say "nothing is held"
    expect(mem.counts(G)).toEqual({ readable: false, on: false, notes: 0, facts: 0, summaries: 0, total: 0 });
    expect(mem.remove(G, 'abcdef01')).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.removeOwn(G, ALEX, 'abcdef01')).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.clear(G)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.recall(G, { userIds: [ALEX] })).toEqual([]);
    expect(mem.add(G, note('x'))).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.setOn(G, true)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.forgetMember(ALEX)).toEqual({ removed: 0, failed: 1, listFailed: false });
    expect(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8')).toBe(text);
    expect(mem.health().unreadable).toEqual([G]);
    expect(log.warn).toHaveBeenCalled();
  });

  test('a file with a byte-order mark is read', () => {
    write(`\ufeff${JSON.stringify({ version: 1, on: true, entries: [] })}`);
    expect(make().isOn(G)).toBe(true);
  });

  test('is looked at again after a minute, and used once it is mended', () => {
    write('not json');
    const mem = make();
    expect(mem.isOn(G)).toBe(false);
    write(JSON.stringify({ version: 1, on: true, entries: [] }));
    clock += 59_000;
    expect(mem.isOn(G)).toBe(false);
    clock += 1_000;
    expect(mem.isOn(G)).toBe(true);
    expect(mem.health().unreadable).toEqual([]);
  });

  test('is no longer listed as unreadable once the minute is up, even before anything looks at it again', () => {
    write('not json');
    const mem = make();
    mem.isOn(G);
    expect(mem.health().unreadable).toEqual([G]);
    clock += 61_000;
    expect(mem.health().unreadable).toEqual([]);
  });

  test('a file that cannot be read at all is treated the same way', () => {
    fs.mkdirSync(path.join(dir, `${G}.json`));
    const mem = make();
    expect(mem.isOn(G)).toBe(false);
    expect(mem.health().unreadable).toEqual([G]);
  });

  test('one unreadable server does not stop another', () => {
    write('not json');
    const mem = make();
    expect(mem.setOn(G2, true)).toEqual({ ok: true, on: true });
    expect(mem.add(G2, note('Fine.')).ok).toBe(true);
  });

  test('entries that are not valid are left out, the rest are kept, and it says so', () => {
    const good = { id: 'abcdef01', kind: 'note', text: 'Good.', about: [ALEX], at: clock };
    write(JSON.stringify({
      version: 1, on: true, entries: [
        good,
        { ...good, id: 'abcdef02', kind: 'secret' },
        { ...good, id: 'abcdef03', about: [] },
        { ...good, id: 'abcdef04', about: ['x'] },
        { ...good, id: 'abcdef05', text: '' },
        { ...good, id: 'zzzz', },
        { ...good, id: 'abcdef06', at: 'yesterday' },
        { ...good, id: 'abcdef08', kind: 'fact', about: [ALEX, BO] },
        { ...good, id: 'abcdef09', kind: 'fact', text: 'A fact about one person.' },
        { ...good, id: 'abcdef07', about: Array.from({ length: 26 }, (_, i) => `6000000000000${10000 + i}`) },
        null, 'text', 7,
      ],
    }));
    const mem = make();
    expect(mem.list(G).map((e) => e.id).sort()).toEqual(['abcdef01', 'abcdef09']);
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/11 unreadable entries/));
  });

  test('complaints are not repeated for every call', () => {
    write('not json');
    const mem = make();
    for (let i = 0; i < 5; i++) { mem.isOn(G); clock += 61_000; }
    expect(log.warn.mock.calls.length).toBeLessThan(5);
  });
});

describe('only server ids are ever turned into file names', () => {
  const OUTSIDE = '300000000000000099';

  test.each([['../x'], ['..\\x'], ['a/b'], ['12'], [''], ['300000000000000001.json'], [undefined]])('%j reads nothing and writes nothing', (id) => {
    const mem = on();
    fs.writeFileSync(path.join(dir, '..', 'x.json'), JSON.stringify({ version: 1, on: true, entries: [{ id: 'abcdef01', kind: 'note', text: 'Outside.', about: [ALEX], at: clock }] }));
    try {
      expect(mem.isOn(id)).toBe(false);
      expect(mem.list(id)).toBeNull();
      expect(mem.recall(id)).toEqual([]);
      expect(mem.counts(id)).toEqual({ readable: false, on: false, notes: 0, facts: 0, summaries: 0, total: 0 });
      expect(mem.remove(id, 'abcdef01')).toEqual({ ok: false, reason: 'unavailable' });
      expect(mem.removeOwn(id, ALEX, 'abcdef01')).toEqual({ ok: false, reason: 'unavailable' });
      expect(mem.clear(id)).toEqual({ ok: false, reason: 'unavailable' });
      expect(mem.setOn(id, true).ok).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(dir, '..', 'x.json'), 'utf8')).entries).toHaveLength(1);
      expect(fs.readdirSync(dir)).toEqual([`${G}.json`]);
      expect(mem.health().unreadable).toEqual([]);
    } finally {
      fs.rmSync(path.join(dir, '..', 'x.json'), { force: true });
    }
  });

  test('a server id read from a file name in the folder is the only other way in, and it is checked too', () => {
    on().add(G, note('Kept.'));
    fs.writeFileSync(path.join(dir, `${OUTSIDE}.json.bak`), 'not a server file');
    fs.writeFileSync(path.join(dir, '1234.json'), 'too short to be a server');
    fs.writeFileSync(path.join(dir, `${OUTSIDE}.txt`), 'not a .json file, though its name starts like a server id');
    const restarted = make();
    expect(restarted.forgetMember(ALEX)).toEqual({ removed: 1, failed: 0, listFailed: false });
    expect(restarted.sweep()).toEqual({ checked: 1, failed: 0, listFailed: false });
  });

  test('the folder is private to the bot\'s user where that means anything', () => {
    fs.rmSync(dir, { recursive: true, force: true });
    on().add(G, note('Kept.'));
    if (process.platform !== 'win32') expect(fs.statSync(dir).mode & 0o077).toBe(0);
    expect(fs.existsSync(path.join(dir, `${G}.json`))).toBe(true);
  });
});

describe('removing expired entries from disk', () => {
  test('removes them from the file of a server nobody has written to, and keeps the rest', () => {
    const first = on();
    first.add(G, note('Old.'));
    clock += 50 * DAY;
    first.add(G, note('Middle.', [BO]));
    clock += 50 * DAY;
    const restarted = make();
    expect(restarted.sweep()).toEqual({ checked: 1, failed: 0, listFailed: false });
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8'));
    expect(onDisk.entries.map((e) => e.text)).toEqual(['Middle.']);
    expect(onDisk.on).toBe(true);
  });

  test('looks at every server, and rewrites only a file that changes', () => {
    const mem = on();
    mem.setOn(G2, true);
    mem.add(G, note('Old.'));
    mem.add(G2, note('Old too.'));
    clock += TTL_MS + 1;
    mem.add(G2, note('New.'));
    const before = fs.statSync(path.join(dir, `${G2}.json`)).mtimeMs;
    expect(make().sweep()).toEqual({ checked: 2, failed: 0, listFailed: false });
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${G}.json`), 'utf8')).entries).toEqual([]);
    expect(fs.statSync(path.join(dir, `${G2}.json`)).mtimeMs).toBe(before);
  });

  test('says which servers it could not change, and does not touch a file it cannot read', () => {
    on().add(G, note('Old.'));
    fs.writeFileSync(path.join(dir, `${G2}.json`), 'not json');
    clock += TTL_MS + 1;
    expect(make().sweep()).toEqual({ checked: 2, failed: 1, listFailed: false });
    expect(fs.readFileSync(path.join(dir, `${G2}.json`), 'utf8')).toBe('not json');
  });

  test('says so when the folder cannot be listed, and copes with no folder at all', () => {
    fs.rmSync(dir, { recursive: true, force: true });
    expect(make().sweep()).toEqual({ checked: 0, failed: 0, listFailed: false });
    fs.writeFileSync(dir, 'a file where the folder should be');
    expect(make().sweep()).toEqual({ checked: 0, failed: 0, listFailed: true });
    expect(log.warn).toHaveBeenCalled();
  });

  test('works in memory only', () => {
    const mem = createMemory({ dir: null, now: () => clock, log, isOptedOut: () => false, gate: () => true });
    mem.setOn(G, true);
    mem.add(G, note('Old.'));
    clock += TTL_MS + 1;
    expect(mem.sweep()).toEqual({ checked: 1, failed: 0, listFailed: false });
    expect(mem.counts(G).total).toBe(0);
  });

  describe('on a timer', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('sweeps once at once, then every six hours, until stopped', () => {
      const memory = { sweep: jest.fn() };
      const sweeping = memoryStore.startSweeping({ memory });
      expect(memory.sweep).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(6 * 60 * 60_000 - 1);
      expect(memory.sweep).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(memory.sweep).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(12 * 60 * 60_000);
      expect(memory.sweep).toHaveBeenCalledTimes(4);
      sweeping.stop();
      jest.advanceTimersByTime(24 * 60 * 60_000);
      expect(memory.sweep).toHaveBeenCalledTimes(4);
    });

    test('a failed sweep is logged, in one line, and the next one still happens', () => {
      const memory = { sweep: jest.fn(() => { throw new Error('disk gone\nsecret detail'); }) };
      memoryStore.startSweeping({ memory, log, everyMs: 1000 });
      jest.advanceTimersByTime(1000);
      expect(memory.sweep).toHaveBeenCalledTimes(2);
      expect(log.error).toHaveBeenCalledWith('[Memory] Removing expired entries failed: disk gone');
    });

    test('does not keep the process alive', () => {
      const unref = jest.fn();
      const realSetInterval = global.setInterval;
      global.setInterval = jest.fn(() => ({ unref }));
      try {
        memoryStore.startSweeping({ memory: { sweep() {} } });
      } finally {
        global.setInterval = realSetInterval;
      }
      expect(unref).toHaveBeenCalled();
    });

    test('runs whatever the operator switch says, since all it does is delete', () => {
      const saved = { ...process.env };
      process.env.MEMORY_DIR = 'off';
      process.env.ENGAGEMENT_FILE = 'off';
      delete process.env.MEMORY;
      memoryStore._resetShared();
      try {
        const sweeping = memoryStore.startSweeping();
        expect(sweeping).not.toBeNull();
        expect(jest.getTimerCount()).toBe(1);
        sweeping.stop();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        process.env = saved;
        memoryStore._resetShared();
      }
    });
  });
});

describe('what is read back from a file is not trusted', () => {
  const file = () => path.join(dir, `${G}.json`);
  const write = (entries) => fs.writeFileSync(file(), JSON.stringify({ version: 1, on: true, entries }));
  const good = () => ({ id: 'abcdef01', kind: 'note', text: 'Good.', about: [ALEX], at: clock });

  test.each([
    ['text with a line break', { text: 'One.\nTwo.' }],
    ['text with a link', { text: 'See https://example.com now.' }],
    ['text with a ping', { text: 'Hello @everyone.' }],
    ['text longer than its kind allows', { text: 'a'.repeat(LIMITS.chars.note + 1) }],
    ['text with a spoiler mark', { text: 'a ||hidden|| b' }],
    ['text with a code mark', { text: 'a `code` b' }],
    ['text that is not text', { text: 5 }],
    ['text with spaces at the ends', { text: ' padded ' }],
    ['a date more than a day ahead', { at: 0 + Date.UTC(2026, 11, 20, 12, 0, 0) + DAY + 1 }],
    ['a date that is not a number', { at: '2026-12-20' }],
    ['an id that is not eight hex digits', { id: 'xyz' }],
    ['an id that is a number which only looks like hex digits', { id: 12345678 }],
    ['a person list that is not a list', { about: ALEX }],
    ['no person list', { about: undefined }],
    ['an empty person list', { about: [] }],
    ['a person who is not an id', { about: ['someone'] }],
    ['a fact about two people', { kind: 'fact', about: [ALEX, BO] }],
    ['more people than an entry may list', { about: Array.from({ length: LIMITS.aboutPerEntry + 1 }, (_, i) => `4000000000000000${String(i).padStart(2, '0')}`) }],
  ])('an entry with %s is left out', (_name, bad) => {
    write([good(), { ...good(), id: 'abcdef02', ...bad }]);
    expect(make().list(G).map((e) => e.id)).toEqual(['abcdef01']);
  });

  test('two entries with one id: the first is kept, so that deleting by id cannot take the wrong one', () => {
    write([good(), { ...good(), text: 'Another.' }]);
    expect(make().list(G).map((e) => e.text)).toEqual(['Good.']);
  });

  test('a date up to a day ahead is believed, since clocks differ', () => {
    write([{ ...good(), at: clock + DAY }]);
    expect(make().list(G)).toHaveLength(1);
  });

  test('only the properties of an entry are kept', () => {
    write([{ ...good(), extra: 'x', more: { deep: true } }]);
    expect(Object.keys(make().list(G)[0]).sort()).toEqual(['about', 'at', 'id', 'kind', 'text']);
  });

  test('an entry that was left out is erased from the file at the next change, even one that removes nothing', () => {
    write([good(), { ...good(), id: 'abcdef02', text: 'Bad\nline', about: [BO] }]);
    const mem = make();
    expect(mem.forgetMember(CY)).toEqual({ removed: 0, failed: 0, listFailed: false });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).entries.map((e) => e.id)).toEqual(['abcdef01']);
  });

  test('and by a sweep, which then leaves the file alone', () => {
    write([good(), { ...good(), id: 'abcdef02', kind: 'secret' }]);
    const mem = make();
    mem.sweep();
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).entries.map((e) => e.id)).toEqual(['abcdef01']);
    const before = fs.statSync(file()).mtimeMs;
    clock += 1000;
    mem.sweep();
    expect(fs.statSync(file()).mtimeMs).toBe(before);
  });

  test('an entry that was left out stays on disk if it cannot be rewritten, and it is tried again', () => {
    write([good(), { ...good(), id: 'abcdef02', kind: 'secret' }]);
    const mem = make();
    expect(mem.list(G)).toHaveLength(1);                 // read, with the other entry left out
    const original = fs.readFileSync(file(), 'utf8');
    fs.rmSync(file());
    fs.mkdirSync(file());                                // the file cannot be replaced
    expect(mem.sweep()).toEqual({ checked: 1, failed: 1, listFailed: false });
    fs.rmSync(file(), { recursive: true });
    fs.writeFileSync(file(), original);
    expect(mem.sweep()).toEqual({ checked: 1, failed: 0, listFailed: false });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).entries.map((e) => e.id)).toEqual(['abcdef01']);
  });

  test('a file larger than any memory file should be is not read, and one at the limit is', () => {
    const json = JSON.stringify({ version: 1, on: true, entries: [good()] });
    const limit = 2 * 1024 * 1024;
    fs.writeFileSync(file(), json + ' '.repeat(limit - json.length));
    expect(make().list(G)).toHaveLength(1);
    fs.writeFileSync(file(), json + ' '.repeat(limit - json.length + 1));
    const mem = make();
    expect(mem.list(G)).toBeNull();
    expect(mem.health().unreadable).toEqual([G]);
  });

  test('a temporary file left by a crash is deleted by a sweep, by forgetting, and by dropping the server, and only that kind of file', () => {
    const mem = on();
    mem.add(G, note('Kept.'));
    const stray = path.join(dir, `${G}.json.tmp`);
    const other = path.join(dir, 'notes.txt.tmp');
    fs.writeFileSync(other, 'not ours');
    for (const act of [() => mem.sweep(), () => mem.forgetMember(BO), () => mem.drop(G)]) {
      fs.writeFileSync(stray, 'a copy of the entries');
      act();
      expect(fs.existsSync(stray)).toBe(false);
    }
    expect(fs.existsSync(other)).toBe(true);
  });
});

describe('dropping a server', () => {
  const file = () => path.join(dir, `${G}.json`);

  test('forgets that its file could not be read, since the file is gone', () => {
    fs.writeFileSync(file(), 'not json');
    const mem = make();
    expect(mem.list(G)).toBeNull();
    expect(mem.health().unreadable).toEqual([G]);
    expect(mem.drop(G)).toBe(true);
    expect(mem.health().unreadable).toEqual([]);
    expect(mem.list(G)).toEqual([]);
  });

  test('forgets that a leftover entry was to be erased, so a request that changes nothing writes nothing', () => {
    fs.writeFileSync(file(), JSON.stringify({ version: 1, on: true, entries: [{ id: 'abcdef01', kind: 'secret', text: 'x', about: [ALEX], at: clock }] }));
    const mem = make();
    expect(mem.list(G)).toEqual([]);                   // read, with the bad entry left out (the file still holds it)
    mem.drop(G);
    expect(fs.existsSync(file())).toBe(false);
    expect(mem.clear(G)).toEqual({ ok: true, removed: 0 });
    expect(fs.existsSync(file())).toBe(false);
  });
});

describe('the text of an entry', () => {
  test('has spoiler and code marks taken out, since they can hide it or break the list it is shown in', () => {
    const { entry } = on().add(G, note('Likes ||secret|| and `code`.'));
    expect(entry.text).toBe("Likes secret and 'code'.");
  });

  test('that forms spoiler marks only once its hidden characters, angle brackets or think block are removed is refused, not stored and then erased as unreadable', () => {
    const zeroWidth = String.fromCharCode(0x200B);
    const softHyphen = String.fromCharCode(0xAD);
    const tag = String.fromCodePoint(0xE0041);
    const forms = ['|<|secret|<|', `|${zeroWidth}|secret|${zeroWidth}|`, '|<think>x</think>|secret|<think>x</think>|', `|${softHyphen}|secret|${softHyphen}|`, `|${tag}|secret|${tag}|`];
    const mem = on();
    for (const form of forms) {
      // they really do come out as marks, so the refusal below is of something
      expect([form, judge.cleanReply(form, {}, { maxChars: LIMITS.chars.note })]).toEqual([form, '||secret||']);
      expect([form, mem.add(G, note(form))]).toEqual([form, { ok: false, reason: 'invalid' }]);
    }
    expect(mem.list(G)).toEqual([]);
    expect(mem.add(G, note('Likes tea.')).ok).toBe(true);
    expect(make().list(G).map((e) => e.text)).toEqual(['Likes tea.']);   // and an ordinary one is still there after a restart
  });

  test('is kept so that it reads back exactly as it was stored', () => {
    const mem = on();
    const texts = [
      'Plain sentence.', 'Likes tea; dislikes coffee (mostly).', 'Caf\u00e9 \u2014 dashes, \u201cquotes\u201d and emoji \uD83D\uDE42.',
      'Chester: said hi', '[3] numbered', '# heading', 'a  b\tc', 'Mixed @everyone and @here', 'Trailing spaces   ',
      'A < B and C > D', '*bold* _italic_ ~strike~',
    ];
    const stored = texts.map((text) => mem.add(G, note(text, [ALEX]))).filter((r) => r.ok).map((r) => r.entry.text);
    expect(stored.length).toBeGreaterThanOrEqual(8);
    expect(stored).toContain('Mixed @\u200beveryone and @\u200bhere');
    const readBack = make().list(G).map((e) => e.text).sort();
    expect(readBack).toEqual([...stored].sort());
  });
});

describe('the records of who was sent the privacy notice', () => {
  const { REMIND_MS, REMIND_DAYS, MAX_NOTICES } = memoryStore;
  const file = (guildId = G) => path.join(dir, `${guildId}.json`);
  const onDisk = (guildId = G) => JSON.parse(fs.readFileSync(file(guildId), 'utf8'));
  const idOf = (i) => `2${String(i).padStart(17, '0')}`;

  test('the reminder interval is 90 days, and the cap is generous but bounded', () => {
    expect(REMIND_DAYS).toBe(90);
    expect(REMIND_MS).toBe(90 * DAY);
    expect(MAX_NOTICES).toBeGreaterThanOrEqual(1000);
    expect(MAX_NOTICES).toBeLessThanOrEqual(20000);
  });

  test('a member who was never told has no record; noting one stores the time and survives a restart', () => {
    const mem = on();
    expect(mem.noticeFor(G, ALEX)).toEqual({ ok: true, notice: null });
    expect(mem.noteNotice(G, ALEX)).toEqual({ ok: true });
    expect(mem.noticeFor(G, ALEX)).toEqual({ ok: true, notice: { at: clock, stop: false } });
    expect(make().noticeFor(G, ALEX)).toEqual({ ok: true, notice: { at: clock, stop: false } });
    expect(onDisk().notices).toEqual({ [ALEX]: { at: clock, stop: false } });
  });

  test('noting again moves the time on, and what noticeFor hands back cannot change the store', () => {
    const mem = on();
    mem.noteNotice(G, ALEX);
    clock += 5 * DAY;
    mem.noteNotice(G, ALEX);
    const { notice } = mem.noticeFor(G, ALEX);
    expect(notice.at).toBe(clock);
    notice.at = 0;
    notice.stop = true;
    expect(mem.noticeFor(G, ALEX).notice).toEqual({ at: clock, stop: false });
  });

  test('records are kept for each server apart', () => {
    const mem = on();
    mem.setOn(G2, true);
    mem.noteNotice(G, ALEX);
    expect(mem.noticeFor(G2, ALEX)).toEqual({ ok: true, notice: null });
    expect(mem.noticeFor(G, BO)).toEqual({ ok: true, notice: null });
  });

  test.each([
    ['a server that is not an id', ['x', ALEX]],
    ['a member that is not an id', [G, 'x']],
    ['a server given as nothing', [undefined, ALEX]],
    ['a member given as nothing', [G, undefined]],
  ])('noting a record for %s is refused', (_name, [guildId, userId]) => {
    const mem = on();
    expect(mem.noteNotice(guildId, userId)).toEqual({ ok: false, reason: 'invalid' });
    expect(fs.readdirSync(dir)).toEqual([`${G}.json`]);   // and no file was made for it
  });

  test('a server whose file cannot be read answers "unavailable", never "told" or "not told"', () => {
    fs.writeFileSync(file(), '{ not json');
    const mem = make();
    expect(mem.noticeFor(G, ALEX)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.noteNotice(G, ALEX)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.removeNotice(G, ALEX)).toEqual({ ok: false, reason: 'unavailable' });
    expect(fs.readFileSync(file(), 'utf8')).toBe('{ not json');
  });

  test('a record that cannot be saved is not kept in memory either', () => {
    const mem = on();
    mem.noteNotice(G, ALEX);
    fs.rmSync(file());
    fs.mkdirSync(file());                                   // the server's file is now something that cannot be replaced
    expect(mem.noteNotice(G, BO)).toEqual({ ok: false, reason: 'unavailable' });
    expect(mem.noticeFor(G, BO)).toEqual({ ok: true, notice: null });
  });

  describe('who is due a reminder', () => {
    test('nobody before 90 days; then those told that long ago, the longest ago first', () => {
      const mem = on();
      mem.noteNotice(G, BO);
      clock += 10 * DAY;
      mem.noteNotice(G, ALEX);
      clock += REMIND_MS - 10 * DAY - 1;                    // BO: one millisecond short of 90 days
      expect(mem.dueNotices()).toEqual([]);
      clock += 1;
      expect(mem.dueNotices().map((d) => d.userId)).toEqual([BO]);
      clock += 10 * DAY;
      expect(mem.dueNotices()).toEqual([
        { guildId: G, userId: BO, at: clock - REMIND_MS - 10 * DAY },
        { guildId: G, userId: ALEX, at: clock - REMIND_MS },
      ]);
    });

    test('`include` is asked before the limit, so records that can never be reminded do not fill it', () => {
      const mem = make({ dir: null });
      mem.setOn(G, true);
      mem.setOn(G2, true);
      for (let i = 0; i < 5; i++) { mem.noteNotice(G2, idOf(i)); clock += 1000; }          // the longest overdue
      for (let i = 10; i < 13; i++) { mem.noteNotice(G, idOf(i)); clock += 1000; }
      clock += REMIND_MS;
      expect(mem.dueNotices({ limit: 3 }).map((d) => d.guildId)).toEqual([G2, G2, G2]);    // without it, they take every place
      expect(mem.dueNotices({ limit: 3, include: (guildId) => guildId === G }).map((d) => d.userId)).toEqual([idOf(10), idOf(11), idOf(12)]);
      const asked = [];
      mem.dueNotices({ include: (guildId, userId) => { asked.push([guildId, userId]); return true; } });
      expect(asked).toContainEqual([G2, idOf(0)]);
      expect(asked).toHaveLength(8);
    });

    test('isReminderDue is the one rule for it: told REMIND_DAYS ago to the millisecond, and never for someone who asked to stop', () => {
      const t = 10 * REMIND_MS;
      expect(isReminderDue({ at: t - REMIND_MS, stop: false }, t)).toBe(true);
      expect(isReminderDue({ at: t - REMIND_MS + 1, stop: false }, t)).toBe(false);
      expect(isReminderDue({ at: 0, stop: true }, t)).toBe(false);
    });

    test('at most `limit` of them, 50 unless asked for another number, and none for a limit that is not a number of at least one', () => {
      const mem = make({ dir: null });
      mem.setOn(G, true);
      for (let i = 0; i < 60; i++) { mem.noteNotice(G, idOf(i)); clock += 1000; }
      clock += REMIND_MS;
      expect(mem.dueNotices()).toHaveLength(50);
      expect(mem.dueNotices({ limit: 3 }).map((d) => d.userId)).toEqual([idOf(0), idOf(1), idOf(2)]);
      for (const limit of [0, -1, NaN, 'x', null]) expect([limit, mem.dueNotices({ limit })]).toEqual([limit, []]);
    });

    test('only in servers where memory is on, and only while the operator switch is on', () => {
      const mem = on();
      mem.setOn(G2, true);
      mem.noteNotice(G, ALEX);
      mem.noteNotice(G2, ALEX);
      clock += REMIND_MS;
      expect(mem.dueNotices().map((d) => d.guildId).sort()).toEqual([G, G2]);
      mem.setOn(G2, false);
      expect(mem.dueNotices().map((d) => d.guildId)).toEqual([G]);
      gateOn = false;
      expect(mem.dueNotices()).toEqual([]);
    });

    test('not those who asked to stop, and a server that cannot be read is skipped without stopping the others', () => {
      const mem = on();
      mem.setOn(G2, true);
      mem.noteNotice(G, ALEX);
      mem.noteNotice(G, BO);
      mem.noteNotice(G2, CY);
      mem.stopReminders(ALEX);
      clock += REMIND_MS;
      expect(mem.dueNotices().map((d) => d.userId).sort()).toEqual([BO, CY]);
      const fresh = make();                                 // a restart, and then one file turns out to be damaged
      fs.writeFileSync(file(G2), '{ not json');
      expect(fresh.dueNotices().map((d) => d.userId)).toEqual([BO]);
    });
  });

  describe('asking not to be reminded', () => {
    test('marks the person\'s records in every server, nobody else\'s, and says how many', () => {
      const mem = on();
      mem.setOn(G2, true);
      for (const [guildId, who] of [[G, ALEX], [G, BO], [G2, ALEX]]) mem.noteNotice(guildId, who);
      expect(mem.stopReminders(ALEX)).toEqual({ held: 2, changed: 2, failed: 0, listFailed: false });
      expect(mem.noticeFor(G, ALEX).notice.stop).toBe(true);
      expect(mem.noticeFor(G2, ALEX).notice.stop).toBe(true);
      expect(mem.noticeFor(G, BO).notice.stop).toBe(false);
      expect(onDisk(G2).notices[ALEX].stop).toBe(true);
    });

    test('asking again changes nothing and writes nothing', () => {
      const mem = on();
      mem.noteNotice(G, ALEX);
      mem.stopReminders(ALEX);
      const before = fs.statSync(file()).mtimeMs;
      clock += 1000;
      expect(mem.stopReminders(ALEX)).toEqual({ held: 1, changed: 0, failed: 0, listFailed: false });
      expect(fs.statSync(file()).mtimeMs).toBe(before);
    });

    test('says whether anything of theirs was held: after /forgetme there is nothing to stop', () => {
      const mem = on();
      mem.noteNotice(G, ALEX);
      mem.forgetMember(ALEX);
      expect(mem.stopReminders(ALEX)).toEqual({ held: 0, changed: 0, failed: 0, listFailed: false });
      expect(mem.hasStoppedReminders(ALEX)).toBe(false);
    });

    test('and whether they have asked, in any server', () => {
      const mem = on();
      mem.setOn(G2, true);
      mem.noteNotice(G, ALEX);
      mem.noteNotice(G2, BO);
      expect(mem.hasStoppedReminders(ALEX)).toBe(false);
      mem.stopReminders(ALEX);
      expect(mem.hasStoppedReminders(ALEX)).toBe(true);
      expect(mem.hasStoppedReminders(BO)).toBe(false);
      expect(make().hasStoppedReminders(ALEX)).toBe(true);                                  // it is on disk, not only in memory
    });

    test('a person with no records changes nothing', () => {
      const mem = on();
      mem.noteNotice(G, BO);
      expect(mem.stopReminders(ALEX)).toEqual({ held: 0, changed: 0, failed: 0, listFailed: false });
      expect(mem.noticeFor(G, BO).notice.stop).toBe(false);
    });

    test('a server that notes them later copies it, so a new server does not start reminding them', () => {
      const mem = on();
      mem.setOn(G2, true);
      mem.noteNotice(G, ALEX);
      mem.stopReminders(ALEX);
      mem.noteNotice(G2, ALEX);
      expect(mem.noticeFor(G2, ALEX).notice.stop).toBe(true);
      clock += REMIND_MS;
      expect(mem.dueNotices()).toEqual([]);
      mem.noteNotice(G, ALEX);                              // told again in the first server (a rejoin): still stopped
      expect(mem.noticeFor(G, ALEX).notice.stop).toBe(true);
    });

    test('it is found in a server only a restart has not yet loaded', () => {
      const mem = on();
      mem.setOn(G2, true);
      mem.noteNotice(G, ALEX);
      mem.stopReminders(ALEX);
      const fresh = make();
      fresh.noteNotice(G2, ALEX);
      expect(fresh.noticeFor(G2, ALEX).notice.stop).toBe(true);
    });

    test('works whatever the switches say: nobody is locked out of stopping', () => {
      const mem = on();
      mem.noteNotice(G, ALEX);
      gateOn = false;
      mem.setOn(G, false);
      expect(mem.stopReminders(ALEX)).toEqual({ held: 1, changed: 1, failed: 0, listFailed: false });
    });

    test('says how many servers could not be changed, and that the folder could not be listed', () => {
      const mem = on();
      mem.noteNotice(G, ALEX);
      fs.rmSync(file());
      fs.mkdirSync(file());
      expect(mem.stopReminders(ALEX)).toMatchObject({ changed: 0, failed: 1 });
      const hidden = make();
      jest.spyOn(fs, 'readdirSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
      expect(hidden.stopReminders(ALEX)).toMatchObject({ listFailed: true });
      jest.restoreAllMocks();
    });
  });

  describe('forgetting', () => {
    test('/forgetme deletes a person\'s records in every server and nobody else\'s, and does not count them as entries', () => {
      const mem = on();
      mem.setOn(G2, true);
      for (const [guildId, who] of [[G, ALEX], [G, BO], [G2, ALEX]]) mem.noteNotice(guildId, who);
      mem.add(G, fact('Likes tea.'));
      expect(mem.forgetMember(ALEX)).toEqual({ removed: 1, failed: 0, listFailed: false });
      expect(mem.noticeFor(G, ALEX).notice).toBeNull();
      expect(mem.noticeFor(G2, ALEX).notice).toBeNull();
      expect(mem.noticeFor(G, BO).notice).not.toBeNull();
      expect(Object.keys(onDisk().notices)).toEqual([BO]);
      expect(Object.keys(onDisk(G2).notices)).toEqual([]);
    });

    test('a server\'s records go with the server', () => {
      const mem = on();
      mem.noteNotice(G, ALEX);
      expect(mem.drop(G)).toBe(true);
      expect(fs.existsSync(file())).toBe(false);
      expect(mem.noticeFor(G, ALEX)).toEqual({ ok: true, notice: null });
    });

    test('/memory clear leaves them: they are not memories', () => {
      const mem = on();
      mem.add(G, fact('Likes tea.'));
      mem.noteNotice(G, ALEX);
      mem.clear(G);
      expect(mem.noticeFor(G, ALEX).notice).not.toBeNull();
    });

    test('removeNotice forgets one record and says whether there was one', () => {
      const mem = on();
      mem.noteNotice(G, ALEX);
      expect(mem.removeNotice(G, ALEX)).toEqual({ ok: true, removed: true });
      expect(mem.removeNotice(G, ALEX)).toEqual({ ok: true, removed: false });
      expect(mem.noticeFor(G, ALEX).notice).toBeNull();
    });
  });

  test('a server keeps at most as many records as it is allowed: the oldest go first, and the others are not touched', () => {
    const mem = make({ dir: null, maxNotices: 5 });
    mem.setOn(G, true);
    for (let i = 0; i < 8; i++) { mem.noteNotice(G, idOf(i)); clock += 1; }
    for (const gone of [0, 1, 2]) expect([gone, mem.noticeFor(G, idOf(gone)).notice]).toEqual([gone, null]);
    for (const kept of [3, 4, 5, 6, 7]) expect([kept, mem.noticeFor(G, idOf(kept)).notice]).not.toEqual([kept, null]);
    clock += REMIND_MS;
    expect(mem.dueNotices({ limit: 100 })).toHaveLength(5);
  });

  test('another server has its own allowance', () => {
    const mem = make({ dir: null, maxNotices: 2 });
    mem.setOn(G, true);
    mem.setOn(G2, true);
    for (let i = 0; i < 3; i++) { mem.noteNotice(G, idOf(i)); mem.noteNotice(G2, idOf(i)); clock += 1; }
    expect(mem.dueNotices({ limit: 100 })).toEqual([]);                           // not yet due
    clock += REMIND_MS;
    const due = mem.dueNotices({ limit: 100 });
    expect(due.filter((d) => d.guildId === G)).toHaveLength(2);
    expect(due.filter((d) => d.guildId === G2)).toHaveLength(2);
  });

  test('the allowance is 5000 records a server (a design number: changing it is on purpose)', () => {
    expect(MAX_NOTICES).toBe(5000);
  });

  test('by default a server keeps MAX_NOTICES of them (a file that already holds that many is cut back by the next record, not before)', () => {
    const records = Object.fromEntries(Array.from({ length: MAX_NOTICES }, (_, i) => [idOf(i), { at: 1 + i, stop: false }]));
    fs.writeFileSync(file(), JSON.stringify({ version: 1, on: true, entries: [], notices: records }));
    const mem = make();
    expect(mem.noticeFor(G, idOf(0)).notice).not.toBeNull();                       // reading does not cut
    expect(Object.keys(onDisk().notices)).toHaveLength(MAX_NOTICES);
    mem.noteNotice(G, idOf(MAX_NOTICES));
    const kept = Object.keys(onDisk().notices);
    expect(kept).toHaveLength(MAX_NOTICES);
    expect(kept).not.toContain(idOf(0));                                           // the oldest went
    expect(kept).toContain(idOf(1));
    expect(kept).toContain(idOf(MAX_NOTICES));
  });

  describe('records read back from a file are not trusted', () => {
    const write = (notices, extra = {}) => fs.writeFileSync(file(), JSON.stringify({ version: 1, on: true, entries: [], notices, ...extra }));

    test('a file without any (one written before this existed) reads as no records', () => {
      fs.writeFileSync(file(), JSON.stringify({ version: 1, on: true, entries: [] }));
      const mem = make();
      expect(mem.noticeFor(G, ALEX)).toEqual({ ok: true, notice: null });
      expect(mem.isOn(G)).toBe(true);
    });

    test.each([
      ['a person who is not an id', { someone: { at: 1, stop: false } }],
      ['a time that is not a number', { [ALEX]: { at: 'soon', stop: false } }],
      ['a time that is negative', { [ALEX]: { at: -1, stop: false } }],
      ['a time more than a day ahead', { [ALEX]: { at: Date.UTC(2026, 11, 20, 12, 0, 0) + DAY + 1, stop: false } }],
      ['a stop mark that is not true or false', { [ALEX]: { at: 1, stop: 'yes' } }],
      ['a record that is not an object', { [ALEX]: 5 }],
      ['a record that is an array', { [ALEX]: [1, 2] }],
      ['a record that is nothing', { [ALEX]: null }],
    ])('a record with %s is left out, and erased at the next change', (_name, bad) => {
      write({ [BO]: { at: 5, stop: false }, ...bad });
      const mem = make();
      expect(mem.noticeFor(G, BO).notice).toEqual({ at: 5, stop: false });
      expect(mem.noticeFor(G, ALEX).notice).toBeNull();
      mem.sweep();
      expect(Object.keys(onDisk().notices)).toEqual([BO]);
    });

    test('a record without a stop mark is one that has not stopped, and a time up to a day ahead is believed', () => {
      write({ [ALEX]: { at: clock + DAY } });
      expect(make().noticeFor(G, ALEX).notice).toEqual({ at: clock + DAY, stop: false });
    });

    test('only the properties of a record are kept', () => {
      write({ [ALEX]: { at: 7, stop: true, extra: 'x' } });
      expect(make().noticeFor(G, ALEX).notice).toEqual({ at: 7, stop: true });
    });

    test.each([['a list', []], ['text', 'x'], ['a number', 5], ['nothing', null]])('records that are %s mean a file this version does not understand: it is left alone', (_name, notices) => {
      write(notices);
      const text = fs.readFileSync(file(), 'utf8');
      const mem = make();
      expect(mem.noticeFor(G, ALEX)).toEqual({ ok: false, reason: 'unavailable' });
      expect(mem.noteNotice(G, ALEX)).toEqual({ ok: false, reason: 'unavailable' });
      expect(fs.readFileSync(file(), 'utf8')).toBe(text);
    });
  });
});

describe('the shared store', () => {
  const saved = { ...process.env };
  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...saved };
    memoryStore._resetShared();
    engagement._resetShared();
  });

  test('reads the environment when first used, and again after a reset', () => {
    process.env.MEMORY_DIR = 'off';
    process.env.ENGAGEMENT_FILE = 'off';
    memoryStore._resetShared();
    engagement._resetShared();
    const a = memoryStore.getMemory();
    expect(memoryStore.getMemory()).toBe(a);
    expect(a.health().persistent).toBe(false);
    memoryStore._resetShared();
    expect(memoryStore.getMemory()).not.toBe(a);
  });

  test('uses the engagement opt-outs, so /quiet is respected', () => {
    process.env.MEMORY_DIR = 'off';
    process.env.ENGAGEMENT_FILE = 'off';
    process.env.MEMORY = 'on';
    memoryStore._resetShared();
    engagement._resetShared();
    const mem = memoryStore.getMemory();
    mem.setOn(G, true);
    expect(mem.add(G, fact('Likes tea.')).ok).toBe(true);
    engagement.getStore().toggleOptOut(ALEX);
    expect(mem.add(G, fact('Likes coffee.'))).toEqual({ ok: false, reason: 'opted-out' });
    expect(mem.recall(G, { userIds: [ALEX] })).toEqual([]);
  });

  test('treats everyone as opted out while the opt-out list cannot be read', () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const bad = path.join(dir, 'engagement.json');
    fs.mkdirSync(bad);                    // a settings file that exists but cannot be read
    process.env.ENGAGEMENT_FILE = bad;
    process.env.MEMORY_DIR = 'off';
    process.env.MEMORY = 'on';
    memoryStore._resetShared();
    engagement._resetShared();
    const mem = memoryStore.getMemory();
    mem.setOn(G, true);
    expect(mem.add(G, fact('Likes tea.'))).toEqual({ ok: false, reason: 'opted-out' });
  });
});
