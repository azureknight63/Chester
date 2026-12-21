/**
 * engagementIntents.js
 *
 * Which gateway intents Chester logs in with, and what to say when Discord refuses them. The privileged
 * ones are requested only when the gate is on (or MEMORY=on asks for the Server Members intent by itself)
 * and a behaviour that needs them exists in this build: see engagementConfig.js.
 *
 * Callers use these through engagement.js.
 */

'use strict';

const { AVAILABLE, isEnabled } = require('./engagementConfig');

/**
 * Which privileged intents a set of available behaviours needs. Reading messages that were
 * not addressed to Chester needs Message Content; greeting joiners needs Server Members.
 * The one place this rule lives: gatewayIntents() requests them and
 * `npm run check:engagement` checks them.
 *
 * @param {{react?: boolean, chime?: boolean, start?: boolean, greet?: boolean}} [available]
 * @returns {{ messageContent: boolean, guildMembers: boolean }}
 */
function neededIntents(available = AVAILABLE) {
  return {
    messageContent: Boolean(available.react || available.chime || available.start),
    guildMembers: Boolean(available.greet),
  };
}

/**
 * The gateway intents to log in with. Both privileged intents must be switched on in the
 * Discord Developer Portal, and asking for one that is not makes login fail. So they are
 * requested only when the gate is on AND a behaviour that needs them exists in this build.
 * `npm run check:engagement` shows what the portal allows.
 *
 * `members` is for something other than engagement that must see who joins (the memory privacy
 * notice, when MEMORY=on): it adds the Server Members intent whether or not ENGAGEMENT is on.
 *
 * @param {object} Bits  discord.js's GatewayIntentBits.
 * @param {{ env?: object, available?: object, members?: boolean }} [options]
 */
function gatewayIntents(Bits, { env = process.env, available = AVAILABLE, members = false } = {}) {
  const intents = [Bits.Guilds, Bits.GuildMessages];
  if (members) intents.push(Bits.GuildMembers);
  if (!isEnabled(env)) return intents;
  const needs = neededIntents(available);
  if (needs.messageContent) intents.push(Bits.MessageContent);
  if (needs.guildMembers && !intents.includes(Bits.GuildMembers)) intents.push(Bits.GuildMembers);
  return intents;
}

/**
 * The lines to log when logging in fails. A missing intent is the failure ENGAGEMENT=on can
 * cause, so with the gate on it gets a hint. discord.js reports it as a plain Error ("Used
 * disallowed intents") without a code, so the message is matched as well as the code.
 *
 * @param {Error} err
 * @param {{ env?: object, memory?: boolean }} [options]  memory: MEMORY=on, which asks for the Server Members intent too
 * @returns {string[]}
 */
function explainLoginFailure(err, { env = process.env, memory = false } = {}) {
  const lines = [`[FATAL] Discord login failed: ${[err?.code, err?.message].filter(Boolean).join(' ')}`];
  const intentsRefused = err?.code === 'DisallowedIntents' || /disallowed intents/i.test(err?.message ?? '');
  if (intentsRefused && isEnabled(env)) {
    lines.push('[FATAL] ENGAGEMENT=on asks for an intent that is not enabled in the Discord Developer Portal. '
      + 'Enable it there (Bot > Privileged Gateway Intents) or unset ENGAGEMENT, then restart. '
      + '`npm run check:engagement` shows what is enabled.');
  }
  if (intentsRefused && memory) {
    // Discord does not say which intent it refused, and with ENGAGEMENT=on as well it may not be this one.
    lines.push('[FATAL] MEMORY=on asks for the Server Members intent. If that is not enabled in the Discord Developer Portal, '
      + 'enable it there (Bot > Privileged Gateway Intents) or unset MEMORY, then restart.');
  }
  return lines;
}

module.exports = {
  neededIntents,
  gatewayIntents,
  explainLoginFailure,
};
