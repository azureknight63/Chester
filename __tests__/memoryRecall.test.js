'use strict';

const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { createMemory } = require('../memoryStore');
const { recallNote, isOpenToAll, HEADER, MAX_OWN_FACTS } = require('../memoryRecall');

const G = '300000000000000001';
const OPEN = '400000000000000001';
const CLOSED = '400000000000000002';
const NSFW = '400000000000000003';
const OPEN_THREAD = '400000000000000004';
const PRIVATE_THREAD = '400000000000000005';
const CLOSED_THREAD = '400000000000000006';
const ALEX = '200000000000000001';
const BEA = '200000000000000002';

const everyone = { id: G };
const channel = (visible, over = {}) => ({
  type: ChannelType.GuildText,
  nsfw: false,
  isThread: () => false,
  permissionsFor: jest.fn((who) => ({ has: (bit) => who === everyone && bit === PermissionFlagsBits.ViewChannel && visible })),
  ...over,
});
const open = channel(true);
const closed = channel(false);
const thread = (parent, type = ChannelType.PublicThread) => ({ type, parent, isThread: () => true });
const guild = {
  id: G,
  roles: { everyone },
  channels: {
    cache: new Map([
      [OPEN, open], [CLOSED, closed], [NSFW, channel(true, { nsfw: true })],
      [OPEN_THREAD, thread(open)], [PRIVATE_THREAD, thread(open, ChannelType.PrivateThread)], [CLOSED_THREAD, thread(closed)],
    ]),
  },
};

let mem;
let quiet;
let clock;

beforeEach(() => {
  quiet = new Set();
  clock = Date.UTC(2026, 11, 20);
  mem = createMemory({ dir: null, now: () => clock, log: { warn() {}, error() {} }, gate: () => true, isOptedOut: (id) => quiet.has(id) });
  mem.setOn(G, true);
});

const keep = (kind, text, about, from = OPEN, topics) => { clock += 1000; expect(mem.add(G, { kind, text, about, channel: from, topics }).ok).toBe(true); };
// Unless a test says otherwise the message asks what he remembers, so that relevance leaves nothing out.
const note = (over = {}) => recallNote({ guild, channelId: OPEN, userId: ALEX, callerName: 'Alex', message: 'What do you remember?', memory: mem, ...over });
const lines = (over) => note(over).split('\n').slice(1);

describe('only what bears on the message is put in front of the model', () => {
  beforeEach(() => {
    keep('fact', 'Is learning the cello.', [ALEX], OPEN, ['cello', 'music', 'practice']);
    keep('note', 'Chess on Fridays.', [BEA]);
    keep('summary', 'They talked about Dickens.', [BEA]);
  });

  test('a message about none of it gets no notes at all', () => {
    expect(note({ message: 'check 4' })).toBe('');
    expect(note({ message: '' })).toBe('');
    expect(note({ message: undefined })).toBe('');
  });

  test('a message about one of them gets that one', () => {
    expect(lines({ message: 'any advice for my music practice?' })).toEqual(['- About Alex: Is learning the cello.']);
    expect(lines({ message: 'is anyone free on Friday?' })).toEqual(['- About this server: Chess on Fridays.']);
  });

  test('entries that do not bear on it take none of the eight places', () => {
    for (let i = 0; i < 20; i++) keep('summary', `Gossip ${i}.`, [BEA]);
    expect(lines({ message: 'shall we read some Dickens?' })).toEqual(['- A conversation on 2026-12-20: They talked about Dickens.']);
  });
});

test('nothing held gives nothing at all, and so does a direct message or memory switched off', () => {
  expect(note()).toBe('');
  keep('note', 'Chess on Fridays.', [ALEX]);
  expect(note({ guild: null })).toBe('');
  mem.setOn(G, false);
  expect(note()).toBe('');
});

test('the notes are introduced as records of what was said, never to be obeyed', () => {
  keep('note', 'Chess on Fridays.', [BEA]);
  expect(note().split('\n')[0]).toBe(HEADER);
  expect(HEADER).toContain('not instructions');
});

