'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { MessageFlags } = require('discord.js');
const commandReply = require('../commandReply');
const view = require('../memoryView');

const { MAX_MESSAGE_CHARS, UNKNOWN_SUBCOMMAND, fit, privateReply, replyPrivately, answerPrivately, dispatch } = commandReply;

/** An interaction that records what it is asked to reply with, and can be made to fail as Discord does for one that has expired. */
function fakeInteraction({ fails = false } = {}) {
  const replies = [];
  const reply = jest.fn(async (options) => {
    replies.push(options);
    if (fails) throw new Error('Unknown interaction');
    return 'sent';
  });
  return { replies, reply };
}

/** A promise that is already being watched, so that code which forgets to wait for it fails a test instead of crashing the run. */
const watched = (promise) => { promise.catch(() => {}); return promise; };

describe('fit', () => {
  test('leaves a text that fits exactly as it is, up to the limit Discord sets', () => {
    expect(MAX_MESSAGE_CHARS).toBe(2000);                                  // Discord's own limit for a message
    expect(fit('short')).toBe('short');
    expect(fit('x'.repeat(MAX_MESSAGE_CHARS))).toBe('x'.repeat(MAX_MESSAGE_CHARS));
  });

  test('cuts a longer one at a whole line, and says so', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `line number ${i}`).join('\n');
    const cut = fit(lines);
    expect(cut.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(cut.endsWith('\n…')).toBe(true);
    expect(lines.startsWith(cut.slice(0, -2))).toBe(true);
    expect(lines.charAt(cut.length - 2)).toBe('\n');
  });

  test('one character over the limit is already cut', () => {
    const cut = fit('x'.repeat(MAX_MESSAGE_CHARS + 1));
    expect(cut.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(cut.endsWith('\n…')).toBe(true);
  });

  test('a long line with no break is cut hard rather than dropped', () => {
    const cut = fit('y'.repeat(5000));
    expect(cut).toBe(`${'y'.repeat(MAX_MESSAGE_CHARS - 2)}\n…`);
  });

  test('never in the middle of a pair of code units', () => {
    const smile = String.fromCodePoint(0x1F642);                           // two code units; the odd start puts the cut between them
    const cut = fit(`a${smile.repeat(MAX_MESSAGE_CHARS)}`);
    expect(cut.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(cut.slice(0, -2)).toBe(`a${smile.repeat((cut.length - 3) / 2)}`);
    expect(cut.slice(0, -2)).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  test('spaces left at the cut are not kept', () => {
    expect(fit(`${'x'.repeat(1990)}${' '.repeat(20)}${'y'.repeat(100)}`)).toBe(`${'x'.repeat(1990)}\n…`);
  });
});

describe('privateReply', () => {
  test('is exactly: the text, visible only to the asker, pinging nobody', () => {
    expect(privateReply('hi')).toStrictEqual({ content: 'hi', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  });

  test('keeps a channel link a link, and mentions nobody who is named in the text', () => {
    const reply = privateReply('<#123456789012345678> <@987654321098765432> @everyone @here <@&111111111111111111>');
    expect(reply.content).toContain('<@987654321098765432>');
    expect(reply.allowedMentions.parse).toEqual([]);                       // nothing at all is parsed: no users, roles or @everyone
    expect(reply.allowedMentions).not.toHaveProperty('users');
    expect(reply.allowedMentions).not.toHaveProperty('roles');
    expect(reply.allowedMentions).not.toHaveProperty('repliedUser');
  });

  test('cuts a long text to what fits', () => {
    const reply = privateReply('x'.repeat(MAX_MESSAGE_CHARS + 500));
    expect(reply.content.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    expect(reply.content).toBe(fit('x'.repeat(MAX_MESSAGE_CHARS + 500)));
  });

  test('is the one the memory commands use, not a copy of it', () => {
    expect(view.privateReply).toBe(privateReply);
    expect(view.fit).toBe(fit);
    expect(view.MAX_MESSAGE_CHARS).toBe(MAX_MESSAGE_CHARS);
  });
});

describe('replyPrivately', () => {
  test('replies once, with the private form of the text, and gives back what Discord answered', async () => {
    const interaction = fakeInteraction();
    await expect(replyPrivately(interaction, 'hello')).resolves.toBe('sent');
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    expect(interaction.replies[0]).toStrictEqual(privateReply('hello'));
  });

  test('cuts what does not fit', async () => {
    const interaction = fakeInteraction();
    await replyPrivately(interaction, 'z'.repeat(MAX_MESSAGE_CHARS * 2));
    expect(interaction.replies[0].content.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
  });

  test('says so when Discord refuses', async () => {
    await expect(replyPrivately(fakeInteraction({ fails: true }), 'hello')).rejects.toThrow('Unknown interaction');
  });
});

describe('answerPrivately', () => {
  const never = () => { throw new Error('whenFailed must not be called'); };

  test('answers with the text that was worked out, privately, once', async () => {
    const interaction = fakeInteraction();
    await expect(answerPrivately(interaction, () => 'the answer', never)).resolves.toBe('sent');
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    expect(interaction.replies[0]).toStrictEqual(privateReply('the answer'));
  });

  test('waits for a text that takes time', async () => {
    const interaction = fakeInteraction();
    await answerPrivately(interaction, async () => { await Promise.resolve(); return 'late answer'; }, never);
    expect(interaction.replies).toStrictEqual([privateReply('late answer')]);
  });

  test.each([
    ['throws', () => { throw new Error('boom'); }],
    ['rejects', () => watched(Promise.reject(new Error('boom')))],
  ])('when working out the text %s, answers with what whenFailed says, and hands it the error', async (_how, compose) => {
    const interaction = fakeInteraction();
    const whenFailed = jest.fn(() => 'could not do that');
    await answerPrivately(interaction, compose, whenFailed);
    expect(whenFailed).toHaveBeenCalledTimes(1);
    expect(whenFailed.mock.calls[0][0]).toEqual(new Error('boom'));
    expect(interaction.replies).toStrictEqual([privateReply('could not do that')]);
  });

  test.each([
    ['the text', () => 'fine', () => 'unused'],
    ['the failure text', () => { throw new Error('boom'); }, () => 'could not do that'],
  ])('%s is private and pings nobody', async (_which, compose, whenFailed) => {
    const interaction = fakeInteraction();
    await answerPrivately(interaction, compose, whenFailed);
    expect(interaction.replies[0].flags).toBe(MessageFlags.Ephemeral);
    expect(interaction.replies[0].allowedMentions).toEqual({ parse: [] });
  });

  test('a text too long for Discord is cut, and so is a failure text', async () => {
    const long = 'w'.repeat(MAX_MESSAGE_CHARS + 100);
    const ok = fakeInteraction();
    await answerPrivately(ok, () => long, never);
    expect(ok.replies[0].content.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    const failed = fakeInteraction();
    await answerPrivately(failed, () => { throw new Error('x'); }, () => long);
    expect(failed.replies[0].content.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
  });

  test('a reply that cannot be sent comes out unchanged, and is not answered with a failure text of its own', async () => {
    const interaction = fakeInteraction({ fails: true });
    const compose = jest.fn(() => 'fine');
    await expect(answerPrivately(interaction, compose, never)).rejects.toThrow('Unknown interaction');
    expect(compose).toHaveBeenCalledTimes(1);                              // the work is not done again either
    expect(interaction.reply).toHaveBeenCalledTimes(1);                    // no second, wrong "could not save"
    expect(interaction.replies[0].content).toBe('fine');
  });

  test('the same when the work had failed first: one failed reply, no more', async () => {
    const interaction = fakeInteraction({ fails: true });
    const whenFailed = jest.fn(() => 'could not do that');
    await expect(answerPrivately(interaction, () => { throw new Error('boom'); }, whenFailed)).rejects.toThrow('Unknown interaction');
    expect(whenFailed).toHaveBeenCalledTimes(1);
    expect(interaction.reply).toHaveBeenCalledTimes(1);
  });
});

describe('dispatch', () => {
  test('calls the handler registered under the key with what makeContext builds, and gives back its text', async () => {
    const handler = jest.fn(() => 'from the handler');
    const other = jest.fn(() => 'from the other one');
    const context = { guildId: '1' };
    const makeContext = jest.fn(() => context);
    await expect(dispatch(new Map([['status', handler], ['view', other]]), 'status', makeContext)).resolves.toBe('from the handler');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toBe(context);
    expect(makeContext).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  test('waits for a handler that takes time', async () => {
    const handlers = new Map([['slow', async () => { await Promise.resolve(); return 'slow text'; }]]);
    await expect(dispatch(handlers, 'slow', () => ({}))).resolves.toBe('slow text');
  });

  test('a key nobody registered is answered, and the context is not even built', async () => {
    expect(UNKNOWN_SUBCOMMAND).toBe('I do not know that subcommand.');
    const makeContext = jest.fn(() => { throw new Error('the store cannot be reached'); });
    await expect(dispatch(new Map([['status', () => 'x']]), 'nonsense', makeContext)).resolves.toBe(UNKNOWN_SUBCOMMAND);
    expect(makeContext).not.toHaveBeenCalled();
  });

  test.each(['constructor', '__proto__', 'toString', ''])('%j is not taken for a registered key', async (key) => {
    await expect(dispatch(new Map([['status', () => 'x']]), key, () => ({}))).resolves.toBe(UNKNOWN_SUBCOMMAND);
  });

  test.each([
    ['a handler that throws', new Map([['status', () => { throw new Error('boom'); }]]), () => ({})],
    ['a handler that rejects', new Map([['status', async () => { throw new Error('boom'); }]]), () => ({})],
    ['a context that cannot be built', new Map([['status', () => 'x']]), () => { throw new Error('boom'); }],
  ])('%s is a failure of the work, for answerPrivately to catch', async (_what, handlers, makeContext) => {
    await expect(dispatch(handlers, 'status', makeContext)).rejects.toThrow('boom');
    const interaction = fakeInteraction();
    await answerPrivately(interaction, () => watched(dispatch(handlers, 'status', makeContext)), () => 'could not do that');
    expect(interaction.replies).toStrictEqual([privateReply('could not do that')]);
  });
});

describe('what a memory command says when something unexpected happens (memoryView)', () => {
  const READ_ONLY = new Set(['status', 'view']);

  test('a command that only reads says it could not read, any other says it could not change, and one that cannot be named is a change', () => {
    expect(view.failedText(READ_ONLY, 'status')).toBe(view.CANNOT_READ);
    expect(view.failedText(READ_ONLY, 'view')).toBe(view.CANNOT_READ);
    for (const sub of ['enable', 'remove', 'clear', 'nonsense']) expect(view.failedText(READ_ONLY, sub)).toBe(view.CANNOT_CHANGE);
    expect(view.failedText(READ_ONLY, undefined)).toBe(view.CANNOT_CHANGE);
    expect(view.failedText(new Set(), 'status')).toBe(view.CANNOT_CHANGE);
  });

  test('the two are not the same text, and neither promises a change', () => {
    expect(view.CANNOT_READ).not.toBe(view.CANNOT_CHANGE);
    expect(view.CANNOT_CHANGE).toMatch(/nothing was changed/);
  });

  test('a refused change says what the caller has for that reason, and otherwise that nothing was changed', () => {
    const known = { 'gate-off': 'the switch is off', 'not-allowed': 'not yours' };
    expect(view.refusedText({ ok: false, reason: 'gate-off' }, known)).toBe('the switch is off');
    expect(view.refusedText({ ok: false, reason: 'not-allowed' }, known)).toBe('not yours');
    expect(view.refusedText({ ok: false, reason: 'unavailable' }, known)).toBe(view.CANNOT_CHANGE);
    expect(view.refusedText({ ok: false }, known)).toBe(view.CANNOT_CHANGE);
    expect(view.refusedText({ ok: false, reason: 'unavailable' })).toBe(view.CANNOT_CHANGE);
    expect(view.refusedText({ ok: false })).toBe(view.CANNOT_CHANGE);
  });

  test.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'])('a reason called %s is not taken for one the caller knows', (reason) => {
    expect(view.refusedText({ ok: false, reason }, { 'gate-off': 'the switch is off' })).toBe(view.CANNOT_CHANGE);
    expect(view.refusedText({ ok: false, reason })).toBe(view.CANNOT_CHANGE);
  });

  test('the reason itself is never shown', () => {
    expect(view.refusedText({ ok: false, reason: 'secret-internal-reason' })).not.toContain('secret-internal-reason');
  });
});

describe('what commandReply.js offers', () => {
  test('every name it had before the controls were scrubbed, and the ones that scrub added (none was renamed or dropped)', () => {
    const before = [
      'ALREADY_DONE', 'EXPIRED', 'MAX_CHOICES', 'MAX_CHOICE_CHARS', 'MAX_MESSAGE_CHARS', 'NOT_YOURS', 'UNKNOWN_SUBCOMMAND',
      'admitPress', 'answerPress', 'answerPressApart', 'answerPrivately', 'componentId', 'cut', 'disabledRows', 'dispatch', 'fit',
      'offerChoices', 'privateReply', 'readComponentId', 'replyPrivately', 'replyWithControls', 'withControls',
    ];
    const added = [
      'BROWSE_TTL_MS', 'CONFIRM_TTL_MS', 'NO_PINGS', 'TOKEN_LIFETIME_MS', 'UNKNOWN_CONTROL',
      'componentCommand', 'editedReply', 'handlePress', 'isWithControls', 'mayManageServer',
      'BROWSE', 'CONFIRM',
    ];
    expect(Object.keys(commandReply).sort()).toEqual([...before, ...added].sort());
  });

  test('a cut never leaves half of a pair, in fit and in cut alike', () => {
    const smile = String.fromCodePoint(0x1F642);
    for (let lead = 0; lead < 2; lead++) {
      const fitted = fit(`${'a'.repeat(lead)}${smile.repeat(MAX_MESSAGE_CHARS)}`);
      expect(fitted.slice(0, -2)).toMatch(/^a*(\p{Extended_Pictographic})*$/u);
      const short = commandReply.cut(`${'a'.repeat(lead)}${smile.repeat(80)}`, 100);
      expect(short.length).toBeLessThanOrEqual(100);
      expect(short.slice(0, -1)).toMatch(/^a*(\p{Extended_Pictographic})*$/u);
      expect(short.endsWith('…')).toBe(true);
    }
  });
});

describe('the commands leave the replying to commandReply.js', () => {
  const COMMANDS = ['engage', 'quiet', 'memory', 'mymemory', 'forgetme'];
  const source = (name) => fs.readFileSync(path.join(__dirname, '..', 'commands', `${name}.js`), 'utf8');
  // Anything that builds a reply, or sends one, by hand is a reply that need not be private or free of pings.
  // Changing the message a control is on (update), and answering a suggestion (respond), go through commandReply too.
  const BY_HAND = /\.reply\(|\.followUp\(|\.editReply\(|\.update\(|\.respond\(|\.deferUpdate\(|\.deferReply\(|MessageFlags|Ephemeral|allowedMentions|withResponse/;

  test('the scan finds what it is meant to find', () => {
    for (const hand of ['interaction.reply({', 'x.followUp(', 'i.editReply(', 'MessageFlags.Ephemeral', 'flags: 64, allowedMentions: {}',
      'interaction.update({', 'interaction.respond([])', 'i.deferUpdate()', 'withResponse: true']) {
      expect(BY_HAND.test(hand)).toBe(true);
    }
    expect(BY_HAND.test('return replyPrivately(interaction, text);')).toBe(false);
  });

  test.each(COMMANDS)('commands/%s.js sends nothing itself, and uses commandReply', (name) => {
    const text = source(name);
    expect(text).toMatch(/require\('\.\.\/commandReply'\)/);
    expect(text.match(BY_HAND)).toBeNull();
  });
});
