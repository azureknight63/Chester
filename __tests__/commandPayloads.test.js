'use strict';

// Characterization of what the five feature commands (/engage, /quiet, /memory, /mymemory, /forgetme)
// answer, branch by branch: the exact payload of every reply (text, flags, allowedMentions), what was
// logged, what the store was asked, and whether a failing reply came out of the handler. EXPECTED was
// recorded from the commands as they were before their plumbing moved to commandReply.js, and must not
// change with it: nothing a user sees, and nothing that decides who is pinged or who sees a reply, may.
//
// Since then, changed on purpose and recorded again (the controls themselves are tested in commandControls.test.js):
//   - /memory clear asks first, with two buttons; /memory view of more than a message has page buttons;
//   - /mymemory list has a menu to delete one entry, and its footer names it;
//   - /quiet run by someone already opted out asks, with two buttons, instead of undoing at once;
//   - /forgetme says what was done as a list of points;
//   - an entry's date is a Discord timestamp (<t:...:d>);
//   - the memory-on note says who already in the server may still be sent the privacy message.
// Changed in the scrub of the controls (nothing recorded in EXPECTED changed with it): memoryView gained the names
// entryHead, firstPage and MAX_ID_INPUT (the export list at the end of this file), and a press of a control that
// does not name a known action is answered with UNKNOWN_CONTROL, not EXPIRED (commandControls.test.js).
// Changed in a later scrub: with greetings on, the note that he stays silent says that greetings still happen.
// A reply with controls is recorded with them as Discord receives them (JSON).

const { ChannelType, MessageFlags, PermissionFlagsBits } = require('discord.js');
const engagement = require('../engagement');
const policy = require('../engagementPolicy');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const engage = require('../commands/engage');
const quiet = require('../commands/quiet');
const memoryCommand = require('../commands/memory');
const myMemory = require('../commands/mymemory');
const forgetMe = require('../commands/forgetme');

const G = '111111111111111111';
const C1 = '333333333333333333';
const C2 = '444444444444444444';
const C3 = '999999999999999999';
const T1 = '777777777777777777';
const SYS = '121212121212121212';
const USER = '555555555555555555';
const AT = Date.UTC(2026, 5, 1, 12);    // 2026-06-01, for the date shown beside an entry

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const everyoneCanView = () => ({ has: () => true });
const textChannel = (id, over = {}) => ({
  id, type: ChannelType.GuildText, nsfw: false, isThread: () => false, permissionsFor: everyoneCanView, ...over,
});
const threadIn = (parent) => ({ id: T1, type: ChannelType.PublicThread, isThread: () => true, parent });

/** An interaction that records every reply. `options` are keyed by option name. */
function fakeInteraction(spec, replies) {
  const {
    sub, group = null, options = {}, perms = true, inGuild = true, replyFails = false, subcommandThrows = false,
    channel = textChannel(C1), channels = {}, systemChannelId = null, me,
  } = spec;
  const guild = { systemChannelId, channels: { cache: new Map(Object.entries(channels)) } };
  if (me !== undefined) guild.members = { me };
  return {
    guildId: G,
    inCachedGuild: () => inGuild,
    member: { id: USER },
    memberPermissions: { has: (flag) => perms && flag === PermissionFlagsBits.ManageGuild },
    channel,
    guild,
    user: { id: USER },
    options: {
      getSubcommandGroup: () => group,
      getSubcommand: () => {
        if (subcommandThrows) throw new Error('no subcommand');
        return sub;
      },
      getString: (n) => options[n] ?? null,
      getInteger: (n) => options[n] ?? null,
      getBoolean: (n) => options[n] ?? null,
      getChannel: (n) => options[n] ?? null,
    },
    reply: jest.fn(async (r) => {
      replies.push(r.components ? { ...r, components: r.components.map((row) => JSON.parse(JSON.stringify(typeof row.toJSON === 'function' ? row.toJSON() : row))) } : r);
      if (replyFails) throw new Error('Unknown interaction');
    }),
  };
}

/** A memory store whose answers a case chooses; the commands get it from memoryStore.getMemory(). */
function useMemory(over = {}) {
  const fake = {
    setOn: jest.fn(() => ({ ok: true, on: true })),
    counts: jest.fn(() => ({ readable: true, on: true, notes: 2, facts: 1, summaries: 0, total: 3 })),
    health: jest.fn(() => ({ enabled: true, persistent: true, unreadable: [] })),
    list: jest.fn(() => []),
    remove: jest.fn(() => ({ ok: true, removed: true })),
    removeOwn: jest.fn(() => ({ ok: true, removed: true })),
    clear: jest.fn(() => ({ ok: true, removed: 3 })),
    forgetMember: jest.fn(() => ({ removed: 0, failed: 0, listFailed: false })),
    ...over,
  };
  jest.spyOn(memoryStore, 'getMemory').mockReturnValue(fake);
  return fake;
}

const boom = () => { throw new Error('boom'); };
const entry = (id, kind, text) => ({ id, kind, text, at: AT, about: [USER] });
const manyNotes = (n) => Array.from({ length: n }, (_, i) => entry(String(10000000 + i), 'note', `Note ${i}. ${'word '.repeat(40)}`));

/** What a case did, in a form that can be compared: the replies, what was logged, what the store was asked, and whether the reply failed. */
async function outcome(command, spec = {}, { memory = null } = {}) {
  const replies = [];
  const interaction = fakeInteraction(spec, replies);
  let rejected = null;
  try {
    await command.execute(interaction);
  } catch (err) {
    rejected = err.message;
  }
  const logged = console.error.mock.calls.map(([tag, ...rest]) => [String(tag), ...rest.map((x) => (x instanceof Error ? `Error: ${x.message}` : String(x)))]);
  const result = { replies, replyCalls: interaction.reply.mock.calls.length, rejected, logged };
  if (memory) {
    const asked = Object.entries(memory).filter(([, fn]) => jest.isMockFunction(fn) && fn.mock.calls.length > 0);
    if (asked.length) result.asked = Object.fromEntries(asked.map(([name, fn]) => [name, fn.mock.calls]));
  }
  return result;
}

const memCmd = (spec, opts) => outcome(memoryCommand, spec, opts);
const mineCmd = (spec, opts) => outcome(myMemory, spec, opts);
const quietCmd = (spec, opts) => outcome(quiet, spec, opts);
const forgetCmd = (spec, opts) => outcome(forgetMe, spec, opts);
const engageCmd = (spec, opts) => outcome(engage, spec, opts);

const store = () => engagement.getStore();

// ---------------------------------------------------------------------------
// The cases
// ---------------------------------------------------------------------------

