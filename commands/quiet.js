/*
 * Command: /quiet
 * A member's opt-out from proactive engagement, across every server. While opted out,
 * Chester does not react to, reply to or greet them unless they mention him themselves,
 * and their messages are dropped before anything is sent to an AI model for that purpose.
 * Running it again undoes it. See engagement.js.
 *
 * What it does not change: when someone mentions Chester, he answers as he always has, and
 * to do that he reads the recent messages in that channel, including yours.
 */

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const engagement = require('../engagement');

const OPTED_OUT = [
	'Understood. In every server, Chester will no longer react to you, reply to you or greet you on his own,',
	'and your messages will not be sent to an AI model for that purpose.',
	'If you mention him he will still answer, since you asked.',
	'To answer, he reads the recent messages in that channel, as he always has, and that includes anyone\'s,',
	'so this does not hide your messages from a conversation someone else starts with him.',
	'Run `/quiet` again to undo this.',
].join(' ');
const OPTED_IN = 'Welcome back. In servers that have turned it on, Chester may again react to you, reply to you and greet you. Run `/quiet` again to opt out.';
const NOT_SAVED = 'Sorry, I could not save that just now, so nothing was changed. Please try again later.';
// Said only when the operator has chosen not to keep settings on disk: the promise above would not outlast a restart.
const NOT_REMEMBERED = 'Note: this bot is not keeping settings on disk right now, so this will be forgotten when it restarts, and you would need to run `/quiet` again.';

module.exports = {
	data: new SlashCommandBuilder()
		.setName('quiet')
		.setDescription('Ask Chester to leave you alone unless you mention him (run again to undo).'),
	async execute(interaction) {
		let content;
		try {
			const store = engagement.getStore();
			const optedOut = store.toggleOptOut(interaction.user.id);
			content = optedOut ? OPTED_OUT : OPTED_IN;
			if (optedOut && !store.health().persistent) content += ` ${NOT_REMEMBERED}`;
		} catch (err) {
			console.error('[Engagement] /quiet failed:', err);
			content = NOT_SAVED;
		}
		// Outside the try: a failure to send the reply must not be reported as a failure to save.
		return interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
	},
};
