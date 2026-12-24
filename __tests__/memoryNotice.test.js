'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ButtonStyle, MessageFlags } = require('discord.js');
const memoryStore = require('../memoryStore');
const notice = require('../memoryNotice');
const { RECENT_JOIN_DAYS, RECENT_JOIN_MS } = require('../engagementJoins');

const { createMemory, TTL_DAYS, REMIND_DAYS, REMIND_MS } = memoryStore;
const { createNotifier } = notice;

// Loading every command (to read their names) would load /quote, which fetches web pages as it loads.
jest.mock('../commands/quote', () => ({ data: { name: 'quote' }, execute: jest.fn() }));

const GUILD = '300000000000000001';
const OTHER_GUILD = '300000000000000002';
const ALEX = '200000000000000001';
const BO = '200000000000000002';
const CY = '200000000000000003';
const DAY = 24 * 60 * 60_000;
const DM_CLOSED = 50007;
const UNKNOWN_MEMBER = 10007;

// Characters that must never be written into a source file raw (see sourceHygiene.test.js), built by code instead.
const ZERO_WIDTH = String.fromCharCode(0x200b);
const RTL_OVERRIDE = String.fromCharCode(0x202e);

let clock;
let optedOut;
let gate;
let log;

beforeEach(() => {
  clock = Date.UTC(2026, 11, 20, 12, 0, 0);
  optedOut = new Set();
  gate = true;
  log = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
});

const apiError = (code, message = 'Discord said no') => Object.assign(new Error(message), { code });

/** A server, with memory on, and a notifier for it. */
function world({ memoryOn = true, maxAttempts } = {}) {
  const memory = createMemory({ dir: null, now: () => clock, log, isOptedOut: (id) => optedOut.has(id), gate: () => gate });
  if (memoryOn) memory.setOn(GUILD, true);
  const lookable = new Map();
  const guild = {
    id: GUILD,
    name: 'The Mill',
    members: {
      cache: new Map(),
      fetch: jest.fn(async (id) => {
        if (!lookable.has(id)) throw apiError(UNKNOWN_MEMBER, 'Unknown Member');
        return lookable.get(id);
      }),
    },
  };
  const client = { guilds: { cache: new Map([[GUILD, guild]]) } };
  const notifier = createNotifier({ client, memory, isOptedOut: (id) => optedOut.has(id), enabled: () => gate, now: () => clock, log, maxAttempts });
  // Someone who has just joined is in the server's member cache, as discord.js puts them there before it tells anyone.
  const person = (id, over = {}, { cached = true } = {}) => {
    const member = { id, user: { bot: false }, pending: false, guild, send: jest.fn(async () => ({})), ...over };
    if (cached) guild.members.cache.set(id, member);
    return member;
  };
  /** Someone the server can look up, but is not cached (for reminders, which are not about someone who has just joined). */
  const known = (id, over) => {
    const member = person(id, over, { cached: false });
    lookable.set(id, member);
    return member;
  };
  return { memory, guild, client, notifier, person, known, lookable };
}

const joined = async (w, member) => {
  w.notifier.onMemberAdd(member);
  return w.notifier.tick();
};

/** A command's names: its own, and its subcommands'. */
function commandNames() {
  const names = new Map();
  for (const file of fs.readdirSync(path.join(__dirname, '..', 'commands')).filter((f) => f.endsWith('.js'))) {
    const { data } = require(`../commands/${file}`);
    if (data?.name) names.set(data.name, new Set((data.options ?? []).map((o) => o.name)));
  }
  return names;
}

describe('what the notice says', () => {
  const welcome = notice.noticeText({ serverName: 'The Mill' });
  const reminder = notice.noticeText({ serverName: 'The Mill', reminder: true });

  test('names the server, in a code span, and says it is a note about privacy', () => {
    expect(welcome).toContain('Welcome to `The Mill`!');
    expect(welcome).toContain('privacy');
    expect(reminder).toContain('A reminder about memory in `The Mill`.');
    expect(reminder).not.toContain('Welcome');
    expect(welcome).not.toContain('A reminder');
  });

  test('says what may be kept, for how long (from the store\'s own number), and that it stays in this server', () => {
    for (const text of [welcome, reminder]) {
      expect(text).toContain(`${TTL_DAYS} days at most`);
      expect(text).toContain('for this server only');
      expect(text).toContain('notes about the server');
      expect(text).toContain('things you tell me about yourself');
      expect(text).toContain('summaries of conversations');
      // he saves by himself, so the notice must say so, and from what, and who reads it
      expect(text).toContain('I write these down by myself');
      expect(text).toContain('only from messages that mention me or reply to me');
      expect(text).toContain('AI services');
      expect(text).toContain('only in that channel');
    }
  });

  test('says who can see it: admins read the notes and summaries and can delete everything; facts are private', () => {
    for (const text of [welcome, reminder]) {
      expect(text).toContain('Admins can read the notes and summaries');
      expect(text).toContain('delete everything I hold for the server');
      expect(text).toContain('No command shows your own facts to anyone but you');
    }
  });

  test('says that what is remembered is used in answers that others can read', () => {
    for (const text of [welcome, reminder]) {
      expect(text).toContain('your facts when I answer you');
      expect(text).toContain('summaries and notes when I answer anyone');
      expect(text).toContain('Others in the channel can read those answers');
      expect(text).not.toContain('for your eyes only');
    }
  });

  test('does not promise more of /quiet than it does: a chat they were not in may still name them', () => {
    for (const text of [welcome, reminder]) {
      expect(text).not.toContain('I remember nothing about you');
      expect(text).toContain('keep nothing more from you');
      expect(text).toContain('a chat you were not in, even if it names you: a server admin can delete that');
    }
  });

  test('says how often it is repeated (from the store\'s own number), and what the button does', () => {
    expect(welcome).toContain(`every ${REMIND_DAYS} days`);
    expect(welcome).toContain('The button below stops the reminders');
    expect(reminder).toContain(`every ${REMIND_DAYS} days`);
    expect(reminder).toContain('stops these reminders');
  });

  test('offers the commands, and every command it names exists, with that subcommand', () => {
    const names = commandNames();
    const mentioned = [...welcome.matchAll(/`\/([a-z]+)(?: ([a-z]+))?`/g)];
    expect(mentioned.map((m) => m[0])).toEqual(expect.arrayContaining(['`/mymemory list`', '`/mymemory forget`', '`/forgetme`', '`/quiet`']));
    for (const [text, command, sub] of mentioned) {
      expect([text, names.has(command)]).toEqual([text, true]);
      if (sub) expect([text, names.get(command).has(sub)]).toEqual([text, true]);
    }
    for (const adminOnly of ['/memory ', '/engage']) expect(welcome).not.toContain(adminOnly);
  });

  test('the commands it offers are ones a member can run (not hidden behind a permission)', () => {
    for (const name of ['mymemory', 'forgetme', 'quiet']) {
      const { data } = require(`../commands/${name}`);
      expect([name, data.default_member_permissions ?? null]).toEqual([name, null]);
    }
  });

  test('says /quiet does not stop him answering when mentioned (it does not)', () => {
    expect(welcome).toContain('I still answer when you mention me');
  });

  test('fits in a Discord message, whatever the server is called', () => {
    const worst = 'W'.repeat(500);
    for (const reminderFlag of [false, true]) {
      const text = notice.noticeText({ serverName: worst, reminder: reminderFlag });
      expect(text.length).toBeLessThan(notice.MAX_MESSAGE_CHARS - notice.STOPPED_TEXT.length - 10);   // with room for the confirmation to be added
    }
    expect(welcome.length).toBeGreaterThan(500);   // not vacuous: it is a real notice
  });

  test('has no link, no ping and no hidden characters of its own', () => {
    for (const text of [welcome, reminder]) {
      expect(text).not.toMatch(/https?:|www\./i);
      expect(text).not.toMatch(/@everyone|@here|<@/);
      const hidden = [...text].filter((ch) => ch !== '\n' && /[\p{Cc}\p{Cf}]/u.test(ch));
      expect(hidden).toEqual([]);
    }
  });
});

