/*
 * Command: /forgetme
 * Deletes everything Chester remembers that came from you or from a chat you were in, in every
 * server. It works whatever the switches say. It does not change /quiet: after it he may still
 * remember new things about you unless you have opted out with /quiet, which also stops him storing
 * anything.
 */

const { SlashCommandBuilder } = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const { answerPrivately } = require('../commandReply');

const NOT_DONE = 'Sorry, I could not do that just now, so please try again later.';

/**
 * What to say, from what was done, one point to a line ("- "): what was deleted, what could not be, and what
 * this does not cover. It never says "nothing was held" of a server that could not be looked at.
 */
function describe({ removed, failed, listFailed }) {
	const parts = [];
	const complete = memoryStore.allForgotten({ failed, listFailed });
	if (removed > 0) parts.push(`Deleted ${view.countOf(removed, 'entry')} that came from you or from chats you were in${complete ? ', in every server' : ''}.`);
	else if (complete) parts.push(`He held nothing that ${view.CAME_FROM_YOU}.`);
	if (failed > 0) parts.push(`${failed === 1 ? 'One server\'s memory' : `${failed} servers' memories`} could not be changed just now, so please run this again later.`);
	if (listFailed) parts.push('I could not look through all the servers\' memories just now, so please run this again later.');
	parts.push('To stop him keeping anything new about you, use /quiet.', view.NAMED_ONLY);
	return parts.map((part) => `- ${part}`).join('\n');
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName('forgetme')
		.setDescription('Delete everything Chester remembers about you, in every server.'),
	async execute(interaction) {
		return answerPrivately(interaction, () => describe(memoryStore.getMemory().forgetMember(interaction.user.id)), (err) => {
			console.error('[Memory] /forgetme failed:', err);
			return NOT_DONE;
		});
	},
};
