/*
 * Command: /quiet
 * A member's opt-out from proactive engagement, across every server. While opted out,
 * Chester does not react to, reply to or greet them unless they mention him themselves,
 * and their messages are dropped before anything is sent to an AI model for that purpose.
 * Running it again undoes it. See engagement.js.
 */

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const engagement = require('../engagement');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('quiet')
		.setDescription('Ask Chester to leave you alone unless you mention him (run again to undo).'),
	async execute(interaction) {
		const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });
		try {
			const optedOut = engagement.getStore().toggleOptOut(interaction.user.id);
			return await reply(optedOut
				? 'Understood. In every server, Chester will no longer react to you, reply to you or greet you unless you mention him yourself, and your messages will not be sent to an AI model for that purpose. If you do mention him he will still answer, since you asked. Run `/quiet` again to undo this.'
				: 'Welcome back. In servers that have turned it on, Chester may again react to you, reply to you and greet you. Run `/quiet` again to opt out.');
		} catch (err) {
			console.error('[Engagement] /quiet failed:', err.message);
			return reply('Sorry, I could not save that just now, so nothing was changed. Please try again later.');
		}
	},
};