describe('the server\'s name in a notice', () => {
  test.each([
    ['an ordinary name', 'The Mill', '`The Mill`'],
    ['a backtick, which could end the code span', 'a`b', '`a\'b`'],
    ['line breaks and tabs', 'one\ntwo\r\n\tthree', '`one two three`'],
    ['runs of spaces', '  a    b  ', '`a b`'],
    ['no name', undefined, 'this server'],
    ['an empty name', '', 'this server'],
    ['a name of spaces', '   ', 'this server'],
    ['a name of nothing but hidden characters', `${ZERO_WIDTH}${RTL_OVERRIDE}`, 'this server'],
    ['a name that is not text', 42, '`42`'],
    ['a private-use character', `a${String.fromCharCode(0xe000)}b`, '`a b`'],
  ])('%s', (_name, input, expected) => {
    expect(notice.serverLabel(input)).toBe(expected);
  });

  test('hidden and direction-changing characters are taken out', () => {
    const label = notice.serverLabel(`Evil${RTL_OVERRIDE}${ZERO_WIDTH}Name`);
    expect(label).toBe('`Evil Name`');
    expect(label).not.toContain(RTL_OVERRIDE);
    expect(label).not.toContain(ZERO_WIDTH);
  });

  test.each([
    ['a link', '[click](http://evil.example)'],
    ['a ping', '@everyone <@123456789012345678>'],
    ['formatting', '**bold** ||spoiler|| ~~strike~~'],
    ['a code fence', '```js\nalert(1)\n```'],
  ])('%s stays inside the code span, which Discord shows as plain text', (_name, name) => {
    const label = notice.serverLabel(name);
    expect(label.startsWith('`') && label.endsWith('`')).toBe(true);
    expect(label.slice(1, -1)).not.toContain('`');
  });

  test('a long name is cut, with a mark, at the limit, and never in the middle of a character', () => {
    const long = notice.serverLabel('a'.repeat(200));
    expect([...long.slice(1, -1)]).toHaveLength(notice.MAX_NAME_CHARS);
    expect(long.endsWith('…`')).toBe(true);
    const emoji = String.fromCodePoint(0x1f600);
    const cut = notice.serverLabel(emoji.repeat(100));
    expect(cut.slice(1, -1)).toBe(`${emoji.repeat(notice.MAX_NAME_CHARS - 1)}…`);
    expect(notice.serverLabel('b'.repeat(notice.MAX_NAME_CHARS))).toBe(`\`${'b'.repeat(notice.MAX_NAME_CHARS)}\``);   // exactly the limit is not cut
  });
});

describe('the message and its button', () => {
  const payload = notice.noticePayload({ serverName: 'The Mill', reminder: false });

  test('mentions nobody, shows no link preview, and has one button that stops the reminders', () => {
    expect(payload.allowedMentions).toEqual({ parse: [] });
    expect(payload.flags).toBe(MessageFlags.SuppressEmbeds);
    expect(payload.content).toBe(notice.noticeText({ serverName: 'The Mill', reminder: false }));
    const rows = payload.components.map((row) => row.toJSON());
    expect(rows).toHaveLength(1);
    expect(rows[0].components).toHaveLength(1);
    expect(rows[0].components[0]).toMatchObject({ custom_id: notice.STOP_ID, label: 'Don\'t remind me again', style: ButtonStyle.Secondary });
  });

  test('the reminder is the reminder text', () => {
    expect(notice.noticePayload({ serverName: 'The Mill', reminder: true }).content).toContain('A reminder');
  });

  test('only the notice\'s own button is recognised', () => {
    const button = (customId) => ({ isButton: () => true, customId });
    expect(notice.isStopButton(button(notice.STOP_ID))).toBe(true);
    expect(notice.isStopButton(button('something-else'))).toBe(false);
    expect(notice.isStopButton({ isButton: () => false, customId: notice.STOP_ID })).toBe(false);
    expect(notice.isStopButton({ customId: notice.STOP_ID })).toBe(false);
    expect(notice.isStopButton(null)).toBe(false);
    expect(notice.isStopButton(undefined)).toBe(false);
  });
});

describe('pressing "Don\'t remind me again"', () => {
  const press = (userId, content = 'The notice.') => ({
    user: { id: userId },
    message: { content },
    update: jest.fn(async () => {}),
    reply: jest.fn(async () => {}),
  });

  test('stops their reminders in every server, takes the button off, and keeps what the message said', async () => {
    const w = world();
    w.memory.setOn(OTHER_GUILD, true);
    w.memory.noteNotice(GUILD, ALEX);
    w.memory.noteNotice(OTHER_GUILD, ALEX);
    w.memory.noteNotice(GUILD, BO);
    const interaction = press(ALEX, 'The notice text.');
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update).toHaveBeenCalledWith({ content: `The notice text.\n\n${notice.STOPPED_TEXT}`, components: [] });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(w.memory.noticeFor(GUILD, ALEX).notice.stop).toBe(true);
    expect(w.memory.noticeFor(OTHER_GUILD, ALEX).notice.stop).toBe(true);
    expect(w.memory.noticeFor(GUILD, BO).notice.stop).toBe(false);
  });

  test('works whatever the switches say', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    gate = false;
    w.memory.setOn(GUILD, false);
    const interaction = press(ALEX);
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update).toHaveBeenCalled();
    expect(w.memory.noticeFor(GUILD, ALEX).notice.stop).toBe(true);
  });

  test.each([
    ['a server could not be changed', { changed: 0, failed: 1, listFailed: false }],
    ['the folder could not be listed', { changed: 1, failed: 0, listFailed: true }],
  ])('when %s, they are told, and the button stays', async (_name, result) => {
    const interaction = press(ALEX);
    await notice.handleStopButton(interaction, { memory: { stopReminders: () => result }, log });
    expect(interaction.reply).toHaveBeenCalledWith({ content: notice.NOT_STOPPED_TEXT });
    expect(interaction.update).not.toHaveBeenCalled();
  });

  test('when the store throws, it is logged (without the person), and they are told', async () => {
    const interaction = press(ALEX);
    const boom = { stopReminders: () => { throw new Error('disk on fire'); } };
    await notice.handleStopButton(interaction, { memory: boom, log });
    expect(interaction.reply).toHaveBeenCalledWith({ content: notice.NOT_STOPPED_TEXT });
    expect(log.error).toHaveBeenCalledWith(expect.any(String), 'disk on fire');
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(ALEX);
  });

  test('a message too long to add to is replaced by the confirmation alone', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    const interaction = press(ALEX, 'x'.repeat(notice.MAX_MESSAGE_CHARS - 10));
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update).toHaveBeenCalledWith({ content: notice.STOPPED_TEXT, components: [] });
  });

  test('a message of exactly the right length is added to', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    const room = notice.MAX_MESSAGE_CHARS - notice.STOPPED_TEXT.length - 2;
    const interaction = press(ALEX, 'x'.repeat(room));
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update.mock.calls[0][0].content).toHaveLength(notice.MAX_MESSAGE_CHARS);
  });

  test('a message with no text is answered with the confirmation', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    const interaction = { user: { id: ALEX }, update: jest.fn(async () => {}), reply: jest.fn() };
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update.mock.calls[0][0].content.trim()).toBe(notice.STOPPED_TEXT);
  });

  test('a person with nothing recorded is told there is nothing to stop, not that it is done', async () => {
    const w = world();
    const interaction = press(CY);
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update).toHaveBeenCalledWith({ content: `The notice.\n\n${notice.NOTHING_TO_STOP_TEXT}`, components: [] });
    expect(notice.NOTHING_TO_STOP_TEXT).toContain('/forgetme');
    expect(notice.NOTHING_TO_STOP_TEXT).not.toContain('Done');
    expect(notice.NOTHING_TO_STOP_TEXT).toContain(`every ${REMIND_DAYS} days`);      // the next one is not the only one
    expect(notice.NOTHING_TO_STOP_TEXT).not.toContain('once');
    expect(w.memory.noticeFor(GUILD, CY)).toEqual({ ok: true, notice: null });     // and no record is made to keep a promise nothing could keep
  });

  test('someone who ran /quiet is not told to run it: it deletes their records, so nothing is held, and running it again would undo it', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    w.memory.forgetMember(ALEX);                                    // what /quiet does to their records
    const interaction = press(ALEX);
    await notice.handleStopButton(interaction, { memory: w.memory, isOptedOut: (id) => id === ALEX, log });
    const said = interaction.update.mock.calls[0][0].content;
    expect(said).toBe(`The notice.\n\n${notice.NOTHING_TO_STOP_OPTED_OUT_TEXT}`);
    expect(said).not.toContain(notice.NOTHING_TO_STOP_TEXT);
    expect(notice.NOTHING_TO_STOP_OPTED_OUT_TEXT).toMatch(/again would undo that/);
    const other = press(CY);                                       // and someone who has not opted out is told as before
    await notice.handleStopButton(other, { memory: w.memory, isOptedOut: (id) => id === ALEX, log });
    expect(other.update.mock.calls[0][0].content).toContain(notice.NOTHING_TO_STOP_TEXT);
  });

  test('a person who has opted out but whose record is held is told it is done, as before', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    const interaction = press(ALEX);
    await notice.handleStopButton(interaction, { memory: w.memory, isOptedOut: () => true, log });
    expect(interaction.update.mock.calls[0][0].content).toContain(notice.STOPPED_TEXT);
  });

  test('the same for someone who ran /forgetme after the notice, which deleted their record', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    w.memory.forgetMember(ALEX);
    const interaction = press(ALEX);
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update.mock.calls[0][0].content).toContain(notice.NOTHING_TO_STOP_TEXT);
  });

  test('someone who had stopped already is told it is done, as the record says so', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    w.memory.stopReminders(ALEX);
    const interaction = press(ALEX);
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update.mock.calls[0][0].content).toContain(notice.STOPPED_TEXT);
  });
});

