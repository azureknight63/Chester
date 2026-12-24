'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelType, MessageFlags, PermissionFlagsBits } = require('discord.js');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');
const privacyNotice = require('../memoryNotice');
const { RECENT_JOIN_DAYS } = require('../engagementJoins');
const view = require('../memoryView');
const { createMemoryWriter } = require('../memoryWriter');
const memoryCommand = require('../commands/memory');
const myMemory = require('../commands/mymemory');
const forgetMe = require('../commands/forgetme');
const quiet = require('../commands/quiet');

const G = '111111111111111111';
const G2 = '222222222222222222';
const ALEX = '555555555555555555';
const BO = '666666666666666666';

let mem;
let folder = null;

beforeEach(() => {
  process.env.MEMORY = 'on';
  process.env.MEMORY_DIR = 'off';
  process.env.ENGAGEMENT_FILE = 'off';
  memoryStore._resetShared();
  engagement._resetShared();
  mem = memoryStore.getMemory();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});     // the store says (once) when a file cannot be read; the tests that break one expect that
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.MEMORY;
  delete process.env.MEMORY_DIR;
  delete process.env.ENGAGEMENT_FILE;
  memoryStore._resetShared();
  engagement._resetShared();
  if (folder) fs.rmSync(folder, { recursive: true, force: true });
  folder = null;
});

/** Keeps memory in a real folder for the rest of the test (so that a file can be made unreadable). */
function useFolder() {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'chester-memcmd-'));
  process.env.MEMORY_DIR = folder;
  memoryStore._resetShared();
  mem = memoryStore.getMemory();
  return folder;
}

/** Makes the file of server `id` something that cannot be read as a file. */
const breakFile = (id) => fs.mkdirSync(path.join(folder, `${id}.json`));

