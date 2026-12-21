/**
 * engagementOutcomes.js
 *
 * What the runner does with how a Discord action or a model call turned out, so that every kind of
 * look (a reply, a starter, a welcome) deals with it the same way: a refusal from Discord leaves
 * the channel alone for a while, a failure is complained about at most once an hour, a failed
 * model call starts a pause that grows with each failure in a row, and an answer (whatever it
 * says) ends the pause. The state it works on (the refusals, the pause, the complaints) is the
 * runner's own, handed in.
 */

'use strict';

const { firstLine } = require('./engagementLog');
const { BLOCKED_MS, CHANNEL_REFUSED, MESSAGE_SKIPPED } = require('./engagementLimits');

/**
 * @param {object}   ctx
 * @param {Function} ctx.now          () => epoch milliseconds
 * @param {object}   ctx.log          console-like: warn
 * @param {Function} ctx.onLlmCall    (success: boolean, model?: string) => void, for the usage statistics
 * @param {object}   ctx.state        the runner's memory (engagementRunnerState.js): shared, not copied
 * @returns {{actionFailed: Function, modelFailed: Function, modelAnswered: Function, complainUnreadable: Function}}
 */
function createOutcomes(ctx) {
  const { now, log, onLlmCall } = ctx;
  const { blockedUntil, complain, backoff } = ctx.state;

  /**
   * Deals with a Discord action that failed. Returns true when nothing more should be tried in this
   * look: a message that is gone (or will not take a reaction) is skipped and the look carries on; a
   * refusal means "not in this channel for a while"; anything else is logged, at most once an hour.
   */
  function actionFailed(watchedId, err, t) {
    const code = Number(err?.code);
    if (MESSAGE_SKIPPED.has(code)) return false;
    if (CHANNEL_REFUSED.has(code)) {
      blockedUntil.set(watchedId, t + BLOCKED_MS);
      complain(`refused:${watchedId}:${code}`, `[Engagement] Discord refused an action in channel ${watchedId} (code ${code}); leaving it alone for an hour.`, t);
      return true;
    }
    complain(`failed:${watchedId}`, `[Engagement] An action in channel ${watchedId} failed: ${firstLine(err)}`, t);
    return true;
  }

  /** A model call failed: say so, and stay quiet for longer each time in a row. */
  function modelFailed(err) {
    onLlmCall(false);
    const pauseMs = backoff.failed(now());   // from the failure, not from when the look began
    log.warn(`[Engagement] The model call failed, so no unprompted activity for ${Math.round(pauseMs / 60_000)} min: ${firstLine(err)}`);
    return 'model-failed';
  }

  /** The model answered (whatever the answer says): count it, and end any pause. */
  function modelAnswered(result) {
    onLlmCall(true, result.model);
    backoff.succeeded();
  }

  /** The model's answer for a channel was not in the shape asked for: say so, once an hour. */
  function complainUnreadable(watchedId, t) {
    complain(`unreadable:${watchedId}`, `[Engagement] The model's answer for channel ${watchedId} could not be read; doing nothing.`, t);
  }

  return { actionFailed, modelFailed, modelAnswered, complainUnreadable };
}

module.exports = { createOutcomes };
