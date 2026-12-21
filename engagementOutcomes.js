/**
 * engagementOutcomes.js
 *
 * What the runner does with how a Discord action or a model call turned out, so that every kind of
 * look deals with it the same way. A Discord action (a reaction, a reply, a starter; the greeter
 * deals with a failed welcome itself): a refusal leaves the channel alone for a while, and any other
 * failure is complained about at most once an hour. A model call (a look at a channel, a look at a
 * silent one, a welcome): a failed call starts a pause that grows with each failure in a row, and an
 * answer (whatever it says) resets the doubling. The state it works on (the refusals, the pause,
 * the complaints) is the runner's own, handed in.
 */

'use strict';

const { firstLine } = require('./engagementLog');
const { BLOCKED_MS, CHANNEL_REFUSED, MESSAGE_SKIPPED, MINUTE_MS } = require('./engagementLimits');

/** Whether Discord's error says "not in this channel, not now" (see CHANNEL_REFUSED), as opposed to a failure of some other kind. */
const isChannelRefusal = (err) => CHANNEL_REFUSED.has(Number(err?.code));

/**
 * @param {RunnerContext} ctx   what this part uses of it: now, log, onLlmCall and state (the refusals, the complaints, the pause)
 * @returns {{actionFailed: Function, modelFailed: Function, modelAnswered: Function, complainUnreadable: Function}}
 */
function createOutcomes(ctx) {
  const { now, log, onLlmCall } = ctx;
  const { blockedUntil, complain, backoff } = ctx.state;

  /**
   * Deals with a Discord action that failed. Returns true when nothing more should be tried in this
   * look: a message that is gone (or will not take a reaction) is skipped, without a word in the log,
   * and the look carries on; a refusal means "not in this channel for a while", and is complained
   * about at most once an hour for the same channel and code; anything else is complained about at
   * most once an hour for the same channel, whatever the error.
   */
  function actionFailed(watchedId, err, t) {
    const code = Number(err?.code);
    if (MESSAGE_SKIPPED.has(code)) return false;
    if (isChannelRefusal(err)) {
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
    log.warn(`[Engagement] The model call failed, so no unprompted activity for ${Math.round(pauseMs / MINUTE_MS)} min: ${firstLine(err)}`);
    return 'model-failed';
  }

  /** The model answered (whatever the answer says): count it, and reset the doubling of the pause (a pause already running is not cut short). */
  function modelAnswered(result) {
    onLlmCall(true, result.model);
    backoff.succeeded();
  }

  /** The model's answer for a channel was not in the shape asked for: say so, at most once an hour for that channel. */
  function complainUnreadable(watchedId, t) {
    complain(`unreadable:${watchedId}`, `[Engagement] The model's answer for channel ${watchedId} could not be read; doing nothing.`, t);
  }

  return { actionFailed, modelFailed, modelAnswered, complainUnreadable };
}

module.exports = { createOutcomes, isChannelRefusal };
