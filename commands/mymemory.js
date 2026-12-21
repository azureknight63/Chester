/*
 * Command: /mymemory
 * Any member can see what Chester holds in this server that came from them or from a chat they were
 * in, and delete any of it. It works whatever the switches say: nobody is locked out of their own
 * data. For everything in every server at once, see /forgetme.
 *
 * `list` comes with a menu to delete one of the entries shown. The menu's id carries the id of the member
 * who listed them, and only they may use it (commandReply.admitPress); what is deleted is then still only
 * what memoryStore's removeOwn lets that member delete, which is the real rule.
 */

const {
	SlashCommandBuilder, InteractionContextType, ActionRowBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
} = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const { firstLine } = require('../engagementLog');
const {
	EXPIRED, MAX_CHOICES, MAX_CHOICE_CHARS, cut, replyPrivately, answerPrivately, dispatch, componentId, readComponentId, withControls,
	answerPress, admitPress,
} = require('../commandReply');

const MAX_ID_INPUT = 32;   // an id is 8 hex digits (memoryStore.ENTRY_ID_LENGTH); room for stray spaces
const READ_ONLY = new Set(['list']);   // the subcommands that change nothing: if one fails, nothing was changed to say
const LIST_FOOTER = '\nDelete one with the menu below or with /mymemory forget (then list again to see more), or everything in every server with /forgetme.';
const LIST_TTL_MS = 10 * 60_000;   // how long the menu lasts
const NOT_FOUND = 'He holds nothing with that id that came from you or from a chat you were in. Use the id shown by /mymemory list.';
const ENTRY_ID = /^[0-9a-z]{1,32}$/;   // what an id looks like (memoryStore makes 8 hex digits); anything else is not repeated back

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

/** The menu to delete one of `entries` (those shown, at most MAX_CHOICES), for the member `userId` only. */
const forgetMenu = (userId, entries) => new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
	.setCustomId(componentId('mymemory', 'forget', userId))
	.setPlaceholder('Delete one of these')
	.addOptions(entries.slice(0, MAX_CHOICES).map((e) => new StringSelectMenuOptionBuilder()
		.setLabel(cut(`${e.id} (${e.kind})`, MAX_CHOICE_CHARS))
		.setDescription(cut(e.text || e.kind, MAX_CHOICE_CHARS))
		.setValue(e.id))));

/** What the member holds in this server, `before` first, with the menu when there is anything. */
function listing(memory, guildId, userId, before = '') {
	const mine = memory.list(guildId, { userId });
	if (mine === null) return before + view.CANNOT_READ;
	if (mine.length === 0) return `${before}He holds nothing in this server that ${view.CAME_FROM_YOU}.`;
	const reserve = before.length + LIST_FOOTER.length;
	const [shown] = view.pagesOf(mine, { reserve });
	return withControls(before + view.formatEntries(mine, { reserve }) + LIST_FOOTER, [forgetMenu(userId, shown)], LIST_TTL_MS);
}

/** What to say about one deletion. */
function forgetText(result, id) {
	if (!result.ok) return view.refusedText(result);
	if (!result.removed) return NOT_FOUND;
	return ENTRY_ID.test(id) ? `Deleted \`${id}\`.` : 'Deleted.';
}

const HANDLERS = new Map([
	['list', ({ memory, guildId, userId }) => listing(memory, guildId, userId)],
	['forget', ({ interaction, memory, guildId, userId }) => {
		const id = interaction.options.getString('id', true).trim().toLowerCase();
		const result = memory.removeOwn(guildId, userId, id);
		if (!result.ok) return view.refusedText(result);
		return result.removed ? 'Deleted.' : NOT_FOUND;
	}],
]);

module.exports = {
	data,
	async execute(interaction) {
		if (!interaction.inCachedGuild()) {
			return replyPrivately(interaction, 'This works only inside a server, since what he remembers is kept for each server apart.');
		}

		let subcommand;
		return answerPrivately(interaction, () => {
			subcommand = interaction.options.getSubcommand();
			return dispatch(HANDLERS, subcommand, () => ({ interaction, memory: memoryStore.getMemory(), guildId: interaction.guildId, userId: interaction.user.id }));
		}, (err) => {
			console.error('[Memory] /mymemory failed:', err);
			return view.failedText(READ_ONLY, subcommand);
		});
	},

	/** A choice from the menu under `list`: deletes it, then shows the list again, with the menu. Never throws. */
	async handleComponent(interaction, { now = Date.now } = {}) {
		const parsed = readComponentId(interaction.customId, 'mymemory');
		if (!parsed || parsed.action !== 'forget') return answerPress(interaction, EXPIRED);
		if (!await admitPress(interaction, { userId: parsed.userId, ttlMs: LIST_TTL_MS, now })) return undefined;
		const id = String(interaction.values?.[0] ?? '').trim().toLowerCase();
		const userId = interaction.user.id;   // the one in the menu's id (admitPress checked); removeOwn decides what is theirs
		let answer;
		try {
			const memory = memoryStore.getMemory();
			const said = forgetText(memory.removeOwn(interaction.guildId, userId, id), id);
			answer = listing(memory, interaction.guildId, userId, `${said}\n\n`);
		} catch (err) {
			console.error('[Memory] The /mymemory menu failed:', firstLine(err));
			answer = view.CANNOT_CHANGE;
		}
		return typeof answer === 'string' ? answerPress(interaction, answer) : answerPress(interaction, answer.content, answer.components);
	},
};
