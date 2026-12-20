'use strict';

const { ApplicationFlagsBitField } = require('discord.js');
const { inspect, decodeIntents, neededBy, render } = require('../tools/check-engagement');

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

describe('neededBy', () => {
  test('nothing built needs nothing', () => {
    expect(neededBy(NOTHING)).toEqual({ messageContent: false, guildMembers: false });
  });

  test('reading messages needs Message Content; greeting needs Server Members', () => {
    for (const b of ['react', 'chime', 'start']) expect(neededBy({ [b]: true })).toEqual({ messageContent: true, guildMembers: false });
    expect(neededBy({ greet: true })).toEqual({ messageContent: false, guildMembers: true });
    expect(neededBy(EVERYTHING)).toEqual({ messageContent: true, guildMembers: true });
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

  test('gate off: fine whatever the portal says, and reports what is missing for later', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(app(0)), available: EVERYTHING });
    expect(r).toMatchObject({ ok: true, state: 'ok', enabled: false });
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

  test('a response without flags counts as nothing enabled', async () => {
    const r = await inspect({ env: ENV, http: fakeHttp(async () => ({ data: {} })), available: NOTHING });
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

  test('a failure says FAIL and what to do', async () => {
    const text = render(await inspect({ env: { ...ENV, ENGAGEMENT: 'on' }, http: fakeHttp(app(0)), available: { react: true } }));
    expect(text).toContain('FAIL:');
    expect(text).toContain('ENGAGEMENT: on');
  });

  test('without a portal result it still renders the verdict', async () => {
    const text = render(await inspect({ env: {}, http: fakeHttp(app(0)) }));
    expect(text).toMatch(/FAIL: .*TEST_DISCORD_TOKEN is not set/);
  });
});
