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
	BROWSE_TTL_MS, MAX_CHOICES, MAX_CHOICE_CHARS, cut, replyPrivately, answerPrivately, dispatch, componentId, withControls, handlePress,
} = require('../commandReply');

const FORGET = 'forget';   // the action of the menu: the third part of its custom id, and the key of PRESSES
const READ_ONLY = new Set(['list']);   // the subcommands that change nothing: if one fails, nothing was changed to say
const LIST_FOOTER = '\nDelete one with the menu below or with /mymemory forget (then list again to see more), or everything in every server with /forgetme.';
// Added to the footer when more are listed than the menu can offer (it offers the first MAX_CHOICES, which are the newest).
const MENU_LIMIT = ` The menu offers the newest ${MAX_CHOICES}.`;
const NOT_FOUND = 'He holds nothing with that id that came from you or from a chat you were in. Use the id shown by /mymemory list.';
// Said of one picked from the menu that is not there any more (deleted from another list, say): it was not mistyped.
const ALREADY_GONE = 'That one was already gone.';
const ENTRY_ID = new RegExp(`^[0-9a-f]{${memoryStore.ENTRY_ID_LENGTH}}$`);   // what an id looks like; anything else is not repeated back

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
		.addStringOption((o) => o.setName('id').setDescription('The id shown by /mymemory list').setRequired(true).setMaxLength(view.MAX_ID_INPUT)));

/** The menu to delete one of `entries` (those shown, of which it offers the first MAX_CHOICES), for the member `userId` only. */
const forgetMenu = (userId, entries) => new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
	.setCustomId(componentId('mymemory', FORGET, userId))
	.setPlaceholder('Delete one of these')
	.addOptions(entries.slice(0, MAX_CHOICES).map((e) => new StringSelectMenuOptionBuilder()
		.setLabel(cut(view.entryHead(e, { plain: true, dated: false }), MAX_CHOICE_CHARS))
		.setDescription(cut(e.text || e.kind, MAX_CHOICE_CHARS))
		.setValue(e.id))));

/** What the member holds in this server, `before` first, with the menu when there is anything. */
function listing(memory, guildId, userId, before = '') {
	const mine = memory.list(guildId, { userId });
	if (mine === null) return before + view.CANNOT_READ;
	if (mine.length === 0) return `${before}He holds nothing in this server that ${view.CAME_FROM_YOU}.`;
	// What is shown is worked out once, and feeds both the text and the menu. Room is kept for the note on the menu's limit
	// whenever more are held than it offers, since it is not known before looking how many will be shown.
	const reserve = before.length + LIST_FOOTER.length + (mine.length > MAX_CHOICES ? MENU_LIMIT.length : 0);
	const { shown, text } = view.firstPage(mine, { reserve });
	const footer = shown.length > MAX_CHOICES ? LIST_FOOTER + MENU_LIMIT : LIST_FOOTER;
	return withControls(before + text + footer, [forgetMenu(userId, shown)], BROWSE_TTL_MS);
}

/**
 * What to say about one deletion (`result` is what the store answered). `menuId` is given when it was picked from the
 * menu: then the id deleted is named (when it looks like one, so that nothing else is repeated back), and one
 * that is not there was already gone, not mistyped. Typed with the subcommand, the person knows which id it was.
 */
function forgetText(result, menuId) {
	if (!result.ok) return view.refusedText(result);
	const fromMenu = menuId !== undefined;
	if (!result.removed) return fromMenu ? ALREADY_GONE : NOT_FOUND;
	return fromMenu && ENTRY_ID.test(menuId) ? `Deleted \`${menuId}\`.` : 'Deleted.';
}

const HANDLERS = new Map([
	['list', ({ memory, guildId, userId }) => listing(memory, guildId, userId)],
	[FORGET, ({ interaction, memory, guildId, userId }) => {
		const id = interaction.options.getString('id', true).trim().toLowerCase();
		return forgetText(memory.removeOwn(guildId, userId, id));
	}],
]);

/** What each control does, by its action (see commandReply.handlePress). The menu may be used again after each choice, until its time is up. */
const PRESSES = {
	[FORGET]: {
		ttlMs: BROWSE_TTL_MS,
		// What is deleted is only what removeOwn lets this person delete, whatever the menu's value says.
		run: ({ interaction, userId }) => {
			const id = String(interaction.values?.[0] ?? '').trim().toLowerCase();
			const memory = memoryStore.getMemory();
			const said = forgetText(memory.removeOwn(interaction.guildId, userId, id), id);
			return listing(memory, interaction.guildId, userId, `${said}\n\n`);
		},
	},
};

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
	handleComponent: (interaction, { now = Date.now } = {}) => handlePress(interaction, 'mymemory', {
		actions: PRESSES,
		whenFailed: (err) => {
			console.error('[Memory] The /mymemory menu failed:', firstLine(err));
			return view.CANNOT_CHANGE;
		},
		now,
	}),
};
