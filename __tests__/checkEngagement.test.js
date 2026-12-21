'use strict';

const { ApplicationFlagsBitField } = require('discord.js');
const engagement = require('../engagement');
const {
  STATE, INTENT_NAMES, inspect, decodeIntents, exitCodeFor, render, EXIT_OK, EXIT_NOT_READY, EXIT_COULD_NOT_CHECK,
} = require('../tools/check-engagement');

const F = ApplicationFlagsBitField.Flags;
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });
const fakeHttp = (impl) => ({ get: jest.fn(impl) });
const app = (flags) => async () => ({ data: { name: 'Chester', flags } });

const ENV = { APP_ENV: 'prod', PROD_DISCORD_TOKEN: 'prod-secret-token', TEST_DISCORD_TOKEN: 'test-secret-token' };
const NOTHING = { react: false, chime: false, start: false, greet: false };
const EVERYTHING = { react: true, chime: true, start: true, greet: true };

describe('decodeIntents', () => {
  test('nothing enabled', () => {
    expect(decodeIntents(0)).toEqual({ messageContent: false, guildMembers: false });
  });

  test('the "limited" flags (how Discord reports them for a bot that is not verified) count as enabled', () => {
    expect(decodeIntents(F.GatewayMessageContentLimited)).toEqual({ messageContent: true, guildMembers: false });
    expect(decodeIntents(F.GatewayGuildMembersLimited)).toEqual({ messageContent: false, guildMembers: true });
  });

  test('so do the full flags (a verified bot)', () => {
    expect(decodeIntents(F.GatewayMessageContent)).toEqual({ messageContent: true, guildMembers: false });
    expect(decodeIntents(F.GatewayGuildMembers)).toEqual({ messageContent: false, guildMembers: true });
  });

  test('both, mixed with unrelated flags', () => {
    const flags = F.GatewayMessageContentLimited | F.GatewayGuildMembers | F.GatewayPresence | F.Embedded;
    expect(decodeIntents(flags)).toEqual({ messageContent: true, guildMembers: true });
  });

  test('unrelated flags alone enable nothing', () => {
    expect(decodeIntents(F.GatewayPresence | F.Embedded)).toEqual({ messageContent: false, guildMembers: false });
  });
});

describe('the intents are named once each, wherever they are listed', () => {
  test('the portal flags, the build\'s needs and the names shown all cover exactly the same intents', () => {
    const decoded = Object.keys(decodeIntents(0)).sort();
    expect(decoded.length).toBeGreaterThan(0);
    expect(Object.keys(engagement.neededIntents({})).sort()).toEqual(decoded);
    expect(Object.keys(INTENT_NAMES).sort()).toEqual(decoded);
  });
});

describe('what this build needs is what the bot itself will ask for', () => {
  const Bits = { Guilds: 1, GuildMessages: 2, MessageContent: 4, GuildMembers: 8 };

  test('the tool and chester.js use the same rule: a build that needs an intent is a build that requests it', async () => {
    const behaviours = Object.keys(engagement.AVAILABLE);
    expect(behaviours.length).toBeGreaterThan(0);
    const portalWithNothing = fakeHttp(app(0));
    let someNeedAnIntent = 0;
    for (const behaviour of behaviours) {
      const available = { [behaviour]: true };
      const r = await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: portalWithNothing, available });
      const requested = engagement.gatewayIntents(Bits, { env: { ENGAGEMENT: 'on' }, available });
      expect(r.needed.messageContent).toBe(requested.includes(Bits.MessageContent));
      expect(r.needed.guildMembers).toBe(requested.includes(Bits.GuildMembers));
      // and a build that requests an intent the portal lacks is exactly a build the tool refuses
      expect(r.ok).toBe(!(r.needed.messageContent || r.needed.guildMembers));
      if (!r.ok) someNeedAnIntent += 1;
    }
    expect(someNeedAnIntent).toBeGreaterThan(0);   // not vacuous
  });

  test('"the finished feature" is every behaviour this build knows about, not a list kept here', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(app(0)), available: NOTHING });
    expect(r.eventually).toEqual(engagement.neededIntents(
      Object.fromEntries(Object.keys(engagement.AVAILABLE).map((b) => [b, true])),
    ));
    expect(Object.values(r.eventually).some(Boolean)).toBe(true);
  });
});

