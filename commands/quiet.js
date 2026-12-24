/*
 * Command: /quiet
 * A member's opt-out from proactive engagement, across every server. While opted out,
 * Chester does not react to, reply to or greet them unless they mention him themselves,
 * and their messages are dropped before anything is sent to an AI model for that purpose.
 * Running it again offers to undo it, with a button (only the member may press it, within
 * CONFIRM_TTL_MS): opting out takes one step, giving up its protection takes two. See engagement.js.
 *
 * It also means "remember nothing about me" (see memoryStore.js): once the opt-out is saved,
 * everything Chester holds that came from the member is deleted, in every server, and nothing
 * new is stored. Running it again does not bring any of that back.
 *
 * What it does not change: when someone mentions Chester, he answers as he always has, and
 * to do that he reads the recent messages in that channel, including yours.
 */

const { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const { firstLine } = require('../engagementLog');
const {
	CONFIRM_TTL_MS, answerPrivately, componentId, withControls, handlePress,
} = require('../commandReply');

// The actions of its buttons: the third part of a custom id, and the keys of PRESSES.
const UNDO = 'undo';
const STAY = 'stay';

const OPTED_OUT_START = [
	'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own,',
	'and your messages will not be sent to an AI model for that purpose.',
].join(' ');
const MEMORY_FORGOTTEN = `He will also remember nothing new about you, and everything he held that ${view.CAME_FROM_YOU} has been deleted.`;
// Said when the opt-out was saved but the old memories could not all be deleted just now: the opt-out already
// keeps them from being used, and /forgetme finishes the job (running /quiet again would undo the opt-out).
const MEMORY_NOT_ALL_FORGOTTEN = 'He will also remember nothing new about you and will not use what he already held, but I could not delete all of it just now. Please run `/forgetme` in a little while, and leave `/quiet` as it is until then.';
const OPTED_OUT_END = [
	'If you mention him he will still answer, since you asked.',
	'To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s,',
	'so this does not hide your messages from a conversation someone else starts with him.',
	'Run `/quiet` again to undo this.',
].join(' ');
const OPTED_IN = 'Welcome back. In servers that have turned it on, Chester may again react to you, reply to you, greet you and remember things about you. Run `/quiet` again to opt out.';
// Asked of someone who has opted out and runs /quiet again: undoing it gives up what it protects, so it is not done in one step.
const UNDO_ASK = 'You have asked him to keep quiet. Undo that? Then, in servers that have turned it on, Chester may again react to you, '
	+ 'reply to you, greet you and remember things about you. (What was deleted stays deleted.)';
const STAYED = 'Very well: nothing has changed, and he stays quiet. Run `/quiet` again if you change your mind.';
const NOT_SAVED = 'Sorry, I could not save that just now, so nothing was changed. Please try again later.';
// Said only when the operator has chosen not to keep settings on disk: the promise above would not outlast a restart.
const NOT_REMEMBERED = 'Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.';

/** Deletes what Chester remembers about the member. @returns {boolean} whether all of it is gone */
function forgetMemories(userId) {
	try {
		return memoryStore.allForgotten(memoryStore.getMemory().forgetMember(userId));
	} catch (err) {
		console.error('[Memory] /quiet could not delete what is remembered:', err);
		return false;
	}
}

/** "Undo that?" with its two buttons, for the member who ran it (their id is in each). */
const askToUndo = (userId) => withControls(UNDO_ASK, [new ActionRowBuilder().addComponents(
	new ButtonBuilder().setCustomId(componentId('quiet', UNDO, userId)).setLabel('Yes, undo /quiet').setStyle(ButtonStyle.Primary),
	new ButtonBuilder().setCustomId(componentId('quiet', STAY, userId)).setLabel('No, stay quiet').setStyle(ButtonStyle.Secondary),
)], CONFIRM_TTL_MS, { once: true });

/** What each button does, by its action (see commandReply.handlePress). Both are answers to a question: the first press uses them up. */
const PRESSES = {
	[UNDO]: {
		ttlMs: CONFIRM_TTL_MS,
		once: true,
		run: ({ userId }) => {
			// Once more, while still opted out: what the first attempt did not delete must not come back into use.
			forgetMemories(userId);
			engagement.getStore().setOptOut(userId, false);
			return OPTED_IN;
		},
	},
	[STAY]: { ttlMs: CONFIRM_TTL_MS, once: true, run: () => STAYED },
};

module.exports = {
	data: new SlashCommandBuilder()
		.setName('quiet')
		.setDescription('Chester leaves you alone unless you mention him, and permanently deletes what he holds from you.'),
	async execute(interaction) {
		return answerPrivately(interaction, () => {
			const store = engagement.getStore();
			const userId = interaction.user.id;
			// Only an opt-out that can be trusted is asked about. While the settings cannot be trusted everyone counts as opted out, and
			// then the question is skipped on purpose: it falls through to setOptOut(true), which refuses, and that is what says NOT_SAVED.
			const mustAskFirst = store.isOptedOut(userId) && !store.health().problem;
			if (mustAskFirst) return askToUndo(userId);
			store.setOptOut(userId, true);
			// After the opt-out is saved, so that nothing new can be stored while the old is deleted.
			const allGone = forgetMemories(userId);
			const content = [OPTED_OUT_START, allGone ? MEMORY_FORGOTTEN : MEMORY_NOT_ALL_FORGOTTEN, view.NAMED_ONLY, OPTED_OUT_END].join(' ');
			return store.health().persistent ? content : `${content} ${NOT_REMEMBERED}`;
		}, (err) => {
			console.error('[Engagement] /quiet failed:', err);
			return NOT_SAVED;
		});
	},

	/** The answer to "Undo that?": only from the member asked, once, within CONFIRM_TTL_MS. Never throws. */
	handleComponent: (interaction, { now = Date.now } = {}) => handlePress(interaction, 'quiet', {
		actions: PRESSES,
		whenFailed: (err) => {
			console.error('[Engagement] /quiet could not be undone:', firstLine(err));
			return NOT_SAVED;
		},
		now,
	}),
};
