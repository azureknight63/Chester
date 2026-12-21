'use strict';

// The buttons, menus and suggestions of the feature commands: commandReply.js's controls (who may press,
// for how long, once), and what /memory, /mymemory, /quiet and /engage do with them.

const { PermissionFlagsBits, MessageFlags } = require('discord.js');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const commandReply = require('../commandReply');
const memoryCommand = require('../commands/memory');
const myMemory = require('../commands/mymemory');
const quiet = require('../commands/quiet');
const engage = require('../commands/engage');
const forgetMe = require('../commands/forgetme');

const {
  NOT_YOURS, EXPIRED, ALREADY_DONE, MAX_CHOICES, MAX_CHOICE_CHARS, componentId, readComponentId, withControls,
  answerPrivately, answerPress, admitPress, offerChoices, cut, replyWithControls,
} = commandReply;

const G = '111111111111111111';
const ALEX = '555555555555555555';
const BO = '666666666666666666';
const TOKEN = 'SECRET-INTERACTION-TOKEN';
const NOW = Date.UTC(2026, 11, 20, 12);

/** An error as discord.js gives one: the first line is the message, and the url with the token comes after. */
const refused = () => Object.assign(new Error(`Unknown interaction\nPOST https://discord.com/api/v10/interactions/1/${TOKEN}/callback`), { url: TOKEN });

let mem;
let messages = 0;

beforeEach(() => {
  process.env.MEMORY = 'on';
  process.env.MEMORY_DIR = 'off';
  process.env.ENGAGEMENT_FILE = 'off';
  memoryStore._resetShared();
  engagement._resetShared();
  mem = memoryStore.getMemory();
  mem.setOn(G, true);
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  delete process.env.MEMORY;
  delete process.env.MEMORY_DIR;
  delete process.env.ENGAGEMENT_FILE;
  memoryStore._resetShared();
  engagement._resetShared();
});

const logged = () => console.error.mock.calls.map((call) => call.map(String).join(' ')).join('\n');

/** Runs a slash command and gives back its one reply (and the interaction, for editReply). */
async function run(command, { sub, options = {}, user = ALEX, perms = true, messageId } = {}) {
  const replies = [];
  const interaction = {
    guildId: G,
    inCachedGuild: () => true,
    memberPermissions: { has: (flag) => perms && flag === PermissionFlagsBits.ManageGuild },
    user: { id: user },
    options: {
      getSubcommand: () => sub,
      getSubcommandGroup: () => null,
      getBoolean: (n) => options[n] ?? null,
      getString: (n) => options[n] ?? null,
    },
    reply: jest.fn(async (r) => { replies.push(r); return messageId ? { resource: { message: { id: messageId } } } : undefined; }),
    editReply: jest.fn(async () => {}),
  };
  await command.execute(interaction);
  return { reply: replies[0], interaction };
}

const controlsOf = (reply) => (reply.components ?? []).flatMap((row) => (typeof row.toJSON === 'function' ? row.toJSON() : row).components);

/** A press of the control labelled `label` (or the first) on `reply`, as `user`. Gives back the interaction, with what it was answered. */
async function press(command, reply, { label, value, user = ALEX, perms = true, sentAt = NOW, inGuild = true, update, messageId } = {}) {
  const controls = controlsOf(reply);
  const control = label ? controls.find((c) => c.label === label) : controls[0];
  if (!control) throw new Error(`no control ${label}`);
  messages += 1;
  const interaction = {
    customId: control.custom_id,
    guildId: G,
    inCachedGuild: () => inGuild,
    memberPermissions: { has: (flag) => perms && flag === PermissionFlagsBits.ManageGuild },
    user: { id: user },
    message: { id: messageId ?? `message-${messages}`, createdTimestamp: sentAt },
    values: value === undefined ? undefined : [value],
    update: jest.fn(update ?? (async () => {})),
    reply: jest.fn(async () => {}),
  };
  await expect(command.handleComponent(interaction, { now: () => NOW })).resolves.toBeUndefined();
  return interaction;
}
const updated = (i) => i.update.mock.calls[0]?.[0];
const repliedApart = (i) => i.reply.mock.calls[0]?.[0];

/** A suggestion request as Discord sends one while an option is typed. */
async function suggest(command, { sub, focused, value = '', perms = true, inGuild = true }) {
  const interaction = {
    guildId: G,
    inCachedGuild: () => inGuild,
    memberPermissions: { has: (flag) => perms && flag === PermissionFlagsBits.ManageGuild },
    user: { id: ALEX },
    options: { getSubcommand: () => sub, getFocused: () => ({ name: focused, value }) },
    respond: jest.fn(async () => {}),
  };
  await command.autocomplete(interaction);
  expect(interaction.respond).toHaveBeenCalledTimes(1);
  return interaction.respond.mock.calls[0][0];
}

const note = (text) => ({ kind: 'note', text, about: [ALEX] });
const fact = (text, who = ALEX) => ({ kind: 'fact', text, about: [who] });
const summary = (text) => ({ kind: 'summary', text, about: [ALEX] });

