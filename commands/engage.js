/*
 * Command: /engage
 * Lets a server admin (Manage Server) decide how much Chester joins in without being
 * mentioned: the level, the channels where he may, greetings, and quiet hours.
 *
 * Everything is off until an admin turns it on, and replies are private to the admin.
 * See engagement.js (settings) and engagementPolicy.js (what the levels mean).
 */

const {
	SlashCommandBuilder, PermissionFlagsBits, ChannelType, InteractionContextType, channelMention,
} = require('discord.js');
const engagement = require('../engagement');
const policy = require('../engagementPolicy');
const { MAX_ZONE_NAME_LENGTH, canonicalZone, zoneAutocomplete } = require('../timeZones');
const { replyPrivately, answerPrivately, dispatch, mayManageServer } = require('../commandReply');
const { canSpeakIn } = require('../engagementChannel');
const { firstLine } = require('../engagementLog');

const TEXT_CHANNELS = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const MAX_CHANNELS_LISTED = 25;   // keeps a full list (50) plus every note inside a Discord message (see commandReply.js)

const BEHAVIOUR_NAMES = {
	react: 'emoji reactions',
	chime: 'replies in conversations',
	start: 'conversation-starters',
	greet: 'greetings',
};

/** What a listed channel needs to allow him: without one of these, something he would do there silently does not happen. */
const CHANNEL_NEEDS = [
	['View Channel', PermissionFlagsBits.ViewChannel],
	['Read Message History', PermissionFlagsBits.ReadMessageHistory],
	['Send Messages', PermissionFlagsBits.SendMessages],
	['Add Reactions', PermissionFlagsBits.AddReactions],
];

const NO_CHANNEL = 'I could not tell which channel you mean. Pick one with the channel option.';
/** Said whenever something is switched on: members are in charge of whether any of it is about them. */
const OPT_OUT_NOTE = 'Any member can opt out of all of this, in every server, with `/quiet`: he then never reacts to, replies to or welcomes them on his own, and their messages are not shown to a model for that purpose.';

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
		.addStringOption((o) => o
			.setName('timezone')
			.setDescription('For example Europe/London or America/New_York (suggested as you type)')
			.setMaxLength(MAX_ZONE_NAME_LENGTH)
			.setAutocomplete(true))
		.addIntegerOption((o) => o.setName('start').setDescription('Hour the quiet period begins (0-23)').setMinValue(0).setMaxValue(23))
		.addIntegerOption((o) => o.setName('end').setDescription('Hour it ends (0-23). Same as start means no quiet hours').setMinValue(0).setMaxValue(23)))
	.addSubcommand((s) => s
		.setName('status')
		.setDescription('Show how Chester is set up in this server.'));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The text channel the option names, or the one the command was run in (a thread counts as its parent). */
function pickChannel(interaction) {
	const chosen = interaction.options.getChannel('channel');
	if (chosen) return chosen;
	const here = interaction.channel;
	return here?.isThread?.() ? here.parent : here;
}

/** Why a channel cannot be used, or null. Only a channel that is clearly fine passes. */
function channelProblem(channel, member) {
	if (!channel) return NO_CHANNEL;
	if (!TEXT_CHANNELS.includes(channel.type)) return 'I can only join in on regular text channels.';
	if (channel.nsfw !== false) return 'I stay out of age-restricted channels, so that one cannot be used.';
	// Someone who manages the server but cannot see a channel should not be able to enrol it blind.
	const visible = channel.permissionsFor?.(member)?.has(PermissionFlagsBits.ViewChannel);
	if (visible !== true) return 'You cannot see that channel yourself, so I will not use it.';
	return null;
}

/** Chester as a member of the server (his user when that is not cached). */
const myself = (interaction) => interaction.guild?.members?.me ?? interaction.client?.user;

