'use strict';

const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const memoryCommand = require('../commands/memory');
const myMemory = require('../commands/mymemory');
const forgetMe = require('../commands/forgetme');
const quiet = require('../commands/quiet');

const G = '111111111111111111';
const G2 = '222222222222222222';
const ALEX = '555555555555555555';
const BO = '666666666666666666';

let mem;

beforeEach(() => {
  process.env.MEMORY = 'on';
  process.env.MEMORY_DIR = 'off';
  process.env.ENGAGEMENT_FILE = 'off';
  memoryStore._resetShared();
  engagement._resetShared();
  mem = memoryStore.getMemory();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.MEMORY;
  delete process.env.MEMORY_DIR;
  delete process.env.ENGAGEMENT_FILE;
  memoryStore._resetShared();
  engagement._resetShared();
});

/** Runs a command with a fake interaction and returns the one reply it sent. */
async function run(command, { sub, options = {}, user = ALEX, guildId = G, perms = true, inGuild = true, replyFails = false } = {}) {
  const replies = [];
  const interaction = {
    guildId,
    inCachedGuild: () => inGuild,
    memberPermissions: { has: (flag) => perms && flag === PermissionFlagsBits.ManageGuild },
    user: { id: user },
    options: {
      getSubcommand: () => sub,
      getBoolean: (n) => options[n] ?? null,
      getString: (n) => options[n] ?? null,
    },
    reply: jest.fn(async (r) => { replies.push(r); if (replyFails) throw new Error('Unknown interaction'); }),
  };
  await command.execute(interaction);
  return replies[0];
}

const admin = (sub, options, over) => run(memoryCommand, { sub, options, ...over });
const member = (sub, options, over) => run(myMemory, { sub, options, ...over });
const fact = (text, who = ALEX) => ({ kind: 'fact', text, about: [who] });

describe('every reply', () => {
  test.each([
    ['/memory', () => admin('status')],
    ['/mymemory', () => member('list')],
    ['/forgetme', () => run(forgetMe, {})],
    ['/quiet', () => run(quiet, {})],
  ])('%s is private and cannot ping anyone', async (_name, go) => {
    const reply = await go();
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(reply.allowedMentions).toEqual({ parse: [] });
  });

  test('is cut to what Discord accepts', () => {
    expect(view.fit('x'.repeat(view.MAX_REPLY_CHARS)).length).toBe(view.MAX_REPLY_CHARS);
    expect(view.fit('x'.repeat(view.MAX_REPLY_CHARS + 50)).length).toBe(view.MAX_REPLY_CHARS);
    expect(view.fit('short')).toBe('short');
  });
});

