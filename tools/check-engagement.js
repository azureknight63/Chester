#!/usr/bin/env node
/**
 * check-engagement.js
 *
 * Shows whether Discord will let Chester log in with the privileged intents that proactive
 * engagement needs, BEFORE you set ENGAGEMENT=on. Asking for an intent that is not switched
 * on in the Developer Portal makes login fail, and the bot would stay down until it is fixed.
 *
 *   npm run check:engagement
 *
 * It makes one read-only request (GET /applications/@me with the bot token) and spends
 * nothing. It prints which intents the portal allows, which this build needs right now and
 * which the finished feature will need. Exits non-zero if ENGAGEMENT is on and an intent
 * this build needs is not enabled.
 */

'use strict';

const axios = require('axios');
const { ApplicationFlagsBitField } = require('discord.js');
const engagement = require('../engagement');

const URL = 'https://discord.com/api/v10/applications/@me';
const TIMEOUT_MS = 15_000;

/** Which privileged intents the portal allows, from the application's flags. */
function decodeIntents(flags) {
  const F = ApplicationFlagsBitField.Flags;
  const has = (...bits) => bits.some((b) => (flags & b) === b);
  // "Limited" is how Discord reports an intent that is switched on for a bot that is not
  // verified (under 100 servers); it works the same.
  return {
    messageContent: has(F.GatewayMessageContent, F.GatewayMessageContentLimited),
    guildMembers: has(F.GatewayGuildMembers, F.GatewayGuildMembersLimited),
  };
}

/** What a set of available behaviours needs from the portal. */
function neededBy(available) {
  return {
    messageContent: !!(available.react || available.chime || available.start),
    guildMembers: !!available.greet,
  };
}

const FULL_FEATURE = { react: true, chime: true, start: true, greet: true };

/**
 * @returns {Promise<{ ok: boolean, state: string, enabled: boolean, portal?: object, needed?: object,
 *                     eventually?: object, detail: string }>}
 *   state: ok | missing-intent | bad-token | no-token | unreachable
 */
async function inspect({ env = process.env, http = axios, available = engagement.AVAILABLE } = {}) {
  const enabled = engagement.isEnabled(env);
  const prod = (env.APP_ENV || 'dev') === 'prod';
  const token = (prod ? env.PROD_DISCORD_TOKEN : env.TEST_DISCORD_TOKEN) ?? '';
  if (!token.trim()) {
    return { ok: false, state: 'no-token', enabled, detail: `${prod ? 'PROD' : 'TEST'}_DISCORD_TOKEN is not set` };
  }

  let app;
  try {
    app = (await http.get(URL, { timeout: TIMEOUT_MS, headers: { Authorization: `Bot ${token.trim()}` } })).data;
  } catch (err) {
    const status = err.response?.status;
    if (status === 401) return { ok: false, state: 'bad-token', enabled, detail: 'Discord rejected the bot token (HTTP 401)' };
    return { ok: false, state: 'unreachable', enabled, detail: status ? `HTTP ${status} from Discord` : `${err.code ?? 'error'}: ${err.message}` };
  }

  const portal = decodeIntents(Number(app?.flags ?? 0));
  const needed = neededBy(available);
  const eventually = neededBy(FULL_FEATURE);
  const missing = Object.keys(needed).filter((k) => needed[k] && !portal[k]);

  if (enabled && missing.length) {
    return {
      ok: false, state: 'missing-intent', enabled, portal, needed, eventually,
      detail: `ENGAGEMENT is on but ${missing.map((k) => INTENT_NAMES[k]).join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not enabled in the Developer Portal: login would fail`,
    };
  }
  return { ok: true, state: 'ok', enabled, portal, needed, eventually, detail: enabled ? 'every intent this build needs is enabled' : 'ENGAGEMENT is off, so nothing extra is requested' };
}

const INTENT_NAMES = { messageContent: 'Message Content intent', guildMembers: 'Server Members intent' };

function render(result) {
  const lines = [`ENGAGEMENT: ${result.enabled ? 'on' : 'off'}`];
  if (result.portal) {
    for (const key of Object.keys(INTENT_NAMES)) {
      const here = result.portal[key] ? 'enabled' : 'NOT enabled';
      const now = result.needed[key] ? 'needed by this build' : 'not needed by this build';
      const later = result.eventually[key] ? 'needed by the finished feature' : 'not needed by the finished feature';
      lines.push(`${INTENT_NAMES[key].padEnd(24)} ${here.padEnd(12)} (${now}; ${later})`);
    }
  }
  lines.push('', `${result.ok ? 'OK' : 'FAIL'}: ${result.detail}.`);
  if (result.portal && !result.enabled) {
    const todo = Object.keys(INTENT_NAMES).filter((k) => result.eventually[k] && !result.portal[k]);
    if (todo.length) lines.push(`Before the finished feature: enable ${todo.map((k) => INTENT_NAMES[k]).join(' and ')} in the Developer Portal (Bot > Privileged Gateway Intents).`);
  }
  return lines.join('\n');
}

module.exports = { inspect, decodeIntents, neededBy, render };

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  inspect().then((result) => {
    console.log(render(result));
    process.exit(result.ok ? 0 : (result.state === 'missing-intent' ? 1 : 2));
  }).catch((err) => {
    console.error('check-engagement failed:', err.message);
    process.exit(2);
  });
}
