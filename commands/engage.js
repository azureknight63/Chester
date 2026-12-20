/*
 * Command: /engage
 * Lets a server admin (Manage Server) decide how much Chester joins in without being
 * mentioned: the level, the channels where he may, greetings, and quiet hours.
 *
 * Everything is off until an admin turns it on, and replies are private to the admin.
 * See engagement.js (settings) and engagementPolicy.js (what the levels mean).
 */

const { SlashCommandBuilder, PermissionFlagsBits, ChannelType, InteractionContextType, MessageFlags } = require('discord.js');
const engagement = require('../engagement');
const policy = require('../engagementPolicy');

const TEXT_CHANNELS = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

const BEHAVIOUR_NAMES = {
	react: 'emoji reactions',
	chime: 'replies in conversations',
	start: 'conversation-starters',
	greet: 'greetings',
};

const channelOption = (o, description) => o
	.setName('channel')
	.setDescription(description)
	.addChannelTypes(...TEXT_CHANNELS);

const data = new SlashCommandBuilder()
	.setName('engage')
	.setDescription('Control how much Chester joins in without being mentioned (off by default).')
	.setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
	.setContexts(InteractionContextType.Guild)
	.addSubcommand((s) => s
		.setName('level')
		.setDescription('Set how engaged Chester is in this server.')
		.addStringOption((o) => o
			.setName('level')
			.setDescription('How much he joins in')
			.setRequired(true)
			.addChoices(...engagement.LEVELS.map((level) => ({ name: `${level} - ${policy.LEVEL_BLURB[level]}`, value: level })))))
	.addSubcommandGroup((g) => g
		.setName('channel')
		.setDescription('Choose the channels where he may join in. Nowhere else is he allowed to.')
		.addSubcommand((s) => s
			.setName('add')
			.setDescription('Let him join in on a channel.')
			.addChannelOption((o) => channelOption(o, 'The channel (default: this one)')))
		.addSubcommand((s) => s
			.setName('remove')
			.setDescription('Stop him joining in on a channel.')
			.addChannelOption((o) => channelOption(o, 'The channel (default: this one)'))))
	.addSubcommand((s) => s
		.setName('greet')
		.setDescription('Welcome new members when they join.')
		.addBooleanOption((o) => o.setName('enabled').setDescription('Greet newcomers?').setRequired(true))
		.addChannelOption((o) => channelOption(o, 'Where to greet them (default: the server\'s system channel)')))
	.addSubcommand((s) => s
		.setName('hours')
		.setDescription('Set the quiet hours, when he stays silent. With no options, shows them.')
		.addStringOption((o) => o.setName('timezone').setDescription('For example Europe/London or America/New_York'))
		.addIntegerOption((o) => o.setName('start').setDescription('Hour the quiet period begins (0-23)').setMinValue(0).setMaxValue(23))
		.addIntegerOption((o) => o.setName('end').setDescription('Hour it ends (0-23). Same as start means no quiet hours').setMinValue(0).setMaxValue(23)))
	.addSubcommand((s) => s
		.setName('status')
		.setDescription('Show how Chester is set up in this server.'));

/** The text channel an option names, or the one the command was run in (a thread counts as its parent). */
function pickChannel(interaction, name = 'channel') {
	const chosen = interaction.options.getChannel(name);
	if (chosen) return chosen;
	const here = interaction.channel;
	return here?.isThread?.() ? here.parent : here;
}

/** Why a channel cannot be used, or null. */
function channelProblem(channel) {
	if (!channel) return 'I could not tell which channel you mean. Pick one with the channel option.';
	if (!TEXT_CHANNELS.includes(channel.type)) return 'I can only join in on regular text channels.';
	if (channel.nsfw) return 'I stay out of age-restricted channels, so that one cannot be used.';
	return null;
}

/** Heads-ups that apply to the server's current settings. */
function notes(guild) {
	const out = [];
	if (!engagement.isEnabled()) {
		out.push('Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.');
	}
	if (guild.level !== 'off' && guild.channels.length === 0) {
		out.push('No channels are on the list yet, so he will stay silent until you add one with `/engage channel add`.');
	}
	const missing = policy.BEHAVIOURS.filter((b) => policy.levelAllows(guild.level, b) && !engagement.AVAILABLE[b]);
	if (missing.length) {
		out.push(`Not available in this version yet: ${missing.map((b) => BEHAVIOUR_NAMES[b]).join(', ')}.`);
	}
	if (guild.greet.on && !engagement.AVAILABLE.greet) out.push(`Not available in this version yet: ${BEHAVIOUR_NAMES.greet}.`);
	return out;
}

const withNotes = (text, guild) => [text, ...notes(guild).map((n) => `> ${n}`)].join('\n');

