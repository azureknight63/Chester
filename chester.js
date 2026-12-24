const fs = require('node:fs');
const fsp = require('node:fs').promises;
const path = require('node:path');
require('dotenv').config();
const { Client, Events, GatewayIntentBits, Collection, SlashCommandBuilder, MessageFlags, time, TimestampStyles } = require('discord.js');
const {
	cleanMessageContent,
	splitMessageBySentence,
} = require('./utils');
const llm = require('./llm');
const analytics = require('./analytics');
const analyticsReport = require('./analyticsReport');
const engagement = require('./engagement');
const engagementRunner = require('./engagementRunner');
const memoryStore = require('./memoryStore');
const memoryNotice = require('./memoryNotice');
const { firstLine } = require('./engagementLog');
const { componentCommand } = require('./commandReply');
const dailyQuotes = require('./dailyQuotes');
const { createMentionLimit } = require('./mentionLimit');
const { createMemoryWriter } = require('./memoryWriter');
const { recallNote } = require('./memoryRecall');

/**
 * Environment-based Bot Credential Selection
 * 
 * APP_ENV determines which bot credentials are used:
 * - "dev" (default): Uses TEST_DISCORD_TOKEN and TEST_DISCORD_CLIENT_ID
 * - "prod": Uses PROD_DISCORD_TOKEN and PROD_DISCORD_CLIENT_ID
 * 
 * Set APP_ENV in .env file to switch between test and production bots.
 */
const APP_ENV = process.env.APP_ENV || 'dev';
const discordToken = APP_ENV === 'prod'
	? process.env.PROD_DISCORD_TOKEN
	: process.env.TEST_DISCORD_TOKEN;
const discordClientId = APP_ENV === 'prod'
	? process.env.PROD_DISCORD_CLIENT_ID
	: process.env.TEST_DISCORD_CLIENT_ID;

console.log(`[INFO] Environment: ${APP_ENV}`);
console.log(`[INFO] Using bot: ${APP_ENV === 'prod' ? 'PRODUCTION' : 'TEST'}`);
console.log(`[INFO] Proactive engagement: ${engagement.isEnabled() ? 'ENABLED (servers still start at level off)' : 'disabled'}`);
console.log(`[INFO] Memory: ${memoryStore.isEnabled() ? 'ENABLED (servers still start with it off)' : 'disabled'}`);

// Proactive engagement (reacting, joining in, greeting) is off unless ENGAGEMENT=on; only then,
// and only for behaviours that exist in this build, are the extra privileged intents requested.
// MEMORY=on also needs the Server Members intent, to see who joins and send them the privacy notice.
const discordClient = new Client({ intents: engagement.gatewayIntents(GatewayIntentBits, { members: memoryStore.isEnabled() }) });
const cron = require('node-cron');
const filePath = 'daily_list.json';

// User timers; these are to prevent spam
const userTimers = {
	// Handles command timers for individual users to prevent spam.
	// userID: timestamp_of_last_activity
};

const commandsWithDelays = [
	// commands which require a delay after execution
	// (not "engage", "memory" or "mymemory": an admin setting a server up, or a member looking at
	// their list and then deleting from it, runs several in a row)
	// ("forgetme" goes through every server's file, so it is not for spamming)
	"library", "ping", "quote", "quiet", "forgetme"
];

// The commands that are about one person's own data: /quiet (opt out), /forgetme (delete everything) and /mymemory (see and
// delete what is held). The log line for an interaction, a press of one of their controls too, does not name who ran them:
// a record of who opted out, or who asked to be forgotten, is the thing those commands exist to avoid keeping.
const commandsThatDoNotNameThePerson = new Set(['quiet', 'forgetme', 'mymemory']);

// How long, in seconds, a command in commandsWithDelays waits before the same person may run one again (see updateTimers).
const COMMAND_DELAY_SECONDS = 5;

// What a person is told, privately, when a command fails or comes too soon.
const COMMAND_FAILED_TEXT = 'Dear me, something went amiss while I was seeing to that. Please try again in a moment.';
const tooSoonText = (readyAt) => 'One moment, if you please: you must wait a few seconds before using this command again. '
	+ `You may try again ${time(readyAt, TimestampStyles.RelativeTime)}.`;

// What someone who mentions Chester too often is told, once, until he will answer them again (see mentionLimit.js).
const tooManyMentionsText = (readyAt) => 'You have quite outrun me, my friend. Give me a moment to get my breath '
	+ `and ask again ${time(readyAt, TimestampStyles.RelativeTime)}.`;

