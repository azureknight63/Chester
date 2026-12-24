/**
 * engagementWelcome.js
 *
 * Welcoming new members is the greeter's job (engagementGreeter.js); this is how the runner runs it
 * and what it lends it: the way to ask the model for the words of a welcome, which is refused
 * (so that a fixed welcome is used) whenever unprompted work must not call the model.
 */

'use strict';

const { createGreeter } = require('./engagementGreeter');

/**
 * Makes the greeter (engagementGreeter.js) and returns it, ready to be run by the runner: what this
 * adds is how the greeter asks the model.
 *
 * @param {RunnerContext} ctx   what this part uses of it: client, store, random, enabled, now and log
 * @param {object}   handlers
 * @param {Function} handlers.modelBlocked   engagementOutcomes.js: why the model must not be called now, if so
 * @param {Function} handlers.askModel       engagementOutcomes.js: ask the model and count what came of it
 * @returns {{onMemberAdd: Function, onMemberUpdate: Function, tick: Function, status: Function, welcomedStatus: Function}} the greeter
 */
function createWelcome(ctx, { modelBlocked, askModel }) {
  const { client, store, random, enabled, now, log } = ctx;

  /**
   * What the greeter asks the model through: the words for a welcome, as the model's text. Null
   * (so a fixed welcome is used) whenever unprompted work must not call the model (see
   * modelBlocked), or the call failed.
   */
  async function askForWelcome(messages) {
    if (modelBlocked(now())) return null;
    return (await askModel(messages))?.text ?? null;
  }

  return createGreeter({ client, store, ask: askForWelcome, enabled, now, log, random });
}

module.exports = { createWelcome };