describe('who is queued for a notice', () => {
  test('a member who joins a server with memory on, who was never told', () => {
    const w = world();
    w.notifier.onMemberAdd(w.person(ALEX));
    expect(w.notifier.status()).toEqual({ waiting: 1 });
  });

  test.each([
    ['the operator switch is off', (w) => { gate = false; return w.person(ALEX); }],
    ['memory is off for the server', (w) => { w.memory.setOn(GUILD, false); return w.person(ALEX); }],
    ['memory was never switched on for the server', (w) => { w.memory.drop(GUILD); return w.person(ALEX); }],
    ['they are a bot', (w) => w.person(ALEX, { user: { bot: true } })],
    ['they have not passed the server\'s screening', (w) => w.person(ALEX, { pending: true })],
    ['they have opted out with /quiet', (w) => { optedOut.add(ALEX); return w.person(ALEX); }],
    ['they have no id', (w) => w.person(undefined)],
    ['they are told already, recently', (w) => { w.memory.noteNotice(GUILD, ALEX); clock += REMIND_MS - 1; return w.person(ALEX); }],
    ['they asked not to be reminded, however long ago', (w) => { w.memory.noteNotice(GUILD, ALEX); w.memory.stopReminders(ALEX); clock += 5 * REMIND_MS; return w.person(ALEX); }],
    ['the server\'s file cannot be read', (w) => { w.memory.noticeFor = () => ({ ok: false, reason: 'unavailable' }); return w.person(ALEX); }],
    ['nothing is a member at all', () => null],
  ])('nobody is queued when %s', (_name, setup) => {
    const w = world();
    w.notifier.onMemberAdd(setup(w));
    expect(w.notifier.status()).toEqual({ waiting: 0 });
  });

  describe('the notifier\'s own switch, separately from the store\'s (each is checked, so neither relies on the other)', () => {
    const switchedOff = (w) => createNotifier({ client: w.client, memory: w.memory, isOptedOut: () => false, enabled: () => false, now: () => clock, log });

    test('a join is not queued', async () => {
      const w = world();
      const off = switchedOff(w);
      const member = w.person(ALEX);
      off.onMemberAdd(member);
      expect(off.status()).toEqual({ waiting: 0 });
      expect(await off.tick()).toBeNull();
      expect(member.send).not.toHaveBeenCalled();
    });

    test('reminders that are due are not looked for', () => {
      const w = world();
      w.memory.noteNotice(GUILD, ALEX);
      clock += REMIND_MS;
      expect(w.memory.dueNotices({ limit: 5 })).toHaveLength(1);              // the store itself would hand it over
      const off = switchedOff(w);
      expect(off.remindDue()).toBe(0);
      expect(off.status()).toEqual({ waiting: 0 });
    });

    test('and nothing already queued is sent', async () => {
      const w = world();
      const flipped = { on: true };
      const sometimes = createNotifier({ client: w.client, memory: w.memory, isOptedOut: () => false, enabled: () => flipped.on, now: () => clock, log });
      const member = w.person(ALEX);
      sometimes.onMemberAdd(member);
      expect(sometimes.status()).toEqual({ waiting: 1 });
      flipped.on = false;
      expect(await sometimes.tick()).toBe('not-needed');
      expect(member.send).not.toHaveBeenCalled();
      expect(w.memory.noticeFor(GUILD, ALEX).notice).toBeNull();
    });
  });

  test('a member who rejoins after the reminder is due is queued again', () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    clock += REMIND_MS;
    w.notifier.onMemberAdd(w.person(ALEX));
    expect(w.notifier.status()).toEqual({ waiting: 1 });
  });

  test('the same member twice is queued once', () => {
    const w = world();
    const member = w.person(ALEX);
    w.notifier.onMemberAdd(member);
    w.notifier.onMemberAdd(member);
    expect(w.notifier.status()).toEqual({ waiting: 1 });
  });

  test('a member of a server is told by its guildId when the member has no guild object', () => {
    const w = world();
    const member = w.person(ALEX);
    delete member.guild;
    member.guildId = GUILD;
    w.notifier.onMemberAdd(member);
    expect(w.notifier.status()).toEqual({ waiting: 1 });
  });

  test('anything that goes wrong is logged without the person, and does not escape', () => {
    const w = world();
    w.memory.isOn = () => { throw new Error('store exploded'); };
    expect(() => w.notifier.onMemberAdd(w.person(ALEX))).not.toThrow();
    expect(log.error).toHaveBeenCalledWith(expect.any(String), 'store exploded');
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(ALEX);
  });

  test('what is logged for it says "a member", as it may be one seen after a restart as well as one who has just joined', () => {
    const joined = world();
    joined.memory.isOn = () => { throw new Error('store exploded'); };
    joined.notifier.onMemberAdd(joined.person(ALEX));
    expect(log.error).toHaveBeenLastCalledWith('[Memory] Could not take note of a member:', 'store exploded');

    const late = world();
    late.memory.isOn = () => { throw new Error('store exploded'); };
    late.notifier.onMemberUpdate(null, late.person(BO, { joinedTimestamp: clock - 60_000 }));
    expect(log.error).toHaveBeenLastCalledWith('[Memory] Could not take note of a member:', 'store exploded');
    expect(log.error).toHaveBeenCalledTimes(2);
  });

  test('who is wanted is decided in one place, before and after the wait: with the switch off, memory off for the server, or the member opted out, nobody is queued', () => {
    const w = world();
    gate = false;
    w.notifier.onMemberAdd(w.person(ALEX));
    gate = true;
    optedOut.add(BO);
    w.notifier.onMemberAdd(w.person(BO));
    const off = world({ memoryOn: false });
    off.notifier.onMemberAdd(off.person(CY));
    expect([w, off].map((x) => x.notifier.status().waiting)).toEqual([0, 0]);
    w.notifier.onMemberAdd(w.person(CY));
    expect(w.notifier.status().waiting).toBe(1);
  });

  test('someone who passes the screening is queued, and no other change of a member is', () => {
    const w = world();
    w.notifier.onMemberUpdate(w.person(ALEX, { pending: true }), w.person(ALEX, { pending: false }));
    expect(w.notifier.status()).toEqual({ waiting: 1 });
    for (const [before, after] of [[false, false], [true, true], [false, true], [undefined, false], [true, undefined]]) {
      const other = world();
      other.notifier.onMemberUpdate(other.person(BO, { pending: before }), other.person(BO, { pending: after }));
      expect([before, after, other.notifier.status().waiting]).toEqual([before, after, 0]);
    }
    expect(() => world().notifier.onMemberUpdate(undefined, undefined)).not.toThrow();
  });

  test('the queue holds a limited number, and says so once', () => {
    const w = world();
    for (let i = 0; i < notice.MAX_QUEUE + 5; i++) w.notifier.onMemberAdd(w.person(`2${String(i).padStart(17, '0')}`));
    expect(w.notifier.status()).toEqual({ waiting: notice.MAX_QUEUE });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toContain(String(notice.MAX_QUEUE));
  });
});

