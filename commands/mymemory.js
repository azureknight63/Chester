/*
 * Command: /mymemory
 * Any member can see what Chester holds that lists them in this server, and delete any of it.
 * It works whatever the switches say: nobody is locked out of their own data.
 * For everything in every server at once, see /forgetme.
 */

const { SlashCommandBuilder, InteractionContextType, MessageFlags } = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');

const NOT_SAVED = 'Sorry, I could not change that just now. Please try again later.';

const data = new SlashCommandBuilder()
	.setName('mymemory')
	.setDescription('See, or delete, what Chester remembers about you in this server.')
	.setContexts(InteractionContextType.Guild)
	.addSubcommand((s) => s
		.setName('list')
		.setDescription('Show what he holds that mentions you in this server.'))
	.addSubcommand((s) => s
		.setName('forget')
		.setDescription('Delete one thing he holds about you.')
		.addStringOption((o) => o.setName('id').setDescription('The id shown by /mymemory list').setRequired(true).setMaxLength(32)));

const HANDLERS = new Map([
	['list', ({ memory, guildId, userId }) => {
		const mine = memory.list(guildId, { userId });
		if (mine.length === 0) return 'He holds nothing that mentions you in this server.';
		return `${view.formatEntries(mine)}\nDelete one with /mymemory forget, or everything in every server with /forgetme.`;
	}],
	['forget', ({ interaction, memory, guildId, userId }) => {
		const id = interaction.options.getString('id', true).trim().toLowerCase();
		const gone = memory.removeOwn(guildId, userId, id);
		return gone ? 'Deleted.' : 'He holds nothing with that id that mentions you. Use the id shown by /mymemory list.';
	}],
]);

module.exports = {
	data,
	async execute(interaction) {
		const reply = (content) => interaction.reply({
			content: view.fit(content),
			flags: MessageFlags.Ephemeral,
			allowedMentions: { parse: [] },
		});

		if (!interaction.inCachedGuild()) return reply('This works only inside a server, since what he remembers is kept for each server apart.');

		let content;
		try {
			const handler = HANDLERS.get(interaction.options.getSubcommand());
			content = handler
				? await handler({ interaction, memory: memoryStore.getMemory(), guildId: interaction.guildId, userId: interaction.user.id })
				: 'I do not know that subcommand.';
		} catch (err) {
			console.error('[Memory] /mymemory failed:', err);
			content = NOT_SAVED;
		}
		return reply(content);
	},
};
