/*
 * Command: /memory
 * Lets a server admin (Manage Server) decide whether Chester may keep memories for this server
 * (off by default), see the server notes and summaries he holds, remove one or clear them all.
 * Everyone else has /mymemory and /forgetme. A member's own facts are shown only to that member
 * (but /memory clear deletes them too).
 *
 * Replies are private to the admin. See memoryStore.js for what is kept and for how long. Manage Server
 * does not open a closed channel: the text of an entry from a channel the admin cannot open is not shown.
 *
 * Its controls (see commandReply.js): `clear` asks first, with two buttons that only the admin who ran it
 * may press, within CONFIRM_TTL_MS; `view` has Previous and Next when the list is longer than a message
 * (BROWSE_TTL_MS); and `remove` suggests the ids of the notes and summaries as they are typed. Neither a press
 * nor a suggestion goes through the command's default permission, so each checks Manage Server again itself.
 */

const {
	SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const privacyNotice = require('../memoryNotice');
const { firstLine } = require('../engagementLog');
const {
	CONFIRM_TTL_MS, BROWSE_TTL_MS, MAX_CHOICES, replyPrivately, answerPrivately, dispatch, componentId, withControls, handlePress,
	mayManageServer, offerChoices,
} = require('../commandReply');

const { REASONS } = memoryStore;
// The actions of its controls: the third part of a custom id, and the keys of PRESSES.
const CLEAR = 'clear';
const KEEP = 'keep';
const PAGE = 'page';
const READ_ONLY = new Set(['status', 'view']);   // the subcommands that change nothing: if one fails, nothing was changed to say
const READ_ONLY_PRESSES = new Set([PAGE]);       // the same for the buttons
const GATE_OFF_TEXT = 'Memory is not switched on for this bot (its operator has to set MEMORY=on), so it cannot be turned on in a server yet.';
const NO_PERMISSION = 'You need the Manage Server permission to change what Chester remembers.';
const KEPT = 'Very well: nothing was cleared.';
const NOTHING_TO_CLEAR = 'He holds nothing for this server, so there is nothing to clear.';
// Shown in place of the text of an entry from a channel the admin cannot open. Its id, kind and date stay, so it can still be removed.
const UNSEEN_TEXT = '(said in a channel you cannot see)';
const VOICE_CHANNELS = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice]);

const data = new SlashCommandBuilder()
	.setName('memory')
	.setDescription('Control what Chester remembers in this server (off by default).')
	.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
	.setContexts(InteractionContextType.Guild)
	.addSubcommand((s) => s
		.setName('enable')
		.setDescription('Let Chester keep memories for this server, or stop him.')
		.addBooleanOption((o) => o.setName('enabled').setDescription('Remember things in this server?').setRequired(true)))
	.addSubcommand((s) => s
		.setName('status')
		.setDescription('Show whether memory is on and how much he holds.'))
	.addSubcommand((s) => s
		.setName('view')
		.setDescription('Show the server notes and summaries he holds (members\' own facts are shown only to them).'))
	.addSubcommand((s) => s
		.setName('remove')
		.setDescription('Delete one note or summary, by the id shown in /memory view.')
		.addStringOption((o) => o.setName('id').setDescription('The id shown by /memory view (suggested as you type)').setRequired(true).setMaxLength(view.MAX_ID_INPUT).setAutocomplete(true)))
	.addSubcommand((s) => s
		.setName('clear')
		.setDescription('Delete every note, summary and fact he holds for this server.'));

/**
 * Whether the admin can open the channel themselves. Anything in doubt is no, a channel that is not there any more included.
 * A voice channel's chat also takes Connect, and a private thread takes being in it or Manage Threads.
 */
function canOpen(interaction, channelId) {
	const channel = interaction.guild?.channels?.cache?.get(channelId);
	const permissions = channel?.permissionsFor?.(interaction.member);
	if (!permissions?.has(PermissionFlagsBits.ViewChannel)) return false;
	if (VOICE_CHANNELS.has(channel.type)) return permissions.has(PermissionFlagsBits.Connect);
	if (channel.type !== ChannelType.PrivateThread) return true;
	return permissions.has(PermissionFlagsBits.ManageThreads) || channel.members?.cache?.has(interaction.user.id) === true;
}

/**
 * The notes and summaries (what an admin sees and may delete one by one), or null if they cannot be read. The text of one
 * from a channel the admin cannot open is replaced here, so that neither the list, the suggestions nor a search of them
 * holds it. One that names no channel is shown.
 */
function adminEntries(memory, interaction) {
	const entries = memory.list(interaction.guildId);
	if (entries === null) return null;
	return entries
		.filter((e) => memoryStore.ADMIN_KINDS.includes(e.kind))
		.map((e) => (!e.channel || canOpen(interaction, e.channel) ? e : { ...e, text: UNSEEN_TEXT }));
}