describe('a member seen after a restart, when nothing is known of what came before', () => {
  // After a restart discord.js has no record of who was held back by the screening, so a member who passes it is reported with no
  // "before" at all (or a partial one, whose `pending` is null). Such a member is told only if they are new (see RECENT_JOIN_MS).
  const HOUR = 60 * 60_000;
  const waiting = (w) => w.notifier.status().waiting;
  /** Alex, who joined an hour ago unless told otherwise, is reported by Discord as no longer held back, with nothing known before. */
  const seenLate = (w, over = {}, before = null) => {
    const member = w.person(ALEX, { joinedTimestamp: clock - HOUR, ...over });
    w.notifier.onMemberUpdate(before, member);
    return member;
  };

  describe('who is told: only a newcomer', () => {
    test('someone who joined recently and was never told is queued, and sent the first notice, not a reminder', async () => {
      const w = world();
      const member = seenLate(w);
      expect(waiting(w)).toBe(1);
      expect(await w.notifier.tick()).toBe('sent');
      expect(member.send).toHaveBeenCalledTimes(1);
      expect(member.send.mock.calls[0][0].content).toContain('Welcome to `The Mill`');
      expect(w.memory.noticeFor(GUILD, ALEX).notice).toEqual({ at: clock, stop: false });
    });

    test.each([
      ['no earlier member at all (null)', null],
      ['nothing (undefined)', undefined],
      ['a partial member, that knows nothing', { pending: null, joinedTimestamp: null, partial: true }],
      ['a member whose screening status was never set', {}],
    ])('whatever came before is missing: %s', (_name, before) => {
      const w = world();
      seenLate(w, {}, before);
      expect(waiting(w)).toBe(1);
    });

    test('the window is the last RECENT_JOIN_DAYS days: the last moment of it counts, a millisecond later does not', () => {
      const edge = world();
      seenLate(edge, { joinedTimestamp: clock - RECENT_JOIN_MS });
      expect(waiting(edge)).toBe(1);
      const past = world();
      seenLate(past, { joinedTimestamp: clock - RECENT_JOIN_MS - 1 });
      expect(waiting(past)).toBe(0);
    });

    test('the window is "a few days at most": at least a day, at most a week, and counted from its own number of days', () => {
      expect(Number.isInteger(RECENT_JOIN_DAYS)).toBe(true);
      expect(RECENT_JOIN_DAYS).toBeGreaterThanOrEqual(1);
      expect(RECENT_JOIN_DAYS).toBeLessThanOrEqual(7);
      expect(RECENT_JOIN_MS).toBe(RECENT_JOIN_DAYS * DAY);
    });

    test.each([
      ['a month ago', 30 * DAY],
      ['more than a year ago', 400 * DAY],
    ])('a long-standing member (joined %s) who is given a role or a nickname is not told', (_name, ago) => {
      const w = world();
      seenLate(w, { joinedTimestamp: clock - ago });
      expect(waiting(w)).toBe(0);
    });

    test.each([
      ['null (a partial member has none)', () => null],
      ['undefined', () => undefined],
      ['not a number', () => Number.NaN],
      ['infinite', () => Number.POSITIVE_INFINITY],
      ['a string that looks like a time (the right time, but as text)', (now) => String(now - HOUR)],
      ['a date object', (now) => new Date(now - HOUR)],
    ])('a member whose join time is not known is not told, and nothing is guessed: %s', (_name, joinTime) => {
      const w = world();
      seenLate(w, { joinedTimestamp: joinTime(clock) });   // built here, not in the table: the clock is set before each test, not before they are listed
      expect(waiting(w)).toBe(0);
      expect(log.error).not.toHaveBeenCalled();
    });

    test('a join time a little ahead of this machine\'s clock is believed, one far ahead of it is not', () => {
      const slightly = world();
      seenLate(slightly, { joinedTimestamp: clock + 60_000 });
      expect(waiting(slightly)).toBe(1);
      const far = world();
      seenLate(far, { joinedTimestamp: clock + DAY });
      expect(waiting(far)).toBe(0);
    });

    test('a bot is not told', () => {
      const w = world();
      seenLate(w, { user: { bot: true } });
      expect(waiting(w)).toBe(0);
    });

    test.each([
      ['still held back by the screening', { pending: true }],
      ['held back, with the status not known', { pending: null }],
      ['no id', { id: undefined }],
    ])('and nor is someone who is %s', (_name, over) => {
      const w = world();
      seenLate(w, over);
      expect(waiting(w)).toBe(0);
    });

    test('a missing member does not throw', () => {
      const w = world();
      expect(() => { w.notifier.onMemberUpdate(null, null); w.notifier.onMemberUpdate(null, undefined); w.notifier.onMemberUpdate(); }).not.toThrow();
      expect(waiting(w)).toBe(0);
    });
  });

  describe('who is not told: whoever has a record already', () => {
    test('someone told recently', () => {
      const w = world();
      w.memory.noteNotice(GUILD, ALEX);
      seenLate(w);
      expect(waiting(w)).toBe(0);
    });

    test('someone whose reminder is due is not sent it this way (that is for a rejoin, and for the look at due reminders), though a rejoin is', () => {
      const w = world();
      w.memory.noteNotice(GUILD, ALEX);
      clock += REMIND_MS;
      const member = seenLate(w);
      expect(waiting(w)).toBe(0);
      w.notifier.onMemberAdd(member);
      expect(waiting(w)).toBe(1);
    });

    test('someone who asked not to be reminded', () => {
      const w = world();
      w.memory.noteNotice(GUILD, ALEX);
      w.memory.stopReminders(ALEX);
      clock += 5 * REMIND_MS;
      seenLate(w);
      expect(waiting(w)).toBe(0);
    });

    test('a server whose file cannot be read', () => {
      const w = world();
      w.memory.noticeFor = () => ({ ok: false, reason: 'unavailable' });
      seenLate(w);
      expect(waiting(w)).toBe(0);
    });
  });

  describe('the same rules as every other notice (it is the same path)', () => {
    test.each([
      ['the operator switch is off', (w) => { gate = false; }],
      ['memory is off for the server', (w) => { w.memory.setOn(GUILD, false); }],
      ['they opted out with /quiet', () => { optedOut.add(ALEX); }],
    ])('nobody is queued when %s', (_name, change) => {
      const w = world();
      change(w);
      seenLate(w);
      expect(waiting(w)).toBe(0);
    });

    test.each([
      ['the operator switch went off', () => { gate = false; }],
      ['memory was switched off for the server', (w) => { w.memory.setOn(GUILD, false); }],
      ['they opted out', () => { optedOut.add(ALEX); }],
      ['they were told in the meantime', (w) => { w.memory.noteNotice(GUILD, ALEX); }],
    ])('it is checked again when its turn comes: %s', async (_name, change) => {
      const w = world();
      const member = seenLate(w);
      expect(waiting(w)).toBe(1);
      change(w);
      expect(await w.notifier.tick()).toBe('not-needed');
      expect(member.send).not.toHaveBeenCalled();
    });

    test('someone who opted out while the notice was being sent has no record made of them', async () => {
      const w = world();
      seenLate(w, { send: jest.fn(async () => { optedOut.add(ALEX); }) });
      expect(await w.notifier.tick()).toBe('sent');
      expect(w.memory.noticeFor(GUILD, ALEX)).toEqual({ ok: true, notice: null });
    });

    test('someone who asked, in another server, not to be reminded is sent this one without a promise of reminders or a button', async () => {
      const w = world();
      w.memory.setOn(OTHER_GUILD, true);
      w.memory.noteNotice(OTHER_GUILD, ALEX);
      w.memory.stopReminders(ALEX);
      const member = seenLate(w);
      expect(await w.notifier.tick()).toBe('sent');
      const [payload] = member.send.mock.calls[0];
      expect(payload.content).toContain('You asked me, in another server, not to remind you');
      expect(payload.components).toEqual([]);
    });

    test('someone who has left by the time their turn comes is not sent anything, and nothing is recorded', async () => {
      const w = world();
      const member = seenLate(w);
      w.guild.members.cache.delete(ALEX);
      expect(await w.notifier.tick()).toBe('gone');
      expect(member.send).not.toHaveBeenCalled();
      expect(w.memory.noticeFor(GUILD, ALEX)).toEqual({ ok: true, notice: null });
    });

    test('the one queue: the same member queued twice, or by a join and by this, waits once', async () => {
      const w = world();
      const member = seenLate(w);
      w.notifier.onMemberUpdate(null, member);
      w.notifier.onMemberAdd(member);
      expect(waiting(w)).toBe(1);
      expect(await w.notifier.tick()).toBe('sent');
      expect(await w.notifier.tick()).toBeNull();
      expect(member.send).toHaveBeenCalledTimes(1);
    });

    test('the queue\'s limit applies to them too', () => {
      const w = world();
      for (let i = 0; i < notice.MAX_QUEUE + 5; i++) {
        const id = `2${String(i).padStart(17, '0')}`;
        w.notifier.onMemberUpdate(null, w.person(id, { joinedTimestamp: clock - HOUR }));
      }
      expect(waiting(w)).toBe(notice.MAX_QUEUE);
    });

    test('anything that goes wrong is logged without the person, and does not escape', () => {
      const w = world();
      w.memory.isOn = () => { throw new Error('store exploded'); };
      expect(() => seenLate(w)).not.toThrow();
      expect(log.error).toHaveBeenCalledWith(expect.any(String), 'store exploded');
      expect(JSON.stringify(log.error.mock.calls)).not.toContain(ALEX);
    });
  });

  describe('a member whose earlier state is known is not taken for a newcomer by this', () => {
    test('held back before, and not now: they have just passed it, however long ago they joined (as before)', () => {
      const w = world();
      seenLate(w, { joinedTimestamp: clock - 400 * DAY }, { pending: true });
      expect(waiting(w)).toBe(1);
    });

    test('not held back before, and not now: a role or a nickname changed, so nobody is queued, though they are recent and unrecorded', () => {
      const w = world();
      seenLate(w, {}, { pending: false });
      expect(waiting(w)).toBe(0);
    });

    test.each([
      ['held back before and still', { pending: true }, { pending: true }],
      ['not held back before, held back now', { pending: false }, { pending: true }],
    ])('%s', (_name, before, after) => {
      const w = world();
      seenLate(w, after, before);
      expect(waiting(w)).toBe(0);
    });
  });

  describe('Discord reports every role and nickname change of every member: that must stay cheap and quiet, and must never send twice', () => {
    test('a change that is no pass of the screening reads no store and logs nothing, for a known member and for a long-standing one', () => {
      const w = world();
      const noticeFor = jest.spyOn(w.memory, 'noticeFor');
      const isOn = jest.spyOn(w.memory, 'isOn');
      const recent = w.person(ALEX, { joinedTimestamp: clock - HOUR });
      const veteran = w.person(BO, { joinedTimestamp: clock - 400 * DAY });
      for (let i = 0; i < 100; i++) {
        w.notifier.onMemberUpdate({ pending: false }, recent);   // a role change of someone the bot has seen
        w.notifier.onMemberUpdate(null, veteran);                // a role change of someone it has not, who has been here for ever
        w.notifier.onMemberUpdate({ pending: false }, veteran);
      }
      expect(noticeFor).not.toHaveBeenCalled();
      expect(isOn).not.toHaveBeenCalled();
      expect([log.log, log.warn, log.error].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
      expect(waiting(w)).toBe(0);
    });

    test('a member who was told is not told again by any number of later changes, seen with nothing known before or with a partial member', async () => {
      const w = world();
      const member = seenLate(w);
      expect(await w.notifier.tick()).toBe('sent');
      for (let i = 0; i < 20; i++) {
        clock += 60_000;
        w.notifier.onMemberUpdate(i % 2 ? null : { pending: null, joinedTimestamp: null }, member);
      }
      expect(waiting(w)).toBe(0);
      expect(await w.notifier.tick()).toBeNull();
      expect(member.send).toHaveBeenCalledTimes(1);
    });

    test('nor when the record of it could not be saved: this process remembers that it tried', async () => {
      const w = world();
      jest.spyOn(w.memory, 'noteNotice').mockReturnValue({ ok: false, reason: 'unavailable' });
      const member = seenLate(w);
      expect(await w.notifier.tick()).toBe('sent');
      for (let i = 0; i < 5; i++) w.notifier.onMemberUpdate(null, member);
      expect(waiting(w)).toBe(0);
      expect(await w.notifier.tick()).toBeNull();
      expect(member.send).toHaveBeenCalledTimes(1);
    });

    test('nor when a message that was closed to them counted as told', async () => {
      const w = world();
      const member = seenLate(w, { send: jest.fn(async () => { throw apiError(DM_CLOSED); }) });
      expect(await w.notifier.tick()).toBe('closed');
      w.notifier.onMemberUpdate(null, member);
      expect(waiting(w)).toBe(0);
      expect(member.send).toHaveBeenCalledTimes(1);
    });

    test('nor when they were sent the notice as they joined, and the bot restarted since', async () => {
      const w = world();
      const member = w.person(ALEX, { joinedTimestamp: clock - HOUR });
      expect(await joined(w, member)).toBe('sent');
      w.notifier.onMemberUpdate(null, member);
      expect(waiting(w)).toBe(0);
      expect(member.send).toHaveBeenCalledTimes(1);
    });
  });
});

describe('sending a notice', () => {
  test('a new member is sent the welcome, with the button, and the time is noted', async () => {
    const w = world();
    const member = w.person(ALEX);
    expect(await joined(w, member)).toBe('sent');
    expect(member.send).toHaveBeenCalledTimes(1);
    expect(member.send).toHaveBeenCalledWith(expect.objectContaining({
      content: notice.noticeText({ serverName: 'The Mill', reminder: false }),
      allowedMentions: { parse: [] },
      flags: MessageFlags.SuppressEmbeds,
    }));
    expect(member.send.mock.calls[0][0].components[0].toJSON().components[0].custom_id).toBe(notice.STOP_ID);
    expect(w.memory.noticeFor(GUILD, ALEX).notice).toEqual({ at: clock, stop: false });
    expect(w.notifier.status()).toEqual({ waiting: 0 });
    expect(await w.notifier.tick()).toBeNull();
  });

  test('they are not sent it again when they rejoin soon, and are sent the reminder when the time is up', async () => {
    const w = world();
    await joined(w, w.person(ALEX));
    const again = w.person(ALEX);
    clock += REMIND_MS - 1;
    w.notifier.onMemberAdd(again);
    expect(w.notifier.status().waiting).toBe(0);
    clock += 1;
    expect(await joined(w, again)).toBe('sent');
    expect(again.send.mock.calls[0][0].content).toContain('A reminder about memory in `The Mill`');
    expect(w.memory.noticeFor(GUILD, ALEX).notice.at).toBe(clock);
  });

  test('one at a time, in the order they joined', async () => {
    const w = world();
    const members = [ALEX, BO, CY].map((id) => w.person(id));
    members.forEach((m) => w.notifier.onMemberAdd(m));
    const order = [];
    members.forEach((m) => m.send.mockImplementation(async () => { order.push(m.id); }));
    expect([await w.notifier.tick(), await w.notifier.tick(), await w.notifier.tick(), await w.notifier.tick()]).toEqual(['sent', 'sent', 'sent', null]);
    expect(order).toEqual([ALEX, BO, CY]);
  });

  test('a tick while another notice is being sent does nothing, and nothing is lost', async () => {
    const w = world();
    let finish;
    const slow = w.person(ALEX, { send: jest.fn(() => new Promise((resolve) => { finish = resolve; })) });
    const next = w.person(BO);
    w.notifier.onMemberAdd(slow);
    w.notifier.onMemberAdd(next);
    const first = w.notifier.tick();
    expect(await w.notifier.tick()).toBe('busy');
    expect(next.send).not.toHaveBeenCalled();
    finish();
    expect(await first).toBe('sent');
    expect(await w.notifier.tick()).toBe('sent');
    expect(next.send).toHaveBeenCalledTimes(1);
  });

  test('messages that are closed: counted as told, and not complained about', async () => {
    const w = world();
    const member = w.person(ALEX, { send: jest.fn(async () => { throw apiError(DM_CLOSED, 'Cannot send messages to this user'); }) });
    expect(await joined(w, member)).toBe('closed');
    expect(w.memory.noticeFor(GUILD, ALEX).notice).toEqual({ at: clock, stop: false });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  test('any other failure to send: counted as told, and complained about once an hour, without the person', async () => {
    const w = world();
    const failing = (id) => w.person(id, { send: jest.fn(async () => { throw apiError(500, 'Internal Server Error\nstack trace here'); }) });
    expect(await joined(w, failing(ALEX))).toBe('failed');
    expect(await joined(w, failing(BO))).toBe('failed');
    expect(w.memory.noticeFor(GUILD, ALEX).notice).not.toBeNull();
    expect(log.warn).toHaveBeenCalledTimes(1);
    const said = String(log.warn.mock.calls[0][0]);
    expect(said).toContain(GUILD);
    expect(said).toContain('Internal Server Error');
    expect(said).not.toContain('stack trace');
    expect(said).not.toContain(ALEX);
    clock += 61 * 60_000;
    expect(await joined(w, failing(CY))).toBe('failed');
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  test('when the time cannot be noted, that is logged, and the notice still counts as sent', async () => {
    const w = world();
    w.memory.noteNotice = () => ({ ok: false, reason: 'unavailable' });
    expect(await joined(w, w.person(ALEX))).toBe('sent');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0][0])).toContain('could not note');
  });

  describe('it is checked again when its turn comes, since a lot can change while one waits', () => {
    test.each([
      ['the operator switch went off', (w) => { gate = false; }],
      ['memory was switched off for the server', (w) => { w.memory.setOn(GUILD, false); }],
      ['the member opted out', () => { optedOut.add(ALEX); }],
      ['they were told in the meantime', (w) => { w.memory.noteNotice(GUILD, ALEX); }],
      ['they are a bot after all', (w, member) => { member.user.bot = true; }],
      ['they are held back by screening again', (w, member) => { member.pending = true; }],
    ])('%s', async (_name, change) => {
      const w = world();
      const member = w.person(ALEX);
      w.notifier.onMemberAdd(member);
      change(w, member);
      expect(await w.notifier.tick()).toBe('not-needed');
      expect(member.send).not.toHaveBeenCalled();
    });

    test('the server is gone', async () => {
      const w = world();
      const member = w.person(ALEX);
      w.notifier.onMemberAdd(member);
      w.client.guilds.cache.clear();
      expect(await w.notifier.tick()).toBe('no-server');
      expect(member.send).not.toHaveBeenCalled();
    });

    test('the server\'s file cannot be read', async () => {
      const w = world();
      const member = w.person(ALEX);
      w.notifier.onMemberAdd(member);
      w.memory.noticeFor = () => ({ ok: false, reason: 'unavailable' });
      expect(await w.notifier.tick()).toBe('unavailable');
      expect(member.send).not.toHaveBeenCalled();
    });

    test('something unexpected is logged and does not stop the queue', async () => {
      const w = world();
      const first = w.person(ALEX);
      const second = w.person(BO);
      w.notifier.onMemberAdd(first);
      w.notifier.onMemberAdd(second);
      const real = w.memory.isOn;
      w.memory.isOn = (id) => { w.memory.isOn = real; throw new Error('store exploded'); };
      expect(await w.notifier.tick()).toBe('failed');
      expect(log.error).toHaveBeenCalledWith(expect.any(String), 'store exploded');
      expect(await w.notifier.tick()).toBe('sent');
      expect(second.send).toHaveBeenCalledTimes(1);
    });
  });
});

describe('reminders', () => {
  /** A member told long enough ago to be due a reminder, and whom the server can look up. */
  function dueMember(w, id = ALEX) {
    w.memory.noteNotice(GUILD, id);
    return w.known(id);
  }

  test('nobody is queued before 90 days; then those due are, and the reminder is sent and noted', async () => {
    const w = world();
    const member = dueMember(w);
    clock += REMIND_MS - 1;
    expect(w.notifier.remindDue()).toBe(0);
    clock += 1;
    expect(w.notifier.remindDue()).toBe(1);
    expect(w.notifier.remindDue()).toBe(0);   // already waiting
    expect(await w.notifier.tick()).toBe('sent');
    expect(member.send.mock.calls[0][0].content).toContain('A reminder about memory in `The Mill`');
    expect(w.memory.noticeFor(GUILD, ALEX).notice.at).toBe(clock);
    expect(w.notifier.remindDue()).toBe(0);   // told again: not due for another 90 days
    expect(w.guild.members.fetch).toHaveBeenCalledTimes(1);
  });

  test('a member this process already knows is not looked up', async () => {
    const w = world();
    const member = dueMember(w);
    w.guild.members.cache.set(ALEX, member);
    clock += REMIND_MS;
    w.notifier.remindDue();
    expect(await w.notifier.tick()).toBe('sent');
    expect(w.guild.members.fetch).not.toHaveBeenCalled();
  });

  test('not those who asked to stop, nor where memory is off, nor when the operator switch is off, nor opted-out members', async () => {
    const w = world();
    dueMember(w, ALEX);
    dueMember(w, BO);
    dueMember(w, CY);
    w.memory.stopReminders(ALEX);
    optedOut.add(BO);
    clock += REMIND_MS;
    expect(w.notifier.remindDue()).toBe(2);   // BO is checked when their turn comes, which is when the opt-out matters
    expect([await w.notifier.tick(), await w.notifier.tick()].sort()).toEqual(['not-needed', 'sent']);

    clock += REMIND_MS;                       // BO and CY are due again; ALEX still asked to stop
    w.memory.setOn(GUILD, false);
    expect(w.notifier.remindDue()).toBe(0);
    w.memory.setOn(GUILD, true);
    gate = false;
    expect(w.notifier.remindDue()).toBe(0);
    gate = true;
    expect(w.notifier.remindDue()).toBe(2);   // so the zeros above were because of the switches
  });

  test('a few at a time (the longest overdue first), and the rest at the next look', () => {
    const w = world();
    const total = notice.REMIND_BATCH + 7;
    for (let i = 0; i < total; i++) { w.memory.noteNotice(GUILD, `2${String(i).padStart(17, '0')}`); clock += 1000; }
    clock += REMIND_MS;
    expect(w.notifier.remindDue()).toBe(notice.REMIND_BATCH);
    expect(w.notifier.remindDue()).toBe(0);                     // the longest overdue are all waiting already: the rest come at a later look
    expect(w.notifier.status()).toEqual({ waiting: notice.REMIND_BATCH });
  });

  test('and once those are sent, the next ones are taken', async () => {
    const w = world();
    const total = notice.REMIND_BATCH + 7;
    const idOf = (i) => `2${String(i).padStart(17, '0')}`;
    for (let i = 0; i < total; i++) w.known(idOf(i));
    for (let i = 0; i < total; i++) { w.memory.noteNotice(GUILD, idOf(i)); clock += 1000; }
    clock += REMIND_MS;
    expect(w.notifier.remindDue()).toBe(notice.REMIND_BATCH);
    for (let i = 0; i < notice.REMIND_BATCH; i++) expect(await w.notifier.tick()).toBe('sent');
    expect(w.notifier.remindDue()).toBe(7);
    expect(w.notifier.remindDue()).toBe(0);
  });

  test('a member who has left is forgotten, not reminded', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    clock += REMIND_MS;
    w.notifier.remindDue();
    expect(await w.notifier.tick()).toBe('gone');
    expect(w.memory.noticeFor(GUILD, ALEX).notice).toBeNull();
    expect(w.notifier.remindDue()).toBe(0);
  });

  test('a member who cannot be looked up for another reason is not counted as told, is complained about once, and is tried at the next look', async () => {
    const w = world();
    const member = dueMember(w);
    w.guild.members.fetch.mockRejectedValueOnce(apiError(500, 'Discord is down\nbody here'));
    clock += REMIND_MS;
    w.notifier.remindDue();
    expect(await w.notifier.tick()).toBe('failed');
    expect(w.memory.noticeFor(GUILD, ALEX).notice.at).toBe(clock - REMIND_MS);
    expect(String(log.warn.mock.calls[0][0])).toContain('Discord is down');
    expect(String(log.warn.mock.calls[0][0])).not.toContain('body here');
    expect(String(log.warn.mock.calls[0][0])).not.toContain(ALEX);
    expect(w.notifier.remindDue()).toBe(1);
    expect(await w.notifier.tick()).toBe('sent');
    expect(member.send).toHaveBeenCalledTimes(1);
  });

  test('messages that are closed: counted as told, so they are not tried at every look', async () => {
    const w = world();
    const member = w.known(ALEX, { send: jest.fn(async () => { throw apiError(DM_CLOSED); }) });
    w.memory.noteNotice(GUILD, ALEX);
    clock += REMIND_MS;
    w.notifier.remindDue();
    expect(await w.notifier.tick()).toBe('closed');
    expect(w.notifier.remindDue()).toBe(0);
    expect(member.send).toHaveBeenCalledTimes(1);
  });

  test('a failure to look for reminders is logged, and nothing is queued', () => {
    const w = world();
    w.memory.dueNotices = () => { throw new Error('disk on fire'); };
    expect(w.notifier.remindDue()).toBe(0);
    expect(log.error).toHaveBeenCalledWith(expect.any(String), 'disk on fire');
  });

  test('a reminder for a member who has joined meanwhile is sent once, not twice', async () => {
    const w = world();
    const member = dueMember(w);
    clock += REMIND_MS;
    w.notifier.remindDue();
    w.notifier.onMemberAdd(member);               // they rejoin while the reminder waits
    expect(w.notifier.status().waiting).toBe(1);
    expect(await w.notifier.tick()).toBe('sent');
    expect(await w.notifier.tick()).toBeNull();
  });
});

describe('when a notice cannot be written down, and when things change while it waits', () => {
  const idOf = (i) => `2${String(i).padStart(17, '0')}`;
  afterEach(() => jest.restoreAllMocks());

  test('a reminder that was sent but could not be recorded is not sent again at every look', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    const member = w.known(ALEX);
    clock += REMIND_MS;
    jest.spyOn(w.memory, 'noteNotice').mockReturnValue({ ok: false, reason: 'unavailable' });
    expect(w.notifier.remindDue()).toBe(1);
    expect(await w.notifier.tick()).toBe('sent');
    for (let look = 0; look < 5; look++) {
      clock += 30 * 60_000;
      expect(w.notifier.remindDue()).toBe(0);
    }
    expect(await w.notifier.tick()).toBeNull();
    expect(member.send).toHaveBeenCalledTimes(1);
    clock += REMIND_MS;                                       // a whole period on, it is due again, as it would be had it been recorded
    expect(w.notifier.remindDue()).toBe(1);
  });

  test('when the memory of attempts is full, it is the one tried longest ago that is forgotten, even if it was tried again since', async () => {
    const w = world({ maxAttempts: 2 });
    jest.spyOn(w.memory, 'noteNotice').mockReturnValue({ ok: false, reason: 'unavailable' });
    const [a, b, c] = [w.person(ALEX), w.person(BO), w.person(CY)];
    expect(await joined(w, a)).toBe('sent');
    clock += 12_000;
    expect(await joined(w, b)).toBe('sent');
    clock += REMIND_MS - 12_000;                              // A is due again (nothing was ever recorded); B was tried less than a period ago
    expect(await joined(w, a)).toBe('sent');                  // A is tried again, so B is now the one tried longest ago
    clock += 6_000;
    expect(await joined(w, c)).toBe('sent');                  // the memory holds two: B is forgotten, not A
    w.notifier.onMemberAdd(a);
    expect(w.notifier.status()).toEqual({ waiting: 0 });      // A was tried a moment ago, and is remembered as such
    w.notifier.onMemberAdd(b);
    expect(w.notifier.status()).toEqual({ waiting: 1 });      // B was tried less than a period ago too, but has been forgotten, so another would be sent
  });

  test('and a member who joins again meanwhile is not queued for another', async () => {
    const w = world();
    jest.spyOn(w.memory, 'noteNotice').mockReturnValue({ ok: false, reason: 'unavailable' });
    expect(await joined(w, w.person(ALEX))).toBe('sent');
    w.notifier.onMemberAdd(w.person(ALEX));
    expect(w.notifier.status()).toEqual({ waiting: 0 });
  });

  test('reminders that cannot be sent (a server Chester has left) do not crowd out the ones that can', async () => {
    const w = world();
    w.memory.setOn(OTHER_GUILD, true);                        // memory is on there, but Chester is not in it: it is not among the client's servers
    for (let i = 0; i < notice.REMIND_BATCH + 5; i++) { w.memory.noteNotice(OTHER_GUILD, idOf(i)); clock += 1000; }
    w.memory.noteNotice(GUILD, ALEX);
    const member = w.known(ALEX);
    clock += REMIND_MS;
    expect(w.memory.dueNotices({ limit: notice.REMIND_BATCH }).every((d) => d.guildId === OTHER_GUILD)).toBe(true);   // they are the longest overdue
    expect(w.notifier.remindDue()).toBe(1);
    expect(await w.notifier.tick()).toBe('sent');
    expect(member.send).toHaveBeenCalledTimes(1);
  });

  test('a reminder that was not needed is left alone for a day, then looked at again', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, BO);
    w.known(BO);
    clock += REMIND_MS;
    optedOut.add(BO);
    expect(w.notifier.remindDue()).toBe(1);
    expect(await w.notifier.tick()).toBe('not-needed');
    clock += 30 * 60_000;
    expect(w.notifier.remindDue()).toBe(0);
    clock += DAY;
    expect(w.notifier.remindDue()).toBe(1);
  });

  test('a member who joined and left while they waited is not sent a notice, and no record of them is made', async () => {
    const w = world();
    const member = w.person(ALEX);
    w.notifier.onMemberAdd(member);
    w.guild.members.cache.delete(ALEX);
    expect(await w.notifier.tick()).toBe('gone');
    expect(member.send).not.toHaveBeenCalled();
    expect(w.memory.noticeFor(GUILD, ALEX)).toEqual({ ok: true, notice: null });
  });

  test.each([
    ['they opt out', () => optedOut.add(ALEX)],
    ['an admin switches memory off', (w) => w.memory.setOn(GUILD, false)],
  ])('nothing is sent if, while they are looked up, %s', async (_name, change) => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    clock += REMIND_MS;
    const member = w.known(ALEX);
    w.guild.members.fetch.mockImplementationOnce(async () => { change(w); return member; });
    w.notifier.remindDue();
    expect(await w.notifier.tick()).toBe('not-needed');
    expect(member.send).not.toHaveBeenCalled();
  });

  test('if they opt out while it is being sent, no record of them is made', async () => {
    const w = world();
    const member = w.person(ALEX, { send: jest.fn(async () => { optedOut.add(ALEX); return {}; }) });
    const noted = jest.spyOn(w.memory, 'noteNotice');
    expect(await joined(w, member)).toBe('sent');
    expect(noted).not.toHaveBeenCalled();
    expect(w.memory.noticeFor(GUILD, ALEX)).toEqual({ ok: true, notice: null });
  });

  test('someone who asked, in another server, not to be reminded is sent this one without a promise of reminders or a button', async () => {
    const w = world();
    w.memory.setOn(OTHER_GUILD, true);
    w.memory.noteNotice(OTHER_GUILD, ALEX);
    w.memory.stopReminders(ALEX);
    const member = w.person(ALEX);
    expect(await joined(w, member)).toBe('sent');
    const [payload] = member.send.mock.calls[0];
    expect(payload.content).toContain('You asked me, in another server, not to remind you');
    expect(payload.content).not.toContain('I will remind you');
    expect(payload.components).toEqual([]);
    expect(w.memory.noticeFor(GUILD, ALEX).notice.stop).toBe(true);
  });

  test('anyone else is sent the button', async () => {
    const w = world();
    const member = w.person(BO);
    await joined(w, member);
    expect(member.send.mock.calls[0][0].components).toHaveLength(1);
    expect(member.send.mock.calls[0][0].content).toContain('I will remind you of this every');
  });
});

