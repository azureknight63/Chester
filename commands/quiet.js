/*
 * Command: /quiet
 * A member's opt-out from proactive engagement, across every server. While opted out,
 * Chester does not react to, reply to or greet them unless they mention him themselves,
 * and their messages are dropped before anything is sent to an AI model for that purpose.
 * Running it again offers to undo it, with a button (only the member may press it, within
 * ASK_TTL_MS): opting out takes one step, giving up its protection takes two. See engagement.js.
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
	EXPIRED, answerPrivately, componentId, readComponentId, withControls, answerPress, admitPress,
} = require('../commandReply');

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
const ASK_TTL_MS = 60_000;   // how long the question waits for an answer
const NOT_SAVED = 'Sorry, I could not save that just now, so nothing was changed. Please try again later.';
// Said only when the operator has chosen not to keep settings on disk: the promise above would not outlast a restart.
const NOT_REMEMBERED = 'Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.';

/** Deletes what Chester remembers about the member. @returns {boolean} whether all of it is gone */
function forgetMemories(userId) {
	try {
		const { failed, listFailed } = memoryStore.getMemory().forgetMember(userId);
		return failed === 0 && !listFailed;
	} catch (err) {
		console.error('[Memory] /quiet could not delete what is remembered:', err);
		return false;
	}
}

/** "Undo that?" with its two buttons, for the member who ran it (their id is in each). */
const askToUndo = (userId) => withControls(UNDO_ASK, [new ActionRowBuilder().addComponents(
	new ButtonBuilder().setCustomId(componentId('quiet', 'undo', userId)).setLabel('Yes, undo /quiet').setStyle(ButtonStyle.Primary),
	new ButtonBuilder().setCustomId(componentId('quiet', 'stay', userId)).setLabel('No, stay quiet').setStyle(ButtonStyle.Secondary),
)], ASK_TTL_MS);

module.exports = {
	data: new SlashCommandBuilder()
		.setName('quiet')
		.setDescription('Ask Chester to leave you alone unless you mention him (run again to undo).'),
	async execute(interaction) {
		return answerPrivately(interaction, () => {
			const store = engagement.getStore();
			const userId = interaction.user.id;
			// While the settings cannot be trusted everyone counts as opted out: setOptOut then refuses, and NOT_SAVED is said.
			if (store.isOptedOut(userId) && !store.health().problem) return askToUndo(userId);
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

	/** The answer to "Undo that?": only from the member asked, once, within ASK_TTL_MS. Never throws. */
	async handleComponent(interaction, { now = Date.now } = {}) {
		const parsed = readComponentId(interaction.customId, 'quiet');
		if (!parsed || !['undo', 'stay'].includes(parsed.action)) return answerPress(interaction, EXPIRED);
		if (!await admitPress(interaction, { userId: parsed.userId, ttlMs: ASK_TTL_MS, once: true, now })) return undefined;
		if (parsed.action === 'stay') return answerPress(interaction, STAYED);
		let content = OPTED_IN;
		try {
			engagement.getStore().setOptOut(interaction.user.id, false);
		} catch (err) {
			console.error('[Engagement] /quiet could not be undone:', firstLine(err));
			content = NOT_SAVED;
		}
		return answerPress(interaction, content);
	},
};