describe('/memory', () => {
  test('is hidden from people without Manage Server, and only works in a server', () => {
    const json = memoryCommand.data.toJSON();
    expect(json.name).toBe('memory');
    expect(BigInt(json.default_member_permissions) & PermissionFlagsBits.ManageGuild).toBe(PermissionFlagsBits.ManageGuild);
    expect(json.contexts).toEqual([0]);
    expect(json.options.map((o) => o.name)).toEqual(['enable', 'status', 'view', 'clear']);
  });

  test('checks the permission again, because admins can change who sees the command', async () => {
    const reply = await admin('enable', { enabled: true }, { perms: false });
    expect(reply.content).toMatch(/Manage Server/);
    expect(mem.isOn(G)).toBe(false);
  });

  test('says it only works in a server', async () => {
    expect((await admin('status', {}, { inGuild: false })).content).toMatch(/only inside a server/);
  });

  test('is off until an admin turns it on, and says what that allows and for how long', async () => {
    expect(mem.isOn(G)).toBe(false);
    const reply = await admin('enable', { enabled: true });
    expect(mem.isOn(G)).toBe(true);
    expect(reply.content).toMatch(/90 days/);
    expect(reply.content).toMatch(/\/mymemory/);
    expect(reply.content).toMatch(/\/forgetme/);
    expect(reply.content).toMatch(/\/quiet/);
  });

  test('says what this version does not do yet, from what the store says it does not do', async () => {
    const reply = await admin('enable', { enabled: true });
    for (const [name, there] of Object.entries(memoryStore.AVAILABLE)) {
      expect(reply.content.includes(memoryStore.BEHAVIOUR_NAMES[name])).toBe(!there);
    }
    expect(Object.keys(memoryStore.BEHAVIOUR_NAMES).sort()).toEqual(Object.keys(memoryStore.AVAILABLE).sort());
    expect(Object.values(memoryStore.AVAILABLE).includes(false)).toBe(true);
  });

  test('says nothing about missing features once every one is there', async () => {
    const saved = { ...memoryStore.AVAILABLE };
    const all = Object.fromEntries(Object.keys(saved).map((k) => [k, true]));
    const real = Object.getOwnPropertyDescriptor(memoryStore, 'AVAILABLE');
    Object.defineProperty(memoryStore, 'AVAILABLE', { value: all, configurable: true });
    try {
      expect((await admin('enable', { enabled: true })).content).not.toMatch(/Not available in this version/);
    } finally {
      Object.defineProperty(memoryStore, 'AVAILABLE', real);
    }
  });

  test('turning it off says that what is held stays until it expires or is cleared', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Likes tea.'));
    const reply = await admin('enable', { enabled: false });
    expect(mem.isOn(G)).toBe(false);
    expect(reply.content).toMatch(/stays until it expires after 90 days, or until you run \/memory clear/);
    expect(mem.list(G)).toHaveLength(1);
  });

  test('cannot be turned on when the operator has not switched memory on, and says so', async () => {
    delete process.env.MEMORY;
    const reply = await admin('enable', { enabled: true });
    expect(reply.content).toMatch(/MEMORY=on/);
    expect(mem.isOn(G)).toBe(false);
  });

  test('says when it could not save, rather than claiming success', async () => {
    mem.setOn = () => ({ ok: false, reason: 'unavailable' });
    const reply = await admin('enable', { enabled: true });
    expect(reply.content).toMatch(/nothing was changed/);
    expect(reply.content).not.toMatch(/^Done/);
  });

  test('status shows the switch, what is held by kind, and the lifetime', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, { kind: 'note', text: 'A note.', about: [ALEX] });
    mem.add(G, fact('Likes tea.'));
    mem.add(G, fact('Likes cake.'));
    mem.add(G, { kind: 'summary', text: 'A chat.', about: [ALEX] });
    const text = (await admin('status')).content;
    expect(text).toMatch(/Memory for this server: on/);
    expect(text).toMatch(/1 note, 2 facts and 1 summary/);
    expect(text).toMatch(/expire after 90 days/);
  });

  test('status says when the operator has not switched memory on, and when memory is only in memory', async () => {
    await admin('enable', { enabled: true });
    delete process.env.MEMORY;
    const text = (await admin('status')).content;
    expect(text).toMatch(/Memory for this server: off/);
    expect(text).toMatch(/operator has not switched memory on/);
    expect(text).toMatch(/not keeping memories on disk/);
  });

  test('status says when this server\'s file cannot be read', async () => {
    mem.health = () => ({ persistent: true, unreadable: [G] });
    expect((await admin('status')).content).toMatch(/cannot be read right now/);
    mem.health = () => ({ persistent: true, unreadable: [G2] });
    expect((await admin('status')).content).not.toMatch(/cannot be read right now/);
  });

  test('view is cut to what Discord accepts, however much is held', async () => {
    await admin('enable', { enabled: true });
    for (let i = 0; i < 20; i++) mem.add(G, { kind: 'summary', text: `Chat ${i}. ${'word '.repeat(95)}`, about: [ALEX] });
    const reply = await admin('view');
    expect(reply.content.length).toBeLessThanOrEqual(view.MAX_REPLY_CHARS);
    expect(reply.content.length).toBeGreaterThan(view.MAX_REPLY_CHARS - 10);   // it was long, and was cut
  });

  test('view shows notes and summaries, newest first, and not members\' own facts', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex secret fact.'));
    mem.add(G, { kind: 'note', text: 'The server likes chess.', about: [ALEX] });
    mem.add(G, { kind: 'summary', text: 'They talked about Dickens.', about: [ALEX, BO] });
    const text = (await admin('view')).content;
    expect(text).toContain('The server likes chess.');
    expect(text).toContain('They talked about Dickens.');
    expect(text).not.toContain('Alex secret fact.');
    expect(text.indexOf('Dickens')).toBeLessThan(text.indexOf('chess'));
  });

  test('view says when there is nothing to show', async () => {
    expect((await admin('view')).content).toMatch(/holds no server notes or summaries/);
  });

  test('view shows another server\'s entries to nobody', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G2, { kind: 'note', text: 'Elsewhere.', about: [ALEX] });
    expect((await admin('view')).content).not.toContain('Elsewhere.');
  });

  test('clear deletes what this server holds, says how much, and keeps the switch', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G, fact('Likes tea.'));
    mem.add(G, { kind: 'note', text: 'A note.', about: [ALEX] });
    mem.add(G2, { kind: 'note', text: 'Kept.', about: [ALEX] });
    expect((await admin('clear')).content).toMatch(/Cleared 2 entries/);
    expect(mem.list(G)).toEqual([]);
    expect(mem.isOn(G)).toBe(true);
    expect(mem.list(G2)).toHaveLength(1);
    expect((await admin('clear')).content).toMatch(/Cleared 0 entries/);
  });

  test('says "1 entry", not "1 entrys"', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Likes tea.'));
    expect((await admin('clear')).content).toMatch(/Cleared 1 entry\./);
  });

  test('an unknown subcommand is said so', async () => {
    expect((await admin('mystery')).content).toMatch(/do not know that subcommand/);
  });

  test('a failure is logged and reported without details', async () => {
    const err = new Error('secret internals');
    mem.counts = () => { throw err; };
    const reply = await admin('status');
    expect(reply.content).not.toMatch(/secret internals/);
    expect(reply.content).toMatch(/nothing was changed/);
    expect(console.error).toHaveBeenCalledWith('[Memory] /memory failed:', err);
  });

  test('if the reply cannot be sent, that is not reported as a save failure', async () => {
    await expect(admin('enable', { enabled: true }, { replyFails: true })).rejects.toThrow('Unknown interaction');
    expect(mem.isOn(G)).toBe(true);
  });
});

