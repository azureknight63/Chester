/*
 * Command: /memory
 * Lets a server admin (Manage Server) decide whether Chester may keep memories for this server
 * (off by default), see the server notes and summaries he holds, remove one or clear them all.
 * Everyone else has /mymemory and /forgetme. A member's own facts are shown only to that member
 * (but /memory clear deletes them too).
 *
 * Replies are private to the admin. See memoryStore.js for what is kept and for how long.
 *
 * Its controls (see commandReply.js): `clear` asks first, with two buttons that only the admin who ran it
 * may press, within CLEAR_TTL_MS; `view` has Previous and Next when the list is longer than a message; and
 * `remove` suggests the ids of the notes and summaries as they are typed. Neither a press nor a suggestion
 * goes through the command's default permission, so each checks Manage Server again itself.
 */

const {
	SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const privacyNotice = require('../memoryNotice');
const { firstLine } = require('../engagementLog');
const {
	EXPIRED, replyPrivately, answerPrivately, dispatch, componentId, readComponentId, withControls, answerPress, admitPress, offerChoices,
} = require('../commandReply');

const { REASONS } = memoryStore;
const MAX_ID_INPUT = 32;   // an id is 8 hex digits (memoryStore.ENTRY_ID_LENGTH); room for stray spaces
const READ_ONLY = new Set(['status', 'view']);   // the subcommands that change nothing: if one fails, nothing was changed to say
const GATE_OFF_TEXT = 'Memory is not switched on for this bot (its operator has to set MEMORY=on), so it cannot be turned on in a server yet.';
const NO_PERMISSION = 'You need the Manage Server permission to change what Chester remembers.';
const CLEAR_TTL_MS = 60_000;          // how long "Clear them all?" waits for an answer
const VIEW_TTL_MS = 10 * 60_000;      // how long the page buttons of /memory view last
const KEPT = 'Very well: nothing was cleared.';
const NOTHING_TO_CLEAR = 'He holds nothing for this server, so there is nothing to clear.';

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
		.addStringOption((o) => o.setName('id').setDescription('The id shown by /memory view (suggested as you type)').setRequired(true).setMaxLength(MAX_ID_INPUT).setAutocomplete(true)))
	.addSubcommand((s) => s
		.setName('clear')
		.setDescription('Delete every note, summary and fact he holds for this server.'));

/**
 * Whether the person may use /memory here. Asked again on every press and every suggestion: Discord applies the
 * command's default permission to running it, not to its buttons or to what is suggested as an option is typed.
 */
const mayManage = (interaction) => interaction.inCachedGuild?.() === true
	&& interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) === true;

/** The notes and summaries (what an admin sees and may delete one by one), or null if they cannot be read. */
function adminEntries(memory, guildId) {
	const entries = memory.list(guildId);
	return entries === null ? null : entries.filter((e) => memoryStore.ADMIN_KINDS.includes(e.kind));
}

/** Previous and Next, each naming the page it shows; the one that leads nowhere is disabled. */
const pageButtons = (userId, at, pages) => new ActionRowBuilder().addComponents(
	new ButtonBuilder().setCustomId(componentId('memory', 'page', userId, String(at - 1))).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(at <= 0),
	new ButtonBuilder().setCustomId(componentId('memory', 'page', userId, String(at + 1))).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(at >= pages - 1),
);

/** Page `page` (from 0) of the notes and summaries, with Previous and Next when there is more than one. */
function viewPage(memory, guildId, userId, page) {
	const shown = adminEntries(memory, guildId);
	if (shown === null) return view.CANNOT_READ;
	if (shown.length === 0) return 'He holds no server notes or summaries.';
	const { text, page: at, pages } = view.pageText(shown, page);
	return pages === 1 ? text : withControls(text, [pageButtons(userId, at, pages)], VIEW_TTL_MS);
}

/** "Clear them all?", with the two buttons; or, when there is nothing to clear, just that. */
function askToClear(memory, guildId, userId) {
	const counts = memory.counts(guildId);
	if (counts.readable && counts.total === 0) return NOTHING_TO_CLEAR;
	const how = counts.readable ? ` (${view.countOf(counts.total, 'entry')})` : '';
	const text = `This deletes every note, summary and fact he holds for this server${how}, members' own facts included, and it cannot be undone. `
		+ 'The on/off setting is unchanged. Clear them all?';
	return withControls(text, [new ActionRowBuilder().addComponents(
		new ButtonBuilder().setCustomId(componentId('memory', 'clear', userId)).setLabel('Clear everything').setStyle(ButtonStyle.Danger),
		new ButtonBuilder().setCustomId(componentId('memory', 'keep', userId)).setLabel('Keep it').setStyle(ButtonStyle.Secondary),
	)], CLEAR_TTL_MS);
}