describe('inspect', () => {
  test('without a token it says which variable is missing and makes no request', async () => {
    const http = fakeHttp(app(0));
    const r = await inspect({ env: { APP_ENV: 'prod' }, http, available: NOTHING });
    expect(r).toMatchObject({ ok: false, state: 'no-token' });
    expect(r.detail).toContain('PROD_DISCORD_TOKEN');
    expect(http.get).not.toHaveBeenCalled();
  });

  test('uses the test token unless APP_ENV is prod, and the bot token as an Authorization header', async () => {
    const http = fakeHttp(app(0));
    await inspect({ env: { ...ENV, APP_ENV: 'dev' }, http, available: NOTHING });
    expect(http.get.mock.calls[0][1].headers.Authorization).toBe('Bot test-secret-token');
    await inspect({ env: ENV, http, available: NOTHING });
    expect(http.get.mock.calls[1][1].headers.Authorization).toBe('Bot prod-secret-token');
    expect(http.get.mock.calls[1][0]).toBe('https://discord.com/api/v10/applications/@me');
  });

  test('the token is sent exactly as the bot would send it, so a stray space cannot make the check pass when login would fail', async () => {
    const http = fakeHttp(app(0));
    await inspect({ env: { ...ENV, PROD_DISCORD_TOKEN: ' padded-token ' }, http, available: NOTHING });
    expect(http.get.mock.calls[0][1].headers.Authorization).toBe('Bot  padded-token ');
    const blank = await inspect({ env: { ...ENV, PROD_DISCORD_TOKEN: '   ' }, http, available: NOTHING });
    expect(blank.state).toBe('no-token');
  });

  test('the token is sent the way discord.js sends it: a leading "Bot " or "Bearer " is dropped, nothing else', async () => {
    const sent = async (token) => {
      const http = fakeHttp(app(0));
      await inspect({ env: { ...ENV, PROD_DISCORD_TOKEN: token }, http, available: NOTHING });
      return http.get.mock.calls[0][1].headers.Authorization;
    };
    expect(await sent('abc.def')).toBe('Bot abc.def');
    expect(await sent('Bot abc.def')).toBe('Bot abc.def');          // a .env that says PROD_DISCORD_TOKEN=Bot ... logs in fine, so it checks fine
    expect(await sent('bot abc.def')).toBe('Bot abc.def');
    expect(await sent('Bearer abc.def')).toBe('Bot abc.def');
    expect(await sent('Botabc.def')).toBe('Bot abc.def');           // discord.js's rule drops the word, even with no space
    expect(await sent('abc.Bot def')).toBe('Bot abc.Bot def');      // only at the start
  });

  test('a token that is nothing but the prefix is no token', async () => {
    const http = fakeHttp(app(0));
    for (const token of ['Bot', 'Bot ', 'Bearer   ']) {
      const r = await inspect({ env: { ...ENV, PROD_DISCORD_TOKEN: token }, http, available: NOTHING });
      expect(r.state).toBe('no-token');
    }
    expect(http.get).not.toHaveBeenCalled();
  });

  test('gate off, build needs an intent the portal lacks: NOT ready, because turning it on would make login fail', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(app(0)), available: EVERYTHING });
    expect(r).toMatchObject({ ok: false, state: STATE.MISSING_INTENT, enabled: false });
    expect(r.detail).toMatch(/ENGAGEMENT is off, but Message Content intent and Server Members intent are not enabled/);
    expect(r.detail).toMatch(/turning it on would make login fail/);
    expect(r.missing).toEqual(['messageContent', 'guildMembers']);
    expect(exitCodeFor(r)).toBe(EXIT_NOT_READY);
  });

  test('gate off, build needs an intent and the portal has it: safe to turn on', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(app(F.GatewayMessageContentLimited)), available: { react: true } });
    expect(r).toMatchObject({ ok: true, state: STATE.OK, enabled: false, missing: [] });
    expect(r.detail).toMatch(/safe to turn on/);
  });

  test('gate off, build needs nothing: fine whatever the portal says, and what is missing for later is reported', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(app(0)), available: NOTHING });
    expect(r).toMatchObject({ ok: true, state: STATE.OK, enabled: false });
    expect(r.detail).toMatch(/nothing extra is requested/);
    expect(r.portal).toEqual({ messageContent: false, guildMembers: false });
  });

  test('gate on, build needs nothing: fine even though the portal has nothing enabled', async () => {
    const r = await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: NOTHING });
    expect(r).toMatchObject({ ok: true, enabled: true });
  });

  test('gate on, build needs Message Content and the portal has it: fine', async () => {
    const r = await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(F.GatewayMessageContentLimited)), available: { react: true } });
    expect(r).toMatchObject({ ok: true, state: 'ok' });
  });

  test('gate on, build needs an intent the portal lacks: fails, naming it, since login would fail', async () => {
    const r = await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: EVERYTHING });
    expect(r).toMatchObject({ ok: false, state: 'missing-intent' });
    expect(r.detail).toMatch(/Message Content intent and Server Members intent are not enabled/);
  });

  test('gate on, only one of two needed intents missing', async () => {
    const r = await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(F.GatewayMessageContentLimited)), available: EVERYTHING });
    expect(r.state).toBe('missing-intent');
    expect(r.detail).toMatch(/Server Members intent is not enabled/);
    expect(r.detail).not.toMatch(/Message Content/);
  });

  test('a rejected token and a network failure are told apart', async () => {
    const bad = await inspect({ env: ENV, http: fakeHttp(async () => { throw httpError(401); }) });
    expect(bad).toMatchObject({ ok: false, state: 'bad-token' });
    const down = await inspect({ env: ENV, http: fakeHttp(async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); }) });
    expect(down).toMatchObject({ ok: false, state: 'unreachable' });
    const odd = await inspect({ env: ENV, http: fakeHttp(async () => { throw httpError(503); }) });
    expect(odd.detail).toContain('503');
  });

  test.each([[{}], [undefined], ['<html>gateway error</html>'], [{ flags: 'lots' }], [{ flags: null }]])(
    'an answer without usable flags (%j) is not read as "nothing enabled": it could not be checked',
    async (data) => {
      const r = await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(async () => ({ data })), available: EVERYTHING });
      expect(r).toMatchObject({ ok: false, state: 'unexpected-response' });
      expect(r.portal).toBeUndefined();
      expect(exitCodeFor(r)).toBe(EXIT_COULD_NOT_CHECK);
    },
  );

  test('flags of 0 are a real answer: nothing is enabled', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(app(0)), available: NOTHING });
    expect(r.portal).toEqual({ messageContent: false, guildMembers: false });
  });

  test('no result or rendering ever contains the token', async () => {
    const results = [
      await inspect({ env: ENV, http: fakeHttp(app(0)), available: NOTHING }),
      await inspect({ env: ENV, http: fakeHttp(async () => { throw httpError(401); }) }),
      await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: EVERYTHING }),
    ];
    for (const r of results) {
      expect(JSON.stringify(r)).not.toMatch(/secret/);
      expect(render(r)).not.toMatch(/secret/);
    }
  });
});