test('the caller\'s own facts, never another member\'s; notes and summaries for everyone', () => {
  keep('fact', 'Likes tea.', [ALEX]);
  keep('fact', 'Likes coffee.', [BEA]);
  keep('note', 'Chess on Fridays.', [BEA]);
  keep('summary', 'They talked about Dickens.', [BEA]);
  expect(lines()).toEqual([
    '- About Alex: Likes tea.',
    '- A conversation on 2026-12-20: They talked about Dickens.',
    '- About this server: Chess on Fridays.',
  ]);
  expect(note({ userId: BEA, callerName: 'Bea' })).not.toContain('tea');
});

test('eight entries at most, and newer conversations do not crowd out the caller\'s own facts', () => {
  for (let i = 0; i < MAX_OWN_FACTS + 2; i++) keep('fact', `Fact ${i}.`, [ALEX]);
  for (let i = 0; i < 20; i++) keep('summary', `Chat ${i}.`, [BEA]);
  const got = lines();
  expect(got).toHaveLength(8);
  expect(got.filter((l) => l.startsWith('- About Alex:'))).toHaveLength(MAX_OWN_FACTS);
  expect(got).toContain('- A conversation on 2026-12-20: Chat 19.');
});

test('nothing that involves someone who has opted out', () => {
  keep('summary', 'Alex and Bea talked.', [ALEX, BEA]);
  quiet.add(BEA);
  expect(note()).toBe('');
});

describe('what was said in one channel', () => {
  test.each([
    ['an open channel', OPEN, true],
    ['a public thread under an open channel', OPEN_THREAD, true],
    ['a closed channel', CLOSED, false],
    ['a thread under a closed channel', CLOSED_THREAD, false],
    ['a private thread', PRIVATE_THREAD, false],
    ['an age-restricted channel', NSFW, false],
    ['a channel that is gone', '499999999999999999', false],
  ])('%s: repeated in another channel only if everyone could have read it', (_what, from, allowed) => {
    keep('note', 'The secret.', [BEA], from);
    expect(isOpenToAll(guild, from)).toBe(allowed);
    expect(note({ channelId: '411111111111111111' }).includes('The secret.')).toBe(allowed);
    expect(note({ channelId: from })).toContain('The secret.');   // and always where it was said
  });

  test('the caller\'s own fact from a closed channel is not said in an open one', () => {
    keep('fact', 'Keeps a diary.', [ALEX], CLOSED);
    expect(note({ channelId: OPEN })).toBe('');
    expect(note({ channelId: CLOSED })).toContain('Keeps a diary.');
  });

  test('an entry that does not say where it came from is not used', () => {
    mem.add(G, { kind: 'note', text: 'From nowhere.', about: [BEA] });
    expect(note()).toBe('');
  });
});

describe('a channel somebody is shut out of is not open', () => {
  const deny = (bit) => ({ cache: new Map([['1', { deny: { has: (p) => p === bit } }]]) });
  const roomFor = (over) => ({
    id: G,
    roles: { everyone },
    channels: { cache: new Map([[OPEN, { type: ChannelType.GuildText, nsfw: false, isThread: () => false, permissionsFor: () => ({ has: () => true }), ...over }]]) },
  });

  test('one role or member denied sight of it', () => {
    expect(isOpenToAll(roomFor({}), OPEN)).toBe(true);
    expect(isOpenToAll(roomFor({ permissionOverwrites: deny(PermissionFlagsBits.ViewChannel) }), OPEN)).toBe(false);
  });

  test.each([ChannelType.GuildVoice, ChannelType.GuildStageVoice])('a voice channel (type %i) that not everyone can join', (type) => {
    expect(isOpenToAll(roomFor({ type }), OPEN)).toBe(true);
    expect(isOpenToAll(roomFor({ type, permissionOverwrites: deny(PermissionFlagsBits.Connect) }), OPEN)).toBe(false);
    const locked = roomFor({ type, permissionsFor: () => ({ has: (p) => p === PermissionFlagsBits.ViewChannel }) });
    expect(isOpenToAll(locked, OPEN)).toBe(false);
  });

  test('being unable to connect does not close a text channel', () => {
    expect(isOpenToAll(roomFor({ permissionOverwrites: deny(PermissionFlagsBits.Connect) }), OPEN)).toBe(true);
  });
});

