/*
 * Registers Chester's slash commands with Discord: `node deploy-commands.js`.
 *
 * It replaces the WHOLE set of global commands with the ones the operator's switches allow (see
 * commandSet.js): /engage needs ENGAGEMENT=on, /memory needs MEMORY=on, /quiet needs either, and the rest
 * are always published. So after changing a switch, run it again: a command that no longer applies is
 * removed from every server by the same run that publishes the others.
 *
 *   node deploy-commands.js --dry-run   print what would be published and what left out, and stop. It makes no
 *                                       network call, does not read config.json, and runs no command file.
 *   node deploy-commands.js --all       publish every command whatever the switches say.
 *
 * The switches are read as the bot reads them (.env, then the environment); the application id and token
 * come from config.json (git-ignored), which is read only when something is actually going to be sent.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REST, Routes } = require('discord.js');
const commandSet = require('./commandSet');
const { firstLine } = require('./engagementLog');

const COMMANDS_DIR = path.join(__dirname, 'commands');
const ENV_FILE = path.join(__dirname, '.env');
const MAX_REASON_CHARS = 1500;

const USAGE = [
	'Usage: node deploy-commands.js [--dry-run] [--all]',
	'  (no option)  register the commands the switches allow, replacing the whole global set',
	'  --dry-run    print what would be published and what left out; send nothing, read no config.json',
	'  --all        publish every command, whatever ENGAGEMENT and MEMORY say',
];

/** @returns {{ dryRun: boolean, all: boolean, help: boolean, unknown: string[] }} */
function parseArgs(argv) {
	const options = { dryRun: false, all: false, help: false, unknown: [] };
	for (const arg of argv) {
		if (arg === '--dry-run') options.dryRun = true;
		else if (arg === '--all') options.all = true;
		else if (arg === '--help' || arg === '-h') options.help = true;
		else options.unknown.push(arg);
	}
	return options;
}

/** Loads .env the way the bot does (dotenv), from beside this file. @returns {boolean} whether there was a .env to read */
function loadEnvFile() {
	const { error } = require('dotenv').config({ path: ENV_FILE, quiet: true });
	return !error;
}

/** The command files in commands/, by name. Only lists them: nothing is run. */
function listCommandFiles(dir = COMMANDS_DIR) {
	return fs.readdirSync(dir).filter((file) => file.endsWith('.js')).sort();
}

/**
 * The definition (a SlashCommandBuilder) of one command file. This RUNS the file, and the command files do work as
 * they load (quote.js starts fetching quotes from the web, daily.js creates daily_list.json), so only a command that
 * is going to be published is loaded, and never in a dry run. Throws on a file that is not a command.
 */
function loadCommand(file, dir = COMMANDS_DIR) {
	const data = require(path.join(dir, file))?.data;
	if (typeof data?.toJSON !== 'function' || !data.name) {
		throw new Error(`commands/${file} has no "data" (a SlashCommandBuilder), so it cannot be registered`);
	}
	return data;
}

/** config.json, read only when this is called. */
function loadConfig() {
	return require('./config.json');
}

function createRest(token) {
	return new REST({ version: '10' }).setToken(token);
}

/**
 * The application id and token out of what config.json held. Throws an Error whose message is safe to print:
 * it names what is wrong and never a value.
 */
function credentialsFrom(config) {
	const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
	const clientId = text(config?.clientId);
	const token = text(config?.token);
	const missing = [clientId ? null : 'clientId', token ? null : 'token'].filter(Boolean);
	if (missing.length > 0) {
		throw new Error(`config.json must have a non-empty ${missing.join(' and ')} (as text). Nothing was sent.`);
	}
	return { clientId, token };
}

/** Reads config.json for its credentials. Throws an Error that is safe to print, whatever went wrong. */
function readCredentials(load) {
	let config;
	try {
		config = load();
	} catch (err) {
		// Not err.message: a parse error can quote the start of the file, and the token is in it.
		throw new Error(err?.code === 'MODULE_NOT_FOUND'
			? 'config.json was not found next to deploy-commands.js. It holds clientId and token, and is not in git. Nothing was sent.'
			: 'config.json could not be read (is it valid JSON?). Nothing was sent.');
	}
	return credentialsFrom(config);
}

