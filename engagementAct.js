/**
 * engagementAct.js
 *
 * Carrying out what the model answered for a channel: a few emoji reactions, and perhaps one reply
 * (a Discord reply to that message, which notifies nobody). Everything is checked again first and
 * between the steps, because settings, quiet hours and opt-outs can change while the model thinks
 * and while the reactions go out; and only what Discord accepted is counted against the caps.
 */

'use strict';

const { MessageFlags } = require('discord.js');
const judge = require('./engagementJudge');

/**
 * @param {object}   ctx
 * @param {object}   ctx.store      engagement.js store (settings and opt-outs)
 * @param {object}   ctx.governor   engagementPolicy.js Governor (the caps)
 * @param {Function} ctx.now        () => epoch milliseconds
 * @param {object}   handlers
 * @param {Function} handlers.allowedNow    engagementAccess.js: whether the policy lets him do something here now
 * @param {Function} handlers.actionFailed  engagementOutcomes.js: what a failed Discord action means for the look
 * @returns {{act: Function}}
 */
function createActor({ store, governor, now }, { allowedNow, actionFailed }) {
  /**
   * Carries out the model's answer, checking everything again first. Returns what was done:
   * how many reactions went out, whether the reply did, and how many of the things he tried
   * Discord refused or failed (`failed`: a reaction or reply that was never attempted is not one).
   * Each is counted against the caps only once Discord has accepted it, and outside the try, so that a
   * count that fails does not read as a failed post.
   * `fresh` is what the model was shown as the numbered messages, so its numbers (checked against
   * fresh.length by parseJudgement) always point at one of them.
   */
  async function act({ watchedId, channel, entry, fresh, judgement, book, botId }) {
    const where = { guildId: entry.guildId, channelId: entry.governedId };
    const mayNow = (behaviour) => allowedNow(behaviour, channel, entry.guildId, now());
    const done = { reactions: 0, replied: false, failed: 0 };
    let stopped = false;

    for (const { index, emoji } of judgement.reactions) {
      if (!mayNow('react')) break;
      const { message } = fresh[index - 1];
      if (store.isOptedOut(message.author.id)) continue;
      try {
        await message.react(emoji);
      } catch (err) {
        done.failed += 1;
        if (actionFailed(watchedId, err, now())) {
          stopped = true;
          break;
        }
        continue;
      }
      governor.record('react', where, now());
      done.reactions += 1;
    }

    if (judgement.reply && !stopped) {
      const { message, name } = fresh[judgement.reply.index - 1];
      const text = judge.cleanReply(judgement.reply.text, { names: book.names, botId, callerName: name });
      if (text && !store.isOptedOut(message.author.id) && mayNow('chime')) {
        try {
          // A reply to that message that notifies nobody, with no link preview, and that is not
          // posted at all if the message is gone.
          await message.reply({
            content: text,
            allowedMentions: { parse: [], repliedUser: false },
            flags: MessageFlags.SuppressEmbeds,
            failIfNotExists: true,
          });
        } catch (err) {
          done.failed += 1;
          actionFailed(watchedId, err, now());
          return done;
        }
        governor.record('chime', where, now());
        done.replied = true;
      }
    }
    return done;
  }

  return { act };
}

module.exports = { createActor };