const CASES = {
  // ----- /memory -----
  'memory: outside a server': () => memCmd({ sub: 'status', inGuild: false }),
  'memory: without Manage Server': () => memCmd({ sub: 'enable', options: { enabled: true }, perms: false }),
  'memory: enable on (real store, operator switch on)': () => memCmd({ sub: 'enable', options: { enabled: true } }),
  'memory: enable on when this build has every behaviour': async () => {
    const real = Object.getOwnPropertyDescriptor(memoryStore, 'BEHAVIOURS');
    const all = Object.fromEntries(Object.entries(real.value).map(([k, v]) => [k, { ...v, available: true }]));
    Object.defineProperty(memoryStore, 'BEHAVIOURS', { value: all, configurable: true });
    try {
      return await memCmd({ sub: 'enable', options: { enabled: true } });
    } finally {
      Object.defineProperty(memoryStore, 'BEHAVIOURS', real);
    }
  },
  'memory: enable off': () => memCmd({ sub: 'enable', options: { enabled: false } }),
  'memory: enable on while the operator switch is off': () => {
    delete process.env.MEMORY;
    return memCmd({ sub: 'enable', options: { enabled: true } });
  },
  'memory: enable, store unavailable': () => { const m = useMemory({ setOn: jest.fn(() => ({ ok: false, reason: 'unavailable' })) }); return memCmd({ sub: 'enable', options: { enabled: true } }, { memory: m }); },
  'memory: enable, store refuses without a reason': () => { const m = useMemory({ setOn: jest.fn(() => ({ ok: false })) }); return memCmd({ sub: 'enable', options: { enabled: true } }, { memory: m }); },
  'memory: enable, store refuses for a reason named like an inherited property': () => { const m = useMemory({ setOn: jest.fn(() => ({ ok: false, reason: 'constructor' })) }); return memCmd({ sub: 'enable', options: { enabled: true } }, { memory: m }); },
  'memory: enable off, store says gate-off': () => { const m = useMemory({ setOn: jest.fn(() => ({ ok: false, reason: 'gate-off' })) }); return memCmd({ sub: 'enable', options: { enabled: false } }, { memory: m }); },
  'memory: enable, store refuses as not allowed': () => { const m = useMemory({ setOn: jest.fn(() => ({ ok: false, reason: 'not-allowed' })) }); return memCmd({ sub: 'enable', options: { enabled: true } }, { memory: m }); },
  'memory: status of a fresh server (real store)': () => memCmd({ sub: 'status' }),
  'memory: status of a server that holds entries (real store)': () => {
    const mem = memoryStore.getMemory();
    mem.setOn(G, true);
    mem.add(G, { kind: 'note', text: 'The server plays chess on Fridays.', about: [USER] });
    mem.add(G, { kind: 'fact', text: 'Likes tea.', about: [USER] });
    mem.add(G, { kind: 'summary', text: 'A chat about tea.', about: [USER] });
    return memCmd({ sub: 'status' });
  },
  'memory: status with the operator switch off (real store)': () => {
    delete process.env.MEMORY;
    return memCmd({ sub: 'status' });
  },
  'memory: status, file unreadable, saved on disk': () => { const m = useMemory({ counts: jest.fn(() => ({ readable: false, on: false, notes: 0, facts: 0, summaries: 0, total: 0 })) }); return memCmd({ sub: 'status' }, { memory: m }); },
  'memory: status, on, kept on disk': () => { const m = useMemory(); return memCmd({ sub: 'status' }, { memory: m }); },
  'memory: status, off, operator switch off, in memory only': () => { const m = useMemory({ counts: jest.fn(() => ({ readable: true, on: false, notes: 1, facts: 1, summaries: 1, total: 3 })), health: jest.fn(() => ({ enabled: false, persistent: false, unreadable: [] })) }); return memCmd({ sub: 'status' }, { memory: m }); },
  'memory: view, file unreadable': () => { const m = useMemory({ list: jest.fn(() => null) }); return memCmd({ sub: 'view' }, { memory: m }); },
  'memory: view, nothing held': () => { const m = useMemory(); return memCmd({ sub: 'view' }, { memory: m }); },
  'memory: view, only members\' own facts held': () => { const m = useMemory({ list: jest.fn(() => [entry('aaaa1111', 'fact', 'Likes tea.')]) }); return memCmd({ sub: 'view' }, { memory: m }); },
  'memory: view, notes and summaries (facts left out)': () => {
    const m = useMemory({ list: jest.fn(() => [entry('aaaa1111', 'note', 'Chess on Fridays.'), entry('bbbb2222', 'fact', 'Likes tea.'), entry('cccc3333', 'summary', 'A chat about tea.')]) });
    return memCmd({ sub: 'view' }, { memory: m });
  },
  'memory: view, more entries than fit in a message': () => { const m = useMemory({ list: jest.fn(() => manyNotes(40)) }); return memCmd({ sub: 'view' }, { memory: m }); },
  'memory: remove, deleted (id tidied up)': () => { const m = useMemory(); return memCmd({ sub: 'remove', options: { id: '  ABCD1234 ' } }, { memory: m }); },
  'memory: remove, no such id': () => { const m = useMemory({ remove: jest.fn(() => ({ ok: true, removed: false })) }); return memCmd({ sub: 'remove', options: { id: 'abcd1234' } }, { memory: m }); },
  'memory: remove, a member\'s own fact': () => { const m = useMemory({ remove: jest.fn(() => ({ ok: false, reason: 'not-allowed' })) }); return memCmd({ sub: 'remove', options: { id: 'abcd1234' } }, { memory: m }); },
  'memory: remove, store unavailable': () => { const m = useMemory({ remove: jest.fn(() => ({ ok: false, reason: 'unavailable' })) }); return memCmd({ sub: 'remove', options: { id: 'abcd1234' } }, { memory: m }); },
  'memory: remove, refusal without a reason': () => { const m = useMemory({ remove: jest.fn(() => ({ ok: false })) }); return memCmd({ sub: 'remove', options: { id: 'abcd1234' } }, { memory: m }); },
  'memory: remove, gate-off reason is not special here': () => { const m = useMemory({ remove: jest.fn(() => ({ ok: false, reason: 'gate-off' })) }); return memCmd({ sub: 'remove', options: { id: 'abcd1234' } }, { memory: m }); },
  'memory: clear, three entries': () => { const m = useMemory(); return memCmd({ sub: 'clear' }, { memory: m }); },
  'memory: clear, one entry': () => { const m = useMemory({ clear: jest.fn(() => ({ ok: true, removed: 1 })) }); return memCmd({ sub: 'clear' }, { memory: m }); },
  'memory: clear, nothing held': () => { const m = useMemory({ clear: jest.fn(() => ({ ok: true, removed: 0 })) }); return memCmd({ sub: 'clear' }, { memory: m }); },
  'memory: clear, store unavailable': () => { const m = useMemory({ clear: jest.fn(() => ({ ok: false, reason: 'unavailable' })) }); return memCmd({ sub: 'clear' }, { memory: m }); },
  'memory: clear (real store)': () => {
    const mem = memoryStore.getMemory();
    mem.setOn(G, true);
    mem.add(G, { kind: 'note', text: 'One.', about: [USER] });
    mem.add(G, { kind: 'note', text: 'Two.', about: [USER] });
    return memCmd({ sub: 'clear' });
  },
  'memory: unknown subcommand': () => memCmd({ sub: 'nonsense' }),
  'memory: an unknown subcommand is answered without touching the store': () => {
    jest.spyOn(memoryStore, 'getMemory').mockImplementation(boom);
    return memCmd({ sub: 'nonsense' });
  },
  'memory: status fails': () => { const m = useMemory({ counts: jest.fn(boom) }); return memCmd({ sub: 'status' }, { memory: m }); },
  'memory: view fails': () => { const m = useMemory({ list: jest.fn(boom) }); return memCmd({ sub: 'view' }, { memory: m }); },
  'memory: enable fails': () => { const m = useMemory({ setOn: jest.fn(boom) }); return memCmd({ sub: 'enable', options: { enabled: true } }, { memory: m }); },
  'memory: remove fails': () => { const m = useMemory({ remove: jest.fn(boom) }); return memCmd({ sub: 'remove', options: { id: 'abcd1234' } }, { memory: m }); },
  'memory: clear fails': () => { const m = useMemory({ clear: jest.fn(boom) }); return memCmd({ sub: 'clear' }, { memory: m }); },
  'memory: the store itself cannot be reached': () => {
    jest.spyOn(memoryStore, 'getMemory').mockImplementation(boom);
    return memCmd({ sub: 'status' });
  },
  'memory: the subcommand cannot be read': () => memCmd({ sub: 'status', subcommandThrows: true }),
  'memory: the reply cannot be sent': () => memCmd({ sub: 'enable', options: { enabled: true }, replyFails: true }),
  'memory: the reply cannot be sent after a failure': () => { const m = useMemory({ counts: jest.fn(boom) }); return memCmd({ sub: 'status', replyFails: true }, { memory: m }); },
  'memory: the reply cannot be sent to a refused request': () => memCmd({ sub: 'status', perms: false, replyFails: true }),

  // ----- /mymemory -----
  'mymemory: outside a server': () => mineCmd({ sub: 'list', inGuild: false }),
  'mymemory: list, file unreadable': () => { const m = useMemory({ list: jest.fn(() => null) }); return mineCmd({ sub: 'list' }, { memory: m }); },
  'mymemory: list, nothing held': () => { const m = useMemory(); return mineCmd({ sub: 'list' }, { memory: m }); },
  'mymemory: list, a few entries': () => {
    const m = useMemory({ list: jest.fn(() => [entry('aaaa1111', 'fact', 'Likes tea.'), entry('bbbb2222', 'note', 'Chess on Fridays.')]) });
    return mineCmd({ sub: 'list' }, { memory: m });
  },
  'mymemory: list, more entries than fit in a message': () => { const m = useMemory({ list: jest.fn(() => manyNotes(40)) }); return mineCmd({ sub: 'list' }, { memory: m }); },
  'mymemory: forget, deleted (id tidied up)': () => { const m = useMemory(); return mineCmd({ sub: 'forget', options: { id: ' ABCD1234  ' } }, { memory: m }); },
  'mymemory: forget, no such id': () => { const m = useMemory({ removeOwn: jest.fn(() => ({ ok: true, removed: false })) }); return mineCmd({ sub: 'forget', options: { id: 'abcd1234' } }, { memory: m }); },
  'mymemory: forget, store unavailable': () => { const m = useMemory({ removeOwn: jest.fn(() => ({ ok: false, reason: 'unavailable' })) }); return mineCmd({ sub: 'forget', options: { id: 'abcd1234' } }, { memory: m }); },
  'mymemory: forget, refusal for a reason that is not special here': () => { const m = useMemory({ removeOwn: jest.fn(() => ({ ok: false, reason: 'not-allowed' })) }); return mineCmd({ sub: 'forget', options: { id: 'abcd1234' } }, { memory: m }); },
  'mymemory: forget, refusal without a reason': () => { const m = useMemory({ removeOwn: jest.fn(() => ({ ok: false })) }); return mineCmd({ sub: 'forget', options: { id: 'abcd1234' } }, { memory: m }); },
  'mymemory: unknown subcommand': () => mineCmd({ sub: 'nonsense' }),
  'mymemory: an unknown subcommand is answered without touching the store': () => {
    jest.spyOn(memoryStore, 'getMemory').mockImplementation(boom);
    return mineCmd({ sub: 'nonsense' });
  },
  'mymemory: list fails': () => { const m = useMemory({ list: jest.fn(boom) }); return mineCmd({ sub: 'list' }, { memory: m }); },
  'mymemory: forget fails': () => { const m = useMemory({ removeOwn: jest.fn(boom) }); return mineCmd({ sub: 'forget', options: { id: 'abcd1234' } }, { memory: m }); },
  'mymemory: the subcommand cannot be read': () => mineCmd({ sub: 'list', subcommandThrows: true }),
  'mymemory: the store itself cannot be reached': () => {
    jest.spyOn(memoryStore, 'getMemory').mockImplementation(boom);
    return mineCmd({ sub: 'list' });
  },
  'mymemory: the reply cannot be sent': () => { const m = useMemory(); return mineCmd({ sub: 'list', replyFails: true }, { memory: m }); },
  'mymemory: the reply cannot be sent outside a server': () => mineCmd({ sub: 'list', inGuild: false, replyFails: true }),

  // ----- /forgetme -----
  'forgetme: entries deleted': () => { const m = useMemory({ forgetMember: jest.fn(() => ({ removed: 3, failed: 0, listFailed: false })) }); return forgetCmd({}, { memory: m }); },
  'forgetme: one entry deleted': () => { const m = useMemory({ forgetMember: jest.fn(() => ({ removed: 1, failed: 0, listFailed: false })) }); return forgetCmd({}, { memory: m }); },
  'forgetme: nothing held': () => { const m = useMemory(); return forgetCmd({}, { memory: m }); },
  'forgetme: nothing deleted, one server could not be changed': () => { const m = useMemory({ forgetMember: jest.fn(() => ({ removed: 0, failed: 1, listFailed: false })) }); return forgetCmd({}, { memory: m }); },
  'forgetme: some deleted, three servers could not be changed': () => { const m = useMemory({ forgetMember: jest.fn(() => ({ removed: 2, failed: 3, listFailed: false })) }); return forgetCmd({}, { memory: m }); },
  'forgetme: nothing found but the folder could not be listed': () => { const m = useMemory({ forgetMember: jest.fn(() => ({ removed: 0, failed: 0, listFailed: true })) }); return forgetCmd({}, { memory: m }); },
  'forgetme: some deleted, failures, and the folder could not be listed': () => { const m = useMemory({ forgetMember: jest.fn(() => ({ removed: 2, failed: 1, listFailed: true })) }); return forgetCmd({}, { memory: m }); },
  'forgetme: nothing held (real store)': () => forgetCmd({}),
  'forgetme: the store fails': () => { const m = useMemory({ forgetMember: jest.fn(boom) }); return forgetCmd({}, { memory: m }); },
  'forgetme: the reply cannot be sent': () => { const m = useMemory(); return forgetCmd({ replyFails: true }, { memory: m }); },
  'forgetme: the reply cannot be sent after a failure': () => { const m = useMemory({ forgetMember: jest.fn(boom) }); return forgetCmd({ replyFails: true }, { memory: m }); },

  // ----- /quiet -----
  'quiet: opts out, everything deleted, settings in memory only': () => { const m = useMemory(); return quietCmd({}, { memory: m }); },
  'quiet: opts out, everything deleted, settings saved on disk': () => {
    const m = useMemory();
    jest.spyOn(store(), 'health').mockReturnValue({ problem: null, recoveredFrom: null, persistent: true });
    return quietCmd({}, { memory: m });
  },
  'quiet: opts out, not everything could be deleted': () => { const m = useMemory({ forgetMember: jest.fn(() => ({ removed: 1, failed: 1, listFailed: false })) }); return quietCmd({}, { memory: m }); },
  'quiet: opts out, the folder could not be listed': () => { const m = useMemory({ forgetMember: jest.fn(() => ({ removed: 0, failed: 0, listFailed: true })) }); return quietCmd({}, { memory: m }); },
  'quiet: opts out, deleting the memories throws': () => { const m = useMemory({ forgetMember: jest.fn(boom) }); return quietCmd({}, { memory: m }); },
  'quiet: opts out (real stores)': () => quietCmd({}),
  'quiet: opts back in': async () => {
    const m = useMemory();
    await quietCmd({}, { memory: m });
    console.error.mockClear();
    m.forgetMember.mockClear();
    return quietCmd({}, { memory: m });
  },
  'quiet: the opt-out cannot be saved': () => {
    const m = useMemory();
    store().setOptOut = boom;
    return quietCmd({}, { memory: m });
  },
  'quiet: the reply cannot be sent': () => { const m = useMemory(); return quietCmd({ replyFails: true }, { memory: m }); },
  'quiet: the reply cannot be sent after a failure': () => {
    const m = useMemory();
    store().setOptOut = boom;
    return quietCmd({ replyFails: true }, { memory: m });
  },

  // ----- /engage: who may use it -----
  'engage: outside a server': () => engageCmd({ sub: 'status', inGuild: false }),
  'engage: without Manage Server': () => engageCmd({ sub: 'level', options: { level: 'lively' }, perms: false }),

  // ----- /engage level -----
  'engage level: friendly, bot switched off': () => engageCmd({ sub: 'level', options: { level: 'friendly' } }),
  'engage level: quiet, bot switched on': () => { process.env.ENGAGEMENT = 'on'; return engageCmd({ sub: 'level', options: { level: 'quiet' } }); },
  'engage level: lively, with a channel listed': () => {
    process.env.ENGAGEMENT = 'on';
    store().addChannel(G, C1);
    return engageCmd({ sub: 'level', options: { level: 'lively' } });
  },
  'engage level: off, just switched off, with a channel listed': () => {
    process.env.ENGAGEMENT = 'on';
    store().setLevel(G, 'quiet');
    store().addChannel(G, C1);
    return engageCmd({ sub: 'level', options: { level: 'off' } });
  },
  'engage level: with greetings on and a behaviour this build lacks': () => {
    process.env.ENGAGEMENT = 'on';
    jest.replaceProperty(engagement, 'AVAILABLE', { react: true, chime: true, start: false, greet: false });
    store().setGreet(G, { on: true, channel: C3 });
    return engageCmd({ sub: 'level', options: { level: 'lively' } });
  },
  'engage level: every heads-up at once': () => {
    jest.spyOn(store(), 'health').mockReturnValue({ problem: 'could not read the file', recoveredFrom: '/x/engagement.json.corrupt-1', persistent: false });
    return engageCmd({ sub: 'level', options: { level: 'friendly' } });
  },

  // ----- /engage channel -----
  'engage channel add: the channel the command ran in': () => engageCmd({ group: 'channel', sub: 'add', channel: textChannel(C1) }),
  'engage channel add: an explicit channel': () => engageCmd({ group: 'channel', sub: 'add', options: { channel: textChannel(C2) }, channel: textChannel(C1) }),
  'engage channel add: from inside a thread': () => engageCmd({ group: 'channel', sub: 'add', channel: threadIn(textChannel(C2)) }),
  'engage channel add: already on the list': () => {
    store().addChannel(G, C1);
    return engageCmd({ group: 'channel', sub: 'add' });
  },
  'engage channel add: age-restricted': () => engageCmd({ group: 'channel', sub: 'add', channel: textChannel(C1, { nsfw: true }) }),
  'engage channel add: a voice channel': () => engageCmd({ group: 'channel', sub: 'add', channel: textChannel(C1, { type: ChannelType.GuildVoice }) }),
  'engage channel add: a channel the admin cannot see': () => engageCmd({ group: 'channel', sub: 'add', channel: textChannel(C1, { permissionsFor: () => ({ has: () => false }) }) }),
  'engage channel add: no channel at all': () => engageCmd({ group: 'channel', sub: 'add', channel: null }),
  'engage channel add: the list is full': () => {
    for (let i = 0; i < engagement.MAX_CHANNELS; i++) store().addChannel(G, String(1000000000000000 + i));
    return engageCmd({ group: 'channel', sub: 'add' });
  },
  'engage channel add: at level quiet': () => {
    process.env.ENGAGEMENT = 'on';
    store().setLevel(G, 'quiet');
    return engageCmd({ group: 'channel', sub: 'add' });
  },
  'engage channel remove: removed': () => {
    store().addChannel(G, C1);
    return engageCmd({ group: 'channel', sub: 'remove' });
  },
  'engage channel remove: the last one while the level is on': () => {
    process.env.ENGAGEMENT = 'on';
    store().setLevel(G, 'quiet');
    store().addChannel(G, C1);
    return engageCmd({ group: 'channel', sub: 'remove' });
  },
  'engage channel remove: it was not on the list': () => engageCmd({ group: 'channel', sub: 'remove' }),
  'engage channel remove: no channel at all': () => engageCmd({ group: 'channel', sub: 'remove', channel: null }),
  'engage channel remove: an age-restricted channel can still go': () => {
    store().addChannel(G, C1);
    return engageCmd({ group: 'channel', sub: 'remove', channel: textChannel(C1, { nsfw: true }) });
  },
  'engage channel: an unknown subcommand in the group': () => engageCmd({ group: 'channel', sub: 'purge' }),

  // ----- /engage greet -----
  'engage greet: on, with a channel': () => engageCmd({ sub: 'greet', options: { enabled: true, channel: textChannel(C2) } }),
  'engage greet: on, falls back to the system channel': () => engageCmd({ sub: 'greet', options: { enabled: true }, systemChannelId: SYS, channels: { [SYS]: textChannel(SYS) } }),
  'engage greet: on, falls back to the channel chosen before': () => {
    store().setGreet(G, { channel: C2 });
    return engageCmd({ sub: 'greet', options: { enabled: true }, systemChannelId: SYS, channels: { [SYS]: textChannel(SYS), [C2]: textChannel(C2) } });
  },
  'engage greet: on, nowhere to greet': () => engageCmd({ sub: 'greet', options: { enabled: true } }),
  'engage greet: on, the channel chosen before is gone': () => {
    store().setGreet(G, { channel: C2 });
    return engageCmd({ sub: 'greet', options: { enabled: true } });
  },
  'engage greet: on, the channel tried is refused (not named)': () => {
    store().setGreet(G, { channel: C2 });
    return engageCmd({ sub: 'greet', options: { enabled: true }, channels: { [C2]: textChannel(C2, { nsfw: true }) } });
  },
  'engage greet: on, the channel named is refused': () => engageCmd({ sub: 'greet', options: { enabled: true, channel: textChannel(C2, { nsfw: true }) } }),
  'engage greet: on, he could not post there (named)': () => engageCmd(
    { sub: 'greet', options: { enabled: true, channel: textChannel(C2, { permissionsFor: (who) => ({ has: () => who?.id !== 'bot' }) }) }, me: { id: 'bot' } },
  ),
  'engage greet: on, he could not post there (not named)': () => {
    store().setGreet(G, { channel: C2 });
    return engageCmd({ sub: 'greet', options: { enabled: true }, channels: { [C2]: textChannel(C2, { permissionsFor: (who) => ({ has: () => who?.id !== 'bot' }) }) }, me: { id: 'bot' } });
  },
  'engage greet: off': () => {
    store().setGreet(G, { on: true, channel: C2 });
    return engageCmd({ sub: 'greet', options: { enabled: false } });
  },
  'engage greet: off, naming a channel': () => engageCmd({ sub: 'greet', options: { enabled: false, channel: textChannel(C3) } }),

  // ----- /engage hours -----
  'engage hours: shows the current hours': () => engageCmd({ sub: 'hours' }),
  'engage hours: sets time zone and hours': () => engageCmd({ sub: 'hours', options: { timezone: ' Europe/London ', start: 23, end: 7 } }),
  'engage hours: changes only the end': () => engageCmd({ sub: 'hours', options: { end: 6 } }),
  'engage hours: start equal to end': () => engageCmd({ sub: 'hours', options: { start: 0, end: 0 } }),
  'engage hours: an unknown time zone': () => engageCmd({ sub: 'hours', options: { timezone: 'Mars/Olympus' } }),
  'engage hours: with trouble in the saved settings': () => {
    process.env.ENGAGEMENT = 'on';
    jest.spyOn(store(), 'health').mockReturnValue({ problem: 'could not read the file', recoveredFrom: null, persistent: true });
    return engageCmd({ sub: 'hours' });
  },

  // ----- /engage status -----
  'engage status: a fresh server': () => engageCmd({ sub: 'status' }),
  'engage status: configured, bot switched on': () => {
    process.env.ENGAGEMENT = 'on';
    store().setLevel(G, 'lively');
    store().addChannel(G, C1);
    store().addChannel(G, C2);
    store().setGreet(G, { on: true, channel: C3 });
    return engageCmd({ sub: 'status' });
  },
  'engage status: quiet right now': () => {
    jest.setSystemTime(new Date('2026-12-20T23:30:00Z'));
    return engageCmd({ sub: 'status' });
  },
  'engage status: with what he has done': () => {
    const governor = policy.getGovernor();
    governor.record('react', { guildId: G, channelId: C1 });
    governor.record('react', { guildId: G, channelId: C1 });
    governor.record('chime', { guildId: G, channelId: C1 });
    governor.record('chime', { guildId: '888888888888888888', channelId: C1 });
    return engageCmd({ sub: 'status' });
  },
  'engage status: a full list and every heads-up still fits': () => {
    const ids = Array.from({ length: engagement.MAX_CHANNELS }, (_, i) => String(10 ** 15 + i));
    for (const id of ids) store().addChannel(G, id);
    store().setLevel(G, 'lively');
    store().setGreet(G, { on: true, channel: C3 });
    jest.replaceProperty(engagement, 'AVAILABLE', { react: true, chime: true, start: false, greet: false });
    jest.spyOn(store(), 'health').mockReturnValue({ problem: 'could not read the file', recoveredFrom: '/x/engagement.json.corrupt-1', persistent: true });
    return engageCmd({ sub: 'status' });
  },
  'engage status: exactly the channels that are shown, no more': () => {
    for (let i = 0; i < 25; i++) store().addChannel(G, String(10 ** 15 + i));
    return engageCmd({ sub: 'status' });
  },
  'engage status: one more channel than is shown': () => {
    for (let i = 0; i < 26; i++) store().addChannel(G, String(10 ** 15 + i));
    return engageCmd({ sub: 'status' });
  },

  // ----- /engage: when things go wrong -----
  'engage: a save failure': () => {
    const err = Object.assign(new Error('Could not save the engagement settings.'), {
      code: engagement.ERROR_CODES.SAVE,
      cause: new Error("EACCES: permission denied, open '/srv/chester/engagement.json.tmp'"),
    });
    store().setLevel = () => { throw err; };
    return engageCmd({ sub: 'level', options: { level: 'quiet' } });
  },
  'engage: a bug': () => {
    store().setLevel = () => { throw new TypeError("Cannot read properties of undefined (reading 'channels')"); };
    return engageCmd({ sub: 'level', options: { level: 'quiet' } });
  },
  'engage: a mistake in the input, short': () => {
    store().setLevel = () => { throw Object.assign(new Error('short and sweet'), { code: engagement.ERROR_CODES.INPUT }); };
    return engageCmd({ sub: 'level', options: { level: 'quiet' } });
  },
  'engage: a mistake in the input, many long lines': () => {
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(90)}`);
    store().setLevel = () => { throw Object.assign(new Error(lines.join('\n')), { code: engagement.ERROR_CODES.INPUT }); };
    return engageCmd({ sub: 'level', options: { level: 'quiet' } });
  },
  'engage: a mistake in the input, one enormous line': () => {
    store().setLevel = () => { throw Object.assign(new Error('y'.repeat(5000)), { code: engagement.ERROR_CODES.INPUT }); };
    return engageCmd({ sub: 'level', options: { level: 'quiet' } });
  },
  'engage: a mistake in the input, exactly as long as a message may be': () => {
    store().setLevel = () => { throw Object.assign(new Error('z'.repeat(2000)), { code: engagement.ERROR_CODES.INPUT }); };
    return engageCmd({ sub: 'level', options: { level: 'quiet' } });
  },
  'engage: a mistake in the input, one character too long': () => {
    store().setLevel = () => { throw Object.assign(new Error('z'.repeat(2001)), { code: engagement.ERROR_CODES.INPUT }); };
    return engageCmd({ sub: 'level', options: { level: 'quiet' } });
  },
  'engage: something that is not an error is thrown': () => {
    store().setLevel = () => { throw 'plain text'; };   // eslint-disable-line no-throw-literal
    return engageCmd({ sub: 'level', options: { level: 'quiet' } });
  },
  'engage: an unknown subcommand': () => engageCmd({ sub: 'nonsense' }),
  'engage: an unknown subcommand is answered without touching the store': () => {
    jest.spyOn(engagement, 'getStore').mockImplementation(boom);
    return engageCmd({ sub: 'nonsense' });
  },
  'engage: the store itself cannot be reached': () => {
    jest.spyOn(engagement, 'getStore').mockImplementation(boom);
    return engageCmd({ sub: 'status' });
  },
  'engage: the subcommand cannot be read': () => engageCmd({ sub: 'status', subcommandThrows: true }),
  'engage: the reply cannot be sent': () => engageCmd({ sub: 'level', options: { level: 'quiet' }, replyFails: true }),
  'engage: the reply cannot be sent after a failure': () => {
    store().setLevel = boom;
    return engageCmd({ sub: 'level', options: { level: 'quiet' }, replyFails: true });
  },
  'engage: the reply cannot be sent to a refused request': () => engageCmd({ sub: 'status', perms: false, replyFails: true }),
  'engage: the reply cannot be sent outside a server': () => engageCmd({ sub: 'status', inGuild: false, replyFails: true }),
};

const EXPECTED = {
  'memory: outside a server': {
    replies: [{ content: 'This works only inside a server.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: without Manage Server': {
    replies: [
      {
        content: 'You need the Manage Server permission to change what Chester remembers.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: enable on (real store, operator switch on)': {
    replies: [
      {
        content: 'Done. Chester may now keep memories for this server. A few minutes after people talk with him (by mentioning or replying to him) he writes down, by himself, a short summary, things they told him about themselves and now and then a note about the server, and he draws on these when he answers. What was said in a channel not everyone can see is brought up only in that channel. They expire after 90 days. Members can see and delete theirs with /mymemory, and /forgetme or /quiet removes everything that came from a person. You can see the notes and summaries with /memory view; members\' own facts are shown only to them, but /memory clear deletes those too.\n\nEvery member who joins from now on is sent a private message (a direct message) that explains this and offers `/mymemory`, `/forgetme` and `/quiet`, and again every 90 days unless they press its "Don\'t remind me again" button. People whose messages are closed to bots do not get it, and nor do the people already in the server (except someone who joined in the last 3 days and is first seen after a restart without having had it), so tell them yourself. Members can opt out at any time: `/quiet` (he remembers nothing about them, and never reacts to, replies to or welcomes them on his own), `/forgetme` (deletes everything he holds from them) and `/mymemory` (to see what he holds and delete it piece by piece).',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: enable on when this build has every behaviour': {
    replies: [
      {
        content: 'Done. Chester may now keep memories for this server. A few minutes after people talk with him (by mentioning or replying to him) he writes down, by himself, a short summary, things they told him about themselves and now and then a note about the server, and he draws on these when he answers. What was said in a channel not everyone can see is brought up only in that channel. They expire after 90 days. Members can see and delete theirs with /mymemory, and /forgetme or /quiet removes everything that came from a person. You can see the notes and summaries with /memory view; members\' own facts are shown only to them, but /memory clear deletes those too.\n\nEvery member who joins from now on is sent a private message (a direct message) that explains this and offers `/mymemory`, `/forgetme` and `/quiet`, and again every 90 days unless they press its "Don\'t remind me again" button. People whose messages are closed to bots do not get it, and nor do the people already in the server (except someone who joined in the last 3 days and is first seen after a restart without having had it), so tell them yourself. Members can opt out at any time: `/quiet` (he remembers nothing about them, and never reacts to, replies to or welcomes them on his own), `/forgetme` (deletes everything he holds from them) and `/mymemory` (to see what he holds and delete it piece by piece).',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: enable off': {
    replies: [
      {
        content: 'Done. He will not keep or use memories in this server, and new members are no longer sent the privacy message. What he already holds stays until it expires after 90 days, or until you run /memory clear.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: enable on while the operator switch is off': {
    replies: [
      {
        content: 'Memory is not switched on for this bot (its operator has to set MEMORY=on), so it cannot be turned on in a server yet.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: enable, store unavailable': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { setOn: [['111111111111111111', true]] },
  },
  'memory: enable, store refuses without a reason': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { setOn: [['111111111111111111', true]] },
  },
  'memory: enable, store refuses for a reason named like an inherited property': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { setOn: [['111111111111111111', true]] },
  },
  'memory: enable off, store says gate-off': {
    replies: [
      {
        content: 'Memory is not switched on for this bot (its operator has to set MEMORY=on), so it cannot be turned on in a server yet.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { setOn: [['111111111111111111', false]] },
  },
  'memory: enable, store refuses as not allowed': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { setOn: [['111111111111111111', true]] },
  },
  'memory: status of a fresh server (real store)': {
    replies: [
      {
        content: 'Memory for this server: off\nHe holds 0 notes, 0 facts and 0 summaries.\nEntries expire after 90 days.\nNote: this bot is not keeping memories on disk right now, so they will be lost when it restarts.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: status of a server that holds entries (real store)': {
    replies: [
      {
        content: 'Memory for this server: on\nHe holds 1 note, 1 fact and 1 summary.\nEntries expire after 90 days.\nNew members are sent a private message about this, and a reminder every 90 days.\nNote: this bot is not keeping memories on disk right now, so they will be lost when it restarts.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: status with the operator switch off (real store)': {
    replies: [
      {
        content: 'Memory for this server: off (the bot\'s operator has not switched memory on, so nothing new is kept and nothing is used)\nHe holds 0 notes, 0 facts and 0 summaries.\nEntries expire after 90 days.\nNote: this bot is not keeping memories on disk right now, so they will be lost when it restarts.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: status, file unreadable, saved on disk': {
    replies: [
      {
        content: 'Memory for this server: off\nHe holds 0 notes, 0 facts and 0 summaries.\nEntries expire after 90 days.\nWarning: this server\'s memory file cannot be read right now, so memory is off for it until that is fixed, and the counts above are not real.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { counts: [['111111111111111111']], health: [[]] },
  },
  'memory: status, on, kept on disk': {
    replies: [
      {
        content: 'Memory for this server: on\nHe holds 2 notes, 1 fact and 0 summaries.\nEntries expire after 90 days.\nNew members are sent a private message about this, and a reminder every 90 days.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { counts: [['111111111111111111']], health: [[]] },
  },
  'memory: status, off, operator switch off, in memory only': {
    replies: [
      {
        content: 'Memory for this server: off (the bot\'s operator has not switched memory on, so nothing new is kept and nothing is used)\nHe holds 1 note, 1 fact and 1 summary.\nEntries expire after 90 days.\nNote: this bot is not keeping memories on disk right now, so they will be lost when it restarts.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { counts: [['111111111111111111']], health: [[]] },
  },
  'memory: view, file unreadable': {
    replies: [
      {
        content: 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { list: [['111111111111111111']] },
  },
  'memory: view, nothing held': {
    replies: [{ content: 'He holds no server notes or summaries.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { list: [['111111111111111111']] },
  },
  'memory: view, only members\' own facts held': {
    replies: [{ content: 'He holds no server notes or summaries.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { list: [['111111111111111111']] },
  },
  'memory: view, notes and summaries (facts left out)': {
    replies: [
      {
        content: '`aaaa1111` (note, <t:1780315200:d>) Chess on Fridays.\n`cccc3333` (summary, <t:1780315200:d>) A chat about tea.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      list: [
        [
          '111111111111111111',
        ],
      ],
    },
  },
  'memory: view, more entries than fit in a message': {
    replies: [
      {
        content: '`10000000` (note, <t:1780315200:d>) Note 0. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000001` (note, <t:1780315200:d>) Note 1. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000002` (note, <t:1780315200:d>) Note 2. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000003` (note, <t:1780315200:d>) Note 3. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000004` (note, <t:1780315200:d>) Note 4. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000005` (note, <t:1780315200:d>) Note 5. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000006` (note, <t:1780315200:d>) Note 6. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \nPage 1 of 6.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                custom_id: 'memory:v1:page:555555555555555555:-1',
                label: 'Previous',
                style: 2,
                disabled: true,
              },
              {
                type: 2,
                custom_id: 'memory:v1:page:555555555555555555:1',
                label: 'Next',
                style: 2,
                disabled: false,
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      list: [
        [
          '111111111111111111',
        ],
      ],
    },
  },
  'memory: remove, deleted (id tidied up)': {
    replies: [{ content: 'Deleted.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { remove: [['111111111111111111', 'abcd1234']] },
  },
  'memory: remove, no such id': {
    replies: [
      {
        content: 'He holds no note or summary with that id. Use an id shown by /memory view.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { remove: [['111111111111111111', 'abcd1234']] },
  },
  'memory: remove, a member\'s own fact': {
    replies: [
      {
        content: 'That is a member\'s own fact: they can delete it with /mymemory forget, or you can delete everything with /memory clear.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { remove: [['111111111111111111', 'abcd1234']] },
  },
  'memory: remove, store unavailable': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { remove: [['111111111111111111', 'abcd1234']] },
  },
  'memory: remove, refusal without a reason': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { remove: [['111111111111111111', 'abcd1234']] },
  },
  'memory: remove, gate-off reason is not special here': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { remove: [['111111111111111111', 'abcd1234']] },
  },
  'memory: clear, three entries': {
    replies: [
      {
        content: 'This deletes every note, summary and fact he holds for this server (3 entries), members\' own facts included, and it cannot be undone. The on/off setting is unchanged. Clear them all?',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                custom_id: 'memory:v1:clear:555555555555555555',
                label: 'Clear everything',
                style: 4,
              },
              {
                type: 2,
                custom_id: 'memory:v1:keep:555555555555555555',
                label: 'Keep it',
                style: 2,
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      counts: [
        [
          '111111111111111111',
        ],
      ],
    },
  },
  'memory: clear, one entry': {
    replies: [
      {
        content: 'This deletes every note, summary and fact he holds for this server (3 entries), members\' own facts included, and it cannot be undone. The on/off setting is unchanged. Clear them all?',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                custom_id: 'memory:v1:clear:555555555555555555',
                label: 'Clear everything',
                style: 4,
              },
              {
                type: 2,
                custom_id: 'memory:v1:keep:555555555555555555',
                label: 'Keep it',
                style: 2,
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      counts: [
        [
          '111111111111111111',
        ],
      ],
    },
  },
  'memory: clear, nothing held': {
    replies: [
      {
        content: 'This deletes every note, summary and fact he holds for this server (3 entries), members\' own facts included, and it cannot be undone. The on/off setting is unchanged. Clear them all?',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                custom_id: 'memory:v1:clear:555555555555555555',
                label: 'Clear everything',
                style: 4,
              },
              {
                type: 2,
                custom_id: 'memory:v1:keep:555555555555555555',
                label: 'Keep it',
                style: 2,
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      counts: [
        [
          '111111111111111111',
        ],
      ],
    },
  },
  'memory: clear, store unavailable': {
    replies: [
      {
        content: 'This deletes every note, summary and fact he holds for this server (3 entries), members\' own facts included, and it cannot be undone. The on/off setting is unchanged. Clear them all?',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                custom_id: 'memory:v1:clear:555555555555555555',
                label: 'Clear everything',
                style: 4,
              },
              {
                type: 2,
                custom_id: 'memory:v1:keep:555555555555555555',
                label: 'Keep it',
                style: 2,
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      counts: [
        [
          '111111111111111111',
        ],
      ],
    },
  },
  'memory: clear (real store)': {
    replies: [
      {
        content: 'This deletes every note, summary and fact he holds for this server (2 entries), members\' own facts included, and it cannot be undone. The on/off setting is unchanged. Clear them all?',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                custom_id: 'memory:v1:clear:555555555555555555',
                label: 'Clear everything',
                style: 4,
              },
              {
                type: 2,
                custom_id: 'memory:v1:keep:555555555555555555',
                label: 'Keep it',
                style: 2,
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: unknown subcommand': {
    replies: [{ content: 'I do not know that subcommand.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: an unknown subcommand is answered without touching the store': {
    replies: [{ content: 'I do not know that subcommand.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'memory: status fails': {
    replies: [
      {
        content: 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /memory failed:', 'Error: boom']],
    asked: { counts: [['111111111111111111']] },
  },
  'memory: view fails': {
    replies: [
      {
        content: 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /memory failed:', 'Error: boom']],
    asked: { list: [['111111111111111111']] },
  },
  'memory: enable fails': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /memory failed:', 'Error: boom']],
    asked: { setOn: [['111111111111111111', true]] },
  },
  'memory: remove fails': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /memory failed:', 'Error: boom']],
    asked: { remove: [['111111111111111111', 'abcd1234']] },
  },
  'memory: clear fails': {
    replies: [
      {
        content: 'This deletes every note, summary and fact he holds for this server (3 entries), members\' own facts included, and it cannot be undone. The on/off setting is unchanged. Clear them all?',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                custom_id: 'memory:v1:clear:555555555555555555',
                label: 'Clear everything',
                style: 4,
              },
              {
                type: 2,
                custom_id: 'memory:v1:keep:555555555555555555',
                label: 'Keep it',
                style: 2,
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      counts: [
        [
          '111111111111111111',
        ],
      ],
    },
  },
  'memory: the store itself cannot be reached': {
    replies: [
      {
        content: 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /memory failed:', 'Error: boom']],
  },
  'memory: the subcommand cannot be read': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /memory failed:', 'Error: no subcommand']],
  },
  'memory: the reply cannot be sent': {
    replies: [
      {
        content: 'Done. Chester may now keep memories for this server. A few minutes after people talk with him (by mentioning or replying to him) he writes down, by himself, a short summary, things they told him about themselves and now and then a note about the server, and he draws on these when he answers. What was said in a channel not everyone can see is brought up only in that channel. They expire after 90 days. Members can see and delete theirs with /mymemory, and /forgetme or /quiet removes everything that came from a person. You can see the notes and summaries with /memory view; members\' own facts are shown only to them, but /memory clear deletes those too.\n\nEvery member who joins from now on is sent a private message (a direct message) that explains this and offers `/mymemory`, `/forgetme` and `/quiet`, and again every 90 days unless they press its "Don\'t remind me again" button. People whose messages are closed to bots do not get it, and nor do the people already in the server (except someone who joined in the last 3 days and is first seen after a restart without having had it), so tell them yourself. Members can opt out at any time: `/quiet` (he remembers nothing about them, and never reacts to, replies to or welcomes them on his own), `/forgetme` (deletes everything he holds from them) and `/mymemory` (to see what he holds and delete it piece by piece).',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
  },
  'memory: the reply cannot be sent after a failure': {
    replies: [
      {
        content: 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [['[Memory] /memory failed:', 'Error: boom']],
    asked: { counts: [['111111111111111111']] },
  },
  'memory: the reply cannot be sent to a refused request': {
    replies: [
      {
        content: 'You need the Manage Server permission to change what Chester remembers.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
  },
  'mymemory: outside a server': {
    replies: [
      {
        content: 'This works only inside a server, since what he remembers is kept for each server apart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'mymemory: list, file unreadable': {
    replies: [
      {
        content: 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { list: [['111111111111111111', { userId: '555555555555555555' }]] },
  },
  'mymemory: list, nothing held': {
    replies: [
      {
        content: 'He holds nothing in this server that came from you or from a chat you were in.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { list: [['111111111111111111', { userId: '555555555555555555' }]] },
  },
  'mymemory: list, a few entries': {
    replies: [
      {
        content: '`aaaa1111` (fact, <t:1780315200:d>) Likes tea.\n`bbbb2222` (note, <t:1780315200:d>) Chess on Fridays.\nDelete one with the menu below or with /mymemory forget (then list again to see more), or everything in every server with /forgetme.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 3,
                custom_id: 'mymemory:v1:forget:555555555555555555',
                placeholder: 'Delete one of these',
                options: [
                  {
                    label: 'aaaa1111 (fact)',
                    description: 'Likes tea.',
                    value: 'aaaa1111',
                  },
                  {
                    label: 'bbbb2222 (note)',
                    description: 'Chess on Fridays.',
                    value: 'bbbb2222',
                  },
                ],
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      list: [
        [
          '111111111111111111',
          {
            userId: '555555555555555555',
          },
        ],
      ],
    },
  },
  'mymemory: list, more entries than fit in a message': {
    replies: [
      {
        content: '`10000000` (note, <t:1780315200:d>) Note 0. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000001` (note, <t:1780315200:d>) Note 1. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000002` (note, <t:1780315200:d>) Note 2. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000003` (note, <t:1780315200:d>) Note 3. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000004` (note, <t:1780315200:d>) Note 4. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000005` (note, <t:1780315200:d>) Note 5. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n`10000006` (note, <t:1780315200:d>) Note 6. word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word \n...and 33 more not shown here.\nDelete one with the menu below or with /mymemory forget (then list again to see more), or everything in every server with /forgetme.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 3,
                custom_id: 'mymemory:v1:forget:555555555555555555',
                placeholder: 'Delete one of these',
                options: [
                  {
                    label: '10000000 (note)',
                    description: 'Note 0. word word word word word word word word word word word word word word word word word word w…',
                    value: '10000000',
                  },
                  {
                    label: '10000001 (note)',
                    description: 'Note 1. word word word word word word word word word word word word word word word word word word w…',
                    value: '10000001',
                  },
                  {
                    label: '10000002 (note)',
                    description: 'Note 2. word word word word word word word word word word word word word word word word word word w…',
                    value: '10000002',
                  },
                  {
                    label: '10000003 (note)',
                    description: 'Note 3. word word word word word word word word word word word word word word word word word word w…',
                    value: '10000003',
                  },
                  {
                    label: '10000004 (note)',
                    description: 'Note 4. word word word word word word word word word word word word word word word word word word w…',
                    value: '10000004',
                  },
                  {
                    label: '10000005 (note)',
                    description: 'Note 5. word word word word word word word word word word word word word word word word word word w…',
                    value: '10000005',
                  },
                  {
                    label: '10000006 (note)',
                    description: 'Note 6. word word word word word word word word word word word word word word word word word word w…',
                    value: '10000006',
                  },
                ],
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      list: [
        [
          '111111111111111111',
          {
            userId: '555555555555555555',
          },
        ],
      ],
    },
  },
  'mymemory: forget, deleted (id tidied up)': {
    replies: [{ content: 'Deleted.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { removeOwn: [['111111111111111111', '555555555555555555', 'abcd1234']] },
  },
  'mymemory: forget, no such id': {
    replies: [
      {
        content: 'He holds nothing with that id that came from you or from a chat you were in. Use the id shown by /mymemory list.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { removeOwn: [['111111111111111111', '555555555555555555', 'abcd1234']] },
  },
  'mymemory: forget, store unavailable': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { removeOwn: [['111111111111111111', '555555555555555555', 'abcd1234']] },
  },
  'mymemory: forget, refusal for a reason that is not special here': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { removeOwn: [['111111111111111111', '555555555555555555', 'abcd1234']] },
  },
  'mymemory: forget, refusal without a reason': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { removeOwn: [['111111111111111111', '555555555555555555', 'abcd1234']] },
  },
  'mymemory: unknown subcommand': {
    replies: [{ content: 'I do not know that subcommand.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'mymemory: an unknown subcommand is answered without touching the store': {
    replies: [{ content: 'I do not know that subcommand.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'mymemory: list fails': {
    replies: [
      {
        content: 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /mymemory failed:', 'Error: boom']],
    asked: { list: [['111111111111111111', { userId: '555555555555555555' }]] },
  },
  'mymemory: forget fails': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /mymemory failed:', 'Error: boom']],
    asked: { removeOwn: [['111111111111111111', '555555555555555555', 'abcd1234']] },
  },
  'mymemory: the subcommand cannot be read': {
    replies: [
      {
        content: 'I could not change that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /mymemory failed:', 'Error: no subcommand']],
  },
  'mymemory: the store itself cannot be reached': {
    replies: [
      {
        content: 'I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /mymemory failed:', 'Error: boom']],
  },
  'mymemory: the reply cannot be sent': {
    replies: [
      {
        content: 'He holds nothing in this server that came from you or from a chat you were in.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
    asked: { list: [['111111111111111111', { userId: '555555555555555555' }]] },
  },
  'mymemory: the reply cannot be sent outside a server': {
    replies: [
      {
        content: 'This works only inside a server, since what he remembers is kept for each server apart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
  },
  'forgetme: entries deleted': {
    replies: [
      {
        content: '- Deleted 3 entries that came from you or from chats you were in, in every server.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      forgetMember: [
        [
          '555555555555555555',
        ],
      ],
    },
  },
  'forgetme: one entry deleted': {
    replies: [
      {
        content: '- Deleted 1 entry that came from you or from chats you were in, in every server.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      forgetMember: [
        [
          '555555555555555555',
        ],
      ],
    },
  },
  'forgetme: nothing held': {
    replies: [
      {
        content: '- He held nothing that came from you or from a chat you were in.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      forgetMember: [
        [
          '555555555555555555',
        ],
      ],
    },
  },
  'forgetme: nothing deleted, one server could not be changed': {
    replies: [
      {
        content: '- One server\'s memory could not be changed just now, so please run this again later.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      forgetMember: [
        [
          '555555555555555555',
        ],
      ],
    },
  },
  'forgetme: some deleted, three servers could not be changed': {
    replies: [
      {
        content: '- Deleted 2 entries that came from you or from chats you were in, in every server.\n- 3 servers\' memories could not be changed just now, so please run this again later.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      forgetMember: [
        [
          '555555555555555555',
        ],
      ],
    },
  },
  'forgetme: nothing found but the folder could not be listed': {
    replies: [
      {
        content: '- I could not look through all the servers\' memories just now, so please run this again later.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      forgetMember: [
        [
          '555555555555555555',
        ],
      ],
    },
  },
  'forgetme: some deleted, failures, and the folder could not be listed': {
    replies: [
      {
        content: '- Deleted 2 entries that came from you or from chats you were in, in every server.\n- One server\'s memory could not be changed just now, so please run this again later.\n- I could not look through all the servers\' memories just now, so please run this again later.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: {
      forgetMember: [
        [
          '555555555555555555',
        ],
      ],
    },
  },
  'forgetme: nothing held (real store)': {
    replies: [
      {
        content: '- He held nothing that came from you or from a chat you were in.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'forgetme: the store fails': {
    replies: [
      {
        content: 'Sorry, I could not do that just now, so please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /forgetme failed:', 'Error: boom']],
    asked: { forgetMember: [['555555555555555555']] },
  },
  'forgetme: the reply cannot be sent': {
    replies: [
      {
        content: '- He held nothing that came from you or from a chat you were in.\n- To stop him keeping anything new about you, use /quiet.\n- A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear.',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
    asked: {
      forgetMember: [
        [
          '555555555555555555',
        ],
      ],
    },
  },
  'forgetme: the reply cannot be sent after a failure': {
    replies: [
      {
        content: 'Sorry, I could not do that just now, so please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [['[Memory] /forgetme failed:', 'Error: boom']],
    asked: { forgetMember: [['555555555555555555']] },
  },
  'quiet: opts out, everything deleted, settings in memory only': {
    replies: [
      {
        content: 'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own, and your messages will not be sent to an AI model for that purpose. He will also remember nothing new about you, and everything he held that came from you or from a chat you were in has been deleted. A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear. If you mention him he will still answer, since you asked. To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s, so this does not hide your messages from a conversation someone else starts with him. Run `/quiet` again to undo this. Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { forgetMember: [['555555555555555555']] },
  },
  'quiet: opts out, everything deleted, settings saved on disk': {
    replies: [
      {
        content: 'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own, and your messages will not be sent to an AI model for that purpose. He will also remember nothing new about you, and everything he held that came from you or from a chat you were in has been deleted. A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear. If you mention him he will still answer, since you asked. To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s, so this does not hide your messages from a conversation someone else starts with him. Run `/quiet` again to undo this.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { forgetMember: [['555555555555555555']] },
  },
  'quiet: opts out, not everything could be deleted': {
    replies: [
      {
        content: 'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own, and your messages will not be sent to an AI model for that purpose. He will also remember nothing new about you and will not use what he already held, but I could not delete all of it just now. Please run `/forgetme` in a little while, and leave `/quiet` as it is until then. A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear. If you mention him he will still answer, since you asked. To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s, so this does not hide your messages from a conversation someone else starts with him. Run `/quiet` again to undo this. Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { forgetMember: [['555555555555555555']] },
  },
  'quiet: opts out, the folder could not be listed': {
    replies: [
      {
        content: 'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own, and your messages will not be sent to an AI model for that purpose. He will also remember nothing new about you and will not use what he already held, but I could not delete all of it just now. Please run `/forgetme` in a little while, and leave `/quiet` as it is until then. A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear. If you mention him he will still answer, since you asked. To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s, so this does not hide your messages from a conversation someone else starts with him. Run `/quiet` again to undo this. Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
    asked: { forgetMember: [['555555555555555555']] },
  },
  'quiet: opts out, deleting the memories throws': {
    replies: [
      {
        content: 'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own, and your messages will not be sent to an AI model for that purpose. He will also remember nothing new about you and will not use what he already held, but I could not delete all of it just now. Please run `/forgetme` in a little while, and leave `/quiet` as it is until then. A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear. If you mention him he will still answer, since you asked. To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s, so this does not hide your messages from a conversation someone else starts with him. Run `/quiet` again to undo this. Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Memory] /quiet could not delete what is remembered:', 'Error: boom']],
    asked: { forgetMember: [['555555555555555555']] },
  },
  'quiet: opts out (real stores)': {
    replies: [
      {
        content: 'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own, and your messages will not be sent to an AI model for that purpose. He will also remember nothing new about you, and everything he held that came from you or from a chat you were in has been deleted. A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear. If you mention him he will still answer, since you asked. To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s, so this does not hide your messages from a conversation someone else starts with him. Run `/quiet` again to undo this. Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'quiet: opts back in': {
    replies: [
      {
        content: 'You have asked him to keep quiet. Undo that? Then, in servers that have turned it on, Chester may again react to you, reply to you, greet you and remember things about you. (What was deleted stays deleted.)',
        flags: 64,
        allowedMentions: {
          parse: [],
        },
        components: [
          {
            type: 1,
            components: [
              {
                type: 2,
                custom_id: 'quiet:v1:undo:555555555555555555',
                label: 'Yes, undo /quiet',
                style: 1,
              },
              {
                type: 2,
                custom_id: 'quiet:v1:stay:555555555555555555',
                label: 'No, stay quiet',
                style: 2,
              },
            ],
          },
        ],
        withResponse: true,
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'quiet: the opt-out cannot be saved': {
    replies: [
      {
        content: 'Sorry, I could not save that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Engagement] /quiet failed:', 'Error: boom']],
  },
  'quiet: the reply cannot be sent': {
    replies: [
      {
        content: 'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own, and your messages will not be sent to an AI model for that purpose. He will also remember nothing new about you, and everything he held that came from you or from a chat you were in has been deleted. A summary of a chat you were not in, that only names you, is not covered by this: a server admin can remove it with /memory remove, or clear that server\'s memory with /memory clear. If you mention him he will still answer, since you asked. To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s, so this does not hide your messages from a conversation someone else starts with him. Run `/quiet` again to undo this. Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
    asked: { forgetMember: [['555555555555555555']] },
  },
  'quiet: the reply cannot be sent after a failure': {
    replies: [
      {
        content: 'Sorry, I could not save that just now, so nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [['[Engagement] /quiet failed:', 'Error: boom']],
  },
  'engage: outside a server': {
    replies: [{ content: 'This works only inside a server.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: without Manage Server': {
    replies: [
      {
        content: 'You need the Manage Server permission to change how Chester behaves.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage level: friendly, bot switched off': {
    replies: [
      {
        content: 'Done. Level is now **friendly**, which also replies when he has something worth adding.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> No channels are on the list yet, so he will stay silent until you add one with `/engage channel add`.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage level: quiet, bot switched on': {
    replies: [
      {
        content: 'Done. Level is now **quiet**, which reacts to messages with an emoji.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> No channels are on the list yet, so he will stay silent until you add one with `/engage channel add`.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage level: lively, with a channel listed': {
    replies: [
      {
        content: 'Done. Level is now **lively**, which also opens a conversation in a channel that has gone quiet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage level: off, just switched off, with a channel listed': {
    replies: [
      {
        content: 'Done. Level is now **off**, which does nothing.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage level: with greetings on and a behaviour this build lacks': {
    replies: [
      {
        content: 'Done. Level is now **lively**, which also opens a conversation in a channel that has gone quiet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> No channels are on the list yet, so he will stay silent until you add one with `/engage channel add`. (Greetings are separate, and still happen.)\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.\n> Not available in this version yet: conversation-starters, greetings.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage level: every heads-up at once': {
    replies: [
      {
        content: 'Done. Level is now **friendly**, which also replies when he has something worth adding.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> I am having trouble with my saved settings right now, so what you see may be out of date and changes may not be saved. The operator can read the details in my log.\n> My saved settings were damaged at some point and had to be reset. Check that this server is set up the way you left it; members who opted out with `/quiet` may need to do so again.\n> No channels are on the list yet, so he will stay silent until you add one with `/engage channel add`.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: the channel the command ran in': {
    replies: [
      {
        content: 'Added <#333333333333333333>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> The level is off, so he stays silent in these channels until you raise it with `/engage level`.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: an explicit channel': {
    replies: [
      {
        content: 'Added <#444444444444444444>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> The level is off, so he stays silent in these channels until you raise it with `/engage level`.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: from inside a thread': {
    replies: [
      {
        content: 'Added <#444444444444444444>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> The level is off, so he stays silent in these channels until you raise it with `/engage level`.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: already on the list': {
    replies: [
      {
        content: 'Already on the list: <#333333333333333333>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> The level is off, so he stays silent in these channels until you raise it with `/engage level`.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: age-restricted': {
    replies: [
      {
        content: 'I stay out of age-restricted channels, so that one cannot be used.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: a voice channel': {
    replies: [
      {
        content: 'I can only join in on regular text channels.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: a channel the admin cannot see': {
    replies: [
      {
        content: 'You cannot see that channel yourself, so I will not use it.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: no channel at all': {
    replies: [
      {
        content: 'I could not tell which channel you mean. Pick one with the channel option.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: the list is full': {
    replies: [
      {
        content: 'The list is full (50 channels). Remove one first.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel add: at level quiet': {
    replies: [
      {
        content: 'Added <#333333333333333333>.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel remove: removed': {
    replies: [
      {
        content: 'Removed <#333333333333333333>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel remove: the last one while the level is on': {
    replies: [
      {
        content: 'Removed <#333333333333333333>.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> No channels are on the list yet, so he will stay silent until you add one with `/engage channel add`.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel remove: it was not on the list': {
    replies: [
      {
        content: 'It was not on the list: <#333333333333333333>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel remove: no channel at all': {
    replies: [
      {
        content: 'I could not tell which channel you mean. Pick one with the channel option.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel remove: an age-restricted channel can still go': {
    replies: [
      {
        content: 'Removed <#333333333333333333>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage channel: an unknown subcommand in the group': {
    replies: [{ content: 'I do not know that subcommand.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, with a channel': {
    replies: [
      {
        content: 'Done. He will greet new members in <#444444444444444444>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, falls back to the system channel': {
    replies: [
      {
        content: 'Done. He will greet new members in <#121212121212121212>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, falls back to the channel chosen before': {
    replies: [
      {
        content: 'Done. He will greet new members in <#444444444444444444>.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, nowhere to greet': {
    replies: [
      {
        content: 'Pick a channel to greet people in: this server has no system channel to use by default.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, the channel chosen before is gone': {
    replies: [
      {
        content: 'Pick a channel to greet people in: this server has no system channel to use by default.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, the channel tried is refused (not named)': {
    replies: [
      {
        content: 'I would greet people in <#444444444444444444>, but: I stay out of age-restricted channels, so that one cannot be used. Pick another with the channel option.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, the channel named is refused': {
    replies: [
      {
        content: 'I stay out of age-restricted channels, so that one cannot be used.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, he could not post there (named)': {
    replies: [
      {
        content: 'I would not be able to post there: I need View Channel and Send Messages in that channel.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: on, he could not post there (not named)': {
    replies: [
      {
        content: 'I would greet people in <#444444444444444444>, but: I would not be able to post there: I need View Channel and Send Messages in that channel. Pick another with the channel option.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: off': {
    replies: [
      {
        content: 'Done. He will not greet new members.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage greet: off, naming a channel': {
    replies: [
      {
        content: 'Done. He will not greet new members.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage hours: shows the current hours': {
    replies: [
      {
        content: 'Quiet hours: 22:00-08:00 UTC. Change them with the timezone, start and end options.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage hours: sets time zone and hours': {
    replies: [
      {
        content: 'Done. He will stay silent from 23:00-07:00 Europe/London (greetings still happen).\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage hours: changes only the end': {
    replies: [
      {
        content: 'Done. He will stay silent from 22:00-06:00 UTC (greetings still happen).\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage hours: start equal to end': {
    replies: [
      {
        content: 'Done. There are no quiet hours now: only the rate limits hold him back.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage hours: an unknown time zone': {
    replies: [
      {
        content: 'Unknown time zone "Mars/Olympus". Use a name like Europe/London or America/New_York.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage hours: with trouble in the saved settings': {
    replies: [
      {
        content: 'Quiet hours: 22:00-08:00 UTC. Change them with the timezone, start and end options.\n> I am having trouble with my saved settings right now, so what you see may be out of date and changes may not be saved. The operator can read the details in my log.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage status: a fresh server': {
    replies: [
      {
        content: '**Chester\'s engagement in this server**\nLevel: **off**, which does nothing\nChannels: none\nGreetings: off\nQuiet hours: 22:00-08:00 UTC\nLast 24 hours: 0 reactions, 0 replies, 0 conversation-starters (counted since he last started up)\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage status: configured, bot switched on': {
    replies: [
      {
        content: '**Chester\'s engagement in this server**\nLevel: **lively**, which also opens a conversation in a channel that has gone quiet\nChannels: <#333333333333333333>, <#444444444444444444>\nGreetings: on, in <#999999999999999999>\nQuiet hours: 22:00-08:00 UTC\nLast 24 hours: 0 reactions, 0 replies, 0 conversation-starters (counted since he last started up)\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage status: quiet right now': {
    replies: [
      {
        content: '**Chester\'s engagement in this server**\nLevel: **off**, which does nothing\nChannels: none\nGreetings: off\nQuiet hours: 22:00-08:00 UTC (quiet right now)\nLast 24 hours: 0 reactions, 0 replies, 0 conversation-starters (counted since he last started up)\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage status: with what he has done': {
    replies: [
      {
        content: '**Chester\'s engagement in this server**\nLevel: **off**, which does nothing\nChannels: none\nGreetings: off\nQuiet hours: 22:00-08:00 UTC\nLast 24 hours: 2 reactions, 1 reply, 0 conversation-starters (counted since he last started up)\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage status: a full list and every heads-up still fits': {
    replies: [
      {
        content: '**Chester\'s engagement in this server**\nLevel: **lively**, which also opens a conversation in a channel that has gone quiet\nChannels: <#1000000000000000>, <#1000000000000001>, <#1000000000000002>, <#1000000000000003>, <#1000000000000004>, <#1000000000000005>, <#1000000000000006>, <#1000000000000007>, <#1000000000000008>, <#1000000000000009>, <#1000000000000010>, <#1000000000000011>, <#1000000000000012>, <#1000000000000013>, <#1000000000000014>, <#1000000000000015>, <#1000000000000016>, <#1000000000000017>, <#1000000000000018>, <#1000000000000019>, <#1000000000000020>, <#1000000000000021>, <#1000000000000022>, <#1000000000000023>, <#1000000000000024> and 25 more\nGreetings: on, in <#999999999999999999>\nQuiet hours: 22:00-08:00 UTC\nLast 24 hours: 0 reactions, 0 replies, 0 conversation-starters (counted since he last started up)\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> I am having trouble with my saved settings right now, so what you see may be out of date and changes may not be saved. The operator can read the details in my log.\n> My saved settings were damaged at some point and had to be reset. Check that this server is set up the way you left it; members who opted out with `/quiet` may need to do so again.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.\n> Not available in this version yet: conversation-starters, greetings.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage status: exactly the channels that are shown, no more': {
    replies: [
      {
        content: '**Chester\'s engagement in this server**\nLevel: **off**, which does nothing\nChannels: <#1000000000000000>, <#1000000000000001>, <#1000000000000002>, <#1000000000000003>, <#1000000000000004>, <#1000000000000005>, <#1000000000000006>, <#1000000000000007>, <#1000000000000008>, <#1000000000000009>, <#1000000000000010>, <#1000000000000011>, <#1000000000000012>, <#1000000000000013>, <#1000000000000014>, <#1000000000000015>, <#1000000000000016>, <#1000000000000017>, <#1000000000000018>, <#1000000000000019>, <#1000000000000020>, <#1000000000000021>, <#1000000000000022>, <#1000000000000023>, <#1000000000000024>\nGreetings: off\nQuiet hours: 22:00-08:00 UTC\nLast 24 hours: 0 reactions, 0 replies, 0 conversation-starters (counted since he last started up)\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> The level is off, so he stays silent in these channels until you raise it with `/engage level`.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage status: one more channel than is shown': {
    replies: [
      {
        content: '**Chester\'s engagement in this server**\nLevel: **off**, which does nothing\nChannels: <#1000000000000000>, <#1000000000000001>, <#1000000000000002>, <#1000000000000003>, <#1000000000000004>, <#1000000000000005>, <#1000000000000006>, <#1000000000000007>, <#1000000000000008>, <#1000000000000009>, <#1000000000000010>, <#1000000000000011>, <#1000000000000012>, <#1000000000000013>, <#1000000000000014>, <#1000000000000015>, <#1000000000000016>, <#1000000000000017>, <#1000000000000018>, <#1000000000000019>, <#1000000000000020>, <#1000000000000021>, <#1000000000000022>, <#1000000000000023>, <#1000000000000024> and 1 more\nGreetings: off\nQuiet hours: 22:00-08:00 UTC\nLast 24 hours: 0 reactions, 0 replies, 0 conversation-starters (counted since he last started up)\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> The level is off, so he stays silent in these channels until you raise it with `/engage level`.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: a save failure': {
    replies: [
      {
        content: 'Sorry, I could not save that just now, and nothing was changed. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Engagement] /engage failed:', 'Error: Could not save the engagement settings.']],
  },
  'engage: a bug': {
    replies: [
      {
        content: 'Sorry, something went wrong on my side. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [
      [
        '[Engagement] /engage failed:',
        'Error: Cannot read properties of undefined (reading \'channels\')',
      ],
    ],
  },
  'engage: a mistake in the input, short': {
    replies: [{ content: 'short and sweet', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: a mistake in the input, many long lines': {
    replies: [
      {
        content: 'line 0 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 1 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 2 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 3 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 4 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 5 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 6 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 7 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 8 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 9 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 10 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 11 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 12 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 13 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 14 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 15 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 16 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 17 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 18 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\nline 19 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n…',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: a mistake in the input, one enormous line': {
    replies: [
      {
        content: 'yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy\n…',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: a mistake in the input, exactly as long as a message may be': {
    replies: [
      {
        content: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: a mistake in the input, one character too long': {
    replies: [
      {
        content: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz\n…',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: something that is not an error is thrown': {
    replies: [
      {
        content: 'Sorry, something went wrong on my side. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Engagement] /engage failed:', 'plain text']],
  },
  'engage: an unknown subcommand': {
    replies: [{ content: 'I do not know that subcommand.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: an unknown subcommand is answered without touching the store': {
    replies: [{ content: 'I do not know that subcommand.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: null,
    logged: [],
  },
  'engage: the store itself cannot be reached': {
    replies: [
      {
        content: 'Sorry, something went wrong on my side. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Engagement] /engage failed:', 'Error: boom']],
  },
  'engage: the subcommand cannot be read': {
    replies: [
      {
        content: 'Sorry, something went wrong on my side. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: null,
    logged: [['[Engagement] /engage failed:', 'Error: no subcommand']],
  },
  'engage: the reply cannot be sent': {
    replies: [
      {
        content: 'Done. Level is now **quiet**, which reacts to messages with an emoji.\n> Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.\n> The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.\n> No channels are on the list yet, so he will stay silent until you add one with `/engage channel add`.\n> Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
  },
  'engage: the reply cannot be sent after a failure': {
    replies: [
      {
        content: 'Sorry, something went wrong on my side. Please try again later.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [['[Engagement] /engage failed:', 'Error: boom']],
  },
  'engage: the reply cannot be sent to a refused request': {
    replies: [
      {
        content: 'You need the Manage Server permission to change how Chester behaves.',
        flags: 64,
        allowedMentions: { parse: [] },
      },
    ],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
  },
  'engage: the reply cannot be sent outside a server': {
    replies: [{ content: 'This works only inside a server.', flags: 64, allowedMentions: { parse: [] } }],
    replyCalls: 1,
    rejected: 'Unknown interaction',
    logged: [],
  },
};

beforeEach(() => {
  process.env.MEMORY = 'on';
  process.env.MEMORY_DIR = 'off';
  process.env.ENGAGEMENT_FILE = 'off';
  delete process.env.ENGAGEMENT;
  memoryStore._resetShared();
  engagement._resetShared();
  policy._resetGovernor();
  jest.useFakeTimers().setSystemTime(new Date('2026-12-20T12:00:00Z'));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  delete process.env.MEMORY;
  delete process.env.MEMORY_DIR;
  delete process.env.ENGAGEMENT_FILE;
  delete process.env.ENGAGEMENT;
  memoryStore._resetShared();
  engagement._resetShared();
});

describe('what the feature commands answer, as recorded before their plumbing was shared', () => {
  test('every case has a recorded answer, and every recorded answer has a case', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(Object.keys(CASES).sort());
    expect(Object.keys(CASES).length).toBeGreaterThan(100);
  });

  test.each(Object.keys(CASES))('%s', async (name) => {
    expect(await CASES[name]()).toStrictEqual(EXPECTED[name]);
  });
});

describe('whoever asks, whatever happens, a reply is private and pings nobody', () => {
  test('so is every recorded reply, and each case sent exactly one', () => {
    let replies = 0;
    for (const [name, recorded] of Object.entries(EXPECTED)) {
      expect({ name, sent: recorded.replyCalls }).toEqual({ name, sent: 1 });
      for (const reply of recorded.replies) {
        replies += 1;
        expect({ name, flags: reply.flags }).toEqual({ name, flags: MessageFlags.Ephemeral });
        expect({ name, allowedMentions: reply.allowedMentions }).toEqual({ name, allowedMentions: { parse: [] } });
        // Nothing else, but for controls: then they are there, each for this command and this person only.
        const controls = reply.components !== undefined;
        expect(Object.keys(reply).sort()).toEqual(controls
          ? ['allowedMentions', 'components', 'content', 'flags', 'withResponse']
          : ['allowedMentions', 'content', 'flags']);
        if (controls) {
          expect(reply.withResponse).toBe(true);
          expect(reply.components.length).toBeGreaterThan(0);
          for (const row of reply.components) {
            for (const control of row.components) expect(control.custom_id).toMatch(new RegExp(`^(memory|mymemory|quiet):v1:[a-z]+:${USER}(:|$)`));
          }
        }
        expect(reply.content.length).toBeLessThanOrEqual(2000);
      }
    }
    expect(replies).toBeGreaterThan(100);
  });

  test('a reply that cannot be sent is not answered a second time, and comes out of the command', () => {
    const failing = Object.entries(CASES).filter(([name]) => /cannot be sent/.test(name));
    expect(failing.length).toBeGreaterThanOrEqual(8);
    for (const [name] of failing) expect({ name, rejected: EXPECTED[name].rejected }).toEqual({ name, rejected: 'Unknown interaction' });
    for (const [name, recorded] of Object.entries(EXPECTED)) {
      if (!/cannot be sent/.test(name)) expect({ name, rejected: recorded.rejected }).toEqual({ name, rejected: null });
    }
  });
});

describe('what memoryView still offers the commands', () => {
  test('every name it had before, and the two failure-text helpers it gained', () => {
    expect(Object.keys(view).sort()).toEqual([
      'ADMIN_CANNOT_REMOVE', 'CANNOT_CHANGE', 'CANNOT_READ', 'CAME_FROM_YOU', 'MAX_MESSAGE_CHARS', 'NAMED_ONLY',
      'countOf', 'entryLine', 'failedText', 'fit', 'formatEntries', 'privateReply', 'refusedText',
      'entryLabel', 'pagesOf', 'pageText',   // added with the date markup and the page buttons
      'entryHead', 'firstPage', 'MAX_ID_INPUT',   // added with the controls' scrub: one head for an entry, one pagesOf per listing, one id length
    ].sort());
  });

  test('the two failure texts and the phrase for whose entries are whose', () => {
    expect(view.CANNOT_READ).toBe('I cannot read what he holds for this server just now, so I cannot tell you what it is. Please try again later.');
    expect(view.CANNOT_CHANGE).toBe('I could not change that just now, so nothing was changed. Please try again later.');
    expect(view.CAME_FROM_YOU).toBe('came from you or from a chat you were in');
    expect(view.ADMIN_CANNOT_REMOVE).toBe('That is a member\'s own fact: they can delete it with /mymemory forget, or you can delete everything with /memory clear.');
  });

  test('a private reply is exactly this, and a long text is cut as before', () => {
    expect(view.privateReply('hi')).toStrictEqual({ content: 'hi', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    expect(view.MAX_MESSAGE_CHARS).toBe(2000);
    const lines = Array.from({ length: 300 }, (_, i) => `line number ${i}`).join('\n');
    const cut = view.privateReply(lines).content;
    expect(cut.length).toBeLessThanOrEqual(2000);
    expect(cut.endsWith('\n…')).toBe(true);
    expect(lines.startsWith(cut.slice(0, -2))).toBe(true);
    expect(view.fit(lines)).toBe(cut);
  });
});