function clearNow(memory, guildId) {
	const result = memory.clear(guildId);
	return result.ok ? `Cleared ${view.countOf(result.removed, 'entry')}. The on/off setting is unchanged.` : view.refusedText(result);
}

/** What this version of the bot does not do yet with memory, said when an admin turns it on. */
function notYet() {
	const missing = Object.values(memoryStore.BEHAVIOURS).filter((b) => !b.available).map((b) => b.name);
	return missing.length === 0 ? '' : ` Not available in this version yet: ${missing.join(', ')}.`;
}

const HANDLERS = new Map([
	['enable', ({ interaction, memory, guildId }) => {
		const enabled = interaction.options.getBoolean('enabled', true);
		const result = memory.setOn(guildId, enabled);
		if (!result.ok) return view.refusedText(result, { [REASONS.GATE_OFF]: GATE_OFF_TEXT });
		if (!enabled) {
			return 'Done. He will not keep or use memories in this server, and new members are no longer sent the privacy message. What he already holds stays until it expires after '
				+ `${memoryStore.TTL_DAYS} days, or until you run /memory clear.`;
		}
		return 'Done. Chester may now keep memories for this server: notes about it, facts members tell him, and summaries of conversations with him. '
			+ `They expire after ${memoryStore.TTL_DAYS} days. Members can see and delete theirs with /mymemory, and /forgetme or /quiet removes everything that came from a person. `
			+ `You can see the notes and summaries with /memory view; members' own facts are shown only to them, but /memory clear deletes those too.\n\n${privacyNotice.ADMIN_NOTE}${notYet()}`;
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
	['view', ({ memory, guildId, userId }) => viewPage(memory, guildId, userId, 0)],
	['remove', ({ interaction, memory, guildId }) => {
		const id = interaction.options.getString('id', true).trim().toLowerCase();
		// Which kinds an admin may delete one at a time is the store's rule: it refuses a member's own fact itself.
		const result = memory.remove(guildId, id);
		if (!result.ok) return view.refusedText(result, { [REASONS.NOT_ALLOWED]: view.ADMIN_CANNOT_REMOVE });
		return result.removed ? 'Deleted.' : 'He holds no note or summary with that id. Use an id shown by /memory view.';
	}],
	// Nothing is deleted until the admin presses "Clear everything" (handleComponent).
	['clear', ({ memory, guildId, userId }) => askToClear(memory, guildId, userId)],
]);

module.exports = {
	data,
	async execute(interaction) {
		if (!interaction.inCachedGuild()) return replyPrivately(interaction, 'This works only inside a server.');
		// The command is hidden from people without Manage Server, but server admins can
		// change that in Integrations, so check again here.
		if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
			return replyPrivately(interaction, NO_PERMISSION);
		}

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
		if (interaction.options.getSubcommand(false) !== 'remove' || focused?.name !== 'id' || !mayManage(interaction)) {
			return offerChoices(interaction, []);
		}
		const typed = String(focused.value ?? '').trim().toLowerCase();
		const entries = adminEntries(memoryStore.getMemory(), interaction.guildId) ?? [];
		const matching = entries.filter((e) => !typed || e.id.includes(typed) || e.text.toLowerCase().includes(typed));
		return offerChoices(interaction, matching.map((e) => ({ name: view.entryLabel(e), value: e.id })));
	},

	/** "Clear everything" and "Keep it" (once, within CLEAR_TTL_MS), and Previous and Next (within VIEW_TTL_MS). Never throws. */
	async handleComponent(interaction, { now = Date.now } = {}) {
		const parsed = readComponentId(interaction.customId, 'memory');
		if (!parsed || !['clear', 'keep', 'page'].includes(parsed.action)) return answerPress(interaction, EXPIRED);
		const paging = parsed.action === 'page';
		const admitted = await admitPress(interaction, { userId: parsed.userId, ttlMs: paging ? VIEW_TTL_MS : CLEAR_TTL_MS, once: !paging, now });
		if (!admitted) return undefined;
		if (!mayManage(interaction)) return answerPress(interaction, NO_PERMISSION);
		if (parsed.action === 'keep') return answerPress(interaction, KEPT);
		let answer;
		try {
			const memory = memoryStore.getMemory();
			answer = paging ? viewPage(memory, interaction.guildId, parsed.userId, Number(parsed.more[0])) : clearNow(memory, interaction.guildId);
		} catch (err) {
			console.error('[Memory] A /memory button failed:', firstLine(err));
			answer = paging ? view.CANNOT_READ : view.CANNOT_CHANGE;
		}
		return typeof answer === 'string' ? answerPress(interaction, answer) : answerPress(interaction, answer.content, answer.components);
	},
};