/** Runs a command with a fake interaction and returns the one reply it sent. */
async function run(command, { sub, options = {}, user = ALEX, guildId = G, perms = true, inGuild = true, replyFails = false, guild, member: who } = {}) {
  const replies = [];
  const interaction = {
    guildId,
    guild,
    member: who,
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

let pressed = 0;
/**
 * Presses a control (the one labelled `label`, or the first) on `reply`, as `user`, and gives back what the
 * message became (or, if it was left alone, the private reply sent instead). `value` is a menu's choice.
 */
async function press(command, reply, { label, value, user = ALEX, perms = true, sentAt = Date.now(), over = {} } = {}) {
  const controls = reply.components.flatMap((row) => row.toJSON().components);
  const control = label ? controls.find((c) => c.label === label) : controls[0];
  const answers = [];
  pressed += 1;
  const interaction = {
    customId: control.custom_id,
    guildId: G,
    inCachedGuild: () => true,
    memberPermissions: { has: (flag) => perms && flag === PermissionFlagsBits.ManageGuild },
    user: { id: user },
    message: { id: `message-${pressed}`, createdTimestamp: sentAt },
    values: value === undefined ? undefined : [value],
    update: jest.fn(async (u) => { answers.push(u); }),
    reply: jest.fn(async (r) => { answers.push(r); }),
    ...over,
  };
  await command.handleComponent(interaction);
  return answers[0];
}

const admin = (sub, options, over) => run(memoryCommand, { sub, options, ...over });
const member = (sub, options, over) => run(myMemory, { sub, options, ...over });
const fact = (text, who = ALEX) => ({ kind: 'fact', text, about: [who] });
const note = (text, about = [ALEX]) => ({ kind: 'note', text, about });
const summary = (text, about = [ALEX]) => ({ kind: 'summary', text, about });
const longSummary = (i) => summary(`Chat ${i}. ${'word '.repeat(95)}`);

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

  test('is cut to what Discord accepts, at a line break, and never in the middle of a pair of characters', () => {
    const max = view.MAX_MESSAGE_CHARS;
    expect(max).toBe(2000);                                                    // Discord's own limit for a message
    expect(view.fit('x'.repeat(max))).toBe('x'.repeat(max));                    // exactly the limit is not cut
    expect(view.fit('short')).toBe('short');
    const lines = Array.from({ length: 300 }, (_, i) => `line number ${i}`).join('\n');
    const cut = view.fit(lines);
    expect(cut.length).toBeLessThanOrEqual(max);
    expect(cut.endsWith('\n…')).toBe(true);
    expect(lines.startsWith(cut.slice(0, -2))).toBe(true);
    expect(lines.charAt(cut.length - 2)).toBe('\n');                          // it stopped at a whole line
    const noBreaks = view.fit('x'.repeat(max + 50));
    expect(noBreaks.length).toBeLessThanOrEqual(max);
    expect(noBreaks.endsWith('…')).toBe(true);
    const pairs = view.fit(`a${'🙂'.repeat(max)}`);                 // each is two code units, and the odd start puts the cut between two halves
    expect(pairs.length).toBeLessThanOrEqual(max);
    expect(pairs.slice(0, -2)).toMatch(/^a(🙂)+$/);
    const spaced = view.fit(`${'x'.repeat(1990)}${' '.repeat(20)}${'y'.repeat(100)}`);
    expect(spaced).toBe(`${'x'.repeat(1990)}\n\u2026`);                         // spaces at the cut are not kept
  });

  test('the reply options are built in one place', () => {
    expect(view.privateReply('hi')).toEqual({ content: 'hi', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    expect(view.privateReply('x'.repeat(view.MAX_MESSAGE_CHARS + 10)).content.length).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
  });
});

describe('/memory', () => {
  test('is hidden from people without Manage Server, and only works in a server', () => {
    const json = memoryCommand.data.toJSON();
    expect(json.name).toBe('memory');
    expect(BigInt(json.default_member_permissions) & PermissionFlagsBits.ManageGuild).toBe(PermissionFlagsBits.ManageGuild);
    expect(json.contexts).toEqual([0]);
    expect(json.options.map((o) => o.name)).toEqual(['enable', 'status', 'view', 'remove', 'clear']);
  });

  test('checks the permission again, because admins can change who sees the command', async () => {
    const reply = await admin('enable', { enabled: true }, { perms: false });
    expect(reply.content).toMatch(/Manage Server/);
    expect(mem.isOn(G)).toBe(false);
  });

  test('says it only works in a server', async () => {
    expect((await admin('status', {}, { inGuild: false })).content).toMatch(/only inside a server/);
  });

  test('is off until an admin turns it on, and says what that allows, for how long, and who sees what', async () => {
    expect(mem.isOn(G)).toBe(false);
    const reply = await admin('enable', { enabled: true });
    expect(mem.isOn(G)).toBe(true);
    expect(reply.content).toMatch(/90 days/);
    expect(reply.content).toMatch(/\/mymemory/);
    expect(reply.content).toMatch(/\/forgetme/);
    expect(reply.content).toMatch(/\/quiet/);
    expect(reply.content).toMatch(/members' own facts are shown only to them, but \/memory clear deletes those too/);
  });

  test('tells the admin that new members are sent a private message, again every 90 days, who it does not reach, and how members opt out', async () => {
    const text = (await admin('enable', { enabled: true })).content;
    expect(text).toContain(privacyNotice.ADMIN_NOTE);
    expect(text).toMatch(/private message \(a direct message\)/);
    expect(text).toContain(`again every ${memoryStore.REMIND_DAYS} days`);
    expect(text).toMatch(/Don't remind me again/);
    expect(text).toMatch(/closed to bots/);
    expect(text).toContain(`already in the server (except someone who joined in the last ${RECENT_JOIN_DAYS} days and is first seen after a restart without having had it), so tell them yourself`);
    expect(text).toMatch(/Members can opt out at any time/);
    expect(text.length).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
  });

  test('what the admin is told about the commands is what the members are told (the same ones, and the same button)', () => {
    const named = (text) => [...new Set([...text.matchAll(/`(\/[a-z]+)(?: [a-z]+)?`/g)].map((m) => m[1]))].sort();
    expect(named(privacyNotice.ADMIN_NOTE)).toEqual(['/forgetme', '/mymemory', '/quiet']);
    expect(named(privacyNotice.noticeText({ serverName: 'x' }))).toEqual(expect.arrayContaining(named(privacyNotice.ADMIN_NOTE)));
    expect(privacyNotice.ADMIN_NOTE).toContain(`"${privacyNotice.STOP_LABEL}"`);
    for (const name of ['mymemory', 'forgetme', 'quiet']) expect(require(`../commands/${name}`).data.name).toBe(name);
  });

  test('turning it off says new members are no longer sent the message, and does not repeat the opt-out text', async () => {
    await admin('enable', { enabled: true });
    const reply = await admin('enable', { enabled: false });
    expect(reply.content).toMatch(/new members are no longer sent the privacy message/);
    expect(reply.content).not.toContain(privacyNotice.ADMIN_NOTE);
  });

  test('turning it off says that what is held stays until it expires or is cleared', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Likes tea.'));
    const reply = await admin('enable', { enabled: false });
    expect(mem.isOn(G)).toBe(false);
    expect(reply.content).toMatch(/stays until it expires after 90 days, or until you run \/memory clear/);
    expect(mem.list(G)).toHaveLength(1);
  });

  test('turning it off works even when the operator has not switched memory on', async () => {
    await admin('enable', { enabled: true });
    delete process.env.MEMORY;
    const reply = await admin('enable', { enabled: false });
    expect(reply.content).toMatch(/will not keep or use memories/);
    process.env.MEMORY = 'on';
    expect(mem.isOn(G)).toBe(false);
  });

  test('cannot be turned on when the operator has not switched memory on, and says so', async () => {
    delete process.env.MEMORY;
    const reply = await admin('enable', { enabled: true });
    expect(reply.content).toMatch(/MEMORY=on/);
    expect(reply.content).not.toMatch(/nothing was changed/);
    expect(mem.isOn(G)).toBe(false);
  });

  test('says when it could not save, rather than claiming success', async () => {
    mem.setOn = () => ({ ok: false, reason: 'unavailable' });
    const reply = await admin('enable', { enabled: true });
    expect(reply.content).toBe(view.CANNOT_CHANGE);
  });

  test('status shows the switch, what is held by kind, and the lifetime', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, note('A note.'));
    mem.add(G, fact('Likes tea.'));
    mem.add(G, fact('Likes cake.'));
    mem.add(G, summary('A chat.'));
    const text = (await admin('status')).content;
    expect(text).toMatch(/Memory for this server: on/);
    expect(text).toMatch(/1 note, 2 facts and 1 summary/);
    expect(text).toMatch(/expire after 90 days/);
    expect(text).not.toMatch(/Warning|operator/);
  });

  test('status says that new members are sent the message, only while memory is on', async () => {
    expect((await admin('status')).content).not.toContain(privacyNotice.ADMIN_STATUS_NOTE);
    await admin('enable', { enabled: true });
    expect((await admin('status')).content).toContain(privacyNotice.ADMIN_STATUS_NOTE);
    expect(privacyNotice.ADMIN_STATUS_NOTE).toContain(`every ${memoryStore.REMIND_DAYS} days`);
    delete process.env.MEMORY;                                           // the operator's switch: nothing is sent then
    expect((await admin('status')).content).not.toContain(privacyNotice.ADMIN_STATUS_NOTE);
    process.env.MEMORY = 'on';
    await admin('enable', { enabled: false });
    expect((await admin('status')).content).not.toContain(privacyNotice.ADMIN_STATUS_NOTE);
  });

  test('status says when the operator has not switched memory on, and when memory is only in memory', async () => {
    await admin('enable', { enabled: true });
    delete process.env.MEMORY;
    const text = (await admin('status')).content;
    expect(text).toMatch(/Memory for this server: off/);
    expect(text).toMatch(/operator has not switched memory on, so nothing new is kept and nothing is used/);
    expect(text).toMatch(/not keeping memories on disk/);
  });

  test('status says when this server\'s file cannot be read, and does not give counts as if they were real', async () => {
    useFolder();
    breakFile(G);
    const text = (await admin('status')).content;
    expect(text).toMatch(/cannot be read right now/);
    expect(text).toMatch(/counts above are not real/);
    expect(text).not.toMatch(/not keeping memories on disk/);
  });

  test('status does not warn about the file when only another server\'s cannot be read', async () => {
    useFolder();
    breakFile(G2);
    expect((await admin('status')).content).not.toMatch(/cannot be read right now/);
  });

  test('view shows notes and summaries, newest first, and not members\' own facts', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex secret fact.'));
    mem.add(G, note('The server likes chess.'));
    mem.add(G, summary('They talked about Dickens.', [ALEX, BO]));
    const text = (await admin('view')).content;
    expect(text).toContain('The server likes chess.');
    expect(text).toContain('They talked about Dickens.');
    expect(text).not.toContain('Alex secret fact.');
    expect(text.indexOf('Dickens')).toBeLessThan(text.indexOf('chess'));
  });

  test('view shows only what an admin is allowed to see, whatever kinds there are', async () => {
    await admin('enable', { enabled: true });
    for (const kind of memoryStore.KINDS) mem.add(G, { kind, text: `An entry of kind ${kind}.`, about: [ALEX] });
    const text = (await admin('view')).content;
    for (const kind of memoryStore.KINDS) expect(text.includes(`An entry of kind ${kind}.`)).toBe(memoryStore.ADMIN_KINDS.includes(kind));
    expect(memoryStore.ADMIN_KINDS.length).toBeGreaterThan(0);
    expect(memoryStore.ADMIN_KINDS.length).toBeLessThan(memoryStore.KINDS.length);
  });

  test('view shows whole entries a page at a time, says which page, and Next and Previous show the others', async () => {
    await admin('enable', { enabled: true });
    for (let i = 0; i < 20; i++) mem.add(G, longSummary(i));
    const ids = (text) => [...text.matchAll(/`([0-9a-f]{8})` \(summary/g)].map((m) => m[1]);
    let reply = await admin('view');
    const seen = [];
    for (let page = 1; ; page++) {
      expect(reply.content.length).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
      const pages = Number(/Page \d+ of (\d+)\./.exec(reply.content)[1]);
      expect(reply.content).toContain(`Page ${page} of ${pages}.`);
      expect(ids(reply.content).length).toBeGreaterThan(0);
      seen.push(...ids(reply.content));
      if (page === pages) break;
      reply = await press(memoryCommand, reply, { label: 'Next' });
    }
    expect(new Set(seen).size).toBe(20);                                   // every one, once
    const back = await press(memoryCommand, reply, { label: 'Previous' });
    expect(back.content).toMatch(/Page \d+ of/);
    expect(ids(back.content)[0]).not.toBe(ids(reply.content)[0]);
  });

  test('view says when there is nothing to show, and does not say it of a file it cannot read', async () => {
    expect((await admin('view')).content).toMatch(/holds no server notes or summaries/);
    useFolder();
    breakFile(G);
    expect((await admin('view')).content).toBe(view.CANNOT_READ);
  });

  test('view shows another server\'s entries to nobody', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G2, note('Elsewhere.'));
    expect((await admin('view')).content).not.toContain('Elsewhere.');
  });

  test('remove deletes one note or summary by its id, whatever the case or the spaces', async () => {
    await admin('enable', { enabled: true });
    const first = mem.add(G, note('Remove me.')).entry;
    mem.add(G, note('Keep me.'));
    expect((await admin('remove', { id: ` ${first.id.toUpperCase()} ` })).content).toBe('Deleted.');
    expect(mem.list(G).map((e) => e.text)).toEqual(['Keep me.']);
  });

  test('remove does not pick out a member\'s own fact, and says how it can go', async () => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, fact('Alex secret fact.'));
    const reply = await admin('remove', { id: entry.id });
    expect(reply.content).toBe(view.ADMIN_CANNOT_REMOVE);
    expect(reply.content).toMatch(/member's own fact/);
    expect(reply.content).toMatch(/\/mymemory forget/);
    expect(reply.content).toMatch(/\/memory clear/);
    expect(mem.list(G)).toHaveLength(1);
  });

  test.each(memoryStore.KINDS)('remove of a %s: deleted if an admin may see that kind, refused and kept if not', async (kind) => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, { kind, text: `An entry of kind ${kind}.`, about: [ALEX] });
    const allowed = memoryStore.ADMIN_KINDS.includes(kind);
    expect((await admin('remove', { id: entry.id })).content).toBe(allowed ? 'Deleted.' : view.ADMIN_CANNOT_REMOVE);
    expect(mem.list(G).map((e) => e.id)).toEqual(allowed ? [] : [entry.id]);
  });

  test('remove puts into words what the store answers: its refusal of a kind, and anything else that went wrong', async () => {
    const seen = [];
    const answer = (result) => { mem.remove = (...args) => { seen.push(args); return result; }; };
    answer({ ok: false, reason: memoryStore.REASONS.NOT_ALLOWED });
    expect((await admin('remove', { id: ' ABCDEF01 ' })).content).toBe(view.ADMIN_CANNOT_REMOVE);
    expect(seen).toEqual([[G, 'abcdef01']]);                                   // the store is asked for the id as typed by the admin, tidied
    for (const reason of [memoryStore.REASONS.UNAVAILABLE, memoryStore.REASONS.INVALID, memoryStore.REASONS.OFF]) {
      answer({ ok: false, reason });
      expect((await admin('remove', { id: 'abcdef01' })).content).toBe(view.CANNOT_CHANGE);
    }
    answer({ ok: true, removed: true });
    expect((await admin('remove', { id: 'abcdef01' })).content).toBe('Deleted.');
    answer({ ok: true, removed: false });
    expect((await admin('remove', { id: 'abcdef01' })).content).toMatch(/no note or summary with that id/);
  });

  test('remove says when there is no such note or summary, and cannot reach another server', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    const other = mem.add(G2, note('Elsewhere.')).entry;
    expect((await admin('remove', { id: other.id })).content).toMatch(/no note or summary with that id/);
    expect((await admin('remove', { id: 'ffffffff' })).content).toMatch(/no note or summary with that id/);
    expect(mem.list(G2)).toHaveLength(1);
  });

  test('remove says when the file cannot be read or saved, rather than that there is no such entry', async () => {
    useFolder();
    breakFile(G);
    expect((await admin('remove', { id: 'abcdef01' })).content).toBe(view.CANNOT_CHANGE);
  });

  test('clear deletes what this server holds, says how much, and keeps the switch', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G, fact('Likes tea.'));
    mem.add(G, note('A note.'));
    mem.add(G2, note('Kept.'));
    const asked = await admin('clear');
    expect(asked.content).toMatch(/\(2 entries\).*cannot be undone.*Clear them all\?/);
    expect(mem.list(G)).toHaveLength(2);                                   // nothing yet
    expect((await press(memoryCommand, asked, { label: 'Clear everything' })).content).toMatch(/Cleared 2 entries/);
    expect(mem.list(G)).toEqual([]);
    expect(mem.isOn(G)).toBe(true);
    expect(mem.list(G2)).toHaveLength(1);
    expect((await admin('clear')).content).toMatch(/nothing to clear/);
  });

  test('clear, and then "Keep it", deletes nothing', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, note('A note.'));
    const answer = await press(memoryCommand, await admin('clear'), { label: 'Keep it' });
    expect(answer.content).toMatch(/nothing was cleared/);
    expect(answer.components).toEqual([]);
    expect(mem.list(G)).toHaveLength(1);
  });

  test('clear says "1 entry", not "1 entrys"', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Likes tea.'));
    expect((await admin('clear')).content).toMatch(/\(1 entry\)/);
    expect((await press(memoryCommand, await admin('clear'), { label: 'Clear everything' })).content).toMatch(/Cleared 1 entry\./);
  });

  test('clear does not say it cleared when the file could not be read or saved', async () => {
    useFolder();
    breakFile(G);
    const asked = await admin('clear');
    expect(asked.content).not.toMatch(/\d entr/);                         // it cannot say how many
    const reply = await press(memoryCommand, asked, { label: 'Clear everything' });
    expect(reply.content).toBe(view.CANNOT_CHANGE);
    expect(reply.content).not.toMatch(/Cleared/);
  });

  test('an unknown subcommand is said so', async () => {
    expect((await admin('mystery')).content).toMatch(/do not know that subcommand/);
  });

  test('a failure is logged and reported without details: of reading, for a command that only reads', async () => {
    const err = new Error('secret internals');
    mem.counts = () => { throw err; };
    const reply = await admin('status');
    expect(reply.content).not.toMatch(/secret internals/);
    expect(reply.content).toBe(view.CANNOT_READ);                    // nothing was being changed, so nothing is said not to have been
    expect(console.error).toHaveBeenCalledWith('[Memory] /memory failed:', err);
    mem.list = () => { throw err; };
    expect((await admin('view')).content).toBe(view.CANNOT_READ);
  });

  test('and of changing, for one that changes', async () => {
    const err = new Error('secret internals');
    await admin('enable', { enabled: true });
    mem.add(G, note('A note.'));
    mem.clear = () => { throw err; };
    mem.remove = () => { throw err; };
    expect((await press(memoryCommand, await admin('clear'), { label: 'Clear everything' })).content).toBe(view.CANNOT_CHANGE);
    mem.counts = () => { throw err; };
    expect((await admin('clear')).content).toBe(view.CANNOT_CHANGE);
    expect((await admin('remove', { id: 'abcdef01' })).content).toBe(view.CANNOT_CHANGE);
    mem.setOn = () => { throw err; };
    expect((await admin('enable', { enabled: true })).content).toBe(view.CANNOT_CHANGE);
  });

  test('if the reply cannot be sent, that is not reported as a save failure', async () => {
    await expect(admin('enable', { enabled: true }, { replyFails: true })).rejects.toThrow('Unknown interaction');
    expect(mem.isOn(G)).toBe(true);
  });
});