describe('MEMORY=on asks for the Server Members intent by itself', () => {
  const MEMBERS = F.GatewayGuildMembersLimited;
  const memoryOnly = { ...ENV, MEMORY: 'on' };

  test('the tool asks for what chester.js asks for: with MEMORY on and ENGAGEMENT off, only Server Members', async () => {
    const r = await inspect({ env: memoryOnly, http: fakeHttp(app(MEMBERS)), available: EVERYTHING });
    const requested = engagement.gatewayIntents({ Guilds: 1, GuildMessages: 2, MessageContent: 4, GuildMembers: 8 }, { env: memoryOnly, available: EVERYTHING, members: true });
    expect(requested).toEqual([1, 2, 8]);                                           // the rule the bot logs in by
    expect(r.memory).toBe(true);
    expect(r.missingNow).toEqual([]);                                               // so login works
  });

  test('a person who runs only memory is not told that login would fail: the missing intent is only for ENGAGEMENT, and it says so', async () => {
    const r = await inspect({ env: memoryOnly, http: fakeHttp(app(MEMBERS)), available: EVERYTHING });
    expect(r).toMatchObject({ ok: false, state: STATE.MISSING_INTENT, enabled: false, missing: ['messageContent'], missingNow: [] });
    expect(r.detail).toMatch(/turning it on would make login fail/);
    expect(r.detail).toMatch(/logs in fine as it is now, with MEMORY on/);
    const text = render(r);
    expect(text).toContain('MEMORY: on');
    expect(text).toMatch(/Before setting ENGAGEMENT=on: enable Message Content intent/);
    expect(text).not.toMatch(/To fix/);
  });

  test('with MEMORY on and the Server Members intent not enabled, login fails, whatever ENGAGEMENT says', async () => {
    const r = await inspect({ env: memoryOnly, http: fakeHttp(app(F.GatewayMessageContentLimited)), available: EVERYTHING });
    expect(r).toMatchObject({ ok: false, state: STATE.MISSING_INTENT, missingNow: ['guildMembers'] });
    expect(r.detail).toMatch(/^MEMORY is on but Server Members intent is not enabled in the Developer Portal: login would fail/);
    expect(render(r)).toMatch(/To fix: enable Server Members intent in the Developer Portal \(Bot > Privileged Gateway Intents\), or leave MEMORY off\./);
  });

  test('and it is caught even for a build whose behaviours need no intent of their own', async () => {
    const r = await inspect({ env: memoryOnly, http: fakeHttp(app(0)), available: NOTHING });
    expect(r).toMatchObject({ ok: false, state: STATE.MISSING_INTENT, missingNow: ['guildMembers'] });
    expect(r.needed).toEqual({ messageContent: false, guildMembers: true });
    expect(exitCodeFor(r)).toBe(EXIT_NOT_READY);
    const fine = await inspect({ env: memoryOnly, http: fakeHttp(app(MEMBERS)), available: NOTHING });
    expect(fine).toMatchObject({ ok: true, state: STATE.OK, memory: true });
  });

  test('both switches on: both are named, and what only ENGAGEMENT needs is said to be needed too', async () => {
    const r = await inspect({ env: { ...memoryOnly, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: EVERYTHING });
    expect(r.detail).toMatch(/^ENGAGEMENT and MEMORY are on but Message Content intent and Server Members intent are not enabled/);
    expect(r.missingNow).toEqual(['messageContent', 'guildMembers']);
    const some = await inspect({ env: memoryOnly, http: fakeHttp(app(0)), available: EVERYTHING });
    expect(some.missingNow).toEqual(['guildMembers']);
    expect(some.detail).toMatch(/login would fail, and turning ENGAGEMENT on would also need Message Content intent/);
    expect(render(some)).toMatch(/Before setting ENGAGEMENT=on: enable Message Content intent/);
  });

  test('with MEMORY off nothing changes: the intents are exactly what the build needs', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(app(0)), available: NOTHING });
    expect(r).toMatchObject({ ok: true, memory: false });
    expect(r.needed).toEqual(engagement.neededIntents(NOTHING));
    expect(render(r)).toContain('MEMORY: off');
  });

  test.each(['1', 'true', 'YES', ' on '])('MEMORY=%j counts as on, as it does in chester.js', async (value) => {
    const r = await inspect({ env: { ...ENV, MEMORY: value }, http: fakeHttp(app(0)), available: NOTHING });
    expect(r.memory).toBe(true);
  });
});

