/*
 * Registers Chester's slash commands with Discord: `node deploy-commands.js`.
 *
 * It replaces the WHOLE set of global commands with the ones the operator's switches allow, so after changing a
 * switch, run it again: a command that no longer applies is removed from every server by the same run that
 * publishes the others. Which command needs which switch is decided in commandSet.js, and only there (a command
 * file it does not list is held back until it is listed).
 *
 *   node deploy-commands.js --dry-run   print what would be published and what left out, and stop. It makes no
 *                                       network call, reads no token, and runs no command file.
 *   node deploy-commands.js --all       publish every command whatever the switches say.
 *
 * Where the switches come from: the shell environment, and the .env BESIDE THIS FILE (not the one in the working
 * folder). The bot, on the other hand, loads the .env of the folder it is started from, so run both from the app
 * folder or they can see different switches. A variable already set in the shell wins over the .env (dotenv does
 * not override it). A real run that finds no .env and no switch in the shell is refused, since it would read every
 * switch as off and remove the commands that need one (--all, or a dry run, are not refused).
 *
 * The application id and token come from config.json (git-ignored) if there is one. With no config.json they come
 * from the .env, chosen by APP_ENV as the bot chooses them (PROD_DISCORD_* for "prod", otherwise TEST_DISCORD_*).
 * Either way they are read only when something is actually going to be sent.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { REST, Routes } = require('discord.js');
const commandSet = require('./commandSet');
const { botCredentials } = require('./botCredentials');
const { firstLine } = require('./engagementLog');

const COMMANDS_DIR = path.join(__dirname, 'commands');
const ENV_FILE = path.join(__dirname, '.env');
const MAX_REASON_CHARS = 1500;
const MIN_SECRET_PART_CHARS = 8;   // a first segment of the token shorter than this is not blanked out on its own: it would also hit ordinary words

const EXIT_OK = 0;
const EXIT_FAILED = 1;   // could not do it: nothing, or not everything, was sent
const EXIT_USAGE = 2;

const NOTHING_SENT = 'Nothing was sent.';
const NO_ENV_NOTE = 'No .env was found beside deploy-commands.js, so the switches come from the shell environment alone.';
const CONTROL_EXCEPT_NEWLINE = /(?!\n)\p{Cc}/gu;   // every control character but the line feed (which oneLine turns into a separator)
const LINE_BREAKS = /[\n\u2028\u2029]+/;

const USAGE = [
	'Usage: node deploy-commands.js [--dry-run] [--all]',
	'  (no option)  register the commands the switches allow, replacing the whole global set',
	'  --dry-run    print what would be published and what left out; send nothing, read no token',
	'  --all        publish every command, whatever ENGAGEMENT and MEMORY say',
];

/** Set once a command file has been run (loading one runs it): see endProcess. */
let commandModulesRan = false;

/** A failure whose message is fit to print as it stands: it says what is wrong and never quotes a value. main() prints it and exits with 1. */
class Refusal extends Error {}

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

/**
 * Loads .env with dotenv, from beside this file, not from the working folder (the bot loads the one in the folder it is
 * started from). It fills process.env, and a variable that is already set in the shell is kept: the shell wins.
 * @returns {boolean} whether there was a .env to read
 */