/** A reply only the person who asked can see, and that cannot ping anyone. */
const privateReply = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

// What Chester writes when he is mentioned comes from a model: it may name @everyone, a role or a person, and none of
// that may ping anybody. Only the person he is answering is notified, by the reply itself, as always.
const ANSWER_MENTIONS = Object.freeze({ parse: [], repliedUser: true });
const answer = (content) => ({ content, allowedMentions: ANSWER_MENTIONS });

function updateTimers() {
	/*
	* Every time a command is received, update all timer entries, removing those which have expired
	*/
	//console.log('Updating timers...');
	const currentTime = Math.floor(Date.now() / 1000);
	const expirationThreshold = COMMAND_DELAY_SECONDS; // number of seconds required to have expired before the user is removed from the list
	for (const [user, timestamp] of Object.entries(userTimers)) {
		if ((currentTime - timestamp) > expirationThreshold) {
			delete userTimers[user]; // this user's time has expired, so take them off the list, allowing them to use the command again
			console.log('User ' + user + ' removed from the list!');
		}
	}
}

// Chatbot setup

const { getRandomPrompt } = require('./promptSelector');
const chatContext = require('./chatContext');

const mentionLimit = createMentionLimit();

// What he says when no model would answer. It is not a conversation worth remembering.
const TIRED_TEXT = 'Dear me, I am rather tired at this time. Please try again later.';

// Chester writes memories only with MEMORY=on (and then only for servers that switched it on).
const memoryWriter = memoryStore.isEnabled()
	? createMemoryWriter({ llm, onLlmCall: (success, model) => analytics.recordLlmCall(success, model).catch(() => { }) })
	: null;

/** What he remembers that bears on this message. Memory never stops him answering: if it fails he answers without it. */
function remembered(message, callerName) {
	if (!memoryWriter) return '';
	try {
		return recallNote({ guild: message.guild, channelId: message.channelId, userId: message.author.id, callerName });
	} catch (error) {
		console.error('[Memory] Recalling failed:', firstLine(error));
		return '';
	}
}

/**
 * Sends the conversation to the LLM via automatic waterfall model fallback.
 * Returns the assistant's reply text, cleaned for Discord output.
 * Falls back to a user-friendly message if every model is exhausted.
 *
 * @param {{role: 'user'|'assistant', content: string}[]} turns  The conversation (see chatContext.buildChatPrompt).
 * @param {string} [notes]  What he remembers that bears on it (see memoryRecall.js), or ''.
 * @param {object} [ctx]  Names seen in the prompt (see chatContext.humanizeIds), used to
 *                        turn any raw Discord id the model writes back into a name.
 * @returns {Promise<string>}
 */
async function sendPromptToAI(turns, ctx = {}, notes = '') {
	const messages = [
		{ role: 'system', content: [getRandomPrompt(), chatContext.LAYOUT_NOTE, notes].filter(Boolean).join('\n\n') },
		...turns,
	];

	try {
		const { text, model } = await llm.chat(messages, {
			// Reasoning tokens count against this, and a reply must finish inside
			// llm.js's per-model time limit (about 80-100 tokens/s on free models).
			max_tokens: 2048,
			temperature: 1,
		});
		analytics.recordLlmCall(true, model).catch(() => { });
		return cleanMessageContent(chatContext.humanizeIds(text, ctx));
	} catch (err) {
		console.error('[Chester] All LLM models exhausted:', err.message);
		analytics.recordLlmCall(false).catch(() => { });
		return TIRED_TEXT;
	}
}

// Run startup test only in development mode
if (process.env.APP_ENV === 'dev') {
	sendPromptToAI([{ role: 'user', content: 'Hello to you.' }]).then(testAi => {
		console.log(testAi);
	});
}

// end Chatbot setup

discordClient.commands = new Collection();

const commandsPath = path.join(__dirname, 'commands');
const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith('.js'));

for (const file of commandFiles) {
	const filePath = path.join(commandsPath, file);
	const command = require(filePath);
	// Set a new item in the Collection with the key as the command name and the value as the exported module
	if ('data' in command && 'execute' in command) {
		discordClient.commands.set(command.data.name, command);
	} else {
		console.log(`[WARNING] The command at ${filePath} is missing a required "data" or "execute" property.`);
	}
}