describe('/mymemory', () => {
  test('is for everyone, and only works in a server', async () => {
    const json = myMemory.data.toJSON();
    expect(json.name).toBe('mymemory');
    expect(json.default_member_permissions ?? null).toBeNull();
    expect(json.options.map((o) => o.name)).toEqual(['list', 'forget']);
    expect((await member('list', {}, { inGuild: false })).content).toMatch(/only inside a server/);
  });

  test('lists what this server holds that mentions the member, and nothing about anyone else', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    mem.add(G, fact('Bo likes coffee.', BO));
    mem.add(G, { kind: 'summary', text: 'Alex and Bo talked.', about: [ALEX, BO] });
    const text = (await member('list')).content;
    expect(text).toContain('Alex likes tea.');
    expect(text).toContain('Alex and Bo talked.');
    expect(text).not.toContain('Bo likes coffee.');
    expect(text).toMatch(/\/mymemory forget/);
    expect(text).toMatch(/\/forgetme/);
  });

  test('a long list is cut to what Discord accepts', async () => {
    await admin('enable', { enabled: true });
    for (let i = 0; i < 20; i++) mem.add(G, { kind: 'summary', text: `Chat ${i}. ${'word '.repeat(95)}`, about: [ALEX] });
    const reply = await member('list');
    expect(reply.content.length).toBeLessThanOrEqual(view.MAX_REPLY_CHARS);
    expect(reply.content.length).toBeGreaterThan(view.MAX_REPLY_CHARS - 10);
  });

  test('shows each entry\'s id, kind and date', async () => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, fact('Alex likes tea.'));
    expect((await member('list')).content).toContain(`\`${entry.id}\` (fact, ${new Date(entry.at).toISOString().slice(0, 10)}) Alex likes tea.`);
  });

  test('does not show another server\'s entries', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G2, fact('Elsewhere.'));
    expect((await member('list')).content).toMatch(/holds nothing that mentions you in this server/);
  });

  test('works while memory is off, so nobody is locked out of their own data', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    await admin('enable', { enabled: false });
    delete process.env.MEMORY;
    expect((await member('list')).content).toContain('Alex likes tea.');
    const { id } = mem.list(G)[0];
    expect((await member('forget', { id })).content).toBe('Deleted.');
    expect(mem.list(G)).toEqual([]);
  });

  test('says how many were left out of a long list', async () => {
    await admin('enable', { enabled: true });
    for (let i = 0; i < view.MAX_LISTED + 3; i++) mem.add(G, { kind: 'summary', text: `Chat number ${i}.`, about: [ALEX] });
    const text = (await member('list')).content;
    expect(text.match(/`[0-9a-f]{8}` \(summary/g)).toHaveLength(view.MAX_LISTED);
    expect(text).toContain('...and 3 more.');
  });

  test('forget deletes one entry that mentions the member, whatever case the id is typed in', async () => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, fact('Alex likes tea.'));
    mem.add(G, fact('Alex likes cake.'));
    expect((await member('forget', { id: ` ${entry.id.toUpperCase()} ` })).content).toBe('Deleted.');
    expect(mem.list(G).map((e) => e.text)).toEqual(['Alex likes cake.']);
  });

  test('forget cannot delete what belongs to someone else, and does not say whether it exists', async () => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, fact('Bo likes coffee.', BO));
    const reply = await member('forget', { id: entry.id });
    expect(reply.content).toMatch(/nothing with that id that mentions you/);
    expect(mem.list(G)).toHaveLength(1);
    expect((await member('forget', { id: 'ffffffff' })).content).toBe(reply.content);
  });

  test('forget cannot delete in another server', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    const { entry } = mem.add(G2, fact('Elsewhere.'));
    expect((await member('forget', { id: entry.id })).content).toMatch(/nothing with that id/);
    expect(mem.list(G2)).toHaveLength(1);
  });

  test('an unknown subcommand is said so, and a failure is logged and reported', async () => {
    expect((await member('mystery')).content).toMatch(/do not know that subcommand/);
    const err = new Error('secret internals');
    mem.list = () => { throw err; };
    const reply = await member('list');
    expect(reply.content).not.toMatch(/secret internals/);
    expect(reply.content).toMatch(/could not change that/);
    expect(console.error).toHaveBeenCalledWith('[Memory] /mymemory failed:', err);
  });
});