describe('which switch is to blame', () => {
  test('only the switches that ask for what is missing are named', async () => {
    const both = { ...ENV, MEMORY: 'on', ENGAGEMENT: 'on' };
    const noContent = await inspect({ env: both, http: fakeHttp(app(F.GatewayGuildMembersLimited)), available: EVERYTHING });
    expect(noContent.missingNow).toEqual(['messageContent']);
    expect(noContent.asking).toEqual(['ENGAGEMENT']);                              // turning MEMORY off would not help
    expect(noContent.detail).toMatch(/^ENGAGEMENT is on but Message Content intent is not enabled/);
    expect(render(noContent)).toMatch(/or leave ENGAGEMENT off\./);
    expect(render(noContent)).not.toMatch(/leave ENGAGEMENT and MEMORY/);
    const noMembers = await inspect({ env: both, http: fakeHttp(app(F.GatewayMessageContentLimited)), available: EVERYTHING });
    expect(noMembers.asking).toEqual(['ENGAGEMENT', 'MEMORY']);                    // either of them asks for Server Members
    expect(render(noMembers)).toMatch(/or leave ENGAGEMENT and MEMORY off\./);
  });

  test('MEMORY alone, for a build whose behaviours do not need Server Members, is the only one named', async () => {
    const r = await inspect({ env: { ...ENV, MEMORY: 'on', ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: { react: true } });
    expect(r.missingNow).toEqual(['messageContent', 'guildMembers']);
    expect(r.asking).toEqual(['ENGAGEMENT', 'MEMORY']);
    const memoryOnlyNeedsIt = await inspect({ env: { ...ENV, MEMORY: 'on', ENGAGEMENT: 'on' }, http: fakeHttp(app(F.GatewayMessageContentLimited)), available: { react: true } });
    expect(memoryOnlyNeedsIt.asking).toEqual(['MEMORY']);
    expect(memoryOnlyNeedsIt.detail).toMatch(/^MEMORY is on but Server Members intent is not enabled/);
  });
});

describe('what an error message may say', () => {
  test('a token that is cut in the middle by the length limit does not leave its first part showing', async () => {
    const leaky = Object.assign(new Error(`${'x'.repeat(195)}${ENV.PROD_DISCORD_TOKEN} and more`), { code: 'ECONNRESET' });
    const r = await inspect({ env: ENV, http: fakeHttp(async () => { throw leaky; }), available: NOTHING });
    expect(r.detail).toMatch(/^ECONNRESET: x{195}/);                                   // the cut falls inside where the token was
    expect(r.detail).not.toMatch(/prod|secret/);                                       // no first part of it showing
    expect(r.detail).toContain('[toke');                                               // it was taken out first, and the line then cut
  });

  test('a message that quotes the token, or runs over several lines, is cut to one line without it', async () => {
    const leaky = Object.assign(new Error('connect failed for Bot prod-secret-token\n  at Socket (net.js:1)'), { code: 'ECONNREFUSED' });
    const r = await inspect({ env: ENV, http: fakeHttp(async () => { throw leaky; }), available: NOTHING });
    expect(r.state).toBe('unreachable');
    expect(r.detail).toBe('ECONNREFUSED: connect failed for Bot [token]');
    expect(JSON.stringify(r)).not.toMatch(/secret/);
    expect(render(r)).not.toMatch(/secret/);
  });
});

describe('render', () => {
  test('lists both intents with their portal state and who needs them', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(app(F.GatewayMessageContentLimited)), available: NOTHING });
    const text = render(r);
    expect(text).toContain('ENGAGEMENT: off');
    expect(text).toMatch(/Message Content intent\s+enabled\s+\(not needed by this build; needed by the finished feature\)/);
    expect(text).toMatch(/Server Members intent\s+NOT enabled/);
    expect(text).toContain('OK:');
    expect(text).toMatch(/Before the finished feature: enable Server Members intent in the Developer Portal/);
  });

  test('a failure says FAIL and what to do about it', async () => {
    const text = render(await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: { react: true } }));
    expect(text).toContain('FAIL:');
    expect(text).toContain('ENGAGEMENT: on');
    expect(text).toMatch(/To fix: enable Message Content intent in the Developer Portal \(Bot > Privileged Gateway Intents\), or leave ENGAGEMENT off/);
    const toFix = text.split('\n').find((line) => line.startsWith('To fix'));
    expect(toFix).not.toMatch(/Server Members/);                                  // only what is actually missing now
    expect(text).toMatch(/Before the finished feature: enable Server Members intent/);   // what a later version will need
  });

  test('with ENGAGEMENT off, a missing intent is something to do BEFORE switching it on, not something that can wait', async () => {
    const text = render(await inspect({ env: ENV, http: fakeHttp(app(0)), available: { react: true } }));
    expect(text).toContain('FAIL:');
    expect(text).toMatch(/Before setting ENGAGEMENT=on: enable Message Content intent in the Developer Portal/);
    expect(text).not.toMatch(/leave ENGAGEMENT off/);                               // it is off already
    expect(text).not.toMatch(/Before the finished feature: enable Message Content/); // not filed under "later"
    expect(text).toMatch(/Before the finished feature: enable Server Members intent/);
  });

  test('when this build asks for no intent, a green result says that it proves nothing yet', async () => {
    const text = render(await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: NOTHING }));
    expect(text).toContain('OK:');
    expect(text).toMatch(/requests no privileged intents/);
    const needy = render(await inspect({ env: ENV, http: fakeHttp(app(0)), available: { react: true } }));
    expect(needy).not.toMatch(/requests no privileged intents/);
  });

  test('without a portal result it still renders the verdict', async () => {
    const text = render(await inspect({ env: {}, http: fakeHttp(app(0)) }));
    expect(text).toMatch(/FAIL: .*TEST_DISCORD_TOKEN is not set/);
  });
});