// Create the daily_list ledger (the development default). Only a file that is definitely missing is written, and with
// flag 'wx', which refuses to write over a file that is there: a list that could not be checked just now (permissions,
// a busy disk), or that was made a moment ago by something else, is never replaced by this.
(async () => {
	try {
		await fsp.access(filePath, fs.constants.F_OK);
		console.log('File daily_list.json exists');
	} catch (err) {
		if (err?.code !== 'ENOENT') {
			console.error('File daily_list.json could not be checked, so it is left as it is:', firstLine(err));
			return;
		}
		console.log('File daily_list.json does not exist');
		const baseArray = {
			668868202721312798: ['668868203195400234']
		};
		try {
			await fsp.writeFile(filePath, JSON.stringify(baseArray), { encoding: 'utf8', flag: 'wx' });
		} catch (writeErr) {
			if (writeErr?.code === 'EEXIST') console.log('File daily_list.json was made in the meantime, and is left as it is');
			else console.error('Error creating daily_list.json:', firstLine(writeErr));
		}
	}
})();

// discord.js hands a rejected async listener to the client's 'error' event, and with nobody listening that event is
// thrown and ends the process: a single reply that Discord refuses (an interaction that has expired, 10062) would
// stop the bot. So it is listened for, and what is logged is the first line only: a Discord API error carries the
// interaction's token in its url, and that token can answer as the bot for a quarter of an hour.
discordClient.on(Events.Error, (error) => console.error('[Discord] The client reported an error:', firstLine(error)));

const logRefusedReply = (error) => console.error('[Discord] Discord refused a reply:', firstLine(error));

/** Tell the person a command failed. It never throws: it runs inside a catch, where the interaction may be what failed. */
async function sayCommandFailed(interaction) {
	const reply = privateReply(COMMAND_FAILED_TEXT);
	try {
		if (interaction.replied || interaction.deferred) {
			await interaction.followUp(reply);
		} else {
			await interaction.reply(reply);
		}
	} catch (error) {
		logRefusedReply(error);
	}
}

/**
 * The command whose button or menu this is ("library:v1:..." is /library's), if it handles its own controls.
 * @returns {{name: string, command: object}|null}  only the name is ever logged: the rest of a custom id may hold a user id
 */
function componentOwner(interaction) {
	const name = componentCommand(interaction.customId);
	const command = name ? interaction.client?.commands?.get(name) : null;
	return typeof command?.handleComponent === 'function' ? { name, command } : null;
}

discordClient.on(Events.InteractionCreate, async interaction => {
	// The button on the privacy notice (a direct message). It is handled first, and without the log line below,
	// which would name the person. It works whatever MEMORY says, so nobody is locked out of stopping the reminders.
	if (memoryNotice.isStopButton(interaction)) {
		try {
			await memoryNotice.handleStopButton(interaction);
		} catch (error) {
			console.error('[Memory] The "Don\'t remind me again" button failed:', firstLine(error));
		}
		return;
	}
	// The suggestions for an option as it is typed (one interaction per keystroke): not logged, and answered with
	// nothing if the command cannot answer, since Discord shows an error to someone left waiting.
	if (interaction.isAutocomplete?.()) {
		const command = interaction.client.commands.get(interaction.commandName);
		try {
			if (!command?.autocomplete) throw new Error(`/${interaction.commandName} offers no suggestions`);
			await command.autocomplete(interaction);
		} catch (error) {
			console.error(`[Discord] The suggestions for /${interaction.commandName} failed:`, firstLine(error));
			if (!interaction.responded) await interaction.respond([]).catch(logRefusedReply);
		}
		return;
	}
	// A command run in a DM has no named channel, and a channel the bot has not cached has none either.
	const unnamed = interaction.inGuild?.() ? 'an uncached channel' : 'a direct message';
	const where = interaction.channel?.name ? `#${interaction.channel.name}` : unnamed;
	// A button or menu on one of Chester's own replies. Its custom id starts with the command's name and a version
	// ("library:v1:..."), and the command that made it handles it; the handler checks who may use it.
	const owner = interaction.isMessageComponent?.() ? componentOwner(interaction) : null;
	// A press of a control of /quiet or /mymemory is about the person's own data just as the command is (see commandsThatDoNotNameThePerson).
	const commandName = interaction.isChatInputCommand?.() ? interaction.commandName : owner?.name;
	const who = commandsThatDoNotNameThePerson.has(commandName) ? 'Someone' : interaction.user.tag;
	console.log(`${who} in ${where} triggered an interaction.`);
	if (owner) {
		try {
			await owner.command.handleComponent(interaction);
		} catch (error) {
			console.error(`A control of /${owner.name} failed:`, firstLine(error));
			await sayCommandFailed(interaction);
		}
		return;
	}
	if (interaction.isChatInputCommand()) {
		const command = interaction.client.commands.get(interaction.commandName);
		if (!command) {
			console.error(`No command matching ${interaction.commandName} was found.`);
			return;
		}
		let user_ready_for_command = false;
		if (commandsWithDelays.includes(interaction.commandName)) {
			updateTimers();
			const userID = interaction.user.id;
			if (userTimers.hasOwnProperty(userID) == false) {
				userTimers[userID] = Math.floor(Date.now() / 1000); // add user to the userTimers delay list
				user_ready_for_command = true;
			} else {
				await interaction.reply(privateReply(tooSoonText(userTimers[userID] + COMMAND_DELAY_SECONDS + 1))).catch(logRefusedReply);
			}
		} else {
			user_ready_for_command = true;
		}
		if (user_ready_for_command) {
			try {
				await command.execute(interaction);
				analytics.recordCommand(interaction.commandName).catch(() => { });
			} catch (error) {
				// The stack, not the error object: a Discord API error would print its url, and the token in it.
				console.error(`The command ${interaction.commandName} failed:`, error?.stack ?? firstLine(error));
				await sayCommandFailed(interaction);
			}
		}
	} else {
		console.log(`An interaction of type ${interaction.type} was ignored.`);
		return;
	}
});