describe('/forgetme', () => {
  test('is for everyone, and says exactly what it did', async () => {
    expect(forgetMe.data.toJSON().default_member_permissions ?? null).toBeNull();
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G, fact('Alex likes tea.'));
    mem.add(G2, fact('Alex likes cake.'));
    mem.add(G2, fact('Bo likes coffee.', BO));
    const reply = await run(forgetMe, {});
    expect(reply.content).toMatch(/Deleted 2 entries that mention you, in every server/);
    expect(mem.list(G)).toEqual([]);
    expect(mem.list(G2).map((e) => e.text)).toEqual(['Bo likes coffee.']);
  });

  test('says so when it held nothing, and says "1 entry" for one', async () => {
    expect((await run(forgetMe, {})).content).toMatch(/held nothing that mentions you/);
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    expect((await run(forgetMe, {})).content).toMatch(/Deleted 1 entry that/);
  });

  test('works from a direct message, and while memory is off', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    delete process.env.MEMORY;
    const reply = await run(forgetMe, { inGuild: false });
    expect(reply.content).toMatch(/Deleted 1 entry/);
  });

  test('points to /quiet for stopping anything new, and does not itself opt anyone out', async () => {
    const reply = await run(forgetMe, {});
    expect(reply.content).toMatch(/\/quiet/);
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(false);
  });

  test('says when some servers could not be changed, and to run it again', async () => {
    mem.forgetMember = () => ({ removed: 3, failed: 1 });
    expect((await run(forgetMe, {})).content).toMatch(/Deleted 3 entries.*One server's memory could not be changed just now, so please run this again later/s);
    mem.forgetMember = () => ({ removed: 0, failed: 2 });
    const text = (await run(forgetMe, {})).content;
    expect(text).toMatch(/2 servers' memories could not be changed/);
    expect(text).toMatch(/held nothing that mentions you/);
  });

  test('says when it failed outright, and logs why', async () => {
    const err = new Error('secret internals');
    mem.forgetMember = () => { throw err; };
    const reply = await run(forgetMe, {});
    expect(reply.content).toMatch(/could not delete that just now/);
    expect(reply.content).not.toMatch(/secret internals/);
    expect(console.error).toHaveBeenCalledWith('[Memory] /forgetme failed:', err);
  });

  test('if the reply cannot be sent, the deletion still happened', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    await expect(run(forgetMe, { replyFails: true })).rejects.toThrow('Unknown interaction');
    expect(mem.list(G)).toEqual([]);
  });
});