function loadEnvFile() {
	const { error } = require('dotenv').config({ path: ENV_FILE, quiet: true });
	// Only a file that is not there is "no file". One that cannot be read holds switches nobody can see, and going
	// on without them would remove commands they turn on.
	if (error && error.code !== 'ENOENT') throw error;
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
	commandModulesRan = true;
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

/** A value as non-empty text, trimmed, or null. */
const nonEmptyText = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/**
 * The application id and token out of what config.json held. Throws a Refusal: its message names what is wrong and
 * never a value.
 */
function credentialsFrom(config) {
	const clientId = nonEmptyText(config?.clientId);
	const token = nonEmptyText(config?.token);
	const missing = [clientId ? null : 'clientId', token ? null : 'token'].filter(Boolean);
	if (missing.length > 0) {
		throw new Refusal(`config.json must have a non-empty ${missing.join(' and ')} (as text). ${NOTHING_SENT}`);
	}
	return { clientId, token };
}

/**
 * The application id and token for the bot APP_ENV names, as chester.js picks them. Throws a Refusal that names
 * what is missing and never a value.
 * @returns {{clientId: string, token: string, source: string}}
 */
function credentialsFromEnv(env) {
	const { prod, clientIdName, tokenName } = botCredentials(env);
	const names = [clientIdName, tokenName];
	const [clientId, token] = names.map((name) => nonEmptyText(env[name]));
	const missing = names.filter((name) => !nonEmptyText(env[name]));
	if (missing.length > 0) {
		throw new Refusal(`There is no config.json next to deploy-commands.js, and no ${missing.join(' or ')} in the .env or the shell `
			+ `(APP_ENV is ${prod ? '"prod"' : 'not "prod"'}). ${NOTHING_SENT}`);
	}
	return { clientId, token, source: `.env (${prod ? 'the production bot' : 'the test bot'})` };
}

/** The credentials from config.json, or from `env` when there is no config.json. Throws a Refusal, whatever went wrong. */
function readCredentials(load, env = {}) {
	let config;
	try {
		config = load();
	} catch (err) {
		if (err?.code === 'MODULE_NOT_FOUND') return credentialsFromEnv(env);
		// Not err.message: a parse error can quote the start of the file, and the token is in it.
		throw new Refusal(`config.json could not be read (is it valid JSON?). ${NOTHING_SENT}`);
	}
	return credentialsFrom(config);
}

/** Control characters become spaces and each line break becomes " | ", so a message stays one record in the log. */
function oneLine(text) {
	return text.replace(CONTROL_EXCEPT_NEWLINE, ' ').split(LINE_BREAKS).map((part) => part.trim()).filter(Boolean).join(' | ');
}

/**
 * What to blank out of a message: the whole token, and its first dot-separated segment too when that is long enough
 * to mean something (a message may quote that part alone). The whole token comes first: blanking the segment
 * inside it first would leave the rest of the token showing.
 */
function secretsIn(token) {
	if (typeof token !== 'string' || token === '') return [];
	const [firstPart] = token.split('.');
	return firstPart !== token && firstPart.length >= MIN_SECRET_PART_CHARS ? [token, firstPart] : [token];
}

/**
 * What Discord said, on one line, with the token blanked out. The whole message (a rejected command definition is
 * explained on its later lines), but the token is removed before it is cut to length, so no piece of it can survive
 * the cut.
 */
function safeReason(err, token) {
	const message = secretsIn(token).reduce((text, secret) => text.split(secret).join('[hidden]'), String(err?.message ?? err ?? 'an error'));
	const text = oneLine(message).slice(0, MAX_REASON_CHARS) || String(err?.code ?? err?.name ?? 'an error');
	return Number.isInteger(err?.status) ? `${text} (HTTP ${err.status})` : text;
}

/** Says so when there was no .env beside this file: the switches then come from the shell alone. */
function noteMissingEnv(envFound, log) {
	if (!envFound) log(NO_ENV_NOTE);
}

/**
 * The name each command file is shown by until it is loaded (a dry run loads none, and a command that is held back
 * never is): the file name without ".js", so "engage.js" is "/engage". Loading a command replaces its entry.
 * @returns {Map<string, string>} file -> command name
 */
const namesFromFiles = (plan) => new Map(plan.decisions.map(({ file }) => [file, file.replace(/\.js$/, '')]));

/** Loads the .env. Throws a Refusal with a fixed message (nothing from the error is printed). @returns {boolean} whether there was one */
function readEnv(loadEnv) {
	try {
		return loadEnv();
	} catch {
		throw new Refusal(`Could not read .env beside deploy-commands.js. ${NOTHING_SENT}`);
	}
}

/**
 * Which commands to publish: lists commands/ (nothing is run) and applies the switches in `env`.
 * Throws a Refusal, with a fixed message for whatever the plan itself throws.
 * @returns {ReturnType<typeof commandSet.planCommands>} a plan of file names
 */
function planFromDisk({ listFiles, env, all }) {
	let files;
	try {
		files = listFiles();
	} catch (err) {
		throw new Refusal(`Could not list the commands: ${firstLine(err)}. ${NOTHING_SENT}`);
	}
	try {
		return commandSet.planCommands(files, env, { all });
	} catch {
		throw new Refusal(`Could not work out which commands to publish. ${NOTHING_SENT}`);
	}
}

/** The dry run: shows the plan and nothing else. It is given no reader of config.json, no command loader and no REST client. */
function dryRun(plan, { envFound, log }) {
	log('Dry run: nothing will be sent to Discord, config.json is not read, and no command file is run (commands are shown by file name).');
	noteMissingEnv(envFound, log);
	commandSet.describePlan(plan, { dryRun: true, names: namesFromFiles(plan) }).forEach((line) => log(line));
	return EXIT_OK;
}

/** Throws a Refusal if this plan must not be sent at all, whatever the credentials. */
function refuseUnsafePlan(plan, { envFound, env }) {
	if (plan.publish.length === 0) {
		throw new Refusal(`There is no command to publish, and sending an empty set would remove every command from every server. ${NOTHING_SENT}`);
	}
	if (!envFound && !plan.all && !commandSet.declaresAnySwitch(env)) {
		// The bot loads the .env of its working folder and this script the one beside itself, so a bot started from
		// another folder can have its switches in a .env this run never sees.
		throw new Refusal(`No .env was found beside deploy-commands.js and neither ${commandSet.ENGAGEMENT} nor ${commandSet.MEMORY} is set in the shell, `
			+ 'so every switch would read as off and the commands that need one would be removed from every server. '
			+ `Run the bot and this script from the app folder (they must read the same .env), or set ${commandSet.ENGAGEMENT} and ${commandSet.MEMORY} in the shell, or pass --all. ${NOTHING_SENT}`);
	}
}

/**
 * Loads the commands that are going to be published (this RUNS their files). Throws a Refusal if one cannot be read.
 * @param {{publish: string[]}} plan  a plan of file names
 * @param {Function} loadData  file name -> the command's definition (a SlashCommandBuilder)
 * @param {Map<string, string>} names  receives the name each loaded file really defines (file -> name)
 * @returns {object[]}  the definitions to send (toJSON of each)
 */
function loadBody(plan, loadData, names) {
	const body = [];
	try {
		for (const file of plan.publish) {
			const data = loadData(file);
			names.set(file, data.name);
			body.push(data.toJSON());
		}
	} catch (err) {
		throw new Refusal(`Could not read the commands: ${firstLine(err)}. ${NOTHING_SENT}`);
	}
	return body;
}

/** Prints what is about to be published, and sends it. Throws a Refusal, with the token blanked out, if Discord does not accept it. */
async function publish({ plan, body, names, credentials, makeRest, log }) {
	commandSet.describePlan(plan, { names }).forEach((line) => log(line));
	let registered;
	try {
		registered = await makeRest(credentials.token).put(Routes.applicationCommands(credentials.clientId), { body });
	} catch (err) {
		throw new Refusal(`Discord did not accept the commands: ${safeReason(err, credentials.token)}`);
	}
	log(`Registered ${registered?.length ?? body.length} global commands.`);
}

/**
 * Runs the deployment. Everything it touches is passed in, so a test can run it with nothing real. It only sequences
 * the steps, in this order (each one makes the next safe): the options, the .env, the list of commands, the plan, then
 * the dry run ends here (it never touches config.json or the network), the plan is refused if it is empty or the
 * switches are unknown, THEN the credentials, THEN the command files are loaded, THEN the commands are sent.
 * Each step that fails throws a Refusal, which is printed and becomes exit code 1.
 *
 * `env` is where the switches are read from. loadEnv (the real one: loadEnvFile) fills process.env from the .env, and
 * `env` defaults to process.env, so a real run sees the .env through it; a test passes both.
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
		return EXIT_USAGE;
	}
	if (options.help) {
		USAGE.forEach((line) => log(line));
		return EXIT_OK;
	}

	try {
		const envFound = readEnv(loadEnv);
		const plan = planFromDisk({ listFiles, env, all: options.all });
		if (options.dryRun) return dryRun(plan, { envFound, log });

		refuseUnsafePlan(plan, { envFound, env });
		const credentials = readCredentials(readConfig, env);
		if (credentials.source) log(`Using the application id and token from ${credentials.source}.`);
		const names = namesFromFiles(plan);
		const body = loadBody(plan, loadData, names);
		noteMissingEnv(envFound, log);
		await publish({ plan, body, names, credentials, makeRest, log });
		return EXIT_OK;
	} catch (err) {
		if (!(err instanceof Refusal)) throw err;
		logError(err.message);
		return EXIT_FAILED;
	}
}

/**
 * How the script ends when it is run directly. The exit code is set first, so that what was printed is flushed; then
 * the process is left explicitly, but only once a command file has been run: those do work as they load (quote.js
 * starts fetching quotes from the web) and a request still pending would keep the process alive long after the
 * deployment is done. A run that loaded none (a dry run, a refusal) just ends.
 */
function endProcess(code, { commandsRan = commandModulesRan, proc = process, defer = setImmediate } = {}) {
	proc.exitCode = code;
	if (commandsRan) defer(() => proc.exit());
}

if (require.main === module) {
	main().then(
		(code) => endProcess(code),
		(err) => {
			console.error(`The deployment failed unexpectedly: ${firstLine(err)}`);
			endProcess(EXIT_FAILED);
		},
	);
}

module.exports = {
	main, parseArgs, credentialsFrom, readCredentials, safeReason, endProcess,
	// The real readers main() uses when none is passed in, exported so a test can run them.
	defaults: { loadEnvFile, listCommandFiles, loadCommand, loadConfig, createRest },
};