discordClient.login(discordToken).catch((err) => {
	engagement.explainLoginFailure(err, { memory: memoryStore.isEnabled() }).forEach((line) => console.error(line));
	process.exit(1);
});

// Proactive engagement exists only with ENGAGEMENT=on: otherwise no listener is even attached.
const engagementRun = engagement.isEnabled()
	? engagementRunner.createRunner({
		client: discordClient,
		onLlmCall: (success, model) => analytics.recordLlmCall(success, model).catch(() => { }),
	})
	: null;
if (engagementRun) {
	discordClient.on(Events.MessageCreate, (message) => engagementRun.onMessage(message));
	discordClient.on(Events.ChannelDelete, (channel) => engagementRun.onChannelDeleted(channel));
	discordClient.on(Events.ThreadDelete, (thread) => engagementRun.onChannelDeleted(thread));
	discordClient.on(Events.GuildMemberAdd, (member) => engagementRun.onMemberAdd(member));
	discordClient.on(Events.GuildMemberUpdate, (before, after) => engagementRun.onMemberUpdate(before, after));
	// A member discord.js had not cached (after a restart, nearly all of them) is reported as "available" when they change,
	// with nothing known of before: that is how someone who passes the screening after a restart is seen (see engagementGreeter.js).
	discordClient.on(Events.GuildMemberAvailable, (member) => engagementRun.onMemberUpdate(null, member));
}

// A message a member deletes before it has been written down is not written down.
if (memoryWriter) discordClient.on(Events.MessageDelete, (message) => memoryWriter.forgetMessage(message.id));

// The privacy notice for new members exists only with MEMORY=on: otherwise no listener is even attached.
const memoryNotifier = memoryStore.isEnabled() ? memoryNotice.createNotifier({ client: discordClient }) : null;
if (memoryNotifier) {
	discordClient.on(Events.GuildMemberAdd, (member) => memoryNotifier.onMemberAdd(member));
	discordClient.on(Events.GuildMemberUpdate, (before, after) => memoryNotifier.onMemberUpdate(before, after));
	// A member discord.js has not got cached (after a restart, nearly all of them) is not reported by the update event above but as
	// "available", with nothing known of what came before: that is how someone who passes the screening after a restart is seen.
	discordClient.on(Events.GuildMemberAvailable, (member) => memoryNotifier.onMemberUpdate(null, member));
}

discordClient.on('clientReady', () => {
	console.log(`Logged in to Discord as ${discordClient.user.tag}!`);
	engagementRun?.start();
	memoryNotifier?.start();
	memoryStore.startSweeping();   // removes expired memories from disk, whatever MEMORY says: it only ever deletes
});

// Chester has been removed from a server (not merely lost sight of it in an outage, which is a different
// event): what he remembered there goes too, whatever MEMORY says.
discordClient.on(Events.GuildDelete, (guild) => {
	try {
		memoryStore.getMemory().drop(guild.id);
	} catch (err) {
		console.error('[Memory] Could not delete the memory of a server Chester left:', err);
	}
});