/** Why he could not post in the channel himself, or null. (What the admin may see is `channelProblem`'s business.) */
function botCannotSpeak(channel, interaction) {
	const me = myself(interaction);
	if (canSpeakIn(channel, me)) return null;
	return me?.isCommunicationDisabled?.() === true
		? 'I would not be able to post there: a moderator has timed me out in this server.'
		: 'I would not be able to post there: I need View Channel and Send Messages in that channel.';
}

/** A heads-up, or nothing, about what he is not allowed to do in a channel that was just listed. */
function missingThere(channel, interaction) {
	const permissions = channel.permissionsFor?.(myself(interaction));
	if (!permissions) return '';
	const missing = CHANNEL_NEEDS.filter(([, flag]) => !permissions.has(flag)).map(([name]) => name);
	if (missing.length === 0) return '';
	return `\nBut I am missing ${missing.join(', ')} there, so I cannot do all I should in it until that is granted.`;
}

/**
 * Takes channels that no longer exist off the server's list: one deleted while the bot was away cannot be picked to be
 * removed. (One deleted while he watches is taken off then: see engagementWatch.js.) An empty cache says nothing about
 * what exists, so nothing is removed on its word.
 */
function forgetDeletedChannels({ interaction, store, guildId }) {
	const cache = interaction.guild?.channels?.cache;
	if (!cache?.size) return;
	try {
		for (const id of store.getGuild(guildId).channels.filter((listed) => !cache.has(listed))) store.removeChannel(guildId, id);
	} catch (err) {
		console.warn('[Engagement] Could not take a deleted channel off the list:', firstLine(err));
	}
}

/**
 * Heads-ups that apply to the server's current settings.
 * @param {{ levelJustSwitchedOff?: boolean }} [options]  true right after the admin set the level to off:
 *        telling them it is off would only repeat what they just did
 */
function notes(store, settings, { levelJustSwitchedOff = false } = {}) {
	const out = [];
	const { problem, recoveredFrom, persistent } = store.health();
	if (!engagement.isEnabled()) {
		out.push('Engagement is switched off for this bot as a whole (the operator has not set ENGAGEMENT=on), so none of these settings take effect yet.');
	}
	if (!persistent) {
		out.push('The operator has switched off saving to disk, so everything here, and every member\'s `/quiet`, is forgotten whenever I restart.');
	}
	if (problem) {
		out.push('I am having trouble with my saved settings right now, so what you see may be out of date and changes may not be saved. The operator can read the details in my log.');
	}
	if (recoveredFrom) {
		out.push('My saved settings were damaged at some point and had to be reset. Check that this server is set up the way you left it; members who opted out with `/quiet` may need to do so again.');
	}
	// Greetings ignore the level and the list, so "silent" must not be taken to cover them.
	const greetingsAside = settings.greet.on ? ' (Greetings are separate, and still happen.)' : '';
	if (settings.level !== engagement.LEVEL_OFF && settings.channels.length === 0) {
		out.push(`No channels are on the list yet, so he will stay silent until you add one with \`/engage channel add\`.${greetingsAside}`);
	}
	if (settings.level === engagement.LEVEL_OFF && settings.channels.length > 0 && !levelJustSwitchedOff) {
		out.push(`The level is off, so he stays silent in these channels until you raise it with \`/engage level\`.${greetingsAside}`);
	}
	if (settings.level !== engagement.LEVEL_OFF || settings.greet.on) out.push(OPT_OUT_NOTE);
	const missing = policy.BEHAVIOURS.filter((b) => policy.levelAllows(settings.level, b) && !engagement.AVAILABLE[b]);
	if (settings.greet.on && !engagement.AVAILABLE.greet) missing.push('greet');
	if (missing.length) {
		out.push(`Not available in this version yet: ${missing.map((b) => BEHAVIOUR_NAMES[b] ?? b).join(', ')}.`);
	}
	return out;
}

/** `text`, then the notes that apply to the server's current settings (re-read unless given). */
function withNotes({ store, guildId }, text, settings = store.getGuild(guildId), options) {
	return [text, ...notes(store, settings, options).map((n) => `> ${n}`)].join('\n');
}