describe('/memory: entries from channels the admin cannot open', () => {
  const OPEN = '700000000000000001';
  const CLOSED = '700000000000000002';
  const DELETED = '700000000000000003';
  const VOICE_LOCKED = '700000000000000004';
  const VOICE_OPEN = '700000000000000005';
  const PRIVATE_THREAD = '700000000000000006';
  const JOINED_THREAD = '700000000000000007';
  const UNSEEN = '(said in a channel you cannot see)';
  const adminMember = { id: ALEX };

  /** A channel in which the admin (and only they are asked about) has exactly `flags`. */
  const channel = (type, flags, over = {}) => ({
    type,
    permissionsFor: (who) => (who === adminMember ? { has: (flag) => flags.includes(flag) } : null),
    ...over,
  });
  const { ViewChannel, Connect } = PermissionFlagsBits;
  const guild = () => ({
    channels: {
      cache: new Map([
        [OPEN, channel(ChannelType.GuildText, [ViewChannel])],
        [CLOSED, channel(ChannelType.GuildText, [])],
        [VOICE_LOCKED, channel(ChannelType.GuildVoice, [ViewChannel])],
        [VOICE_OPEN, channel(ChannelType.GuildVoice, [ViewChannel, Connect])],
        [PRIVATE_THREAD, channel(ChannelType.PrivateThread, [ViewChannel], { members: { cache: new Map() } })],
        [JOINED_THREAD, channel(ChannelType.PrivateThread, [ViewChannel], { members: { cache: new Map([[ALEX, {}]]) } })],
      ]),
    },
  });
  const CASES = [
    ['a channel they can see', OPEN, true],
    ['a channel they cannot see', CLOSED, false],
    ['a channel that is not there any more', DELETED, false],
    ['a voice channel they cannot join', VOICE_LOCKED, false],
    ['a voice channel they can join', VOICE_OPEN, true],
    ['a private thread they are not in', PRIVATE_THREAD, false],
    ['a private thread they are in', JOINED_THREAD, true],
    ['no channel at all', undefined, true],
  ];
  const textOf = (i) => `Words of case ${i}.`;
  const seed = () => {
    mem.setOn(G, true);
    return CASES.map(([, id], i) => mem.add(G, { ...note(textOf(i)), ...(id === undefined ? {} : { channel: id }) }).entry);
  };
  const asAdmin = () => ({ guild: guild(), member: adminMember });

  test.each(CASES.map(([name, , shown], i) => [name, i, shown]))('view, of %s', async (_name, i, shown) => {
    const entry = seed()[i];
    const line = (await admin('view', {}, asAdmin())).content.split('\n').find((l) => l.includes(entry.id));
    expect(line).toBe(`\`${entry.id}\` (note, <t:${Math.floor(entry.at / 1000)}:d>) ${shown ? textOf(i) : UNSEEN}`);
  });

  test('the suggestions of remove show the id, kind and date, and typing the hidden words does not find it', async () => {
    const entries = seed();
    const suggest = async (value) => {
      let offered;
      await memoryCommand.autocomplete({
        guildId: G,
        ...asAdmin(),
        inCachedGuild: () => true,
        memberPermissions: { has: () => true },
        user: { id: ALEX },
        options: { getSubcommand: () => 'remove', getFocused: () => ({ name: 'id', value }) },
        respond: async (choices) => { offered = choices; },
      });
      return offered;
    };
    const hidden = entries[1];
    expect((await suggest('')).find((c) => c.value === hidden.id).name).toBe(view.entryLabel({ ...hidden, text: UNSEEN }));
    expect(await suggest('words of case 1.')).toEqual([]);
    expect((await suggest('words of case 0.')).map((c) => c.value)).toEqual([entries[0].id]);
  });

  test('the other pages leave the words out too', async () => {
    mem.setOn(G, true);
    for (let i = 0; i < 40; i++) mem.add(G, { ...longSummary(i), channel: i % 2 ? CLOSED : OPEN });
    const first = await admin('view', {}, asAdmin());
    const next = await press(memoryCommand, first, { label: 'Next', over: asAdmin() });
    expect(next.content).toContain(UNSEEN);
    for (const text of [first.content, next.content]) {
      for (const [, n] of text.matchAll(/Chat (\d+)\./g)) expect(Number(n) % 2).toBe(0);      // only those from the open channel
    }
  });

  test('a hidden one can still be removed by its id', async () => {
    const hidden = seed()[1];
    expect((await admin('remove', { id: hidden.id }, asAdmin())).content).toBe('Deleted.');
    expect(mem.list(G).map((e) => e.id)).not.toContain(hidden.id);
  });
});