/**
 * What Discord said, with the token blanked out. The whole message (a rejected command definition is explained on
 * its later lines), but the token is removed before it is cut to length, so no piece of it can survive the cut.
 */
function safeReason(err, token) {
	const message = String(err?.message ?? err ?? 'an error').split(token).join('[hidden]');
	const text = message.replace(/[^\P{Cc}\n]/gu, ' ').trim().slice(0, MAX_REASON_CHARS) || String(err?.code ?? err?.name ?? 'an error');
	return Number.isInteger(err?.status) ? `${text} (HTTP ${err.status})` : text;
}

/**
 * Runs the deployment. Everything it touches is passed in, so a test can run it with nothing real.
 *
 * @returns {Promise<number>} the exit code: 0 done, 1 could not do it (nothing, or not everything, was sent), 2 bad usage
 */
async function main({
	argv = process.argv.slice(2),
	env = process.env,
	loadEnv = loadEnvFile,
	listFiles = listCommandFiles,
	loadData = loadCommand,
	readConfig = loadConfig,
	makeRest = createRest,
	log = console.log,
	logError = console.error,
} = {}) {
	const options = parseArgs(argv);
	if (options.unknown.length > 0) {
		// Refused, not ignored: a mistyped --dry-run must not turn into a real deployment.
		logError(`Unknown option: ${options.unknown.join(' ')}`);
		USAGE.forEach((line) => logError(line));
		return 2;
	}
	if (options.help) {
		USAGE.forEach((line) => log(line));
		return 0;
	}

	const envFound = loadEnv();
	const noEnvNote = 'No .env was found beside deploy-commands.js, so the switches come from the shell environment alone.';
	let files;
	try {
		files = listFiles();
	} catch (err) {
		logError(`Could not list the commands: ${firstLine(err)}. Nothing was sent.`);
		return 1;
	}
	// A command is shown by its file name until it is loaded (a dry run never loads one).
	const plan = commandSet.planCommands(files.map((file) => ({ file, name: file.replace(/\.js$/, '') })), env, { all: options.all });

	if (options.dryRun) {
		log('Dry run: nothing will be sent to Discord, config.json is not read, and no command file is run (commands are shown by file name).');
		if (!envFound) log(noEnvNote);
		commandSet.describePlan(plan, { dryRun: true }).forEach((line) => log(line));
		return 0;
	}

	if (plan.publish.length === 0) {
		logError('There is no command to publish, and sending an empty set would remove every command from every server. Nothing was sent.');
		return 1;
	}
	let credentials;
	try {
		credentials = readCredentials(readConfig);
	} catch (err) {
		logError(err.message);
		return 1;
	}
	let body;
	try {
		body = plan.publish.map((entry) => {
			const data = loadData(entry.file);
			entry.name = data.name;
			return data.toJSON();
		});
	} catch (err) {
		logError(`Could not read the commands: ${firstLine(err)}. Nothing was sent.`);
		return 1;
	}

	if (!envFound) log(noEnvNote);
	commandSet.describePlan(plan).forEach((line) => log(line));
	try {
		const data = await makeRest(credentials.token).put(Routes.applicationCommands(credentials.clientId), { body });
		log(`Registered ${data?.length ?? body.length} global commands.`);
		return 0;
	} catch (err) {
		logError(`Discord did not accept the commands: ${safeReason(err, credentials.token)}`);
		return 1;
	}
}

if (require.main === module) {
	main().then(
		(code) => { process.exitCode = code; },
		(err) => { console.error(`The deployment failed unexpectedly: ${firstLine(err)}`); process.exitCode = 1; },
	);
}

module.exports = {
	main, parseArgs, credentialsFrom, readCredentials,
	defaults: { loadEnvFile, listCommandFiles, loadCommand, loadConfig, createRest },
};
