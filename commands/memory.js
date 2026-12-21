/*
 * Command: /memory
 * Lets a server admin (Manage Server) decide whether Chester may keep memories for this server
 * (off by default), see the server notes and summaries he holds, remove one or clear them all.
 * Everyone else has /mymemory and /forgetme. A member's own facts are shown only to that member
 * (but /memory clear deletes them too).
 *
 * Replies are private to the admin. See memoryStore.js for what is kept and for how long.
 */

const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType } = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');
const privacyNotice = require('../memoryNotice');

const { REASONS } = memoryStore;
const MAX_ID_INPUT = 32;   // an id is 8 hex digits (memoryStore.ENTRY_ID_LENGTH); room for stray spaces
const READ_ONLY = new Set(['status', 'view']);   // the subcommands that change nothing: if one fails, nothing was changed to say
const GATE_OFF_TEXT = 'Memory is not switched on for this bot (its operator has to set MEMORY=on), so it cannot be turned on in a server yet.';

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
		.addStringOption((o) => o.setName('id').setDescription('The id shown by /memory view').setRequired(true).setMaxLength(MAX_ID_INPUT)))
	.addSubcommand((s) => s
		.setName('clear')
		.setDescription('Delete every note, summary and fact he holds for this server.'));

/** What this version of the bot does not do yet with memory, said when an admin turns it on. */
function notYet() {
	const missing = Object.values(memoryStore.BEHAVIOURS).filter((b) => !b.available).map((b) => b.name);
	return missing.length === 0 ? '' : ` Not available in this version yet: ${missing.join(', ')}.`;
}

const HANDLERS = new Map([
	['enable', ({ interaction, memory, guildId }) => {
		const enabled = interaction.options.getBoolean('enabled', true);
		const result = memory.setOn(guildId, enabled);
		if (!result.ok) return result.reason === REASONS.GATE_OFF ? GATE_OFF_TEXT : view.CANNOT_CHANGE;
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
	['view', ({ memory, guildId }) => {
		const entries = memory.list(guildId);
		if (entries === null) return view.CANNOT_READ;
		const shown = entries.filter((e) => memoryStore.ADMIN_KINDS.includes(e.kind));
		return shown.length === 0 ? 'He holds no server notes or summaries.' : view.formatEntries(shown);
	}],
	['remove', ({ interaction, memory, guildId }) => {
		const id = interaction.options.getString('id', true).trim().toLowerCase();
		const entry = memory.list(guildId)?.find((e) => e.id === id);
		// A member's own fact is for that member to remove (or /memory clear), not for an admin to pick out one by one.
		if (entry && !memoryStore.ADMIN_KINDS.includes(entry.kind)) return 'That is a member\'s own fact: they can delete it with /mymemory forget, or you can delete everything with /memory clear.';
		const result = memory.remove(guildId, id);
		if (!result.ok) return view.CANNOT_CHANGE;
		return result.removed ? 'Deleted.' : 'He holds no note or summary with that id. Use an id shown by /memory view.';
	}],
	['clear', ({ memory, guildId }) => {
		const result = memory.clear(guildId);
		return result.ok ? `Cleared ${view.countOf(result.removed, 'entry')}. The on/off setting is unchanged.` : view.CANNOT_CHANGE;
	}],
]);

module.exports = {
	data,
	async execute(interaction) {
		const reply = (content) => interaction.reply(view.privateReply(content));

		if (!interaction.inCachedGuild()) return reply('This works only inside a server.');
		// The command is hidden from people without Manage Server, but server admins can
		// change that in Integrations, so check again here.
		if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
			return reply('You need the Manage Server permission to change what Chester remembers.');
		}

		let content;
		let subcommand;
		try {
			subcommand = interaction.options.getSubcommand();
			const handler = HANDLERS.get(subcommand);
			content = handler
				? await handler({ interaction, memory: memoryStore.getMemory(), guildId: interaction.guildId })
				: 'I do not know that subcommand.';
		} catch (err) {
			console.error('[Memory] /memory failed:', err);
			content = READ_ONLY.has(subcommand) ? view.CANNOT_READ : view.CANNOT_CHANGE;
		}
		// Outside the try: a failure to send the reply must not be reported as a failure to save.
		return reply(content);
	},
};
