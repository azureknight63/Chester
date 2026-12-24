/**
 * botCredentials.js
 *
 * Which Discord bot this process is. APP_ENV=prod uses the PROD_ pair of variables; anything else,
 * unset included, the TEST_ pair. One place for the rule, so that a check or a command registration
 * cannot be about a different bot from the one that starts.
 */

'use strict';

/**
 * @param {object} [env]  Defaults to process.env.
 * @returns {{ prod: boolean, token: (string|undefined), clientId: (string|undefined),
 *             tokenName: string, clientIdName: string }}
 *   `token` and `clientId` are as set, untrimmed; the two names are for saying which variable is missing.
 */
function botCredentials(env = process.env) {
  const prod = env.APP_ENV === 'prod';
  const prefix = prod ? 'PROD' : 'TEST';
  const tokenName = `${prefix}_DISCORD_TOKEN`;
  const clientIdName = `${prefix}_DISCORD_CLIENT_ID`;
  return { prod, token: env[tokenName], clientId: env[clientIdName], tokenName, clientIdName };
}

module.exports = { botCredentials };