// ---------------------------------------------------------------------------
// commandReply.js
// ---------------------------------------------------------------------------

describe('commandReply: the ids of controls', () => {
  test('say whose command, which version, what, and for whom', () => {
    expect(componentId('memory', 'clear', ALEX)).toBe(`memory:v1:clear:${ALEX}`);
    expect(componentId('memory', 'page', ALEX, '2')).toBe(`memory:v1:page:${ALEX}:2`);
    expect(readComponentId(`memory:v1:page:${ALEX}:2`, 'memory')).toEqual({ action: 'page', userId: ALEX, more: ['2'] });
    expect(readComponentId(`memory:v1:clear:${ALEX}`, 'memory')).toEqual({ action: 'clear', userId: ALEX, more: [] });
  });

  test.each([
    [`mymemory:v1:clear:${ALEX}`], [`memory:v2:clear:${ALEX}`], ['memory:v1:clear'], ['memory:v1::1'], [''], [null], [undefined],
  ])('%p is not one of /memory\'s', (customId) => {
    expect(readComponentId(customId, 'memory')).toBeNull();
  });
});

describe('commandReply: a reply with controls', () => {
  test('answerPrivately sends a text with controls privately, pinging nobody, and asks for the message back', async () => {
    const row = { toJSON: () => ({ type: 1, components: [] }) };
    const interaction = { reply: jest.fn(async () => undefined) };
    await answerPrivately(interaction, () => withControls('Pick one', [row], 1000), () => 'failed');
    expect(interaction.reply).toHaveBeenCalledWith({
      content: 'Pick one', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, components: [row], withResponse: true,
    });
  });

  test('a text without controls is sent as it always was', async () => {
    const interaction = { reply: jest.fn(async () => undefined) };
    await answerPrivately(interaction, () => 'Just text', () => 'failed');
    expect(interaction.reply).toHaveBeenCalledWith({ content: 'Just text', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  });

  test('its controls are disabled when their time is up, and not before', async () => {
    jest.useFakeTimers();
    const { reply, interaction } = await run(memoryCommand, { sub: 'clear', messageId: 'm-timeout' });
    mem.add(G, note('A note.'));
    expect(controlsOf(reply)).toHaveLength(0);                               // nothing to clear: nothing to press
    const again = await run(memoryCommand, { sub: 'clear', messageId: 'm-timeout-2' });
    jest.advanceTimersByTime(59_999);
    expect(again.interaction.editReply).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(again.interaction.editReply).toHaveBeenCalledTimes(1);
    const edited = again.interaction.editReply.mock.calls[0][0];
    expect(edited.content).toBe(EXPIRED);
    expect(edited.allowedMentions).toEqual({ parse: [] });
    const buttons = edited.components.flatMap((row) => row.toJSON().components);
    expect(buttons.map((b) => [b.label, b.disabled])).toEqual([['Clear everything', true], ['Keep it', true]]);
    expect(mem.list(G)).toHaveLength(1);                                     // and nothing was cleared
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  test('a once-only control that was used is not disabled afterwards (its answer stays)', async () => {
    jest.useFakeTimers();
    mem.add(G, note('A note.'));
    const { reply, interaction } = await run(memoryCommand, { sub: 'clear', messageId: 'm-used' });
    await press(memoryCommand, reply, { label: 'Keep it', messageId: 'm-used' });
    jest.advanceTimersByTime(120_000);
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  test('controls that cannot be disabled (the token ran out) are logged as one line, without the token', async () => {
    jest.useFakeTimers();
    const interaction = {
      reply: jest.fn(async () => ({ resource: { message: { id: 'm-refused' } } })),
      editReply: jest.fn(async () => { throw refused(); }),
    };
    await replyWithControls(interaction, withControls('Pick', [{ type: 1, components: [{ type: 2, style: 2, label: 'x', custom_id: 'a:v1:b:1' }] }], 1000));
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    await Promise.resolve();
    expect(logged()).toMatch(/Controls that ran out could not be disabled: Unknown interaction$/);
    expect(logged()).not.toContain(TOKEN);
  });

  test('a reply that cannot be sent comes out, as replyPrivately does, and sets no timer', async () => {
    jest.useFakeTimers();
    const interaction = { reply: jest.fn(async () => { throw refused(); }), editReply: jest.fn() };
    await expect(replyWithControls(interaction, withControls('Pick', [], 1000))).rejects.toThrow('Unknown interaction');
    jest.advanceTimersByTime(5000);
    expect(interaction.editReply).not.toHaveBeenCalled();
  });
});

describe('commandReply: admitPress', () => {
  const pressOf = (over = {}) => ({
    customId: 'x:v1:y:1', user: { id: ALEX }, message: { id: `admit-${++messages}`, createdTimestamp: NOW },
    update: jest.fn(async () => {}), reply: jest.fn(async () => {}), ...over,
  });

  test('lets the person it was for press it, within its time', async () => {
    const i = pressOf();
    expect(await admitPress(i, { userId: ALEX, ttlMs: 1000, now: () => NOW + 1000 })).toBe(true);
    expect(i.update).not.toHaveBeenCalled();
    expect(i.reply).not.toHaveBeenCalled();
  });

  test('tells anyone else, privately, and leaves the message as it is', async () => {
    const i = pressOf({ user: { id: BO } });
    expect(await admitPress(i, { userId: ALEX, ttlMs: 1000, now: () => NOW })).toBe(false);
    expect(i.reply).toHaveBeenCalledWith({ content: NOT_YOURS, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    expect(i.update).not.toHaveBeenCalled();
  });

  test.each([
    ['older than its time', NOW - 1001],
    ['of no known age', undefined],
  ])('takes controls %s off the message, and says so', async (_, sentAt) => {
    const i = pressOf({ message: { id: `old-${++messages}`, createdTimestamp: sentAt } });
    expect(await admitPress(i, { userId: ALEX, ttlMs: 1000, now: () => NOW })).toBe(false);
    expect(i.update).toHaveBeenCalledWith({ content: EXPIRED, components: [], allowedMentions: { parse: [] } });
  });

  test('a once-only control: the second press is told it was seen to; another kind can be pressed again', async () => {
    const message = { id: `twice-${++messages}`, createdTimestamp: NOW };
    expect(await admitPress(pressOf({ message }), { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW })).toBe(true);
    const second = pressOf({ message });
    expect(await admitPress(second, { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW })).toBe(false);
    expect(second.reply.mock.calls[0][0].content).toBe(ALREADY_DONE);
    const page = { id: `pages-${++messages}`, createdTimestamp: NOW };
    expect(await admitPress(pressOf({ message: page }), { userId: ALEX, ttlMs: 1000, now: () => NOW })).toBe(true);
    expect(await admitPress(pressOf({ message: page }), { userId: ALEX, ttlMs: 1000, now: () => NOW })).toBe(true);
  });

  test('someone else pressing first does not use it up', async () => {
    const message = { id: `first-${++messages}`, createdTimestamp: NOW };
    expect(await admitPress(pressOf({ message, user: { id: BO } }), { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW })).toBe(false);
    expect(await admitPress(pressOf({ message }), { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW })).toBe(true);
  });

  test('a refusal that cannot be sent never throws, and logs one line without the token', async () => {
    const i = pressOf({ user: { id: BO }, reply: jest.fn(async () => { throw refused(); }) });
    await expect(admitPress(i, { userId: ALEX, ttlMs: 1000, now: () => NOW })).resolves.toBe(false);
    const old = pressOf({ message: { id: 'gone', createdTimestamp: 0 }, update: jest.fn(async () => { throw refused(); }) });
    await expect(admitPress(old, { userId: ALEX, ttlMs: 1000, now: () => NOW })).resolves.toBe(false);
    expect(console.error).toHaveBeenCalledTimes(2);
    expect(logged()).toMatch(/A control could not be answered: Unknown interaction/);
    expect(logged()).not.toContain(TOKEN);
  });
});

describe('commandReply: answerPress and offerChoices', () => {
  test('answerPress changes the message privately, pinging nobody, cut to fit', async () => {
    const i = { update: jest.fn(async () => {}) };
    await answerPress(i, 'z'.repeat(3000), ['row']);
    expect(i.update).toHaveBeenCalledWith({ content: commandReply.fit('z'.repeat(3000)), components: ['row'], allowedMentions: { parse: [] } });
    await answerPress(i, 'done');
    expect(i.update).toHaveBeenLastCalledWith({ content: 'done', components: [], allowedMentions: { parse: [] } });
  });

  test('answerPress never throws, and logs one line without the token', async () => {
    const i = { update: jest.fn(async () => { throw refused(); }) };
    await expect(answerPress(i, 'done')).resolves.toBeUndefined();
    expect(logged()).toBe('[Discord] A control could not be answered: Unknown interaction');
  });

  test('offerChoices gives Discord at most 25, each name and text value at most 100 characters', async () => {
    const i = { respond: jest.fn(async () => {}) };
    const long = 'x'.repeat(150);
    await offerChoices(i, Array.from({ length: 30 }, (_, n) => ({ name: `${n} ${long}`, value: long })));
    const sent = i.respond.mock.calls[0][0];
    expect(sent).toHaveLength(MAX_CHOICES);
    expect(MAX_CHOICES).toBe(25);
    expect(MAX_CHOICE_CHARS).toBe(100);
    for (const c of sent) {
      expect(c.name.length).toBeLessThanOrEqual(100);
      expect(c.value.length).toBeLessThanOrEqual(100);
    }
    expect(sent[0].name).toBe(cut(`0 ${long}`, 100));
    await offerChoices(i, [{ name: 'n', value: 7 }]);
    expect(i.respond).toHaveBeenLastCalledWith([{ name: 'n', value: 7 }]);
  });

  test('cut keeps what fits, and never leaves half of a pair', () => {
    expect(cut('short', 100)).toBe('short');
    expect(cut('x'.repeat(100), 100)).toBe('x'.repeat(100));
    expect(cut('x'.repeat(101), 100)).toBe(`${'x'.repeat(99)}…`);
    const pairs = cut(`a${'🙂'.repeat(60)}`, 100);
    expect(pairs.length).toBeLessThanOrEqual(100);
    expect(pairs).toMatch(/^a(🙂)+…$/);
  });
});

// ---------------------------------------------------------------------------
// /memory
// ---------------------------------------------------------------------------

describe('/memory remove: the ids suggested as it is typed', () => {
  test('are the notes and summaries (never a member\'s fact), named so they can be told apart', async () => {
    const n = mem.add(G, note('Chess on Fridays.')).entry;
    const s = mem.add(G, summary('A chat about tea.')).entry;
    mem.add(G, fact('Alex likes tea.'));
    const choices = await suggest(memoryCommand, { sub: 'remove', focused: 'id' });
    expect(choices.map((c) => c.value).sort()).toEqual([n.id, s.id].sort());
    expect(choices.find((c) => c.value === n.id).name).toBe(view.entryLabel(n));
  });

  test('narrow to what is typed, by id or by words', async () => {
    const n = mem.add(G, note('Chess on Fridays.')).entry;
    mem.add(G, summary('A chat about tea.'));
    expect((await suggest(memoryCommand, { sub: 'remove', focused: 'id', value: n.id.slice(0, 4).toUpperCase() })).map((c) => c.value)).toContain(n.id);
    expect((await suggest(memoryCommand, { sub: 'remove', focused: 'id', value: ' CHESS ' })).map((c) => c.value)).toEqual([n.id]);
    expect(await suggest(memoryCommand, { sub: 'remove', focused: 'id', value: 'nothing like it' })).toEqual([]);
  });

  test('are at most 25, each name at most 100 characters', async () => {
    for (let i = 0; i < 30; i++) mem.add(G, note(`Note ${i}. ${'word '.repeat(40)}`));
    const choices = await suggest(memoryCommand, { sub: 'remove', focused: 'id' });
    expect(choices).toHaveLength(25);
    for (const c of choices) expect(c.name.length).toBeLessThanOrEqual(100);
  });

  test.each([
    ['without Manage Server (suggestions do not go through the command\'s permission)', { perms: false }],
    ['outside a server', { inGuild: false }],
    ['for another option', { focused: 'other' }],
    ['for another subcommand', { sub: 'view' }],
  ])('are none %s', async (_, over) => {
    mem.add(G, note('Chess on Fridays.'));
    expect(await suggest(memoryCommand, { sub: 'remove', focused: 'id', ...over })).toEqual([]);
  });

  test('are none when the memory cannot be read', async () => {
    jest.spyOn(mem, 'list').mockReturnValue(null);
    expect(await suggest(memoryCommand, { sub: 'remove', focused: 'id' })).toEqual([]);
  });
});

describe('/memory clear: asks first', () => {
  const ask = async () => {
    mem.add(G, note('One.'));
    mem.add(G, fact('Alex likes tea.'));
    return (await run(memoryCommand, { sub: 'clear' })).reply;
  };

  test('two buttons for the admin who asked, and nothing deleted until one is pressed', async () => {
    const reply = await ask();
    expect(reply.content).toMatch(/\(2 entries\).*members' own facts included.*cannot be undone.*Clear them all\?/);
    expect(controlsOf(reply).map((c) => [c.label, c.custom_id, c.style])).toEqual([
      ['Clear everything', `memory:v1:clear:${ALEX}`, 4], ['Keep it', `memory:v1:keep:${ALEX}`, 2],
    ]);
    expect(mem.list(G)).toHaveLength(2);
  });

  test('"Clear everything" clears, once, and takes the buttons away', async () => {
    const reply = await ask();
    const spy = jest.spyOn(mem, 'clear');
    const first = await press(memoryCommand, reply, { label: 'Clear everything', messageId: 'clear-once' });
    expect(updated(first)).toEqual({ content: 'Cleared 2 entries. The on/off setting is unchanged.', components: [], allowedMentions: { parse: [] } });
    expect(mem.list(G)).toEqual([]);
    const second = await press(memoryCommand, reply, { label: 'Clear everything', messageId: 'clear-once' });
    expect(repliedApart(second).content).toBe(ALREADY_DONE);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['someone else', { user: BO }, (i) => expect(repliedApart(i).content).toBe(NOT_YOURS)],
    ['the admin, who has lost Manage Server since', { perms: false }, (i) => expect(updated(i).content).toMatch(/Manage Server permission/)],
    ['the admin, outside the server', { inGuild: false }, (i) => expect(updated(i).content).toMatch(/Manage Server permission/)],
    ['the admin, too late', { sentAt: NOW - 60_001 }, (i) => expect(updated(i).content).toBe(EXPIRED)],
  ])('pressed by %s, clears nothing', async (_, over, check) => {
    const reply = await ask();
    const i = await press(memoryCommand, reply, { label: 'Clear everything', ...over });
    check(i);
    expect(mem.list(G)).toHaveLength(2);
  });

  test('just inside its minute, it still works', async () => {
    const i = await press(memoryCommand, await ask(), { label: 'Clear everything', sentAt: NOW - 60_000 });
    expect(updated(i).content).toMatch(/Cleared 2 entries/);
  });

  test('a store that fails is said as "nothing was changed", and logged as one line', async () => {
    const reply = await ask();
    jest.spyOn(mem, 'clear').mockImplementation(() => { throw refused(); });
    const i = await press(memoryCommand, reply, { label: 'Clear everything' });
    expect(updated(i).content).toBe(view.CANNOT_CHANGE);
    expect(logged()).toBe('[Memory] A /memory button failed: Unknown interaction');
  });

  test('a store that refuses is said as it is for the command', async () => {
    const reply = await ask();
    jest.spyOn(mem, 'clear').mockReturnValue({ ok: false, reason: 'unavailable' });
    expect(updated(await press(memoryCommand, reply, { label: 'Clear everything' })).content).toBe(view.CANNOT_CHANGE);
  });

  test('an answer that cannot be shown does not throw, and logs one line without the token', async () => {
    const i = await press(memoryCommand, await ask(), { label: 'Clear everything', update: async () => { throw refused(); } });
    expect(i.update).toHaveBeenCalledTimes(1);
    expect(logged()).toBe('[Discord] A control could not be answered: Unknown interaction');
  });
});

describe('/memory view: a page at a time', () => {
  const fill = (n) => { for (let i = 0; i < n; i++) mem.add(G, summary(`Chat ${i}. ${'word '.repeat(95)}`)); };

  test('a list that fits has no buttons', async () => {
    fill(2);
    const { reply } = await run(memoryCommand, { sub: 'view' });
    expect(reply.components).toBeUndefined();
    expect(reply.content).not.toMatch(/Page/);
  });

  test('the buttons are for the admin who asked; the one that leads nowhere is disabled', async () => {
    fill(20);
    const { reply } = await run(memoryCommand, { sub: 'view' });
    const [previous, next] = controlsOf(reply);
    expect([previous.custom_id, previous.disabled]).toEqual([`memory:v1:page:${ALEX}:-1`, true]);
    expect([next.custom_id, next.disabled]).toEqual([`memory:v1:page:${ALEX}:1`, false]);
    const last = updated(await press(memoryCommand, { components: [{ components: [{ label: 'x', custom_id: `memory:v1:page:${ALEX}:99` }] }] }));
    const pages = Number(/of (\d+)\./.exec(last.content)[1]);
    expect(last.content).toContain(`Page ${pages} of ${pages}.`);           // a page past the end shows the last
    const [, lastNext] = last.components.flatMap((row) => row.toJSON().components);
    expect(lastNext.disabled).toBe(true);
  });

  test.each([
    ['someone else', { user: BO }, (i) => expect(repliedApart(i).content).toBe(NOT_YOURS)],
    ['the admin, who has lost Manage Server since', { perms: false }, (i) => expect(updated(i).content).toMatch(/Manage Server permission/)],
    ['the admin, after ten minutes', { sentAt: NOW - 10 * 60_000 - 1 }, (i) => expect(updated(i).content).toBe(EXPIRED)],
  ])('Next pressed by %s shows nothing more', async (_, over, check) => {
    fill(20);
    const { reply } = await run(memoryCommand, { sub: 'view' });
    const i = await press(memoryCommand, reply, { label: 'Next', ...over });
    check(i);
    expect(JSON.stringify(i.update.mock.calls)).not.toMatch(/Chat \d+/);
  });

  test('a store that fails is said as "could not read", and logged as one line', async () => {
    fill(20);
    const { reply } = await run(memoryCommand, { sub: 'view' });
    jest.spyOn(mem, 'list').mockImplementation(() => { throw refused(); });
    expect(updated(await press(memoryCommand, reply, { label: 'Next' })).content).toBe(view.CANNOT_READ);
    expect(logged()).toBe('[Memory] A /memory button failed: Unknown interaction');
  });

  test('a control of an action it does not know is put away', async () => {
    const i = await press(memoryCommand, { components: [{ components: [{ label: 'x', custom_id: `memory:v1:explode:${ALEX}` }] }] });
    expect(updated(i)).toEqual({ content: EXPIRED, components: [], allowedMentions: { parse: [] } });
  });
});

// ---------------------------------------------------------------------------
// /mymemory
// ---------------------------------------------------------------------------

describe('/mymemory list: the menu to delete one', () => {
  test('offers the entries shown, for the member who listed them', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const chess = mem.add(G, note('Chess on Fridays.')).entry;
    mem.add(G, fact('Bo likes coffee.', BO));
    const { reply } = await run(myMemory, { sub: 'list' });
    const [menu] = controlsOf(reply);
    expect(menu.custom_id).toBe(`mymemory:v1:forget:${ALEX}`);
    expect(menu.options.map((o) => o.value).sort()).toEqual([tea.id, chess.id].sort());
    expect(menu.options.find((o) => o.value === tea.id)).toMatchObject({ label: `${tea.id} (fact)`, description: 'Alex likes tea.' });
  });

  test('at most 25 options, though more are listed above', async () => {
    for (let i = 0; i < 30; i++) mem.add(G, note(`Note ${i}.`));
    const { reply } = await run(myMemory, { sub: 'list' });
    expect((reply.content.match(/^`[0-9a-f]{8}`/gm) ?? []).length).toBe(30);
    const [menu] = controlsOf(reply);
    expect(menu.options).toHaveLength(25);
    for (const o of menu.options) expect(reply.content).toContain(`\`${o.value}\``);
  });

  test('each label and description at most 100 characters, and all of them listed above', async () => {
    for (let i = 0; i < 40; i++) mem.add(G, fact(`Fact ${i}. ${'x'.repeat(150)}`));
    const { reply } = await run(myMemory, { sub: 'list' });
    const [menu] = controlsOf(reply);
    expect(menu.options.length).toBeGreaterThan(0);
    expect(menu.options.length).toBeLessThanOrEqual(25);
    for (const o of menu.options) {
      expect(o.label.length).toBeLessThanOrEqual(100);
      expect(o.description.length).toBeLessThanOrEqual(100);
      expect(reply.content).toContain(`\`${o.value}\``);
    }
  });

  test('nothing held: no menu', async () => {
    const { reply } = await run(myMemory, { sub: 'list' });
    expect(reply.components).toBeUndefined();
  });

  test('a choice deletes it, says so, and lists the rest with a fresh menu', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const chess = mem.add(G, note('Chess on Fridays.')).entry;
    const { reply } = await run(myMemory, { sub: 'list' });
    const removeOwn = jest.spyOn(mem, 'removeOwn');
    const i = await press(myMemory, reply, { value: tea.id });
    expect(removeOwn).toHaveBeenCalledWith(G, ALEX, tea.id);
    const answer = updated(i);
    expect(answer.content.startsWith(`Deleted \`${tea.id}\`.\n\n`)).toBe(true);
    expect(answer.content).toContain(chess.id);
    expect(answer.content).not.toContain('Alex likes tea.');
    expect(answer.content.length).toBeLessThanOrEqual(2000);
    expect(answer.allowedMentions).toEqual({ parse: [] });
    expect(answer.components.flatMap((row) => row.toJSON().components)[0].options.map((o) => o.value)).toEqual([chess.id]);
    expect(mem.list(G, { userId: ALEX }).map((e) => e.id)).toEqual([chess.id]);
  });

  test('the last one deleted: the list says nothing is held, and the menu goes', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const { reply } = await run(myMemory, { sub: 'list' });
    const answer = updated(await press(myMemory, reply, { value: tea.id }));
    expect(answer.content).toBe(`Deleted \`${tea.id}\`.\n\nHe holds nothing in this server that ${view.CAME_FROM_YOU}.`);
    expect(answer.components).toEqual([]);
  });

  test('someone else choosing deletes nothing, and is told privately', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const { reply } = await run(myMemory, { sub: 'list' });
    const removeOwn = jest.spyOn(mem, 'removeOwn');
    const i = await press(myMemory, reply, { value: tea.id, user: BO });
    expect(repliedApart(i).content).toBe(NOT_YOURS);
    expect(removeOwn).not.toHaveBeenCalled();
    expect(mem.list(G)).toHaveLength(1);
  });

  test('a menu older than ten minutes deletes nothing', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const { reply } = await run(myMemory, { sub: 'list' });
    const i = await press(myMemory, reply, { value: tea.id, sentAt: NOW - 10 * 60_000 - 1 });
    expect(updated(i).content).toBe(EXPIRED);
    expect(mem.list(G)).toHaveLength(1);
  });

  test('what the store does not let the member delete is not deleted, and the id is repeated only if it looks like one', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const { reply } = await run(myMemory, { sub: 'list' });
    jest.spyOn(mem, 'removeOwn').mockReturnValue({ ok: true, removed: false });
    expect(updated(await press(myMemory, reply, { value: tea.id })).content).toMatch(/^He holds nothing with that id that came from you/);
    jest.spyOn(mem, 'removeOwn').mockReturnValue({ ok: true, removed: true });
    expect(updated(await press(myMemory, reply, { value: '<@&1> `x`' })).content.startsWith('Deleted.\n\n')).toBe(true);
    jest.spyOn(mem, 'removeOwn').mockReturnValue({ ok: false, reason: 'unavailable' });
    expect(updated(await press(myMemory, reply, { value: tea.id })).content.startsWith(`${view.CANNOT_CHANGE}\n\n`)).toBe(true);
  });

  test('a store that fails: "nothing was changed", logged as one line', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const { reply } = await run(myMemory, { sub: 'list' });
    jest.spyOn(mem, 'removeOwn').mockImplementation(() => { throw refused(); });
    expect(updated(await press(myMemory, reply, { value: tea.id }))).toEqual({ content: view.CANNOT_CHANGE, components: [], allowedMentions: { parse: [] } });
    expect(logged()).toBe('[Memory] The /mymemory menu failed: Unknown interaction');
  });

  test('a menu of an action it does not know is put away', async () => {
    const i = await press(myMemory, { components: [{ components: [{ label: 'x', custom_id: `mymemory:v1:wipe:${ALEX}` }] }] });
    expect(updated(i).content).toBe(EXPIRED);
  });
});

// ---------------------------------------------------------------------------
// /quiet
// ---------------------------------------------------------------------------

describe('/quiet: opting out is one step, undoing it two', () => {
  const store = () => engagement.getStore();

  test('opting out asks nothing', async () => {
    const { reply } = await run(quiet);
    expect(reply.components).toBeUndefined();
    expect(store().isOptedOut(ALEX)).toBe(true);
  });

  test('run again: asks, with two buttons for that member, and changes nothing yet', async () => {
    await run(quiet);
    const { reply } = await run(quiet);
    expect(reply.content).toMatch(/Undo that\?/);
    expect(controlsOf(reply).map((c) => [c.label, c.custom_id])).toEqual([
      ['Yes, undo /quiet', `quiet:v1:undo:${ALEX}`], ['No, stay quiet', `quiet:v1:stay:${ALEX}`],
    ]);
    expect(store().isOptedOut(ALEX)).toBe(true);
  });

  test('"Yes" opts back in, once; a second press is told it was seen to', async () => {
    await run(quiet);
    const { reply } = await run(quiet);
    const first = await press(quiet, reply, { label: 'Yes, undo /quiet', messageId: 'undo-once' });
    expect(updated(first).content).toMatch(/^Welcome back/);
    expect(store().isOptedOut(ALEX)).toBe(false);
    const second = await press(quiet, reply, { label: 'Yes, undo /quiet', messageId: 'undo-once' });
    expect(repliedApart(second).content).toBe(ALREADY_DONE);
    expect(store().isOptedOut(ALEX)).toBe(false);                          // not toggled back
  });

  test('"No" leaves it as it is', async () => {
    await run(quiet);
    const { reply } = await run(quiet);
    expect(updated(await press(quiet, reply, { label: 'No, stay quiet' })).content).toMatch(/nothing has changed/);
    expect(store().isOptedOut(ALEX)).toBe(true);
  });

  test.each([
    ['someone else', { user: BO }, (i) => expect(repliedApart(i).content).toBe(NOT_YOURS)],
    ['the member, after a minute', { sentAt: NOW - 60_001 }, (i) => expect(updated(i).content).toBe(EXPIRED)],
  ])('"Yes" pressed by %s changes nothing', async (_, over, check) => {
    await run(quiet);
    const { reply } = await run(quiet);
    check(await press(quiet, reply, { label: 'Yes, undo /quiet', ...over }));
    expect(store().isOptedOut(ALEX)).toBe(true);
    expect(store().isOptedOut(BO)).toBe(false);
  });

  test('an undo that cannot be saved says so, and is logged as one line', async () => {
    await run(quiet);
    const { reply } = await run(quiet);
    jest.spyOn(store(), 'setOptOut').mockImplementation(() => { throw refused(); });
    expect(updated(await press(quiet, reply, { label: 'Yes, undo /quiet' })).content).toMatch(/nothing was changed/);
    expect(logged()).toBe('[Engagement] /quiet could not be undone: Unknown interaction');
  });

  test('while the settings cannot be trusted it does not ask: it says nothing could be saved', async () => {
    jest.spyOn(store(), 'health').mockReturnValue({ problem: 'damaged', recoveredFrom: null, persistent: true });
    jest.spyOn(store(), 'isOptedOut').mockReturnValue(true);              // as it says of everyone while the settings cannot be trusted
    jest.spyOn(store(), 'setOptOut').mockImplementation(() => { throw new Error('cannot be trusted'); });
    const { reply } = await run(quiet);
    expect(reply.components).toBeUndefined();
    expect(reply.content).toMatch(/nothing was changed/);
  });

  test('a button of an action it does not know is put away', async () => {
    const i = await press(quiet, { components: [{ components: [{ label: 'x', custom_id: `quiet:v1:toggle:${ALEX}` }] }] });
    expect(updated(i).content).toBe(EXPIRED);
  });
});

// ---------------------------------------------------------------------------
// /engage, /forgetme and the memory view
// ---------------------------------------------------------------------------

describe('/engage', () => {
  test('hours: time zones are suggested as the timezone is typed', async () => {
    const none = await suggest(engage, { sub: 'hours', focused: 'timezone' });
    expect(none[0]).toEqual({ name: 'America/New_York', value: 'America/New_York' });
    expect(none.length).toBeLessThanOrEqual(25);
    expect(await suggest(engage, { sub: 'hours', focused: 'timezone', value: 'kolk' })).toEqual([{ name: 'Asia/Kolkata', value: 'Asia/Kolkata' }]);
    expect(await suggest(engage, { sub: 'hours', focused: 'timezone', value: 'a' })).toHaveLength(25);
    expect(await suggest(engage, { sub: 'hours', focused: 'start', value: 'a' })).toEqual([]);
  });

  test('hours: the timezone option asks Discord for suggestions', () => {
    const hours = engage.data.toJSON().options.find((o) => o.name === 'hours');
    expect(hours.options.find((o) => o.name === 'timezone').autocomplete).toBe(true);
  });

  test('level: every choice\'s name fits Discord\'s 100 characters', () => {
    const level = engage.data.toJSON().options.find((o) => o.name === 'level').options[0];
    expect(level.choices.length).toBe(engagement.LEVELS.length);
    for (const choice of level.choices) expect(choice.name.length).toBeLessThanOrEqual(100);
  });
});

describe('/memory remove asks Discord for suggestions', () => {
  test('on its id option', () => {
    const remove = memoryCommand.data.toJSON().options.find((o) => o.name === 'remove');
    expect(remove.options[0]).toMatchObject({ name: 'id', autocomplete: true });
  });
});

describe('/forgetme', () => {
  test('says what was done one point to a line', async () => {
    jest.spyOn(mem, 'forgetMember').mockReturnValue({ removed: 2, failed: 1, listFailed: false });
    const { reply } = await run(forgetMe);
    const lines = reply.content.split('\n');
    expect(lines.length).toBe(4);
    for (const line of lines) expect(line).toMatch(/^- \S/);
    expect(reply.components).toBeUndefined();                               // and asks nothing first
  });
});

describe('memoryView: pages', () => {
  const at = Date.UTC(2286, 0, 1);   // a date with more digits than now, for the longest markup
  const entry = (i, words = 40) => ({ id: String(10000000 + i), kind: 'summary', text: `Chat ${i}. ${'word '.repeat(words)}`, at });

  test('every page fits in a reply, with room for its "Page" line and what the caller keeps', () => {
    const entries = Array.from({ length: 60 }, (_, i) => entry(i));
    for (const reserve of [0, 150, 1000]) {
      const pages = view.pagesOf(entries, { reserve });
      expect(pages.flat()).toEqual(entries);
      for (let p = 0; p < pages.length; p++) {
        const { text } = view.pageText(entries, p, { reserve });
        expect(text.length + reserve).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
      }
    }
    expect(view.formatEntries(entries).length).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
  });

  test('a page is as full as it can be: the next entry would not have fitted', () => {
    const entries = Array.from({ length: 60 }, (_, i) => entry(i));
    const [first, second] = view.pagesOf(entries);
    const size = (list) => list.reduce((n, e) => n + view.entryLine(e).length + 1, 0);
    expect(size(first)).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS - 60);
    expect(size([...first, second[0]])).toBeGreaterThan(view.MAX_MESSAGE_CHARS - 60);
  });

  test('an entry too long for any page has one of its own', () => {
    const pages = view.pagesOf([entry(1, 5), entry(2, 600), entry(3, 5)]);
    expect(pages.map((p) => p.map((e) => e.id))).toEqual([['10000001'], ['10000002'], ['10000003']]);
    expect(view.pagesOf([entry(2, 600)]).map((p) => p.map((e) => e.id))).toEqual([['10000002']]);   // no empty page before it
  });

  test('pageText brings the page within range, and says nothing of pages when there is one', () => {
    const many = Array.from({ length: 60 }, (_, i) => entry(i));
    const count = view.pagesOf(many).length;
    expect(view.pageText(many, -5).page).toBe(0);
    expect(view.pageText(many, 'junk').page).toBe(0);
    expect(view.pageText(many, 1.7).page).toBe(1);
    expect(view.pageText(many, 999)).toMatchObject({ page: count - 1, pages: count });
    expect(view.pageText(many, 999).text.endsWith(`Page ${count} of ${count}.`)).toBe(true);
    expect(view.pageText([entry(1)], 0)).toEqual({ text: view.entryLine(entry(1)), page: 0, pages: 1 });
    expect(view.pageText([], 0)).toEqual({ text: '', page: 0, pages: 1 });
  });
});

describe('what an admin is told when memory is switched on', () => {
  test('names, from the window itself, which members already in the server may still be sent the notice', () => {
    const { RECENT_JOIN_DAYS } = require('../engagementJoins');
    expect(require('../memoryNotice').ADMIN_NOTE).toContain(`(except someone who joined in the last ${RECENT_JOIN_DAYS} days and is first seen after a restart without having had it)`);
    jest.isolateModules(() => {
      jest.doMock('../engagementJoins', () => ({ ...jest.requireActual('../engagementJoins'), RECENT_JOIN_DAYS: 11 }));
      expect(require('../memoryNotice').ADMIN_NOTE).toContain('joined in the last 11 days');
      jest.dontMock('../engagementJoins');
    });
  });
});

describe('timeZones.js', () => {
  test('is where /daily and /engage both take their zone names from', () => {
    const zones = require('../timeZones');
    const daily = require('../dailyQuotes');
    expect(require('../commands/daily').autocomplete).toBe(zones.zoneAutocomplete);
    expect(daily.suggestZones).toBeUndefined();   // dailyQuotes.js no longer passes timeZones.js's functions on
    expect(daily.canonicalZone).toBeUndefined();
    expect(daily.allZones).toBeUndefined();
    expect(zones.zoneChoices('kolk')).toEqual([{ name: 'Asia/Kolkata', value: 'Asia/Kolkata' }]);
    expect(zones.zoneChoices('')[0]).toEqual({ name: daily.DEFAULT_TIME_ZONE, value: daily.DEFAULT_TIME_ZONE });
  });
});