discordClient.on('messageCreate', async (message) => {
	let mentionDone = () => { };   // set once this turns out to be a mention (see below)
	try {
		if (message.author.bot) { return false; } // Do not respond to this bot's own messages. That would be silly.
		if (message.mentions.everyone || message.content.includes('@everyone') || message.content.includes('@here')) {
			return; // Check if the message mentions @everyone or @here.
		}
		// has() counts a mention of a role Chester holds as a mention of him, as well as one of him.
		if (message.mentions.has(discordClient.user)) {
			const turn = mentionLimit.take(message.author.id);
			if (!turn.ok) {
				if (turn.tell) await message.reply(answer(tooManyMentionsText(Math.ceil(turn.retryAt / 1000))));
				return;
			}
			// Respond to the mention. Unprompted engagement waits from now until the reply is sent.
			mentionDone = engagementRunner.mentionTraffic.begin();
			analytics.recordChat(message.guildId).catch(() => { });

			// Validate before doing any work.
			if (!message.content.trim()) {
				await message.reply(answer("I'm not sure what you meant to say. Could you please try again?"));
				return;
			}

			// Fetch the most recent 10 messages from the channel and sort them in chronological order.
			const fetchedMessages = await message.channel.messages.fetch({ limit: 10 });
			const sortedMessages = fetchedMessages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);

			// Lay the channel's messages out as conversation turns, ending with this one. Everything is written with the
			// names people see in this server (nicknames), never raw `<@id>` mentions, which the model used to echo back.
			const { turns, callerName, callerText, names } =
				await chatContext.buildChatPrompt(message, sortedMessages, discordClient.user);

			// Send placeholder message
			let placeholderMessage;
			try {
				placeholderMessage = await message.reply(answer(chatContext.THINKING_TEXT));
			} catch (error) {
				console.error('Error sending placeholder message: ' + error);
				return;
			}

			let response = "";
			try {
				response = await sendPromptToAI(turns, { names, botId: discordClient.user.id, callerName }, remembered(message, callerName));
			} catch (error) {
				console.error('Error conversing with LLM: ' + error);
				try {
					await placeholderMessage.edit(answer("My apologies, but I'm a bit confused with what you were saying. Would you mind trying again?"));
				} catch (editError) {
					console.error('Error editing placeholder message: ' + editError);
					await message.reply(answer("My apologies, but I'm a bit confused with what you were saying. Would you mind trying again?"));
				}
				return;
			}
			// What was said is not logged: replies repeat what members told him.
			console.log(`[Chester] Answering a mention (${response.length} characters).`);

			// Split the response into messages that respect Discord's 2000 character limit
			const splitMessages = splitMessageBySentence(response);

			// Replace the placeholder with the first response message
			if (splitMessages.length > 0) {
				try {
					await placeholderMessage.edit(answer(splitMessages[0]));
				} catch (editError) {
					console.error('Error editing placeholder message: ' + editError);
					await message.reply(answer(splitMessages[0]));
				}

				// Send any additional messages if the response was split
				for (let i = 1; i < splitMessages.length; i++) {
					await message.reply(answer(splitMessages[i]));
				}

				// Only once he has said it, and only what passed between the two of them.
				if (response !== TIRED_TEXT) {
					memoryWriter?.note({
						guildId: message.guildId, channelId: message.channelId, messageId: message.id,
						userId: message.author.id, name: callerName, text: callerText, reply: response,
					});
				}
			}
		}
	} catch (error) {
		console.log("Error in LLM messaging: " + error);
	} finally {
		mentionDone();
	}

});

// end Chatbot interaction

// ---------------------------------------------------------------------------
// Analytics: uptime heartbeat — fires every minute
// ---------------------------------------------------------------------------
cron.schedule('* * * * *', () => {
	analytics.recordUptimeTick().catch(() => { });
});

// ---------------------------------------------------------------------------
// Analytics: weekly report — every Monday at 09:00 UTC
// ---------------------------------------------------------------------------
cron.schedule('0 9 * * 1', async () => {
	try {
		console.log('[Analytics] Generating weekly report...');
		const currentServerCount = discordClient.guilds.cache.size;
		const snapshot = await analytics.getSnapshotAndReset(currentServerCount);
		await analyticsReport.sendReport(snapshot);
	} catch (err) {
		console.error('[Analytics] Weekly report failed:', err.message);
	}
}, { timezone: 'UTC' });

// ---------------------------------------------------------------------------
// Daily quotation — at 06:00 in each registered channel's own time zone (see dailyQuotes.js).
// The job looks every 15 minutes, so a channel's quotation goes out within 15 minutes after its own 06:00 (see dailyQuotes.js).
// ---------------------------------------------------------------------------
const dailyJob = dailyQuotes.createDailyJob({ client: discordClient });
cron.schedule(dailyQuotes.CRON_SCHEDULE, () => dailyJob.run().catch((error) => console.error('[Daily] The daily job failed:', firstLine(error))));