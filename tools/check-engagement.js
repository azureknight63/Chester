#!/usr/bin/env node
/**
 * check-engagement.js
 *
 * Shows whether Discord will let Chester log in with the privileged intents that proactive
 * engagement and memory need, BEFORE you set ENGAGEMENT=on or MEMORY=on. Asking for an intent
 * that is not switched on in the Developer Portal makes login fail, and the bot would stay down
 * until it is fixed.
 *
 *   npm run check:engagement
 *
 * It makes one read-only request (GET /applications/@me with the bot token) and spends
 * nothing. It prints which intents the portal allows, which this build needs and which the
 * finished feature will need. MEMORY=on needs the Server Members intent by itself (to notice new
 * members), whatever ENGAGEMENT says, and the check counts it.
 *
 * Exit status:
 *   0  OK: the bot can log in with what this build asks for (and could, if ENGAGEMENT is off,
 *      once it is switched on)
 *   1  NOT READY: an intent this build needs is not enabled in the portal, so login fails once
 *      ENGAGEMENT is on (or already does, if that, or MEMORY, asks for it). When only the
 *      switch that is still off would fail, the text says that login as it is now works.
 *   2  COULD NOT CHECK: no token, a rejected token, Discord unreachable, or an unexpected answer
 */

'use strict';

const axios = require('axios');
const { ApplicationFlagsBitField, GatewayIntentBits } = require('discord.js');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');
const { firstLine } = require('../engagementLog');

const APPLICATION_URL = 'https://discord.com/api/v10/applications/@me';
const TIMEOUT_MS = 15_000;

const INTENT_NAMES = { messageContent: 'Message Content intent', guildMembers: 'Server Members intent' };
const HOW_TO_FIX = 'Developer Portal (Bot > Privileged Gateway Intents)';

/** What the finished feature will need: every behaviour switched on. */
const FULL_FEATURE = Object.fromEntries(Object.keys(engagement.AVAILABLE).map((behaviour) => [behaviour, true]));

const STATE = Object.freeze({
  OK: 'ok',
  MISSING_INTENT: 'missing-intent',
  BAD_TOKEN: 'bad-token',
  NO_TOKEN: 'no-token',
  UNREACHABLE: 'unreachable',
  UNEXPECTED_RESPONSE: 'unexpected-response',
});

const EXIT_OK = 0;
const EXIT_NOT_READY = 1;
const EXIT_COULD_NOT_CHECK = 2;

/** The exit status for an inspect() result. */
function exitCodeFor(result) {
  if (result.ok) return EXIT_OK;
  return result.state === STATE.MISSING_INTENT ? EXIT_NOT_READY : EXIT_COULD_NOT_CHECK;
}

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

/** "Message Content intent and Server Members intent" for the intents (by key) that are listed. */
const nameList = (keys) => keys.map((k) => INTENT_NAMES[k]).join(' and ');

/**
 * What inspect() found. `portal`, `needed`, `eventually`, `missing` and `missingNow` are there once
 * Discord has answered; the states that stop before that (no token, rejected, unreachable) have
 * only a detail.
 *
 * @typedef {object} Inspection
 * @property {boolean} ok
 * @property {string}  state       one of STATE
 * @property {boolean} enabled     ENGAGEMENT is on
 * @property {boolean} memory      MEMORY is on
 * @property {string}  detail      one sentence, without a full stop
 * @property {object}  [portal]    which privileged intents the portal allows
 * @property {object}  [needed]    which this build needs, once the switches that are off are on (MEMORY's Server Members included)
 * @property {object}  [eventually] which the finished feature will need
 * @property {string[]} [missing]  the intents in `needed` that the portal does not allow
 * @property {string[]} [missingNow] those of `missing` that the bot asks for as it is switched now, so login fails
 * @property {string[]} [asking]     the switches that are on and ask for them (ENGAGEMENT, MEMORY)
 */

/** The bot token as Client.login would use it: discord.js removes a leading "Bot " or "Bearer ", and nothing else. */
const tokenAsSentByTheBot = (raw) => raw.replace(/^(Bot|Bearer)\s*/i, '');