describe('when a member has themselves deleted (/forgetme) while a notice is on its way', () => {
  const nothingRecorded = { ok: true, notice: null };

  test('a reminder waiting its turn is not sent, as there is no record left to remind', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    const member = w.known(ALEX);
    clock += REMIND_MS;
    expect(w.notifier.remindDue()).toBe(1);
    w.memory.forgetMember(ALEX);
    expect(await w.notifier.tick()).toBe('not-needed');
    expect(member.send).not.toHaveBeenCalled();
    expect(w.memory.noticeFor(GUILD, ALEX)).toEqual(nothingRecorded);
  });

  test('a reminder is not sent if they do it while they are being looked up', async () => {
    const w = world();
    w.memory.noteNotice(GUILD, ALEX);
    const member = w.known(ALEX);
    clock += REMIND_MS;
    w.guild.members.fetch.mockImplementationOnce(async () => { w.memory.forgetMember(ALEX); return member; });
    w.notifier.remindDue();
    expect(await w.notifier.tick()).toBe('not-needed');
    expect(member.send).not.toHaveBeenCalled();
    expect(w.memory.noticeFor(GUILD, ALEX)).toEqual(nothingRecorded);
  });

  test('while the message is being sent, no record of them is written back', async () => {
    const w = world();
    const member = w.person(ALEX, { send: jest.fn(async () => { w.memory.forgetMember(ALEX); }) });
    expect(await joined(w, member)).toBe('sent');
    expect(w.memory.noticeFor(GUILD, ALEX)).toEqual(nothingRecorded);
  });

  test('someone else doing it does not stop the record of this one, and the next send is not affected', async () => {
    const w = world();
    const member = w.person(ALEX, { send: jest.fn(async () => { w.memory.forgetMember(BO); }) });
    expect(await joined(w, member)).toBe('sent');
    expect(w.memory.noticeFor(GUILD, ALEX).notice).toEqual({ at: clock, stop: false });
    expect(await joined(w, w.person(CY))).toBe('sent');
    expect(w.memory.noticeFor(GUILD, CY).notice).toEqual({ at: clock, stop: false });
  });
});

