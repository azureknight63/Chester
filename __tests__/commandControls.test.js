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
  NOT_YOURS, EXPIRED, UNKNOWN_CONTROL, ALREADY_DONE, MAX_CHOICES, MAX_CHOICE_CHARS, CONFIRM_TTL_MS, BROWSE_TTL_MS, TOKEN_LIFETIME_MS, NO_PINGS,
  componentId, readComponentId, componentCommand, withControls, isWithControls, editedReply, mayManageServer,
  answerPrivately, answerPress, admitPress, handlePress, offerChoices, cut, replyWithControls, privateReply,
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
async function press(command, reply, { label, value, user = ALEX, perms = true, sentAt = NOW, inGuild = true, update, messageId, permissions } = {}) {
  const controls = controlsOf(reply);
  const control = label ? controls.find((c) => c.label === label) : controls[0];
  if (!control) throw new Error(`no control ${label}`);
  messages += 1;
  const interaction = {
    customId: control.custom_id,
    guildId: G,
    inCachedGuild: () => inGuild,
    memberPermissions: permissions ?? { has: (flag) => perms && flag === PermissionFlagsBits.ManageGuild },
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

  test('a once-only control pressed before Discord has answered the reply keeps what the press said: no timer writes over it', async () => {
    jest.useFakeTimers();
    const rows = [{ type: 1, components: [{ type: 2, style: 2, label: 'Clear', custom_id: `x:v1:go:${ALEX}` }] }];
    const pressed = {
      customId: `x:v1:go:${ALEX}`, user: { id: ALEX }, message: { id: 'm-early', createdTimestamp: Date.now() },
      update: jest.fn(async () => {}), reply: jest.fn(async () => {}),
    };
    const interaction = {
      reply: jest.fn(async () => {
        await handlePress(pressed, 'x', { actions: { go: { ttlMs: 1000, once: true, run: () => 'Cleared 2 entries.' } } });
        return { resource: { message: { id: 'm-early' } } };
      }),
      editReply: jest.fn(async () => {}),
    };
    await replyWithControls(interaction, withControls('Sure?', rows, 1000, { once: true }));
    await jest.advanceTimersByTimeAsync(5000);
    expect(pressed.update).toHaveBeenCalledWith(expect.objectContaining({ content: 'Cleared 2 entries.' }));
    expect(interaction.editReply).not.toHaveBeenCalled();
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

  test('a control of an action it does not know is put away, and said not to be known (it is not "run out of time")', async () => {
    const i = await press(memoryCommand, { components: [{ components: [{ label: 'x', custom_id: `memory:v1:explode:${ALEX}` }] }] });
    expect(updated(i)).toEqual({ content: UNKNOWN_CONTROL, components: [], allowedMentions: { parse: [] } });
    expect(UNKNOWN_CONTROL).not.toBe(EXPIRED);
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
    expect(updated(await press(myMemory, reply, { value: tea.id })).content).toMatch(/^That one was already gone\.\n\n/);   // it came from the menu: it was not mistyped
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
    expect(updated(i).content).toBe(UNKNOWN_CONTROL);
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
    expect(updated(i).content).toBe(UNKNOWN_CONTROL);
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

// ---------------------------------------------------------------------------
// When controls run out: only what is on the message now, and no claim about what was changed
// ---------------------------------------------------------------------------

describe('commandReply: the timer that takes controls away follows what is on the message', () => {
  beforeEach(() => { jest.useFakeTimers(); });

  const fillSummaries = (n) => { for (let i = 0; i < n; i++) mem.add(G, summary(`Chat ${i}. ${'word '.repeat(95)}`)); };
  const editsOf = (interaction) => interaction.editReply.mock.calls.map(([edit]) => edit);
  const buttonsOf = (edit) => edit.components.flatMap((row) => row.toJSON().components);

  test('browsing controls: only the controls are disabled, the text is left alone, and nothing is said about what was changed', async () => {
    mem.add(G, fact('Alex likes tea.'));
    mem.add(G, note('Chess on Fridays.'));
    const { interaction } = await run(myMemory, { sub: 'list', messageId: 'm-browse' });
    jest.advanceTimersByTime(BROWSE_TTL_MS - 1);
    expect(interaction.editReply).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    const [edit] = editsOf(interaction);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(Object.keys(edit).sort()).toEqual(['allowedMentions', 'components']);   // no `content` at all
    expect(edit.allowedMentions).toBe(NO_PINGS);
    expect(buttonsOf(edit).map((c) => c.disabled)).toEqual([true]);
    expect(JSON.stringify(edit)).not.toMatch(/nothing was changed|run out of time/);
  });

  test('after a deletion, the menu on the message is disabled: the entry deleted is not put back, and the text is left alone', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const chess = mem.add(G, note('Chess on Fridays.')).entry;
    const { reply, interaction } = await run(myMemory, { sub: 'list', messageId: 'm-gone' });
    await press(myMemory, reply, { value: tea.id, messageId: 'm-gone' });
    jest.advanceTimersByTime(BROWSE_TTL_MS);
    const [edit] = editsOf(interaction);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(Object.keys(edit).sort()).toEqual(['allowedMentions', 'components']);
    const [menu] = buttonsOf(edit);
    expect(menu.disabled).toBe(true);
    expect(menu.options.map((o) => o.value)).toEqual([chess.id]);
    expect(JSON.stringify(edit)).not.toContain(tea.id);
    expect(JSON.stringify(edit)).not.toContain('Alex likes tea.');
  });

  test('the last entry deleted: the menu is gone, so nothing is put back and the final text stays', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const { reply, interaction } = await run(myMemory, { sub: 'list', messageId: 'm-last' });
    const i = await press(myMemory, reply, { value: tea.id, messageId: 'm-last' });
    expect(updated(i).components).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);                                    // nothing is waiting to take anything away
    jest.advanceTimersByTime(2 * BROWSE_TTL_MS);
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  test('/memory view that shrank to one page: no buttons are put back when the time is up', async () => {
    fillSummaries(20);
    const { reply, interaction } = await run(memoryCommand, { sub: 'view', messageId: 'm-shrunk' });
    for (const e of mem.list(G).slice(1)) mem.remove(G, e.id);                // one is left
    const i = await press(memoryCommand, reply, { label: 'Next', messageId: 'm-shrunk' });
    expect(updated(i).components).toEqual([]);
    expect(updated(i).content).toMatch(/Chat \d+/);
    jest.advanceTimersByTime(2 * BROWSE_TTL_MS);
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  test('/memory view paged on: the buttons disabled are the ones now on the message, not the ones it began with', async () => {
    fillSummaries(20);
    const { reply, interaction } = await run(memoryCommand, { sub: 'view', messageId: 'm-paged' });
    const first = controlsOf(reply).map((c) => c.custom_id);
    await press(memoryCommand, reply, { label: 'Next', messageId: 'm-paged' });
    jest.advanceTimersByTime(BROWSE_TTL_MS);
    const [edit] = editsOf(interaction);
    expect(Object.keys(edit).sort()).toEqual(['allowedMentions', 'components']);
    const now = buttonsOf(edit);
    expect(now.every((c) => c.disabled)).toBe(true);
    expect(now.map((c) => c.custom_id)).toEqual([`memory:v1:page:${ALEX}:0`, `memory:v1:page:${ALEX}:2`]);
    expect(now.map((c) => c.custom_id)).not.toEqual(first);
  });

  test('a confirmation that was never answered keeps its honest text, and its buttons are disabled', async () => {
    await run(quiet);
    const { interaction } = await run(quiet, { messageId: 'm-undo-ask' });
    jest.advanceTimersByTime(CONFIRM_TTL_MS - 1);
    expect(interaction.editReply).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    const [edit] = editsOf(interaction);
    expect(edit.content).toBe(EXPIRED);
    expect(edit.allowedMentions).toBe(NO_PINGS);
    expect(buttonsOf(edit).map((c) => [c.label, c.disabled])).toEqual([['Yes, undo /quiet', true], ['No, stay quiet', true]]);
    expect(engagement.getStore().isOptedOut(ALEX)).toBe(true);                // and nothing was undone
  });

  test('a confirmation that was answered is not touched again (its timer was stopped)', async () => {
    await run(quiet);
    const { reply, interaction } = await run(quiet, { messageId: 'm-undo-answered' });
    await press(quiet, reply, { label: 'No, stay quiet', messageId: 'm-undo-answered' });
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(2 * CONFIRM_TTL_MS);
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  test.each([
    ['/memory clear', CONFIRM_TTL_MS, async () => { mem.add(G, note('A note.')); return run(memoryCommand, { sub: 'clear', messageId: 'm-t-clear' }); }],
    ['/memory view', BROWSE_TTL_MS, async () => { for (let i = 0; i < 20; i++) mem.add(G, summary(`Chat ${i}. ${'word '.repeat(95)}`)); return run(memoryCommand, { sub: 'view', messageId: 'm-t-view' }); }],
    ['/mymemory list', BROWSE_TTL_MS, async () => { mem.add(G, fact('Alex likes tea.')); return run(myMemory, { sub: 'list', messageId: 'm-t-list' }); }],
    ['/quiet undo', CONFIRM_TTL_MS, async () => { await run(quiet); return run(quiet, { messageId: 'm-t-quiet' }); }],
  ])('%s: its controls last as long as the shared time for its kind says', async (_, ttl, start) => {
    const { interaction } = await start();
    jest.advanceTimersByTime(ttl - 1);
    expect(interaction.editReply).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
  });

  test('the two times are a minute for a question and ten minutes for browsing, both well inside the 15 a token lasts', () => {
    expect(CONFIRM_TTL_MS).toBe(60_000);
    expect(BROWSE_TTL_MS).toBe(10 * 60_000);
    expect(TOKEN_LIFETIME_MS).toBeLessThan(15 * 60_000);
    expect(BROWSE_TTL_MS).toBeLessThan(TOKEN_LIFETIME_MS);
  });

  test('a timer that cannot work out what to disable logs one line and throws nothing (not even a rejection nobody is waiting for)', async () => {
    const interaction = { reply: jest.fn(async () => ({ resource: { message: { id: 'm-bad-rows' } } })), editReply: jest.fn(async () => {}) };
    const timers = jest.spyOn(global, 'setTimeout');
    await replyWithControls(interaction, withControls('Pick', [null], 1000));
    const [whenTimeIsUp] = timers.mock.calls.find(([, ms]) => ms === 1000);   // what runs at the end of the time, taken to be run here and waited for
    await expect(whenTimeIsUp()).resolves.toBeUndefined();
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(logged()).toMatch(/^\[Discord\] Controls that ran out could not be disabled: /);
    timers.mockRestore();
    jest.clearAllTimers();
  });
});

describe('commandReply: a reply with controls that came back without its message', () => {
  test('says so in one line (nothing secret in it), and sets no timer, since there is no message to take them from', async () => {
    jest.useFakeTimers();
    const interaction = { reply: jest.fn(async () => ({ resource: {} })), editReply: jest.fn() };
    await replyWithControls(interaction, withControls('Pick', [{ type: 1, components: [] }], 1000));
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(String(console.warn.mock.calls[0])).toMatch(/^\[Discord\] A reply with controls came back without its message/);
    expect(String(console.warn.mock.calls[0])).not.toContain(TOKEN);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a reply with no controls has nothing to say about it', async () => {
    const interaction = { reply: jest.fn(async () => undefined), editReply: jest.fn() };
    await replyWithControls(interaction, withControls('Just text', [], 1000));
    expect(console.warn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// handlePress: the one wrapper for a press
// ---------------------------------------------------------------------------

describe('commandReply: handlePress', () => {
  const idOf = (action, ...more) => componentId('thing', action, ALEX, ...more);
  const pressOn = (customId, over = {}) => ({
    customId, user: { id: ALEX }, message: { id: `hp-${++messages}`, createdTimestamp: NOW },
    update: jest.fn(async () => {}), reply: jest.fn(async () => {}), ...over,
  });
  const handle = (interaction, actions, extra = {}) => handlePress(interaction, 'thing', { actions, now: () => NOW, ...extra });

  test('runs the action found by name, for the person who pressed, with what follows in the id, and answers with its text and no controls', async () => {
    const run = jest.fn(() => 'done');
    const i = pressOn(idOf('go', '7', '8'));
    await expect(handle(i, { go: { ttlMs: 1000, run } })).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ interaction: i, action: 'go', userId: ALEX, more: ['7', '8'] });
    expect(i.update).toHaveBeenCalledWith({ content: 'done', components: [], allowedMentions: NO_PINGS });
  });

  test('waits for an action that takes time, and an answer with controls puts those on the message', async () => {
    const i = pressOn(idOf('go'));
    await handle(i, { go: { ttlMs: 1000, run: async () => { await Promise.resolve(); return withControls('again', ['row'], 1000); } } });
    expect(i.update).toHaveBeenCalledWith({ content: 'again', components: ['row'], allowedMentions: NO_PINGS });
  });

  test.each([
    ['an action nobody knows', idOf('explode')],
    ['an action in the table with nothing to run', idOf('empty')],
    ['an id of another command', componentId('other', 'go', ALEX)],
    ['an id of another version', `thing:v2:go:${ALEX}`],
    ['an id with no person in it', 'thing:v1:go'],
    ['no id at all', undefined],
    ['a name every object has', idOf('constructor')],
    ['a name that would reach the prototype', idOf('__proto__')],
    ['another one', idOf('toString')],
  ])('%s: put away with UNKNOWN_CONTROL, and nothing at all is run', async (_, customId) => {
    const run = jest.fn(() => 'done');
    const i = pressOn(customId);
    await handle(i, { go: { ttlMs: 1000, run }, empty: { ttlMs: 1000 } });
    expect(run).not.toHaveBeenCalled();
    expect(i.update).toHaveBeenCalledWith({ content: UNKNOWN_CONTROL, components: [], allowedMentions: NO_PINGS });
  });

  test('a name that is only on the table\'s prototype is not an action', async () => {
    const run = jest.fn(() => 'done');
    const inherited = Object.create({ sneaky: { ttlMs: 1000, run } });
    const i = pressOn(idOf('sneaky'));
    await handle(i, inherited);
    expect(run).not.toHaveBeenCalled();
    expect(i.update.mock.calls[0][0].content).toBe(UNKNOWN_CONTROL);
  });

  test('someone else is told privately, and nothing is run', async () => {
    const run = jest.fn(() => 'done');
    const i = pressOn(idOf('go'), { user: { id: BO } });
    await handle(i, { go: { ttlMs: 1000, run } });
    expect(run).not.toHaveBeenCalled();
    expect(i.reply).toHaveBeenCalledWith({ content: NOT_YOURS, flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS });
    expect(i.update).not.toHaveBeenCalled();
  });

  test('the action\'s own time, and its once, are what decide: too old is put away, a second press is told it was seen to', async () => {
    const run = jest.fn(() => 'done');
    const actions = { go: { ttlMs: 1000, once: true, run }, look: { ttlMs: 5000, run } };
    const old = pressOn(idOf('go'), { message: { id: `hp-old-${++messages}`, createdTimestamp: NOW - 1001 } });
    await handle(old, actions);
    expect(old.update.mock.calls[0][0].content).toBe(EXPIRED);
    const long = pressOn(idOf('look'), { message: { id: `hp-long-${++messages}`, createdTimestamp: NOW - 1001 } });
    await handle(long, actions);
    expect(long.update.mock.calls[0][0].content).toBe('done');                 // the same age, a longer time
    const message = { id: `hp-twice-${++messages}`, createdTimestamp: NOW };
    await handle(pressOn(idOf('go'), { message }), actions);
    const second = pressOn(idOf('go'), { message });
    await handle(second, actions);
    expect(second.reply.mock.calls[0][0].content).toBe(ALREADY_DONE);
    expect(run).toHaveBeenCalledTimes(2);                                      // the one that was too old did not run, the second press did not
  });

  test('an action that fails is answered with what whenFailed says, given the error and the press; without whenFailed the error comes out', async () => {
    const boom = new Error('boom');
    const actions = { go: { ttlMs: 1000, run: () => { throw boom; } } };
    const whenFailed = jest.fn(() => 'could not');
    const i = pressOn(idOf('go'));
    await handle(i, actions, { whenFailed });
    expect(whenFailed).toHaveBeenCalledWith(boom, { interaction: i, action: 'go', userId: ALEX, more: [] });
    expect(i.update.mock.calls[0][0].content).toBe('could not');
    await expect(handle(pressOn(idOf('go')), actions)).rejects.toBe(boom);
  });

  test('a press that cannot be answered does not throw, and logs one line without the token', async () => {
    const i = pressOn(idOf('go'), { update: jest.fn(async () => { throw refused(); }) });
    await expect(handle(i, { go: { ttlMs: 1000, run: () => 'done' } })).resolves.toBeUndefined();
    expect(logged()).toBe('[Discord] A control could not be answered: Unknown interaction');
  });
});

describe('/memory, /mymemory and /quiet: a button is reached by its name, never as "whichever is left"', () => {
  test('"Keep it" and the page buttons never clear anything, however the store is asked', async () => {
    mem.add(G, note('One.'));
    for (let i = 0; i < 20; i++) mem.add(G, summary(`Chat ${i}. ${'word '.repeat(95)}`));
    const spy = jest.spyOn(mem, 'clear');
    const asked = (await run(memoryCommand, { sub: 'clear' })).reply;
    await press(memoryCommand, asked, { label: 'Keep it' });
    const { reply } = await run(memoryCommand, { sub: 'view' });
    await press(memoryCommand, reply, { label: 'Next' });
    await press(memoryCommand, { components: [{ components: [{ label: 'x', custom_id: `memory:v1:wipe:${ALEX}` }] }] });
    expect(spy).not.toHaveBeenCalled();
    expect(mem.list(G)).toHaveLength(21);
  });

  test('each command\'s buttons are the actions it names: nothing else answers', async () => {
    for (const [command, name, action] of [[memoryCommand, 'memory', 'clear'], [myMemory, 'mymemory', 'forget'], [quiet, 'quiet', 'undo']]) {
      const i = await press(command, { components: [{ components: [{ label: 'x', custom_id: `${name}:v1:${action}x:${ALEX}` }] }] });
      expect(updated(i).content).toBe(UNKNOWN_CONTROL);
    }
  });
});

// ---------------------------------------------------------------------------
// commandReply: what a press may be, and the small pieces
// ---------------------------------------------------------------------------

describe('commandReply: admitPress, for a press on a message of no known identity or a doubtful age', () => {
  const pressOf = (over = {}) => ({
    customId: 'x:v1:y:1', user: { id: ALEX }, message: { id: `adm-${++messages}`, createdTimestamp: NOW },
    update: jest.fn(async () => {}), reply: jest.fn(async () => {}), ...over,
  });

  test('a press whose message has no id is refused, not taken for one of its own custom id', async () => {
    const i = pressOf({ message: { createdTimestamp: NOW } });
    expect(await admitPress(i, { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW })).toBe(false);
    expect(i.update).toHaveBeenCalledWith({ content: EXPIRED, components: [], allowedMentions: NO_PINGS });
    const none = pressOf({ message: undefined });
    expect(await admitPress(none, { userId: ALEX, ttlMs: 1000, now: () => NOW })).toBe(false);
    expect(none.update.mock.calls[0][0].content).toBe(EXPIRED);
  });

  test('two presses on messages with no id are not each other\'s "used already" either', async () => {
    const a = pressOf({ message: { createdTimestamp: NOW } });
    const b = pressOf({ message: { createdTimestamp: NOW } });
    await admitPress(a, { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW });
    await admitPress(b, { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW });
    expect(b.reply).not.toHaveBeenCalled();
    expect(b.update.mock.calls[0][0].content).toBe(EXPIRED);
  });

  test('a message that is newer than the time allowed (the bot\'s clock is behind Discord\'s) is refused, as an old one is', async () => {
    const ahead = pressOf({ message: { id: `adm-ahead-${++messages}`, createdTimestamp: NOW + 1001 } });
    expect(await admitPress(ahead, { userId: ALEX, ttlMs: 1000, now: () => NOW })).toBe(false);
    expect(ahead.update.mock.calls[0][0].content).toBe(EXPIRED);
    const edge = pressOf({ message: { id: `adm-edge-${++messages}`, createdTimestamp: NOW + 1000 } });
    expect(await admitPress(edge, { userId: ALEX, ttlMs: 1000, now: () => NOW })).toBe(true);
  });

  test('a second press is told "seen to" up to the last moment the controls could be pressed, and after that it is not remembered', async () => {
    const message = { id: `adm-used-${++messages}`, createdTimestamp: NOW };
    expect(await admitPress(pressOf({ message }), { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW })).toBe(true);
    const late = pressOf({ message });
    expect(await admitPress(late, { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW + 1000 })).toBe(false);
    expect(late.reply.mock.calls[0][0].content).toBe(ALREADY_DONE);           // still inside its time
    // past its time the record is gone: with a longer time given for the same message, it is admitted afresh (no timer cleared it)
    const much = pressOf({ message });
    expect(await admitPress(much, { userId: ALEX, ttlMs: 5000, once: true, now: () => NOW + 1001 })).toBe(true);
  });

  test('remembering a once-only press sets no timer of its own', async () => {
    jest.useFakeTimers();
    await admitPress(pressOf(), { userId: ALEX, ttlMs: 1000, once: true, now: () => NOW });
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('commandReply: the small pieces', () => {
  test('withControls refuses a time that is not inside the token\'s life (and not a time at all)', () => {
    expect(TOKEN_LIFETIME_MS).toBe(14 * 60_000);
    expect(withControls('t', [], 1000)).toEqual({ content: 't', components: [], ttlMs: 1000, once: false });
    expect(withControls('t', [], TOKEN_LIFETIME_MS - 1, { once: true }).once).toBe(true);
    for (const bad of [TOKEN_LIFETIME_MS, TOKEN_LIFETIME_MS + 1, 15 * 60_000, Infinity, 0, -5, NaN, undefined, '1000']) {
      expect(() => withControls('t', [], bad)).toThrow(RangeError);
    }
  });

  test('NO_PINGS notifies nobody, and cannot be changed by anything it is handed to', () => {
    expect(NO_PINGS).toEqual({ parse: [] });
    expect(Object.isFrozen(NO_PINGS)).toBe(true);
    expect(Object.isFrozen(NO_PINGS.parse)).toBe(true);
  });

  test('every reply, press and edit uses that one, not a copy of it', async () => {
    expect(privateReply('x').allowedMentions).toBe(NO_PINGS);
    expect(editedReply('x', []).allowedMentions).toBe(NO_PINGS);
    const i = { update: jest.fn(async () => {}) };
    await answerPress(i, 'x');
    expect(i.update.mock.calls[0][0].allowedMentions).toBe(NO_PINGS);
  });

  test('editedReply leaves the text out when there is none to change, and cuts one that is too long', () => {
    expect(editedReply(undefined, ['row'])).toEqual({ components: ['row'], allowedMentions: { parse: [] } });
    expect('content' in editedReply(undefined, [])).toBe(false);
    expect(editedReply('', []).content).toBe('');
    expect(editedReply('z'.repeat(3000), []).content).toBe(commandReply.fit('z'.repeat(3000)));
  });

  test('a text with controls is told from a text', () => {
    expect(isWithControls(withControls('t', [], 1000))).toBe(true);
    expect(isWithControls({ content: 't', components: [] })).toBe(true);
    for (const not of ['text', '', null, undefined, 3, {}, { content: 't' }, { components: [] }, { content: 3, components: [] }, { content: 't', components: 'row' }]) {
      expect(isWithControls(not)).toBe(false);
    }
  });

  test('answerPress takes a text with controls as well as a text', async () => {
    const i = { update: jest.fn(async () => {}) };
    await answerPress(i, withControls('page two', ['row'], 1000));
    expect(i.update).toHaveBeenCalledWith({ content: 'page two', components: ['row'], allowedMentions: { parse: [] } });
    await answerPress(i, 'plain', ['other']);
    expect(i.update).toHaveBeenLastCalledWith({ content: 'plain', components: ['other'], allowedMentions: { parse: [] } });
  });

  test.each([
    [`library:v1:pick:pdf:${ALEX}`, 'library'],
    [`memory:v1:clear:${ALEX}`, 'memory'],
    [`memory:v2:whatever:${ALEX}`, 'memory'],
    ['a_b-c9:v12:x', 'a_b-c9'],
  ])('%s belongs to the command %s', (customId, name) => {
    expect(componentCommand(customId)).toBe(name);
  });

  test.each([
    ['library:pick'], ['memory:clear:1'], ['Memory:v1:x'], [`${'x'.repeat(33)}:v1:x`], [':v1:x'], ['memory:v1'], [''], [null], [undefined], [42],
  ])('%p belongs to no command', (customId) => {
    expect(componentCommand(customId)).toBeNull();
  });

  test('mayManageServer is Manage Server in a server the bot has cached, and nothing less strict than that', () => {
    const has = (answer) => ({ has: (flag) => (flag === PermissionFlagsBits.ManageGuild ? answer : false) });
    expect(mayManageServer({ inCachedGuild: () => true, memberPermissions: has(true) })).toBe(true);
    for (const bad of [
      { inCachedGuild: () => true, memberPermissions: has(false) },
      { inCachedGuild: () => true, memberPermissions: has('yes') },
      { inCachedGuild: () => true, memberPermissions: has(1) },
      { inCachedGuild: () => true, memberPermissions: undefined },
      { inCachedGuild: () => false, memberPermissions: has(true) },
      { inCachedGuild: () => 'yes', memberPermissions: has(true) },
      { memberPermissions: has(true) },
      {},
    ]) expect(mayManageServer(bad)).toBe(false);
  });
});

describe('Manage Server is asked one way everywhere: /memory (run, press, suggest) and /engage', () => {
  const lax = { has: () => 'yes' };   // an answer that is truthy and not true: nobody should be let in on it

  test('an answer that is not exactly true is refused by every one of them', async () => {
    mem.add(G, note('Chess on Fridays.'));
    const base = (extra) => ({
      guildId: G, inCachedGuild: () => true, memberPermissions: lax, user: { id: ALEX }, ...extra,
    });
    // /memory run
    const ran = { replies: [] };
    await memoryCommand.execute(base({
      options: { getSubcommand: () => 'status', getBoolean: () => null, getString: () => null },
      reply: jest.fn(async (r) => { ran.replies.push(r); }),
    }));
    expect(ran.replies[0].content).toMatch(/Manage Server permission/);
    // /engage run
    const engaged = { replies: [] };
    await engage.execute(base({
      options: { getSubcommandGroup: () => null, getSubcommand: () => 'status' },
      reply: jest.fn(async (r) => { engaged.replies.push(r); }),
    }));
    expect(engaged.replies[0].content).toMatch(/Manage Server permission/);
    // /memory suggestions
    const respond = jest.fn(async () => {});
    await memoryCommand.autocomplete(base({
      options: { getSubcommand: () => 'remove', getFocused: () => ({ name: 'id', value: '' }) }, respond,
    }));
    expect(respond).toHaveBeenCalledWith([]);
    // /memory press
    const asked = (await run(memoryCommand, { sub: 'clear' })).reply;
    const i = await press(memoryCommand, asked, { label: 'Clear everything', permissions: lax });
    expect(i.update.mock.calls[0][0].content).toMatch(/Manage Server permission/);
    expect(mem.list(G)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// What /memory and /mymemory do with the lists they show
// ---------------------------------------------------------------------------

describe('/memory remove: suggestions are cut to 25 before they are worked on', () => {
  test('only the 25 that are offered are given a name', async () => {
    for (let i = 0; i < 30; i++) mem.add(G, note(`Note ${i}.`));
    const spy = jest.spyOn(view, 'entryLabel');
    expect(await suggest(memoryCommand, { sub: 'remove', focused: 'id' })).toHaveLength(MAX_CHOICES);
    expect(spy).toHaveBeenCalledTimes(MAX_CHOICES);
  });
});

describe('/memory clear: a server that holds only what has expired', () => {
  test('is told there is nothing to clear, and nothing is asked or written (the store\'s sweep deletes what has expired)', async () => {
    const clock = { t: Date.now() };
    const aged = memoryStore.createMemory({ dir: null, now: () => clock.t, isOptedOut: () => false, gate: () => true });
    aged.setOn(G, true);
    aged.add(G, note('Old news.'));
    clock.t += (memoryStore.TTL_DAYS + 1) * 24 * 60 * 60_000;
    jest.spyOn(memoryStore, 'getMemory').mockReturnValue(aged);
    const spy = jest.spyOn(aged, 'clear');
    const { reply } = await run(memoryCommand, { sub: 'clear' });
    expect(reply.content).toBe('He holds nothing for this server, so there is nothing to clear.');
    expect(reply.components).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  test('one that holds something is asked about, with the count, once', async () => {
    mem.add(G, note('One.'));
    const { reply } = await run(memoryCommand, { sub: 'clear' });
    expect(reply.content).toMatch(/\(1 entry\)/);
    expect(controlsOf(reply)).toHaveLength(2);
  });
});

describe('both id options are as long as the one length every command shares', () => {
  test('/memory remove and /mymemory forget', () => {
    const optionOf = (command, sub) => command.data.toJSON().options.find((o) => o.name === sub).options.find((o) => o.name === 'id');
    expect(optionOf(memoryCommand, 'remove').max_length).toBe(view.MAX_ID_INPUT);
    expect(optionOf(myMemory, 'forget').max_length).toBe(view.MAX_ID_INPUT);
    expect(view.MAX_ID_INPUT).toBeGreaterThanOrEqual(memoryStore.ENTRY_ID_LENGTH);
  });
});

describe('/mymemory list: the footer and the menu agree about how many it offers', () => {
  const notes = (n) => { for (let i = 0; i < n; i++) mem.add(G, note(`Note ${i}.`)); };
  const listedIds = (reply) => [...reply.content.matchAll(/^`([0-9a-f]+)`/gm)].map((m) => m[1]);

  test.each([[MAX_CHOICES], [MAX_CHOICES + 1], [MAX_CHOICES + 5]])('%i entries listed: the menu offers the first of them, and the footer says so only when it has to', async (count) => {
    notes(count);
    const { reply } = await run(myMemory, { sub: 'list' });
    const [menu] = controlsOf(reply);
    const listed = listedIds(reply);
    expect(listed).toHaveLength(count);
    expect(menu.options.map((o) => o.value)).toEqual(listed.slice(0, MAX_CHOICES));   // the newest are listed first, and are the ones offered
    const said = reply.content.includes(`The menu offers the newest ${MAX_CHOICES}.`);
    expect(said).toBe(count > MAX_CHOICES);
    expect(reply.content.endsWith('/forgetme.' + (said ? ` The menu offers the newest ${MAX_CHOICES}.` : ''))).toBe(true);
    expect(reply.content.length).toBeLessThanOrEqual(2000);
  });

  test('a long list of which only a few are shown does not claim a limit of the menu: the menu offers all that are shown', async () => {
    for (let i = 0; i < 40; i++) mem.add(G, summary(`Chat ${i}. ${'word '.repeat(40)}`));
    const { reply } = await run(myMemory, { sub: 'list' });
    const [menu] = controlsOf(reply);
    const listed = listedIds(reply);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.length).toBeLessThanOrEqual(MAX_CHOICES);
    expect(menu.options.map((o) => o.value)).toEqual(listed);
    expect(reply.content).toMatch(/\.\.\.and \d+ more not shown here\./);
    expect(reply.content).not.toContain('The menu offers');
    expect(reply.content.length).toBeLessThanOrEqual(2000);
  });

  test('what fits is worked out once per listing: an entry that is not shown is read once', async () => {
    const reads = new Map();
    const entries = Array.from({ length: 40 }, (_, i) => {
      const e = { id: String(10000000 + i), kind: 'note', at: Date.UTC(2026, 5, 1), about: [ALEX] };
      Object.defineProperty(e, 'text', { enumerable: true, get() { reads.set(i, (reads.get(i) ?? 0) + 1); return `Note ${i}. ${'word '.repeat(40)}`; } });
      return e;
    });
    jest.spyOn(mem, 'list').mockReturnValue(entries);
    const { reply } = await run(myMemory, { sub: 'list' });
    const shown = listedIds(reply).length;
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(40);
    expect(reads.get(39)).toBe(1);
    expect(reads.get(0)).toBeGreaterThan(1);                                  // (what is shown is read again to be written out)
  });

  test('an id picked from the menu is named only if it is as long as the store makes them, and hex', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const { reply } = await run(myMemory, { sub: 'list' });
    jest.spyOn(mem, 'removeOwn').mockReturnValue({ ok: true, removed: true });
    const exact = 'a'.repeat(memoryStore.ENTRY_ID_LENGTH);
    expect(updated(await press(myMemory, reply, { value: exact })).content.startsWith(`Deleted \`${exact}\`.\n\n`)).toBe(true);
    expect(updated(await press(myMemory, reply, { value: tea.id })).content.startsWith(`Deleted \`${tea.id}\`.\n\n`)).toBe(true);
    for (const odd of ['zzz', 'abc', `${exact}a`, exact.slice(1), exact.replace(/a$/, 'g'), '']) {
      expect(updated(await press(myMemory, reply, { value: odd })).content.startsWith('Deleted.\n\n')).toBe(true);
    }
  });

  test('one that was deleted meanwhile is said to have been already gone (not mistyped), and the list is shown again', async () => {
    const tea = mem.add(G, fact('Alex likes tea.')).entry;
    const chess = mem.add(G, note('Chess on Fridays.')).entry;
    const { reply } = await run(myMemory, { sub: 'list' });
    mem.removeOwn(G, ALEX, tea.id);                                           // from another list, say
    const answer = updated(await press(myMemory, reply, { value: tea.id }));
    expect(answer.content.startsWith('That one was already gone.\n\n')).toBe(true);
    expect(answer.content).toContain(chess.id);
    expect(answer.content).not.toMatch(/Use the id shown/);
  });

  test('typed with the subcommand, an id that is not there is said to be one he does not hold (it may be mistyped)', async () => {
    mem.add(G, fact('Alex likes tea.'));
    const { reply } = await run(myMemory, { sub: 'forget', options: { id: 'deadbeef' } });
    expect(reply.content).toMatch(/^He holds nothing with that id that came from you or from a chat you were in\. Use the id shown by \/mymemory list\.$/);
    const deleted = await run(myMemory, { sub: 'forget', options: { id: mem.list(G)[0].id } });
    expect(deleted.reply.content).toBe('Deleted.');
  });
});

describe('/mymemory list: the footer is never what is cut', () => {
  test('whatever the length of the lines, the whole footer is there, and says the menu offers 25 exactly when it offers fewer than are shown', async () => {
    const lineLengths = [];
    for (let len = 10; len <= 70; len += 1) {
      const entries = Array.from({ length: 120 }, (_, i) => ({
        id: String(10000000 + i), kind: 'note', text: `N${i}`.padEnd(len, '.'), at: Date.UTC(2026, 5, 1), about: [ALEX],
      }));
      jest.spyOn(mem, 'list').mockReturnValue(entries);
      const { reply } = await run(myMemory, { sub: 'list' });
      const shown = [...reply.content.matchAll(/^`([0-9a-f]+)`/gm)].length;
      const said = reply.content.includes('The menu offers the newest');
      expect(reply.content.length).toBeLessThanOrEqual(2000);
      expect(reply.content.endsWith(`/forgetme.${said ? ` The menu offers the newest ${MAX_CHOICES}.` : ''}`)).toBe(true);
      expect(said).toBe(shown > MAX_CHOICES);
      expect(controlsOf(reply)[0].options).toHaveLength(Math.min(shown, MAX_CHOICES));
      lineLengths.push(shown);
    }
    expect(Math.max(...lineLengths)).toBeGreaterThan(MAX_CHOICES);            // (the lengths do reach the case where the note is needed)
    expect(Math.min(...lineLengths)).toBeLessThanOrEqual(MAX_CHOICES);
  });
});

describe('commandReply: a confirmation that was acted on', () => {
  test('whose answer could not be shown is not later said to have done nothing', async () => {
    jest.useFakeTimers();
    mem.add(G, note('One.'));
    const { reply, interaction } = await run(memoryCommand, { sub: 'clear', messageId: 'm-unshown' });
    await press(memoryCommand, reply, { label: 'Clear everything', messageId: 'm-unshown', update: async () => { throw refused(); } });
    expect(mem.list(G)).toEqual([]);                                         // it was done
    jest.advanceTimersByTime(2 * CONFIRM_TTL_MS);
    expect(interaction.editReply).not.toHaveBeenCalled();                    // so what takes the controls away must not say it was not
  });
});

describe('/mymemory list: the note on the menu is kept room for, down to the last character', () => {
  // The text length of the first 32 entries, found by search. Packed this tightly, with three digits in "...and 103 more not shown here.",
  // a note that was not allowed for would make the reply 2002 characters, and it is the end of it, the footer, that would be cut.
  const TIGHT = [11, 4, 36, 28, 24, 10, 14, 30, 18, 8, 28, 23, 7, 3, 4, 28, 13, 37, 21, 12, 42, 7, 22, 33, 10, 38, 24, 5, 32, 5, 33, 13];
  const entries = [...TIGHT, ...Array.from({ length: 103 }, () => 40)].map((len, i) => ({
    id: (0x10000000 + i).toString(16), kind: 'note', text: 'x'.repeat(len), at: Date.UTC(2026, 5, 1), about: [ALEX],
  }));
  const NOTE = ` The menu offers the newest ${MAX_CHOICES}.`;

  test('the reply holds the whole footer and the note, in the most Discord takes (and the case is one where leaving the note out of the room would not have fitted)', async () => {
    jest.spyOn(mem, 'list').mockReturnValue(entries);
    const { reply } = await run(myMemory, { sub: 'list' });
    const text = reply.content;
    expect(text.length).toBeLessThanOrEqual(view.MAX_MESSAGE_CHARS);
    expect(text.endsWith(`/forgetme.${NOTE}`)).toBe(true);
    const shown = [...text.matchAll(/^`[0-9a-f]{8}` \(note,/gm)].length;
    expect(shown).toBeGreaterThan(MAX_CHOICES);
    expect(text).toContain(`...and ${entries.length - shown} more not shown here.`);
    // what the room would have been with no allowance for the note: more is shown, and then the whole reply does not fit
    const footer = text.slice(text.lastIndexOf('\nDelete one'));
    const withoutAllowance = view.firstPage(entries, { reserve: footer.length - NOTE.length });
    expect(withoutAllowance.shown.length).toBeGreaterThan(shown);
    expect(withoutAllowance.text.length + footer.length).toBeGreaterThan(view.MAX_MESSAGE_CHARS);
  });
});
