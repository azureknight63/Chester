'use strict';

// The rule as .env.example states it: APP_ENV=prod uses the PROD_ pair, anything else uses the TEST_ pair.

const { botCredentials } = require('../botCredentials');

const PAIRS = {
  TEST_DISCORD_TOKEN: 'test-token',
  TEST_DISCORD_CLIENT_ID: 'test-id',
  PROD_DISCORD_TOKEN: 'prod-token',
  PROD_DISCORD_CLIENT_ID: 'prod-id',
};

describe('botCredentials', () => {
  test('APP_ENV=prod picks the production pair', () => {
    expect(botCredentials({ ...PAIRS, APP_ENV: 'prod' })).toEqual({
      prod: true, token: 'prod-token', clientId: 'prod-id', tokenName: 'PROD_DISCORD_TOKEN', clientIdName: 'PROD_DISCORD_CLIENT_ID',
    });
  });

  test.each([undefined, '', 'dev', 'PROD', 'production'])('APP_ENV=%p picks the test pair', (APP_ENV) => {
    expect(botCredentials({ ...PAIRS, APP_ENV })).toEqual({
      prod: false, token: 'test-token', clientId: 'test-id', tokenName: 'TEST_DISCORD_TOKEN', clientIdName: 'TEST_DISCORD_CLIENT_ID',
    });
  });

  test('what is not set is undefined, and named', () => {
    expect(botCredentials({})).toMatchObject({ token: undefined, clientId: undefined, tokenName: 'TEST_DISCORD_TOKEN' });
  });

  test('reads process.env when none is given', () => {
    const before = { APP_ENV: process.env.APP_ENV, PROD_DISCORD_TOKEN: process.env.PROD_DISCORD_TOKEN };
    process.env.APP_ENV = 'prod';
    process.env.PROD_DISCORD_TOKEN = 'from-the-process';
    try {
      expect(botCredentials().token).toBe('from-the-process');
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
