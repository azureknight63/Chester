/*
 * Command: /daily
 * Registers the current channel to receive a random quotation every morning at 6 o'clock, in the time
 * zone given (America/New_York if none is); running it again in the same channel unregisters it.
 * The list and the job that sends the quotations are in dailyQuotes.js.
 */



const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, channelMention, time, TimestampStyles } = require('discord.js');
const fs = require('node:fs');
const daily = require('../dailyQuotes');

const filePath = daily.LIST_FILE;
const MAX_ZONE_INPUT = 64;   // the longest zone names are about 30 characters
const MAX_ZONE_SHOWN = 40;   // of a name that was not understood, this much is repeated back

/** What was typed, made safe to repeat inside a code span: one line, no backticks, cut short. */
const shown = (typed) => {
	const clean = String(typed).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/`/g, '\'').trim();
	return [...clean].length > MAX_ZONE_SHOWN ? `${[...clean].slice(0, MAX_ZONE_SHOWN - 1).join('')}…` : clean;
};

const TEXT = {
	added: (channelId, timeZone, next) => `Very good: ${channelMention(channelId)} will receive a quotation from Chesterton every morning at 6 o'clock, `
		+ `${timeZone} time${next ? ` (the first comes ${time(Math.floor(next / 1000), TimestampStyles.RelativeTime)})` : ''}. Run \`/daily\` here again to stop them.`,
	removed: (channelId) => `As you wish: ${channelMention(channelId)} will receive no more daily quotations. Run \`/daily\` here again to start them afresh.`,
	failed: 'Dear me, I could not change the daily list just now. Please try again in a moment.',
	guildOnly: 'The daily quotation goes to a channel of a server, so this works only inside one.',
	unknownZone: (typed) => `I am afraid I do not know a time zone called \`${shown(typed)}\`. Pray give one of the usual names, `
		+ 'such as `America/Chicago` or `Europe/London` (I suggest some as you type), and nothing has been changed.',
};

// Using fs.access()
fs.access(filePath, fs.constants.F_OK, (err) => {
  if (err) {
    console.log('File daily_list.json does not exist');
	const baseArray = {
		668868202721312798: ['668868203195400234']
	};
	const jsonData = JSON.stringify(baseArray);
	fs.writeFile('daily_list.json', jsonData, 'utf8', (err) => {
	  if (err) {
		console.error(err);
		return false;
	  }
	});
  } else {
    console.log('File daily_list.json exists');
  }
});

module.exports = {
	data: new SlashCommandBuilder()
		.setName('daily')
		.setDescription('Have a Chesterton quotation sent to this channel every morning at 6 (run again to stop).')
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
		.setContexts(InteractionContextType.Guild)
		.addStringOption((o) => o
			.setName('timezone')
			.setDescription('Whose 6 o\'clock: a time zone such as America/Chicago (default America/New_York).')
			.setMaxLength(MAX_ZONE_INPUT)
			.setAutocomplete(true)),
	async execute(interaction, { now = Date.now } = {}) {
		// Nobody is pinged: a channel link does not ping, and nothing else is named.
		const say = (content) => interaction.reply({ content, allowedMentions: { parse: [] } });
		if (!interaction.inGuild?.()) return say(TEXT.guildOnly);
		const typed = interaction.options?.getString?.('timezone') ?? null;
		const timeZone = typed === null || typed.trim() === '' ? null : daily.canonicalZone(typed);
		if (typed !== null && typed.trim() !== '' && !timeZone) return say(TEXT.unknownZone(typed));

		const where = `${interaction.guild?.name ?? interaction.guildId}: ${interaction.channel?.name ?? interaction.channelId}`;
		let outcome;
		try {
			outcome = await daily.toggleChannel({ guildId: interaction.guildId, channelId: interaction.channelId, timeZone });
		} catch (err) {
			console.error('[Daily] The daily list could not be changed:', err?.message ?? err);
			console.log('Err updating daily for ' + where);
			return say(TEXT.failed);
		}
		if (outcome.result === 'added') {
			console.log('Daily list has been updated to include ' + where);
			return say(TEXT.added(interaction.channelId, outcome.timeZone, daily.nextDelivery(now(), outcome.timeZone)));
		}
		console.log('Daily list has been updated, removing ' + where);
		return say(TEXT.removed(interaction.channelId));
	},
	/** The timezone option's suggestions. */
	async autocomplete(interaction) {
		const focused = interaction.options.getFocused(true);
		const zones = focused?.name === 'timezone' ? daily.suggestZones(focused.value) : [];
		return interaction.respond(zones.map((z) => ({ name: z, value: z })));
	},
	_internal: { TEXT, filePath, MAX_ZONE_INPUT, shown },
};

