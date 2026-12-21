const { SlashCommandBuilder } = require('discord.js');

/** "Pong!", and how quickly Discord's heartbeat comes back, once there has been one to time. */
function pongText(heartbeatMs) {
	return Number.isFinite(heartbeatMs) && heartbeatMs >= 0
		? `Pong! The telegraph to Discord answers in ${Math.round(heartbeatMs)} ms.`
		: 'Pong!';
}

module.exports = {
	data: new SlashCommandBuilder()
		.setName('ping')
		.setDescription('See whether Chester is awake (he answers "Pong!").'),
	async execute(interaction) {
		await interaction.reply(pongText(interaction.client?.ws?.ping));
	},
	_internal: { pongText },
};