function channelList(ids) {
	if (ids.length === 0) return 'none';
	const shown = ids.slice(0, MAX_CHANNELS_LISTED).map(channelMention).join(', ');
	return ids.length > MAX_CHANNELS_LISTED ? `${shown} and ${ids.length - MAX_CHANNELS_LISTED} more` : shown;
}

/** "2 reactions, 1 reply, 0 conversation-starters" */
const usageText = (usage) => [
	policy.plural(usage.react, 'reaction'),
	policy.plural(usage.chime, 'reply', 'replies'),
	policy.plural(usage.start, 'conversation-starter'),
].join(', ');

const greetingText = ({ on, channel }) => (on ? `on, in ${channel ? channelMention(channel) : 'no channel yet'}` : 'off');

/**
 * Where to greet: the channel named in the command, else the one chosen before, else the
 * server's system channel. A candidate that no longer exists (deleted) is skipped, not trusted.
 */
function resolveGreetChannel(interaction, stored) {
	const chosen = interaction.options.getChannel('channel');
	if (chosen) return chosen;
	const cache = interaction.guild?.channels?.cache;
	for (const id of [stored, interaction.guild?.systemChannelId]) {
		const found = id ? cache?.get(id) : null;
		if (found) return found;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Subcommands. Each takes { interaction, store, guildId } and returns the reply text.
// ---------------------------------------------------------------------------

function setLevel(ctx) {
	const settings = ctx.store.setLevel(ctx.guildId, ctx.interaction.options.getString('level', true));
	const text = `Done. Level is now **${settings.level}**, which ${policy.LEVEL_BLURB[settings.level]}.`;
	return withNotes(ctx, text, settings, { levelJustSwitchedOff: settings.level === engagement.LEVEL_OFF });
}

function addChannel(ctx) {
	const channel = pickChannel(ctx.interaction);
	const problem = channelProblem(channel, ctx.interaction.member);
	if (problem) return problem;
	forgetDeletedChannels(ctx);   // before adding: they would otherwise count toward the limit
	const { changed, full } = ctx.store.addChannel(ctx.guildId, channel.id);
	if (full) return `The list is full (${engagement.MAX_CHANNELS} channels). Remove one first.`;
	const added = `${changed ? 'Added' : 'Already on the list:'} ${channelMention(channel.id)}.`;
	return withNotes(ctx, added + missingThere(channel, ctx.interaction));
}

/** A channel that is no longer eligible (age-restricted, say) can still be taken off. */
function removeChannel(ctx) {
	const channel = pickChannel(ctx.interaction);
	if (!channel) return NO_CHANNEL;
	forgetDeletedChannels(ctx);
	const { changed } = ctx.store.removeChannel(ctx.guildId, channel.id);
	return withNotes(ctx, `${changed ? 'Removed' : 'It was not on the list:'} ${channelMention(channel.id)}.`);
}

function setGreeting(ctx) {
	const { interaction, store, guildId } = ctx;
	const enabled = interaction.options.getBoolean('enabled', true);

	const named = interaction.options.getChannel('channel');
	if (!enabled) {
		const settings = store.setGreet(guildId, { on: false, channel: named?.id });   // no id leaves the channel as it is
		return withNotes(ctx, 'Done. He will not greet new members.', settings);
	}

	const channel = resolveGreetChannel(interaction, store.getGuild(guildId).greet.channel);
	if (!channel) return 'Pick a channel to greet people in: this server has no system channel to use by default.';
	const problem = channelProblem(channel, interaction.member) ?? botCannotSpeak(channel, interaction);
	// When no channel was named, say which one was tried: the admin never typed it.
	if (problem) return named ? problem : `I would greet people in ${channelMention(channel.id)}, but: ${problem} Pick another with the channel option.`;
	const settings = store.setGreet(guildId, { on: true, channel: channel.id });
	return withNotes(ctx, `Done. He will greet new members in ${channelMention(channel.id)}.`, settings);
}

function setHours(ctx) {
	const { interaction, store, guildId } = ctx;
	// Discord gives null for an option that was left out; the store takes undefined to mean "leave it".
	const typedZone = interaction.options.getString('timezone') ?? undefined;
	// Stored as the zone is spelt in the list, as /daily does ("europe/london" is "Europe/London"); a name that is not a
	// zone is passed on as it was typed, and the store refuses it in its own words.
	const tz = typedZone === undefined ? undefined : (canonicalZone(typedZone) ?? typedZone.trim());
	const start = interaction.options.getInteger('start') ?? undefined;
	const end = interaction.options.getInteger('end') ?? undefined;
	if (tz === undefined && start === undefined && end === undefined) {
		const text = `Quiet hours: ${policy.describeQuietHours(store.getGuild(guildId).hours)}. Change them with the timezone, start and end options.`;
		return withNotes(ctx, text);
	}
	const settings = store.setHours(guildId, { tz, start, end });
	const text = policy.hasQuietHours(settings.hours)
		? `Done. He will stay silent from ${policy.describeQuietHours(settings.hours)} (greetings still happen).`
		: 'Done. There are no quiet hours now: only the rate limits hold him back.';
	return withNotes(ctx, text, settings);
}

function showStatus(ctx) {
	const { store, guildId } = ctx;
	forgetDeletedChannels(ctx);
	const settings = store.getGuild(guildId);
	const usage = policy.getGovernor().usage(guildId);
	const lines = [
		'**Chester\'s engagement in this server**',
		`Level: **${settings.level}**, which ${policy.LEVEL_BLURB[settings.level]}`,
		`Channels: ${channelList(settings.channels)}`,
		`Greetings: ${greetingText(settings.greet)}`,
		`Quiet hours: ${policy.describeQuietHours(settings.hours)}${policy.inQuietHours(settings.hours) ? ' (quiet right now)' : ''}`,
		// The counters live in memory, so a restart empties them.
		`Last 24 hours: ${usageText(usage)} (counted since he last started up)`,
	];
	return withNotes(ctx, lines.join('\n'), settings);
}

/** "level", or "channel add" for a subcommand inside a group. */
const HANDLERS = new Map([
	['level', setLevel],
	['channel add', addChannel],
	['channel remove', removeChannel],
	['greet', setGreeting],
	['hours', setHours],
	['status', showStatus],
]);

/** What to tell the admin about a failure. */
function failureText(err) {
	if (err?.code === engagement.ERROR_CODES.INPUT) return err.message;   // written for the admin
	if (err?.code === engagement.ERROR_CODES.SAVE) {
		return 'Sorry, I could not save that just now, and nothing was changed. Please try again later.';
	}
	return 'Sorry, something went wrong on my side. Please try again later.';
}

module.exports = {
	data,
	async execute(interaction) {
		if (!interaction.inCachedGuild()) return replyPrivately(interaction, 'This works only inside a server.');
		// The command is hidden from people without Manage Server, but server admins can
		// change that in Integrations, so check again here.
		if (!mayManageServer(interaction)) {
			return replyPrivately(interaction, 'You need the Manage Server permission to change how Chester behaves.');
		}

		return answerPrivately(interaction, () => {
			const group = interaction.options.getSubcommandGroup(false);
			const sub = interaction.options.getSubcommand();
			return dispatch(HANDLERS, group ? `${group} ${sub}` : sub, () => ({ interaction, store: engagement.getStore(), guildId: interaction.guildId }));
		}, (err) => {
			if (err?.code !== engagement.ERROR_CODES.INPUT) console.error('[Engagement] /engage failed:', err);   // a bug, or the disk
			return failureText(err);
		});
	},

	/**
	 * Time zone names as `hours`'s timezone is typed. They are the names every zone has (nothing of this
	 * server's is shown), so nobody's permission needs checking; what is typed is still checked when it is saved.
	 */
	autocomplete: zoneAutocomplete,
};