describe('/memory clear with nothing stored yet', () => {
  test('drops a conversation still waiting to be written down, so that nothing is kept after the admin was told nothing is held', async () => {
    mem.setOn(G, true);
    const llm = { chat: jest.fn(async () => ({ text: JSON.stringify({ summary: 'A chat about tea.' }) })) };
    const writer = createMemoryWriter({ llm, memory: mem, log: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
    writer.note({ guildId: G, channelId: '700000000000000001', messageId: '1', userId: ALEX, name: 'Alex', text: 'I like tea.', reply: 'Splendid.' });
    expect(writer.waiting()).toBe(1);
    expect((await admin('clear')).content).toMatch(/nothing to clear/);
    await writer.flushAll();
    expect(llm.chat).not.toHaveBeenCalled();
    expect(mem.list(G)).toEqual([]);
    writer.stop();
  });
});

describe('/mymemory', () => {
  test('is for everyone, and only works in a server', async () => {
    const json = myMemory.data.toJSON();
    expect(json.name).toBe('mymemory');
    expect(json.contexts).toEqual([0]);
    expect(json.default_member_permissions ?? null).toBeNull();
    expect(json.options.map((o) => o.name)).toEqual(['list', 'forget']);
    expect((await member('list', {}, { inGuild: false })).content).toMatch(/only inside a server/);
  });

  test('lists what this server holds that came from the member, and nothing about anyone else', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    mem.add(G, fact('Bo likes coffee.', BO));
    mem.add(G, summary('Alex and Bo talked.', [ALEX, BO]));
    const text = (await member('list')).content;
    expect(text).toContain('Alex likes tea.');
    expect(text).toContain('Alex and Bo talked.');
    expect(text).not.toContain('Bo likes coffee.');
    expect(text).toMatch(/\/mymemory forget/);
    expect(text).toMatch(/\/forgetme/);
  });

  test('shows each entry\'s id, kind and date', async () => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, fact('Alex likes tea.'));
    expect((await member('list')).content).toContain(`\`${entry.id}\` (fact, <t:${Math.floor(entry.at / 1000)}:d>) Alex likes tea.`);
  });

  test('a long list keeps whole entries and the way to delete them, and says how many it left out', async () => {
    await admin('enable', { enabled: true });
    for (let i = 0; i < 20; i++) mem.add(G, longSummary(i));
    const text = (await member('list')).content;
    expect(text.length).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
    const lines = text.split('\n');
    const shown = lines.filter((l) => /^`[0-9a-f]{8}` \(summary/.test(l));
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(20);
    expect(shown.every((l) => l.endsWith('word '.repeat(95).trimEnd()))).toBe(true);      // none is cut short
    expect(text).toContain(`...and ${20 - shown.length} more not shown here.`);
    expect(text).toMatch(/Delete one with the menu below or with \/mymemory forget \(then list again to see more\)/);   // the footer is never the part that is cut
    expect(text.trimEnd().endsWith('with /forgetme.')).toBe(true);
  });

  test('however long the entries are, the list keeps whole entries and the way to delete them', async () => {
    await admin('enable', { enabled: true });
    for (const length of [60, 120, 180, 240, 300, 360, 420, 480]) {
      mem.clear(G);
      for (let i = 0; i < 20; i++) mem.add(G, summary(`${i} `.padEnd(length, 'w')));
      const whole = new Set(mem.list(G, { userId: ALEX }).map(view.entryLine));
      const text = (await member('list')).content;
      expect(text.length).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
      expect(text.trimEnd().endsWith('with /forgetme.')).toBe(true);
      const shown = text.split('\n').filter((l) => l.startsWith('`'));
      expect(shown.length).toBeGreaterThan(0);
      for (const line of shown) expect(whole.has(line)).toBe(true);
    }
  });

  test('does not show another server\'s entries, and says what it means by "yours"', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G2, fact('Elsewhere.'));
    const text = (await member('list')).content;
    expect(text).toMatch(/holds nothing in this server that came from you or from a chat you were in\./);
    expect(text).not.toContain('Elsewhere.');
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

  test('forget deletes one entry that came from the member, whatever case the id is typed in', async () => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, fact('Alex likes tea.'));
    mem.add(G, fact('Alex likes cake.'));
    expect((await member('forget', { id: ` ${entry.id.toUpperCase()} ` })).content).toBe('Deleted.');
    expect(mem.list(G).map((e) => e.text)).toEqual(['Alex likes cake.']);
  });

  test.each(memoryStore.KINDS)('forget deletes the member\'s own %s, whatever the kind', async (kind) => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, { kind, text: `An entry of kind ${kind}.`, about: [ALEX] });
    expect((await member('forget', { id: entry.id })).content).toBe('Deleted.');
    expect(mem.list(G)).toEqual([]);
  });

  test('forget cannot delete what belongs to someone else, and does not say whether it exists', async () => {
    await admin('enable', { enabled: true });
    const { entry } = mem.add(G, fact('Bo likes coffee.', BO));
    const reply = await member('forget', { id: entry.id });
    expect(reply.content).toMatch(/nothing with that id that came from you or from a chat you were in/);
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

  test('says when the file cannot be read or saved, rather than that nothing is held or that there is no such entry', async () => {
    useFolder();
    breakFile(G);
    expect((await member('list')).content).toBe(view.CANNOT_READ);
    const forget = await member('forget', { id: 'abcdef01' });
    expect(forget.content).toBe(view.CANNOT_CHANGE);
    expect(forget.content).not.toMatch(/nothing with that id/);
  });

  test('an unknown subcommand is said so, and a failure is logged and reported', async () => {
    expect((await member('mystery')).content).toMatch(/do not know that subcommand/);
    const err = new Error('secret internals');
    mem.list = () => { throw err; };
    const reply = await member('list');
    expect(reply.content).not.toMatch(/secret internals/);
    expect(reply.content).toBe(view.CANNOT_READ);                    // listing changes nothing
    expect(console.error).toHaveBeenCalledWith('[Memory] /mymemory failed:', err);
    mem.removeOwn = () => { throw err; };
    expect((await member('forget', { id: 'abcdef01' })).content).toBe(view.CANNOT_CHANGE);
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
    expect(reply.content).toMatch(/Deleted 2 entries that came from you or from chats you were in, in every server\./);
    expect(mem.list(G)).toEqual([]);
    expect(mem.list(G2).map((e) => e.text)).toEqual(['Bo likes coffee.']);
  });

  test('says so when it held nothing, and says "1 entry" for one', async () => {
    expect((await run(forgetMe, {})).content).toMatch(/held nothing that came from you or from a chat you were in\./);
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    expect((await run(forgetMe, {})).content).toMatch(/Deleted 1 entry that came from you/);
  });

  test('always says what it does not reach, and how to stop anything new', async () => {
    for (const text of [(await run(forgetMe, {})).content, (await (async () => { mem.add(G, fact('x.')); return run(forgetMe, {}); })()).content]) {
      expect(text).toContain(view.NAMED_ONLY);
      expect(text).toMatch(/To stop him keeping anything new about you, use \/quiet/);
    }
    expect(view.NAMED_ONLY).toMatch(/only names you/);
    expect(view.NAMED_ONLY).toMatch(/\/memory remove/);
  });

  test('works from a direct message, and while memory is off', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    delete process.env.MEMORY;
    const reply = await run(forgetMe, { inGuild: false });
    expect(reply.content).toMatch(/Deleted 1 entry/);
  });

  test('does not itself opt anyone out', async () => {
    await run(forgetMe, {});
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(false);
  });

  test('says when some servers could not be changed, and never says nothing was held when it could not look', async () => {
    mem.forgetMember = () => ({ removed: 3, failed: 1, listFailed: false });
    expect((await run(forgetMe, {})).content).toMatch(/Deleted 3 entries.*One server's memory could not be changed just now, so please run this again later/s);
    mem.forgetMember = () => ({ removed: 0, failed: 2, listFailed: false });
    const text = (await run(forgetMe, {})).content;
    expect(text).toMatch(/2 servers' memories could not be changed/);
    mem.forgetMember = () => ({ removed: 3, failed: 1, listFailed: false });
    expect((await run(forgetMe, {})).content).not.toMatch(/in every server/);      // it cannot say that of the one it could not change
    mem.forgetMember = () => ({ removed: 3, failed: 0, listFailed: true });
    expect((await run(forgetMe, {})).content).not.toMatch(/in every server/);
    expect(text).not.toMatch(/held nothing/);
    expect(text).not.toMatch(/Deleted/);
  });

  test('says when it could not look through every server, and never says nothing was held then either', async () => {
    mem.forgetMember = () => ({ removed: 0, failed: 0, listFailed: true });
    const text = (await run(forgetMe, {})).content;
    expect(text).toMatch(/could not look through all the servers' memories just now, so please run this again later/);
    expect(text).not.toMatch(/held nothing/);
    mem.forgetMember = () => ({ removed: 1, failed: 1, listFailed: true });
    const both = (await run(forgetMe, {})).content;
    expect(both).toMatch(/Deleted 1 entry/);
    expect(both).toMatch(/One server's memory could not be changed/);
    expect(both).toMatch(/could not look through all the servers' memories/);
  });

  test('with real files: reports the server it could not change', async () => {
    useFolder();
    mem.setOn(G, true);
    mem.add(G, fact('Alex likes tea.'));
    mem.setOn(G2, true);
    mem.add(G2, fact('Alex likes cake.'));
    memoryStore._resetShared();
    mem = memoryStore.getMemory();
    fs.rmSync(path.join(folder, `${G2}.json`));
    breakFile(G2);
    const text = (await run(forgetMe, {})).content;
    expect(text).toMatch(/Deleted 1 entry/);
    expect(text).toMatch(/One server's memory could not be changed/);
  });

  test('says when it failed outright, and logs why', async () => {
    const err = new Error('secret internals');
    mem.forgetMember = () => { throw err; };
    const reply = await run(forgetMe, {});
    expect(reply.content).toMatch(/could not do that just now/);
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
  test('opting out deletes everything held that came from the member, in every server, and says so', async () => {
    await admin('enable', { enabled: true });
    mem.setOn(G2, true);
    mem.add(G, fact('Alex likes tea.'));
    mem.add(G2, summary('Alex and Bo talked.', [ALEX, BO]));
    mem.add(G2, fact('Bo likes coffee.', BO));
    const reply = await run(quiet, {});
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(true);
    expect(mem.list(G)).toEqual([]);
    expect(mem.list(G2).map((e) => e.text)).toEqual(['Bo likes coffee.']);
    expect(reply.content).toMatch(/remember nothing new about you, and everything he held that came from you or from a chat you were in has been deleted\./);
    expect(reply.content).toContain(view.NAMED_ONLY);                 // what the promise does not reach, as /forgetme says too
    expect(reply.content).toMatch(/If you mention him he will still answer/);
    expect(reply.content).toMatch(/Run `\/quiet` again to undo this/);
  });

  test('what it does not reach is said when some could not be deleted too, and not when opting back in', async () => {
    mem.forgetMember = () => ({ removed: 0, failed: 1, listFailed: false });
    expect((await run(quiet, {})).content).toContain(view.NAMED_ONLY);
    expect((await run(quiet, {})).content).not.toContain(view.NAMED_ONLY);   // the second run opts back in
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
    const reply = await press(quiet, await run(quiet, {}), { label: 'Yes, undo /quiet' });
    expect(reply.content).toMatch(/remember things about you/);
    expect(mem.list(G)).toEqual([]);
    expect(mem.add(G, fact('Alex likes cake.')).ok).toBe(true);
  });

  test('if some of it could not be deleted, still opts out, and says to run /forgetme and not to undo /quiet meanwhile', async () => {
    mem.forgetMember = () => ({ removed: 0, failed: 1, listFailed: false });
    const reply = await run(quiet, {});
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(true);
    expect(reply.content).toMatch(/could not delete all of it/);
    expect(reply.content).toMatch(/\/forgetme/);
    expect(reply.content).toMatch(/leave `\/quiet` as it is until then/);
    expect(reply.content).not.toMatch(/has been deleted/);
  });

  test('if the folder could not be listed, it does not claim everything was deleted either', async () => {
    mem.forgetMember = () => ({ removed: 0, failed: 0, listFailed: true });
    const reply = await run(quiet, {});
    expect(reply.content).toMatch(/could not delete all of it/);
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

  test('says so when settings are not kept on disk, and does not when they are', async () => {
    expect((await run(quiet, {})).content).toMatch(/not keeping settings on disk/);       // the setup here keeps nothing on disk
    await run(quiet, {});                                                                   // back in
    useFolder();
    process.env.ENGAGEMENT_FILE = path.join(folder, 'engagement.json');
    engagement._resetShared();
    const reply = await run(quiet, {});
    expect(reply.content).toMatch(/Understood/);
    expect(reply.content).not.toMatch(/not keeping settings on disk/);
  });

  test('opting back in first finishes a deletion that did not get through, so that nothing old comes back into use', async () => {
    await admin('enable', { enabled: true });
    mem.add(G, fact('Alex likes tea.'));
    const real = mem.forgetMember;
    mem.forgetMember = () => { mem.forgetMember = real; return { removed: 0, failed: 1, listFailed: false }; };
    await run(quiet, {});
    expect(mem.list(G)).toHaveLength(1);                       // the first attempt did not delete it
    await press(quiet, await run(quiet, {}), { label: 'Yes, undo /quiet' });
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(false);
    expect(mem.list(G)).toEqual([]);
  });

  test('the command says, before it is run, that it deletes for good', () => {
    const { description } = quiet.data.toJSON();
    expect(description).toMatch(/permanently deletes/);
    expect(description.length).toBeLessThanOrEqual(100);          // Discord's limit
  });

  test('deletes nothing when opting back in', async () => {
    const spy = jest.spyOn(mem, 'forgetMember');
    await run(quiet, {});
    expect(spy).toHaveBeenCalledTimes(1);
    await run(quiet, {});
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test('deletes after the opt-out is saved, so nothing new can be stored meanwhile', async () => {
    let optedOutWhenDeleting = null;
    mem.forgetMember = () => { optedOutWhenDeleting = engagement.getStore().isOptedOut(ALEX); return { removed: 0, failed: 0, listFailed: false }; };
    await run(quiet, {});
    expect(optedOutWhenDeleting).toBe(true);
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

  const entry = (i, text = `Entry ${i}.`) => ({ id: `0000000${i % 10}`, kind: 'note', text, at: 0 });

  test('whatever the size and number of entries, the list and its "more" line fit in a message', () => {
    for (const length of [1, 5, 20, 60, 130, 200, 333, 500]) {
      for (const count of [1, 3, 10, 40, 120, 200]) {
        const entries = Array.from({ length: count }, (_, i) => entry(i, `${i}`.padEnd(length, 'x')));
        for (const reserve of [0, 100, 400]) {
          const out = view.formatEntries(entries, { reserve });
          expect(out.length + reserve).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
          const shown = out.split('\n').filter((l) => l.startsWith('`')).length;
          if (shown < count) expect(out.endsWith(`...and ${count - shown} more not shown here.`)).toBe(true);
          else expect(out).not.toContain('more not shown');
        }
      }
    }
  });

  test('a list holds as many whole entries as fit, and says how many are left', () => {
    const entries = Array.from({ length: 40 }, (_, i) => entry(i, `Entry ${i}. ${'x'.repeat(200)}`));
    const out = view.formatEntries(entries);
    const lines = out.split('\n');
    const shown = lines.filter((l) => l.startsWith('`'));
    expect(out.length).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
    expect(shown.length).toBeGreaterThan(5);
    expect(shown.length).toBeLessThan(40);
    expect(shown).toEqual(entries.slice(0, shown.length).map(view.entryLine));
    expect(lines.at(-1)).toBe(`...and ${40 - shown.length} more not shown here.`);
  });

  test('room can be kept for what the caller adds after the list', () => {
    const entries = Array.from({ length: 40 }, (_, i) => entry(i, `Entry ${i}. ${'x'.repeat(200)}`));
    const plain = view.formatEntries(entries);
    const reserved = view.formatEntries(entries, { reserve: 500 });
    expect(reserved.length + 500).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
    expect(reserved.length).toBeLessThan(plain.length);
  });

  test('a short list is shown whole, with nothing said about leaving any out', () => {
    expect(view.formatEntries([entry(1), entry(2)]).split('\n')).toEqual([view.entryLine(entry(1)), view.entryLine(entry(2))]);
    expect(view.formatEntries([])).toBe('');
  });

  test('firstPage gives the entries that are in the text, and formatEntries is its text', () => {
    const entries = Array.from({ length: 40 }, (_, i) => entry(i, `Entry ${i}. ${'x'.repeat(200)}`));
    for (const reserve of [0, 300, 900]) {
      const page = view.firstPage(entries, { reserve });
      expect(page.text).toBe(view.formatEntries(entries, { reserve }));
      expect(page.shown).toEqual(entries.slice(0, page.shown.length));
      expect(page.shown.length).toBeGreaterThan(0);
      expect(page.shown.length).toBeLessThan(40);
      expect(page.text.split('\n').slice(0, page.shown.length)).toEqual(page.shown.map(view.entryLine));
      expect(page.text.endsWith(`...and ${40 - page.shown.length} more not shown here.`)).toBe(true);
      expect(page.text.length + reserve).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
    }
    expect(view.firstPage([entry(1), entry(2)])).toEqual({ shown: [entry(1), entry(2)], text: [entry(1), entry(2)].map(view.entryLine).join('\n') });
    expect(view.firstPage([])).toEqual({ shown: [], text: '' });
  });

  test('an entry starts the same way wherever it is shown: its id, then its kind and day in brackets', () => {
    const at = Date.UTC(2026, 11, 20, 23, 59);
    const e = { id: 'abcdef01', kind: 'fact', text: 'Likes tea.', at };
    expect(view.entryHead(e)).toBe(`\`abcdef01\` (fact, <t:${at / 1000}:d>)`);
    expect(view.entryHead(e, { plain: true })).toBe('abcdef01 (fact, 2026-12-20)');
    expect(view.entryHead(e, { dated: false })).toBe('`abcdef01` (fact)');
    expect(view.entryHead(e, { plain: true, dated: false })).toBe('abcdef01 (fact)');
    expect(view.entryHead({ ...e, at: undefined })).toBe('`abcdef01` (fact)');
    expect(view.entryHead({ ...e, at: NaN }, { plain: true })).toBe('abcdef01 (fact)');
    // and the line and the label are that head and the text
    expect(view.entryLine(e)).toBe(`${view.entryHead(e)} Likes tea.`);
    expect(view.entryLabel(e)).toBe(`${view.entryHead(e, { plain: true })} Likes tea.`);
  });

  test('an entry line is the id, the kind, the day and the text', () => {
    const at = Date.UTC(2026, 11, 20, 23, 59);
    expect(view.entryLine({ id: 'abcdef01', kind: 'fact', text: 'Likes tea.', at })).toBe(`\`abcdef01\` (fact, <t:${at / 1000}:d>) Likes tea.`);
    expect(view.entryLine({ id: 'abcdef01', kind: 'fact', text: 'Likes tea.', at: at + 999 })).toBe(`\`abcdef01\` (fact, <t:${at / 1000}:d>) Likes tea.`);
    expect(view.entryLine({ id: 'abcdef01', kind: 'fact', text: 'Likes tea.', at: undefined })).toBe('`abcdef01` (fact) Likes tea.');
    // where Discord shows no markup (a suggestion, a menu), the plain day
    expect(view.entryLabel({ id: 'abcdef01', kind: 'fact', text: 'Likes tea.', at })).toBe('abcdef01 (fact, 2026-12-20) Likes tea.');
    expect(view.entryLabel({ id: 'abcdef01', kind: 'fact', text: 'Likes tea.', at: NaN })).toBe('abcdef01 (fact) Likes tea.');
  });
});