/** Previous and Next, each naming the page it shows; the one that leads nowhere is disabled. */
const pageButtons = (userId, at, pages) => new ActionRowBuilder().addComponents(
	new ButtonBuilder().setCustomId(componentId('memory', PAGE, userId, String(at - 1))).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(at <= 0),
	new ButtonBuilder().setCustomId(componentId('memory', PAGE, userId, String(at + 1))).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(at >= pages - 1),
);

/** Page `page` (from 0) of the notes and summaries, with Previous and Next when there is more than one. */
function viewPage(memory, interaction, userId, page) {
	const shown = adminEntries(memory, interaction);
	if (shown === null) return view.CANNOT_READ;
	if (shown.length === 0) return 'He holds no server notes or summaries.';
	const { text, page: at, pages } = view.pageText(shown, page);
	return pages === 1 ? text : withControls(text, [pageButtons(userId, at, pages)], BROWSE_TTL_MS);
}

/** "Clear them all?", with the two buttons; or, when there is nothing to clear, just that. */
function askToClear(memory, guildId, userId) {
	const counts = memory.counts(guildId);
	// Entries that have expired are not counted, so a server that holds only those is told there is nothing to clear and
	// nothing is asked or written: they are never shown, used or counted, and the store's sweep deletes them from the disk within
	// hours. (Calling clear for them would be a write, on the path whose point is that nothing is asked.) A conversation still
	// waiting to be written down is dropped all the same, or it would be kept minutes after the admin was told nothing is held.
	if (counts.readable && counts.total === 0) {
		memory.discardWaiting(guildId);
		return NOTHING_TO_CLEAR;
	}
	const countNote = counts.readable ? ` (${view.countOf(counts.total, 'entry')})` : '';
	const text = `This deletes every note, summary and fact he holds for this server${countNote}, members' own facts included, and it cannot be undone. `
		+ 'The on/off setting is unchanged. Clear them all?';
	return withControls(text, [new ActionRowBuilder().addComponents(
		new ButtonBuilder().setCustomId(componentId('memory', CLEAR, userId)).setLabel('Clear everything').setStyle(ButtonStyle.Danger),
		new ButtonBuilder().setCustomId(componentId('memory', KEEP, userId)).setLabel('Keep it').setStyle(ButtonStyle.Secondary),
	)], CONFIRM_TTL_MS, { once: true });
}

/**
 * Deletes everything held for the server (the on/off setting stays), after the admin pressed "Clear everything".
 * @returns {string} what to tell the admin: how many were deleted, or that nothing was changed (as the store refused)
 */
function clearNow(memory, guildId) {
	const result = memory.clear(guildId);
	return result.ok ? `Cleared ${view.countOf(result.removed, 'entry')}. The on/off setting is unchanged.` : view.refusedText(result);
}

/**
 * An action for a press: it runs only for someone who may still manage the server (Discord applies the command's
 * default permission to running the command, not to its buttons, and an admin may have lost it since).
 */
const forAdmins = (run) => (press) => (mayManageServer(press.interaction) ? run(press) : NO_PERMISSION);

/**
 * What each button does, by its action. A press whose action is not here does nothing (see commandReply.handlePress), and
 * nothing here is reached any other way than by its name: "Clear everything" deletes everything, and only `clear` runs it.
 */
const PRESSES = {
	[CLEAR]: { ttlMs: CONFIRM_TTL_MS, once: true, run: forAdmins(({ interaction }) => clearNow(memoryStore.getMemory(), interaction.guildId)) },
	[KEEP]: { ttlMs: CONFIRM_TTL_MS, once: true, run: forAdmins(() => KEPT) },
	[PAGE]: {
		ttlMs: BROWSE_TTL_MS,
		run: forAdmins(({ interaction, userId, more }) => viewPage(memoryStore.getMemory(), interaction, userId, Number(more[0]))),
	},
};

/** What a button that failed says: it could not read (the pages) or could not change (the rest), and the one line that is logged. */
function pressFailed(err, press) {
	console.error('[Memory] A /memory button failed:', firstLine(err));
	return view.failedText(READ_ONLY_PRESSES, press.action);
}

/** Whether an entry answers what is typed in `remove`'s id option: its id contains it, or its text does; nothing typed answers all. */
const matchesTyped = (typed) => (e) => !typed || e.id.includes(typed) || e.text.toLowerCase().includes(typed);