/** @returns {Promise<Inspection>} */
async function inspect({ env = process.env, http = axios, available = engagement.AVAILABLE } = {}) {
  const enabled = engagement.isEnabled(env);
  const memory = memoryStore.isEnabled(env);
  // The same choice of token as chester.js makes at start-up.
  const prod = (env.APP_ENV || 'dev') === 'prod';
  const token = tokenAsSentByTheBot((prod ? env.PROD_DISCORD_TOKEN : env.TEST_DISCORD_TOKEN) ?? '');
  if (!token.trim()) {
    return { ok: false, state: STATE.NO_TOKEN, enabled, memory, detail: `${prod ? 'PROD' : 'TEST'}_DISCORD_TOKEN is not set` };
  }

  let app;
  try {
    // Not trimmed any further: if the token only works trimmed, the bot cannot log in.
    app = (await http.get(APPLICATION_URL, { timeout: TIMEOUT_MS, headers: { Authorization: `Bot ${token}` } })).data;
  } catch (err) {
    const status = err.response?.status;
    if (status === 401) return { ok: false, state: STATE.BAD_TOKEN, enabled, memory, detail: 'Discord rejected the bot token (HTTP 401)' };
    // One line, and never the token: an error message may quote the request it came from.
    // The token is taken out of the whole message first, so that a cut in the middle of it cannot leave part of it showing.
    const why = firstLine({ message: String(err?.message ?? '').split(token).join('[token]'), code: err?.code, name: err?.name });
    return { ok: false, state: STATE.UNREACHABLE, enabled, memory, detail: status ? `HTTP ${status} from Discord` : `${err.code ?? 'error'}: ${why}` };
  }

  // An answer without flags is not "nothing enabled": it is an answer we do not understand.
  // (Discord documents the flags as an integer; Number(null) would read as 0 and pass.)
  if (!Number.isInteger(app?.flags) || app.flags < 0) {
    return { ok: false, state: STATE.UNEXPECTED_RESPONSE, enabled, memory, detail: 'Discord answered, but without the application flags, so the intents cannot be checked' };
  }

  const portal = decodeIntents(app.flags);
  // What the bot asks for as it is switched now: the one rule chester.js uses to log in.
  const requested = engagement.gatewayIntents(GatewayIntentBits, { env, available, members: memory });
  const now = { messageContent: requested.includes(GatewayIntentBits.MessageContent), guildMembers: requested.includes(GatewayIntentBits.GuildMembers) };
  // What it will need once the switches that are off are on: MEMORY asks for Server Members whatever the build's behaviours say.
  const needed = engagement.neededIntents(available);
  const engagementNeeds = { ...needed };
  needed.guildMembers = needed.guildMembers || memory;
  const eventually = engagement.neededIntents(FULL_FEATURE);
  const lacking = (wanted) => Object.keys(wanted).filter((k) => wanted[k] && !portal[k]);
  const missing = lacking(needed);
  const missingNow = lacking(now);
  // Which of the switches that are on ask for what is missing now: turning off any other would not help.
  const askedBy = {
    messageContent: enabled && engagementNeeds.messageContent ? ['ENGAGEMENT'] : [],
    guildMembers: [enabled && engagementNeeds.guildMembers && 'ENGAGEMENT', memory && 'MEMORY'].filter(Boolean),
  };
  const asking = ['ENGAGEMENT', 'MEMORY'].filter((name) => missingNow.some((k) => askedBy[k].includes(name)));
  const found = { enabled, memory, portal, needed, eventually, missing, missingNow, asking };

  if (missing.length) {
    // The point of running this before switching ENGAGEMENT on is to hear about this beforehand.
    const verb = (keys) => (keys.length > 1 ? 'are' : 'is');
    const later = missing.filter((k) => !missingNow.includes(k));
    let detail;
    if (missingNow.length) {
      detail = `${asking.join(' and ')} ${asking.length > 1 ? 'are' : 'is'} on but ${nameList(missingNow)} ${verb(missingNow)} not enabled in the Developer Portal: login would fail`;
      if (later.length) detail += `, and turning ENGAGEMENT on would also need ${nameList(later)}`;
    } else {
      detail = `ENGAGEMENT is off, but ${nameList(missing)} ${verb(missing)} not enabled in the Developer Portal: turning it on would make login fail`;
      if (memory) detail += ' (the bot logs in fine as it is now, with MEMORY on)';
    }
    return { ok: false, state: STATE.MISSING_INTENT, ...found, detail };
  }

  const asksForAny = Object.values(needed).some(Boolean);
  let detail = 'every intent this build needs is enabled';
  if (!enabled) detail = asksForAny ? 'ENGAGEMENT is off, and every intent this build needs is enabled, so it is safe to turn on' : 'ENGAGEMENT is off, so nothing extra is requested';
  return { ok: true, state: STATE.OK, ...found, detail };
}

/** @param {Inspection} result */
function render(result) {
  const lines = [`ENGAGEMENT: ${result.enabled ? 'on' : 'off'}`, `MEMORY: ${result.memory ? 'on' : 'off'}`];
  if (result.portal) {
    for (const key of Object.keys(INTENT_NAMES)) {
      const here = result.portal[key] ? 'enabled' : 'NOT enabled';
      const now = result.needed[key] ? 'needed by this build' : 'not needed by this build';
      const later = result.eventually[key] ? 'needed by the finished feature' : 'not needed by the finished feature';
      lines.push(`${INTENT_NAMES[key].padEnd(24)} ${here.padEnd(12)} (${now}; ${later})`);
    }
  }
  lines.push('', `${result.ok ? 'OK' : 'FAIL'}: ${result.detail}.`);

  const needNow = result.missingNow ?? [];
  const needLater = (result.missing ?? []).filter((k) => !needNow.includes(k));
  if (needNow.length) {
    lines.push(`To fix: enable ${nameList(needNow)} in the ${HOW_TO_FIX}, or leave ${result.asking.join(' and ')} off.`);
  }
  if (needLater.length) lines.push(`Before setting ENGAGEMENT=on: enable ${nameList(needLater)} in the ${HOW_TO_FIX}.`);
  if (result.portal) {
    // What a later version will need, beyond what this one already does.
    const later = Object.keys(INTENT_NAMES).filter((k) => result.eventually[k] && !result.needed[k] && !result.portal[k]);
    if (later.length) lines.push(`Before the finished feature: enable ${nameList(later)} in the ${HOW_TO_FIX}.`);
    if (!Object.values(result.needed).some(Boolean)) {
      lines.push('This build requests no privileged intents, so a green result here says nothing about the portal: it will matter once a version that reads messages is deployed.');
    }
  }
  return lines.join('\n');
}

module.exports = { STATE, INTENT_NAMES, inspect, decodeIntents, exitCodeFor, render, EXIT_OK, EXIT_NOT_READY, EXIT_COULD_NOT_CHECK };

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  inspect().then((result) => {
    console.log(render(result));
    process.exitCode = exitCodeFor(result);
  }).catch((err) => {
    console.error('check-engagement failed:', firstLine(err));
    process.exitCode = EXIT_COULD_NOT_CHECK;
  });
}