const channelList = (ids) => (ids.length ? ids.map((id) => `<#${id}>`).join(', ') : 'none');

function statusText(interaction, guild) {
	const usage = policy.getGovernor().usage(interaction.guildId);
	const quiet = policy.inQuietHours(guild.hours) ? ' (quiet right now)' : '';
	const lines = [
		'**Chester\'s engagement in this server**',
		`Level: **${guild.level}**, which ${policy.LEVEL_BLURB[guild.level]}`,
		`Channels: ${channelList(guild.channels)}`,
		`Greetings: ${guild.greet.on ? `on, in ${guild.greet.channel ? `<#${guild.greet.channel}>` : 'no channel yet'}` : 'off'}`,
		`Quiet hours: ${policy.describeQuietHours(guild.hours)}${quiet}`,
		`Last 24 hours: ${usage.react} reactions, ${usage.chime} replies, ${usage.start} conversation-starters`,
	];
	return withNotes(lines.join('\n'), guild);
}

async function run(interaction, store) {
	const guildId = interaction.guildId;
	const group = interaction.options.getSubcommandGroup(false);
	const sub = interaction.options.getSubcommand();

	if (group === 'channel') {
		const channel = pickChannel(interaction);
		if (sub === 'add') {
			const problem = channelProblem(channel);
			if (problem) return problem;
			const { changed, full } = store.addChannel(guildId, channel.id);
			if (full) return `The list is full (${engagement.MAX_CHANNELS} channels). Remove one first.`;
			return withNotes(`${changed ? 'Added' : 'Already on the list:'} <#${channel.id}>.`, store.getGuild(guildId));
		}
		// remove: a channel that is no longer eligible (age-restricted, say) can still be taken off
		if (!channel) return 'I could not tell which channel you mean. Pick one with the channel option.';
		const { changed } = store.removeChannel(guildId, channel.id);
		return `${changed ? 'Removed' : 'It was not on the list:'} <#${channel.id}>.`;
	}

	switch (sub) {
		case 'level': {
			const guild = store.setLevel(guildId, interaction.options.getString('level', true));
			return withNotes(`Done. Level is now **${guild.level}**, which ${policy.LEVEL_BLURB[guild.level]}.`, guild);
		}
		case 'greet': {
			const enabled = interaction.options.getBoolean('enabled', true);
			let channel = interaction.options.getChannel('channel');
			if (enabled) {
				const target = channel?.id ?? store.getGuild(guildId).greet.channel ?? interaction.guild?.systemChannelId;
				channel = channel ?? (target ? interaction.guild?.channels?.cache?.get(target) : null);
				if (!channel) return 'Pick a channel to greet people in: this server has no system channel to use by default.';
				const problem = channelProblem(channel);
				if (problem) return problem;
				const guild = store.setGreet(guildId, { on: true, channel: channel.id });
				return withNotes(`Done. He will greet new members in <#${channel.id}>.`, guild);
			}
			const guild = store.setGreet(guildId, channel ? { on: false, channel: channel.id } : { on: false });
			return withNotes('Done. He will not greet new members.', guild);
		}
		case 'hours': {
			const tz = interaction.options.getString('timezone') ?? undefined;
			const start = interaction.options.getInteger('start') ?? undefined;
			const end = interaction.options.getInteger('end') ?? undefined;
			if (tz === undefined && start === undefined && end === undefined) {
				return `Quiet hours: ${policy.describeQuietHours(store.getGuild(guildId).hours)}. Change them with the timezone, start and end options.`;
			}
			const guild = store.setHours(guildId, { tz: tz?.trim(), start, end });
			const { hours } = guild;
			return hours.start === hours.end
				? 'Done. There are no quiet hours now: only the rate limits hold him back.'
				: `Done. He will stay silent from ${policy.describeQuietHours(hours)} (greetings still happen).`;
		}
		case 'status':
			return statusText(interaction, store.getGuild(guildId));
		default:
			return 'I do not know that subcommand.';
	}
}

module.exports = {
	data,
	async execute(interaction) {
		const reply = (content) => interaction.reply({
			content,
			flags: MessageFlags.Ephemeral,
			allowedMentions: { parse: [] },   // channel links render, nobody is pinged
		});

		if (!interaction.inGuild()) return reply('This works only inside a server.');
		// The command is hidden from people without Manage Server, but server admins can
		// change that in Integrations, so check again here.
		if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
			return reply('You need the Manage Server permission to change how Chester behaves.');
		}

		try {
			return await reply(await run(interaction, engagement.getStore()));
		} catch (err) {
			if (err instanceof RangeError || err instanceof TypeError) return reply(err.message);
			console.error('[Engagement] /engage failed:', err.message);
			return reply('Sorry, I could not save that just now, and nothing was changed. Please try again later.');
		}
	},
};