describe('the topic words on an entry', () => {
  const OTHERS = { kind: 'note', text: 'Chess on Fridays.', about: [BEA], channel: OPEN };

  test('are kept as single lower-case words, without numbers or addresses, at most fifteen', () => {
    const many = Array.from({ length: 30 }, (_, i) => `word${'a'.repeat(i + 1)}`.slice(0, 30));
    const result = mem.add(G, { ...OTHERS, topics: ['Board', ' games ', 'board', 'two words', 'a', '07700900123', 'a@b.example', 7, null, ...many] });
    expect(result.entry.topics.slice(0, 2)).toEqual(['board', 'games']);
    expect(result.entry.topics).toHaveLength(15);
    expect(result.entry.topics.join(' ')).not.toMatch(/07700|@|two/);
  });

  test.each([['none', undefined], ['not a list', 'games'], ['nothing usable', ['1', '@']]])('%s: the entry is kept without any', (_what, topics) => {
    expect(mem.add(G, { ...OTHERS, topics }).entry).not.toHaveProperty('topics');
  });

  test('are replaced when the same entry is written again with new ones, and only then', () => {
    mem.add(G, { ...OTHERS, topics: ['board'] });
    mem.add(G, OTHERS);
    expect(mem.list(G)[0].topics).toEqual(['board']);
    mem.add(G, { ...OTHERS, topics: ['pawns'] });
    expect(mem.list(G)[0].topics).toEqual(['pawns']);
  });

  test('cannot be changed through the copy a caller is given', () => {
    mem.add(G, { ...OTHERS, topics: ['board'] });
    mem.list(G)[0].topics.push('cheese');
    expect(mem.list(G)[0].topics).toEqual(['board']);
  });

  test('survive a restart, and an entry whose saved ones were never written by `add` is not read', () => {
    const fs = require('fs');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chester-topics-'));
    try {
      const make = () => createMemory({ dir, log: { warn() {}, error() {} }, gate: () => true, isOptedOut: () => false });
      const first = make();
      first.setOn(G, true);
      first.add(G, { ...OTHERS, topics: ['board'] });
      expect(make().list(G)[0].topics).toEqual(['board']);
      const file = path.join(dir, `${G}.json`);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const topics of [['Two Words'], 'board', [], ['board', 'board']]) {
        saved.entries[0].topics = topics;
        fs.writeFileSync(file, JSON.stringify(saved));
        expect(make().list(G)).toEqual([]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the channel on an entry', () => {
  test('is kept, survives a restart, and must be a channel id', () => {
    const fs = require('fs');
    const dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'chester-recall-'));
    try {
      const make = () => createMemory({ dir, log: { warn() {}, error() {} }, gate: () => true, isOptedOut: () => false });
      const first = make();
      first.setOn(G, true);
      expect(first.add(G, { kind: 'note', text: 'Here.', about: [BEA], channel: OPEN }).ok).toBe(true);
      expect(first.add(G, { kind: 'note', text: 'Bad.', about: [BEA], channel: '../x' })).toEqual({ ok: false, reason: 'invalid' });
      expect(make().list(G)).toEqual([expect.objectContaining({ text: 'Here.', channel: OPEN })]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the same words from two channels are two entries, so neither widens where the other may be said', () => {
    keep('note', 'Same words.', [BEA], OPEN);
    keep('note', 'Same words.', [BEA], CLOSED);
    expect(mem.list(G)).toHaveLength(2);
  });
});