const HANDLERS = new Map([
	['enable', ({ interaction, memory, guildId }) => {
		const enabled = interaction.options.getBoolean('enabled', true);
		const result = memory.setOn(guildId, enabled);
		if (!result.ok) return view.refusedText(result, { [REASONS.GATE_OFF]: GATE_OFF_TEXT });
		if (!enabled) {
			return 'Done. He will not keep or use memories in this server, and new members are no longer sent the privacy message. What he already holds stays until it expires after '
				+ `${memoryStore.TTL_DAYS} days, or until you run /memory clear.`;
		}
		return 'Done. Chester may now keep memories for this server. A few minutes after people talk with him (by mentioning or replying to him) he writes down, by himself, a short summary, things they told him about themselves and now and then a note about the server, and he draws on these when he answers. '
			+ 'What was said in a channel not everyone can see is brought up only in that channel. '
			+ `They expire after ${memoryStore.TTL_DAYS} days. Members can see and delete theirs with /mymemory, and /forgetme or /quiet removes everything that came from a person. `
			+ `You can see the notes and summaries with /memory view; members' own facts are shown only to them, but /memory clear deletes those too.\n\n${privacyNotice.ADMIN_NOTE}`;
	}],
	['status', ({ memory, guildId }) => {
		const counts = memory.counts(guildId);
		const health = memory.health();
		const lines = [
			`Memory for this server: ${counts.on ? 'on' : 'off'}${health.enabled ? '' : ' (the bot\'s operator has not switched memory on, so nothing new is kept and nothing is used)'}`,
			`He holds ${view.countOf(counts.notes, 'note')}, ${view.countOf(counts.facts, 'fact')} and ${view.countOf(counts.summaries, 'summary')}.`,
			`Entries expire after ${memoryStore.TTL_DAYS} days.`,
		];
		if (counts.on) lines.push(privacyNotice.ADMIN_STATUS_NOTE);
		if (!counts.readable) lines.push('Warning: this server\'s memory file cannot be read right now, so memory is off for it until that is fixed, and the counts above are not real.');
		if (!health.persistent) lines.push('Note: this bot is not keeping memories on disk right now, so they will be lost when it restarts.');
		return lines.join('\n');
	}],
	['view', ({ interaction, memory, userId }) => viewPage(memory, interaction, userId, 0)],
	['remove', ({ interaction, memory, guildId }) => {
		const id = interaction.options.getString('id', true).trim().toLowerCase();
		// Which kinds an admin may delete one at a time is the store's rule: it refuses a member's own fact itself.
		const result = memory.remove(guildId, id);
		if (!result.ok) return view.refusedText(result, { [REASONS.NOT_ALLOWED]: view.ADMIN_CANNOT_REMOVE });
		return result.removed ? 'Deleted.' : 'He holds no note or summary with that id. Use an id shown by /memory view.';
	}],
	// Nothing is deleted until the admin presses "Clear everything" (PRESSES).
	['clear', ({ memory, guildId, userId }) => askToClear(memory, guildId, userId)],
]);

module.exports = {
	data,
	async execute(interaction) {
		if (!interaction.inCachedGuild()) return replyPrivately(interaction, 'This works only inside a server.');
		// The command is hidden from people without Manage Server, but server admins can
		// change that in Integrations, so check again here.
		if (!mayManageServer(interaction)) return replyPrivately(interaction, NO_PERMISSION);

		let subcommand;
		return answerPrivately(interaction, () => {
			subcommand = interaction.options.getSubcommand();
			return dispatch(HANDLERS, subcommand, () => ({
				interaction, memory: memoryStore.getMemory(), guildId: interaction.guildId, userId: interaction.user.id,
			}));
		}, (err) => {
			console.error('[Memory] /memory failed:', err);
			return view.failedText(READ_ONLY, subcommand);
		});
	},

	/** The ids of the notes and summaries, as `remove`'s id is typed. Nobody without Manage Server is shown any. */
	async autocomplete(interaction) {
		const focused = interaction.options.getFocused(true);
		if (interaction.options.getSubcommand(false) !== 'remove' || focused?.name !== 'id' || !mayManageServer(interaction)) {
			return offerChoices(interaction, []);
		}
		const typed = String(focused.value ?? '').trim().toLowerCase();
		const entries = adminEntries(memoryStore.getMemory(), interaction) ?? [];
		const matching = entries.filter(matchesTyped(typed)).slice(0, MAX_CHOICES);
		return offerChoices(interaction, matching.map((e) => ({ name: view.entryLabel(e), value: e.id })));
	},

	/** "Clear everything" and "Keep it" (once, within CONFIRM_TTL_MS), and Previous and Next (within BROWSE_TTL_MS). Never throws. */
	handleComponent: (interaction, { now = Date.now } = {}) => handlePress(interaction, 'memory', { actions: PRESSES, whenFailed: pressFailed, now }),
};