describe('exit status', () => {
  const ok = { env: ENV, available: NOTHING };

  test('0 when ready, 1 when an intent is missing, 2 when it could not be checked', async () => {
    expect([EXIT_OK, EXIT_NOT_READY, EXIT_COULD_NOT_CHECK]).toEqual([0, 1, 2]);
    expect(exitCodeFor(await inspect({ ...ok, http: fakeHttp(app(0)) }))).toBe(EXIT_OK);
    expect(exitCodeFor(await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: { react: true } }))).toBe(EXIT_NOT_READY);
    expect(exitCodeFor(await inspect({ env: { APP_ENV: 'prod' }, http: fakeHttp(app(0)) }))).toBe(EXIT_COULD_NOT_CHECK);
    expect(exitCodeFor(await inspect({ env: ENV, http: fakeHttp(async () => { throw httpError(401); }) }))).toBe(EXIT_COULD_NOT_CHECK);
    expect(exitCodeFor(await inspect({ env: ENV, http: fakeHttp(async () => { throw httpError(503); }) }))).toBe(EXIT_COULD_NOT_CHECK);
  });

  test('every state inspect can return has an exit code of its own kind (none is quietly OK)', async () => {
    const results = [
      await inspect({ ...ok, http: fakeHttp(app(0)) }),
      await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: { react: true } }),
      await inspect({ env: ENV, http: fakeHttp(app(0)), available: { react: true } }),          // gate off: just as not ready
      await inspect({ env: {}, http: fakeHttp(app(0)) }),
      await inspect({ env: ENV, http: fakeHttp(async () => { throw httpError(401); }) }),
      await inspect({ env: ENV, http: fakeHttp(async () => { throw httpError(500); }) }),
      await inspect({ env: ENV, http: fakeHttp(async () => ({ data: {} })) }),
    ];
    expect(new Set(results.map((r) => r.state))).toEqual(new Set(Object.values(STATE)));   // every state there is, none missed
    for (const r of results) expect(exitCodeFor(r) === EXIT_OK).toBe(r.ok);
  });
});
