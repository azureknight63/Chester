/**
 * engagementWelcome.js
 *
 * Welcoming new members is the greeter's job (engagementGreeter.js); this is how the runner runs it
 * and what it lends it: the way to ask the model for the words of a welcome, which is refused
 * (so that a fixed welcome is used) whenever unprompted work must not call the model.
 */

'use strict';

const { createGreeter } = require('./engagementGreeter');
const { PROACTIVE_PROVIDERS, LLM_OPTIONS } = require('./engagementLimits');

/**
 * @param {object}   ctx
 * @param {object}   ctx.client      discord.js Client
 * @param {object}   ctx.store       engagement.js store (settings and opt-outs)
 * @param {object}   ctx.llm         llm.js (chat, isAvailable)
 * @param {Function} ctx.random      () => a number from 0 up to 1
 * @param {Function} ctx.enabled     () => boolean: the ENGAGEMENT gate
 * @param {Function} ctx.now         () => epoch milliseconds
 * @param {object}   ctx.log         console-like: log, warn, error
 * @param {object}   ctx.traffic     the mention counter (see engagementTraffic.js)
 * @param {object}   ctx.state       the runner's memory (engagementRunnerState.js): shared, not copied
 * @param {object}   handlers
 * @param {Function} handlers.modelFailed    engagementOutcomes.js: count a failed model call and begin the pause
 * @param {Function} handlers.modelAnswered  engagementOutcomes.js: count an answer and end the pause
 * @returns {{onMemberAdd: Function, onMemberUpdate: Function, tick: Function, status: Function}} the greeter
 */
function createWelcome(ctx, { modelFailed, modelAnswered }) {
  const { client, store, llm, random, enabled, now, log, traffic } = ctx;
  const { backoff } = ctx.state;

  /**
   * What the greeter asks the model through: the words for a welcome, as the model's text. Null
   * (so a fixed welcome is used) whenever unprompted work must not call the model: a mention is
   * being handled, a pause after a failure is running, or no Groq or Cerebras model is ready.
   */
  async function askForWelcome(messages) {
    if (traffic.active() > 0 || backoff.pausedAt(now()) || !llm.isAvailable({ providers: PROACTIVE_PROVIDERS })) return null;
    let result;
    try {
      result = await llm.chat(messages, { ...LLM_OPTIONS });
    } catch (err) {
      modelFailed(err);
      return null;
    }
    modelAnswered(result);   // outside the try: a failure to count an answer is not a failure of the model
    return result.text;
  }

  return createGreeter({ client, store, ask: askForWelcome, enabled, now, log, random });
}

module.exports = { createWelcome };
