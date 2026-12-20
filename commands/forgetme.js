/*
 * Command: /forgetme
 * Deletes everything Chester remembers that lists you, in every server. It works whatever the
 * switches say. It does not change /quiet: after it he may still remember new things about you
 * unless you have opted out with /quiet, which also stops him storing anything.
 */

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');

const NOT_DONE = 'Sorry, I could not delete that just now, so please try again later.';

module.exports = {
	data: new SlashCommandBuilder()
		.setName('forgetme')
		.setDescription('Delete everything Chester remembers about you, in every server.'),
	async execute(interaction) {
		let content;
		try {
			const { removed, failed } = memoryStore.getMemory().forgetMember(interaction.user.id);
			content = removed === 0 ? 'He held nothing that mentions you.' : `Deleted ${view.countOf(removed, 'entry')} that mention you, in every server.`;
			if (failed > 0) content += ` ${failed === 1 ? 'One server\'s memory' : `${failed} servers' memories`} could not be changed just now, so please run this again later.`;
			content += ' To stop him keeping anything new about you, use /quiet.';
		} catch (err) {
			console.error('[Memory] /forgetme failed:', err);
			content = NOT_DONE;
		}
		// Outside the try: a failure to send the reply must not be reported as a failure to delete.
		return interaction.reply({ content: view.fit(content), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
	},
};