describe('a member who is no longer cached when their turn comes (a new gateway session empties the cache)', () => {
  test('is looked up, and sent the notice if they are still there', async () => {
    const w = world();
    const member = w.known(ALEX);
    w.guild.members.cache.set(ALEX, member);
    w.notifier.onMemberAdd(member);
    w.guild.members.cache.clear();
    expect(await w.notifier.tick()).toBe('sent');
    expect(member.send).toHaveBeenCalledTimes(1);
    expect(w.guild.members.fetch).toHaveBeenCalledWith(ALEX);
  });
});

describe('the Stop button while the settings cannot be read, so that everybody counts as opted out', () => {
  const saved = { ...process.env };
  let folder;
  afterEach(() => {
    process.env = { ...saved };
    require('../engagement')._resetShared();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test('does not tell someone that they ran /quiet', async () => {
    folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chester-notice-'));
    process.env.ENGAGEMENT_FILE = folder;             // a folder where the file should be cannot be read
    require('../engagement')._resetShared();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(require('../engagement').getStore().isOptedOut(ALEX)).toBe(true);
    const w = world();
    const interaction = { user: { id: ALEX }, message: { content: 'The notice.' }, update: jest.fn(async () => {}), reply: jest.fn() };
    await notice.handleStopButton(interaction, { memory: w.memory, log });
    expect(interaction.update.mock.calls[0][0].content).toBe(`The notice.\n\n${notice.NOTHING_TO_STOP_TEXT}`);
    jest.restoreAllMocks();
  });
});

describe('the timers', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('one notice every few seconds however many joined, and reminders are looked for every half hour', async () => {
    const w = world();
    const members = [ALEX, BO, CY].map((id) => w.person(id));
    members.forEach((m) => w.notifier.onMemberAdd(m));
    const remind = jest.spyOn(w.memory, 'dueNotices');
    const timers = w.notifier.start();
    expect(remind).toHaveBeenCalledTimes(1);   // once at the start
    const sent = () => members.filter((m) => m.send.mock.calls.length).length;
    await jest.advanceTimersByTimeAsync(notice.SEND_GAP_MS - 1);
    expect(sent()).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(sent()).toBe(1);
    await jest.advanceTimersByTimeAsync(notice.SEND_GAP_MS);
    expect(sent()).toBe(2);
    await jest.advanceTimersByTimeAsync(notice.REMIND_CHECK_MS);
    expect(sent()).toBe(3);
    expect(remind.mock.calls.length).toBeGreaterThanOrEqual(2);
    timers.stop();
    const calls = remind.mock.calls.length;
    await jest.advanceTimersByTimeAsync(3 * notice.REMIND_CHECK_MS);
    expect(remind).toHaveBeenCalledTimes(calls);   // stopped
  });

  test('the timers do not keep the process alive', () => {
    const unref = jest.fn();
    const set = jest.spyOn(global, 'setInterval').mockImplementation(() => ({ unref }));
    const w = world();
    w.notifier.start();
    expect(set).toHaveBeenCalledTimes(2);
    expect(unref).toHaveBeenCalledTimes(2);
    set.mockRestore();
  });

  test('the pace and the look are what a bot that must not look like spam needs: seconds apart, and a modest look', () => {
    expect(notice.SEND_GAP_MS).toBeGreaterThanOrEqual(3000);
    expect(notice.REMIND_CHECK_MS).toBeGreaterThanOrEqual(10 * 60_000);
    expect(notice.REMIND_CHECK_MS / notice.SEND_GAP_MS).toBeGreaterThanOrEqual(notice.REMIND_BATCH);   // between two looks there is time to send what the first one found
  });

  test('the numbers are design choices, so changing one is on purpose: a notice every 5 seconds, a look every 30 minutes taking 20, a queue of 200, a name of 50 characters', () => {
    expect({
      gap: notice.SEND_GAP_MS,
      look: notice.REMIND_CHECK_MS,
      batch: notice.REMIND_BATCH,
      queue: notice.MAX_QUEUE,
      name: notice.MAX_NAME_CHARS,
    }).toEqual({ gap: 5000, look: 30 * 60_000, batch: 20, queue: 200, name: 50 });
  });
});

describe('what is logged', () => {
  test('never the name or id of the person, whatever goes wrong', async () => {
    const w = world();
    const boom = (id) => w.person(id, { send: jest.fn(async () => { throw apiError(500, 'Nope'); }) });
    await joined(w, boom(ALEX));
    w.memory.noticeFor = () => { throw new Error('store exploded'); };
    w.notifier.onMemberAdd(boom(BO));
    const everything = JSON.stringify([log.warn.mock.calls, log.error.mock.calls, log.log.mock.calls]);
    for (const secret of [ALEX, BO]) expect(everything).not.toContain(secret);
    expect(log.warn.mock.calls.length + log.error.mock.calls.length).toBeGreaterThan(0);   // so that this looked at something
  });
});

describe('the shared defaults', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    memoryStore._resetShared();
    require('../engagement')._resetShared();
  });

  test('a notifier made with no options uses the app-wide store, the MEMORY switch and the /quiet list', () => {
    process.env.MEMORY = 'on';
    process.env.MEMORY_DIR = 'off';
    process.env.ENGAGEMENT_FILE = 'off';
    memoryStore._resetShared();
    require('../engagement')._resetShared();
    memoryStore.getMemory().setOn(GUILD, true);
    const guild = { id: GUILD, name: 'The Mill', members: { cache: new Map() } };
    const notifier = createNotifier({ client: { guilds: { cache: new Map([[GUILD, guild]]) } }, log });
    const member = { id: ALEX, user: { bot: false }, pending: false, guild, send: jest.fn(async () => ({})) };
    notifier.onMemberAdd(member);
    expect(notifier.status()).toEqual({ waiting: 1 });
    require('../engagement').getStore().toggleOptOut(ALEX);
    const other = { ...member, id: BO };
    require('../engagement').getStore().toggleOptOut(BO);
    notifier.onMemberAdd(other);
    expect(notifier.status()).toEqual({ waiting: 1 });   // an opted-out member is not added
  });

  test('with MEMORY off, nobody is queued', () => {
    process.env.MEMORY = '';
    process.env.MEMORY_DIR = 'off';
    process.env.ENGAGEMENT_FILE = 'off';
    memoryStore._resetShared();
    require('../engagement')._resetShared();
    const guild = { id: GUILD, members: { cache: new Map() } };
    const notifier = createNotifier({ client: { guilds: { cache: new Map([[GUILD, guild]]) } }, log });
    notifier.onMemberAdd({ id: ALEX, user: { bot: false }, pending: false, guild });
    expect(notifier.status()).toEqual({ waiting: 0 });
  });
});

describe('what the module exports', () => {
  test('exactly these names: the window and the join-time check are engagementJoins.js\'s, and are not handed on from here', () => {
    expect(Object.keys(notice).sort()).toEqual([
      'ADMIN_NOTE', 'ADMIN_STATUS_NOTE', 'MAX_MESSAGE_CHARS', 'MAX_NAME_CHARS', 'MAX_QUEUE', 'NOTHING_TO_STOP_OPTED_OUT_TEXT', 'NOTHING_TO_STOP_TEXT',
      'NOT_STOPPED_TEXT', 'REMIND_BATCH', 'REMIND_CHECK_MS', 'SEND_GAP_MS', 'STOPPED_TEXT', 'STOP_ID', 'STOP_LABEL', 'createNotifier',
      'handleStopButton', 'isStopButton', 'noticePayload', 'noticeText', 'serverLabel',
    ].sort());
  });

  test('the admin\'s note names the same window the join-time check uses', () => {
    expect(notice.ADMIN_NOTE).toContain(`joined in the last ${RECENT_JOIN_DAYS} days`);
  });
});