describe('/quiet and memory', () => {
  test('opting out deletes everything held that mentions the member, in every server, and says so', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G, fact('Alex likes tea.'));
    mem.add(G2, { kind: 'summary', text: 'Alex and Bo talked.', about: [ALEX, BO] });
    mem.add(G2, fact('Bo likes coffee.', BO));
    const reply = await run(quiet, {});
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(true);
    expect(mem.list(G)).toEqual([]);
    expect(mem.list(G2).map((e) => e.text)).toEqual(['Bo likes coffee.']);
    expect(reply.content).toMatch(/remember nothing new about you, and anything he held that mentions you has been deleted/);
    expect(reply.content).toMatch(/If you mention him he will still answer/);
    expect(reply.content).toMatch(/Run `\/quiet` again to undo this/);
  });

  test('after opting out, nothing about the member can be stored', async () => {
    await admin('enable', { enabled: true });
    await run(quiet, {});
    expect(mem.add(G, fact('Alex likes tea.'))).toEqual({ ok: false, reason: 'opted-out' });
  });

  test('opting back in does not bring anything back, and says memory may resume', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    await run(quiet, {});
    const reply = await run(quiet, {});
    expect(reply.content).toMatch(/remember things about you/);
    expect(mem.list(G)).toEqual([]);
    expect(mem.add(G, fact('Alex likes cake.')).ok).toBe(true);
  });

  test('if some of it could not be deleted, still opts out, and says to run /forgetme', async () => {
    mem.forgetMember = () => ({ removed: 0, failed: 1 });
    const reply = await run(quiet, {});
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(true);
    expect(reply.content).toMatch(/could not delete all of it/);
    expect(reply.content).toMatch(/\/forgetme/);
    expect(reply.content).not.toMatch(/has been deleted/);
  });

  test('if deleting throws, still opts out, logs why, and says to run /forgetme', async () => {
    const err = new Error('boom');
    mem.forgetMember = () => { throw err; };
    const reply = await run(quiet, {});
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(true);
    expect(reply.content).toMatch(/\/forgetme/);
    expect(console.error).toHaveBeenCalledWith('[Memory] /quiet could not delete what is remembered:', err);
  });

  test('deletes nothing when opting back in', async () => {
    const spy = jest.spyOn(mem, 'forgetMember');
    await run(quiet, {});
    expect(spy).toHaveBeenCalledTimes(1);
    await run(quiet, {});
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('still works in a direct message, where there is no server', async () => {
    const reply = await run(quiet, { inGuild: false });
    expect(reply.content).toMatch(/Understood/);
  });
});

describe('the view helpers', () => {
  test('pluralise like a person would', () => {
    expect(view.countOf(0, 'note')).toBe('0 notes');
    expect(view.countOf(1, 'note')).toBe('1 note');
    expect(view.countOf(1, 'summary')).toBe('1 summary');
    expect(view.countOf(2, 'summary')).toBe('2 summaries');
    expect(view.countOf(2, 'entry')).toBe('2 entries');
    expect(view.countOf(1, 'entry')).toBe('1 entry');
    expect(view.countOf(3, 'fact')).toBe('3 facts');
  });

  test('a list stops at the most that is shown and says how many are left', () => {
    const entries = Array.from({ length: view.MAX_LISTED + 4 }, (_, i) => ({ id: `0000000${i % 10}`, kind: 'note', text: `Entry ${i}.`, at: 0 }));
    const lines = view.formatEntries(entries).split('\n');
    expect(lines).toHaveLength(view.MAX_LISTED + 1);
    expect(lines.at(-1)).toBe('...and 4 more.');
    expect(view.formatEntries(entries.slice(0, 2)).split('\n')).toHaveLength(2);
    expect(view.formatEntries([])).toBe('');
  });
});
