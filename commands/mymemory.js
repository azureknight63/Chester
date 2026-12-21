/*
 * Command: /mymemory
 * Any member can see what Chester holds in this server that came from them or from a chat they were
 * in, and delete any of it. It works whatever the switches say: nobody is locked out of their own
 * data. For everything in every server at once, see /forgetme.
 */

const { SlashCommandBuilder, InteractionContextType } = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');

const MAX_ID_INPUT = 32;   // an id is 8 hex digits (memoryStore.ENTRY_ID_LENGTH); room for stray spaces
const READ_ONLY = new Set(['list']);   // the subcommands that change nothing: if one fails, nothing was changed to say
const LIST_FOOTER = '\nDelete one with /mymemory forget (then list again to see more), or everything in every server with /forgetme.';

const data = new SlashCommandBuilder()
	.setName('mymemory')
	.setDescription('See, or delete, what Chester remembers about you in this server.')
	.setContexts(InteractionContextType.Guild)
	.addSubcommand((s) => s
		.setName('list')
		.setDescription('Show what he holds in this server that came from you or from chats you were in.'))
	.addSubcommand((s) => s
		.setName('forget')
		.setDescription('Delete one thing he holds about you.')
		.addStringOption((o) => o.setName('id').setDescription('The id shown by /mymemory list').setRequired(true).setMaxLength(MAX_ID_INPUT)));

const HANDLERS = new Map([
	['list', ({ memory, guildId, userId }) => {
		const mine = memory.list(guildId, { userId });
		if (mine === null) return view.CANNOT_READ;
		if (mine.length === 0) return `He holds nothing in this server that ${view.CAME_FROM_YOU}.`;
		return view.formatEntries(mine, { reserve: LIST_FOOTER.length }) + LIST_FOOTER;
	}],
	['forget', ({ interaction, memory, guildId, userId }) => {
		const id = interaction.options.getString('id', true).trim().toLowerCase();
		const result = memory.removeOwn(guildId, userId, id);
		if (!result.ok) return view.CANNOT_CHANGE;
		return result.removed ? 'Deleted.' : 'He holds nothing with that id that came from you or from a chat you were in. Use the id shown by /mymemory list.';
	}],
]);

module.exports = {
	data,
	async execute(interaction) {
		const reply = (content) => interaction.reply(view.privateReply(content));

		if (!interaction.inCachedGuild()) return reply('This works only inside a server, since what he remembers is kept for each server apart.');

		let content;
		let subcommand;
		try {
			subcommand = interaction.options.getSubcommand();
			const handler = HANDLERS.get(subcommand);
			content = handler
				? await handler({ interaction, memory: memoryStore.getMemory(), guildId: interaction.guildId, userId: interaction.user.id })
				: 'I do not know that subcommand.';
		} catch (err) {
			console.error('[Memory] /mymemory failed:', err);
			content = READ_ONLY.has(subcommand) ? view.CANNOT_READ : view.CANNOT_CHANGE;
		}
		return reply(content);
	},
};
