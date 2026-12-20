/*
 * Command: /memory
 * Lets a server admin (Manage Server) decide whether Chester may keep memories for this server
 * (off by default), see what he holds, and clear it. Everyone else has /mymemory and /forgetme.
 *
 * Replies are private to the admin. See memoryStore.js for what is kept and for how long.
 */

const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags } = require('discord.js');
const memoryStore = require('../memoryStore');
const view = require('../memoryView');

const NOT_SAVED = 'Sorry, I could not save that just now, so nothing was changed. Please try again later.';
const GATE_OFF = 'Memory is not switched on for this bot (its operator has to set MEMORY=on), so it cannot be turned on in a server yet.';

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
		.setName('clear')
		.setDescription('Delete everything he holds for this server.'));

/** What this version of the bot does not do yet with memory, said when an admin turns it on. */
function notYet() {
	const missing = Object.entries(memoryStore.AVAILABLE).filter(([, there]) => !there).map(([name]) => memoryStore.BEHAVIOUR_NAMES[name]);
	return missing.length === 0 ? '' : ` Not available in this version yet: ${missing.join(', ')}.`;
}

const HANDLERS = new Map([
	['enable', ({ interaction, memory, guildId }) => {
		const enabled = interaction.options.getBoolean('enabled', true);
		const result = memory.setOn(guildId, enabled);
		if (!result.ok) return result.reason === 'gate-off' ? GATE_OFF : NOT_SAVED;
		if (!enabled) {
			return 'Done. He will not keep or use memories in this server. What he already holds stays until it expires after '
				+ `${memoryStore.TTL_DAYS} days, or until you run /memory clear.`;
		}
		return 'Done. Chester may now keep memories for this server: notes about it, facts members tell him, and summaries of conversations with him. '
			+ `They expire after ${memoryStore.TTL_DAYS} days. Members can see and delete theirs with /mymemory, and /forgetme or /quiet removes everything about a person.${notYet()}`;
	}],
	['status', ({ memory, guildId }) => {
		const counts = memory.counts(guildId);
		const health = memory.health();
		const lines = [
			`Memory for this server: ${counts.on ? 'on' : 'off'}${memoryStore.isEnabled() ? '' : ' (the bot\'s operator has not switched memory on, so nothing is kept or used)'}`,
			`He holds ${view.countOf(counts.notes, 'note')}, ${view.countOf(counts.facts, 'fact')} and ${view.countOf(counts.summaries, 'summary')}.`,
			`Entries expire after ${memoryStore.TTL_DAYS} days.`,
		];
		if (!health.persistent) lines.push('Note: this bot is not keeping memories on disk right now, so they will be lost when it restarts.');
		if (health.unreadable.includes(guildId)) lines.push('Warning: this server\'s memory file cannot be read right now, so memory is off for it until that is fixed.');
		return lines.join('\n');
	}],
	['view', ({ memory, guildId }) => {
		const shown = memory.list(guildId).filter((e) => e.kind !== 'fact');
		return shown.length === 0 ? 'He holds no server notes or summaries.' : view.formatEntries(shown);
	}],
	['clear', ({ memory, guildId }) => {
		const count = memory.clear(guildId);
		return `Cleared ${view.countOf(count, 'entry')}. The on/off setting is unchanged.`;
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

		if (!interaction.inCachedGuild()) return reply('This works only inside a server.');
		// The command is hidden from people without Manage Server, but server admins can
		// change that in Integrations, so check again here.
		if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
			return reply('You need the Manage Server permission to change what Chester remembers.');
		}

		let content;
		try {
			const handler = HANDLERS.get(interaction.options.getSubcommand());
			content = handler
				? await handler({ interaction, memory: memoryStore.getMemory(), guildId: interaction.guildId })
				: 'I do not know that subcommand.';
		} catch (err) {
			console.error('[Memory] /memory failed:', err);
			content = NOT_SAVED;
		}
		// Outside the try: a failure to send the reply must not be reported as a failure to save.
		return reply(content);
	},
};
