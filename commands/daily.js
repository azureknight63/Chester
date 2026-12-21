/*
 * Command: /daily
 * Registers the current channel to receive a daily random quote at 6 am EST
 * (running it again in the same channel unregisters it).
 */



const { SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, channelMention } = require('discord.js');
const fs = require('node:fs');

const filePath = 'daily_list.json';

const TEXT = {
	added: (channelId) => `Very good: ${channelMention(channelId)} will receive a quotation from Chesterton every morning. Run \`/daily\` here again to stop them.`,
	removed: (channelId) => `As you wish: ${channelMention(channelId)} will receive no more daily quotations. Run \`/daily\` here again to start them afresh.`,
	failed: 'Dear me, I could not change the daily list just now. Please try again in a moment.',
	guildOnly: 'The daily quotation goes to a channel of a server, so this works only inside one.',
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

/**
 * Adds the channel to the server's list, or takes it off if it is there already, in `daily_array` itself.
 * @returns {"ok"|"rem"} "ok" if the channel was added, "rem" if it was removed
 */
function registerChannel(guild, channel, daily_array) {
	let output;
	if (guild in daily_array == false) { // If this is a new server, register it in the array
		daily_array[guild] = [];
	}
	if (daily_array[guild].includes(channel)) { // This channel is already registered: remove it from the server's list
		daily_array[guild].splice(daily_array[guild].indexOf(channel), 1);
		output = "rem";
	} else { // this is a new channel, so add it to the server's list of channels to include in the daily
		daily_array[guild].push(channel);
		output = "ok";
	}
	if (daily_array[guild].length === 0) { // if the server no longer has any channels in its list, remove the server from the daily_array
		delete daily_array[guild];
	}
	return output;
}

/** The list read, changed and written back. @returns {Promise<"ok"|"rem"|"err">} */
async function toggleChannel(guildId, channelId) {
	try {
		const daily_array = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
		const output = registerChannel(guildId, channelId, daily_array);
		await fs.promises.writeFile(filePath, JSON.stringify(daily_array), 'utf8');
		return output;
	} catch (err) {
		console.error('[Daily] The daily list could not be changed:', err?.message ?? err);
		return "err";
	}
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName('daily')
		.setDescription('Registers the current channel to receive a random quote every day at 6 am EST.')
		.setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
		.setContexts(InteractionContextType.Guild),
	async execute(interaction) {
		// Nobody is pinged: a channel link does not ping, and nothing else is named.
		const say = (content) => interaction.reply({ content, allowedMentions: { parse: [] } });
		if (!interaction.inGuild?.()) return say(TEXT.guildOnly);
		const where = `${interaction.guild?.name ?? interaction.guildId}: ${interaction.channel?.name ?? interaction.channelId}`;
		const output = await toggleChannel(interaction.guildId, interaction.channelId);
		if (output === "ok") {
			console.log('Daily list has been updated to include ' + where);
			return say(TEXT.added(interaction.channelId));
		}
		if (output === "rem") {
			console.log('Daily list has been updated, removing ' + where);
			return say(TEXT.removed(interaction.channelId));
		}
		console.log('Err updating daily for ' + where);
		return say(TEXT.failed);
	},
	_internal: { TEXT, registerChannel, toggleChannel, filePath },
};

