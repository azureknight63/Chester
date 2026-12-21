/*
 * Command: /daily
 * Registers the current channel to receive a random quotation every morning at SEND_AT_HOUR o'clock, in the
 * time zone given (DEFAULT_TIME_ZONE if none is). Running it again in the same channel unregisters it, unless
 * a time zone is given: then the channel stays registered and moves to that zone.
 * The list and the job that sends the quotations are in dailyQuotes.js.
 */



const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, channelMention, time, TimestampStyles } = require('discord.js');
const daily = require('../dailyQuotes');
const { MAX_ZONE_NAME_LENGTH, canonicalZone, zoneAutocomplete } = require('../timeZones');

const { SEND_AT_HOUR, DEFAULT_TIME_ZONE } = daily;
const MAX_ZONE_SHOWN = 40;   // of a name that was not understood, this much is repeated back
const NOTHING_VISIBLE = '(nothing visible)';   // what is repeated back of a name that is all invisible characters

/**
 * What was typed, made safe to repeat inside a code span: one line, no backticks, no invisible, combining or
 * private-use characters, cut short.
 */
const shown = (typed) => {
	const clean = [...String(typed)
		.replace(/\p{M}/gu, '')
		.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]/gu, ' ')
		.replace(/`/g, '\'')
		.trim()];
	const text = clean.length > MAX_ZONE_SHOWN ? `${clean.slice(0, MAX_ZONE_SHOWN - 1).join('')}…` : clean.join('');
	return text || NOTHING_VISIBLE;
};

/** "(the first comes in 5 hours)", or nothing when there is no delivery to name. */
const comes = (next, which) => (next ? ` (the ${which} comes ${time(Math.floor(next / 1000), TimestampStyles.RelativeTime)})` : '');

const TEXT = {
	added: (channelId, timeZone, next) => `Very good: ${channelMention(channelId)} will receive a quotation from Chesterton every morning at ${SEND_AT_HOUR} o'clock, `
		+ `${timeZone} time${comes(next, 'first')}. Run \`/daily\` here again to stop them.`,
	changed: (channelId, timeZone, was, next) => {
		const zone = was === timeZone ? `${timeZone} time, as before` : `${timeZone} time now, instead of ${was} time`;
		return `Very good: ${channelMention(channelId)} will go on receiving a quotation from Chesterton every morning at ${SEND_AT_HOUR} o'clock, `
			+ `${zone}${comes(next, 'next')}. Run \`/daily\` here again to stop them.`;
	},
	removed: (channelId) => `As you wish: ${channelMention(channelId)} will receive no more daily quotations. Run \`/daily\` here again to start them afresh.`,
	failed: 'Dear me, I could not change the daily list just now. Please try again in a moment.',
	guildOnly: 'The daily quotation goes to a channel of a server, so this works only inside one.',
	unknownZone: (typed) => `I am afraid I do not know a time zone called \`${shown(typed)}\`. Pray give one of the usual names, `
		+ 'such as `America/Chicago` or `Europe/London` (I suggest some as you type), and nothing has been changed.',
};

module.exports = {
	data: new SlashCommandBuilder()
		.setName('daily')
		.setDescription(`Have a Chesterton quotation sent to this channel every morning at ${SEND_AT_HOUR} (run again to stop).`)
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
		.setContexts(InteractionContextType.Guild)
		.addStringOption((o) => o
			.setName('timezone')
			.setDescription(`Whose ${SEND_AT_HOUR} o'clock, e.g. America/Chicago (default ${DEFAULT_TIME_ZONE}). Given again, it changes the zone.`)
			.setMaxLength(MAX_ZONE_NAME_LENGTH)
			.setAutocomplete(true)),
	async execute(interaction, { now = Date.now } = {}) {
		// Nobody is pinged: a channel link does not ping, and nothing else is named.
		const say = (content) => interaction.reply({ content, allowedMentions: { parse: [] } });
		if (!interaction.inGuild?.()) return say(TEXT.guildOnly);
		const typed = interaction.options?.getString?.('timezone')?.trim() || null;
		const timeZone = typed && canonicalZone(typed);
		if (typed && !timeZone) return say(TEXT.unknownZone(typed));

		const where = `${interaction.guild?.name ?? interaction.guildId}: ${interaction.channel?.name ?? interaction.channelId}`;
		let outcome;
		try {
			outcome = await daily.toggleChannel({ guildId: interaction.guildId, channelId: interaction.channelId, timeZone, now });
		} catch (err) {
			console.error('[Daily] The daily list could not be changed:', err?.message ?? err);
			console.log('Err updating daily for ' + where);
			return say(TEXT.failed);
		}
		if (outcome.result === 'added') {
			console.log('Daily list has been updated to include ' + where);
			return say(TEXT.added(interaction.channelId, outcome.timeZone, daily.nextDelivery(now(), outcome.timeZone)));
		}
		if (outcome.result === 'changed') {
			console.log(`Daily list has been updated, moving ${where} to ${outcome.timeZone}`);
			return say(TEXT.changed(interaction.channelId, outcome.timeZone, outcome.was, daily.nextDelivery(now(), outcome.timeZone, outcome.lastSent)));
		}
		console.log('Daily list has been updated, removing ' + where);
		return say(TEXT.removed(interaction.channelId));
	},
	/** The timezone option's suggestions. */
	autocomplete: zoneAutocomplete,
	_internal: { TEXT, MAX_ZONE_INPUT: MAX_ZONE_NAME_LENGTH },
};
