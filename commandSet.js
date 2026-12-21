/**
 * commandSet.js
 *
 * Which slash commands are registered with Discord. deploy-commands.js replaces the whole set of
 * global commands each time it runs, so what it sends decides what every server is offered. This
 * module decides what that is, from the operator's two switches (ENGAGEMENT and MEMORY), read exactly
 * as the bot reads them: through engagement.isEnabled and memoryStore.isEnabled, so there is one rule
 * for what counts as "on" and it is not repeated here.
 *
 * Pure: nothing here reads a file, loads the .env, or touches the network. deploy-commands.js does
 * that and passes the results in, which is what makes this testable.
 *
 * Which command needs which switch (COMMAND_SWITCHES, by file name in commands/):
 *   - a command listing no switch needs none and is always published;
 *   - a command listing one switch is published only when that switch is on;
 *   - a command listing two serves both features and is published when EITHER is on;
 *   - a command file that is not listed at all is held back (the safe side: nobody has said whether it
 *     needs a switch, so it is not offered to every server) unless --all asks for everything. A test
 *     fails until every file in commands/ is listed, so adding a command forces the decision.
 */

'use strict';

const engagement = require('./engagement');
const memoryStore = require('./memoryStore');

const ENGAGEMENT = 'ENGAGEMENT';
const MEMORY = 'MEMORY';

/** How each switch is read: the bot's own functions, called with the environment they are given. The only list of the switches. */
const READERS = Object.freeze({
  [ENGAGEMENT]: (env) => engagement.isEnabled(env),
  [MEMORY]: (env) => memoryStore.isEnabled(env),
});

const needs = (...switches) => Object.freeze(switches);

/**
 * The switches each command file needs, any one of them being enough. Every file in commands/ must
 * be listed (an empty list means "always published"); a test fails when one is not, and a file that
 * is not listed is held back until it is.
 */
const COMMAND_SWITCHES = Object.freeze({
  'daily.js': needs(),
  'engage.js': needs(ENGAGEMENT),      // the server admin's settings for proactive engagement
  // /forgetme, /mymemory and /memory work whatever the switches say: what Chester holds about people, and the way
  // to see and delete it, outlive the MEMORY switch. Memory files stay on disk for up to memoryStore.TTL_DAYS days
  // after the operator sets MEMORY off, so a member must still be able to see and delete their own data, and a server
  // admin to view, remove and clear what is left and to switch the server's memory off. Hence none of the three
  // is ever held back.
  'forgetme.js': needs(),
  'library.js': needs(),
  'memory.js': needs(),                // the server admin's settings for memory (see the note above)
  'mymemory.js': needs(),
  'ping.js': needs(),
  // The member's opt-out from both features: from proactive engagement, and "remember nothing about me".
  'quiet.js': needs(ENGAGEMENT, MEMORY),
  'quote.js': needs(),
});

const UNLISTED = 'not listed in commandSet.js; add it there';

/**
 * @typedef {string|{file: string}} CommandItem  a command file, by name ("engage.js") or as an object with a `file`
 *          (whatever else it carries, such as the loaded module, is passed through untouched and never read)
 * @typedef {{item: CommandItem, file: string, publish: boolean, reason: string}} Decision
 *          what is done with one command file, and why
 * @typedef {{
 *   switches: Object<string, boolean>, all: boolean,
 *   publish: CommandItem[], held: CommandItem[],
 *   decisions: Decision[], publishDecisions: Decision[], heldDecisions: Decision[]
 * }} Plan  publish and held are the items given, in the order given; the decisions say why, and are
 *          given in full and split the same way (so nothing has to filter them again)
 */

/** The state of the switches, as the bot would read them from `env`. @returns {{ENGAGEMENT: boolean, MEMORY: boolean}} */
function readSwitches(env = process.env) {
  return Object.fromEntries(Object.entries(READERS).map(([name, read]) => [name, read(env)]));
}

/**
 * Whether `env` says anything at all about a switch, on or off. A deployment that has no word on any of them
 * is probably running without the .env the bot has, and would read every switch as off.
 */
function declaresAnySwitch(env = process.env) {
  return Object.keys(READERS).some((name) => env[name] !== undefined);
}

function fileOf(item) {
  const file = typeof item === 'string' ? item : item?.file;
  if (typeof file !== 'string' || file === '') {
    throw new TypeError('Each command must be given as its file name (such as "engage.js"), or an object with a "file".');
  }
  return file;
}

/** "ENGAGEMENT is off", "ENGAGEMENT and MEMORY are off". */
function stateOf(names, state) {
  return names.length === 1 ? `${names[0]} is ${state}` : `${names.join(' and ')} are ${state}`;
}

/** What is decided about one command file: the one shape of the result. */
const verdict = (publish, reason) => ({ publish, reason });

/** A command that would be left out: it is, unless --all asks for everything. */
const leftOut = (heldReason, all) => (all ? verdict(true, `published because of --all (${heldReason})`) : verdict(false, heldReason));

/** What to do with one command file, and why. */
function decide(file, switches, all) {
  if (!Object.hasOwn(COMMAND_SWITCHES, file)) return leftOut(UNLISTED, all);
  const required = COMMAND_SWITCHES[file];
  if (required.length === 0) return verdict(true, 'needs no switch');

  const wanted = required.map((name) => `${name}=on`).join(' or ');
  const on = required.filter((name) => switches[name]);
  if (on.length > 0) return verdict(true, `needs ${wanted}: ${stateOf(on, 'on')}`);
  return leftOut(`needs ${wanted}, but ${stateOf(required, 'off')}`, all);
}

/**
 * Which of the commands to publish.
 *
 * @param {CommandItem[]} commands
 * @param {object} [env]  the parsed environment (default process.env); only ENGAGEMENT and MEMORY are read
 * @param {{ all?: boolean }} [options]  all: publish every command whatever the switches say
 * @returns {Plan}
 */
function planCommands(commands, env = process.env, { all = false } = {}) {
  const switches = readSwitches(env);
  const decisions = commands.map((item) => {
    const file = fileOf(item);
    return { item, file, ...decide(file, switches, all) };
  });
  const publishDecisions = decisions.filter((d) => d.publish);
  const heldDecisions = decisions.filter((d) => !d.publish);
  return {
    switches,
    all,
    publish: publishDecisions.map((d) => d.item),
    held: heldDecisions.map((d) => d.item),
    decisions,
    publishDecisions,
    heldDecisions,
  };
}

function section(heading, decisions, labelOf) {
  if (decisions.length === 0) return [];
  const width = Math.max(...decisions.map((d) => labelOf(d).length));
  return [heading, ...decisions.map((d) => `  ${labelOf(d).padEnd(width)}  ${d.reason}`)];
}

/**
 * What to print before anything is sent: the switches, what is published and what is held back, and why.
 * @param {Plan} plan
 * @param {object} [options]
 * @param {boolean} [options.dryRun]  say "would", since nothing will be sent
 * @param {Map<string, string>} [options.names]  the name each command file defines (file -> "engage"), shown as "/engage";
 *        a file with no entry is shown by its file name
 * @returns {string[]} lines
 */
function describePlan(plan, { dryRun = false, names = new Map() } = {}) {
  const labelOf = (decision) => (names.has(decision.file) ? `/${names.get(decision.file)}` : decision.file);
  const state = (name) => `${name}=${plan.switches[name] ? 'on' : 'off'}`;
  const count = (n) => `${n} command${n === 1 ? '' : 's'}`;
  const { publishDecisions, heldDecisions } = plan;
  return [
    `Switches: ${Object.keys(READERS).map(state).join(', ')}${plan.all ? ' (--all: every command is published whatever they say)' : ''}`,
    ...section(`${dryRun ? 'Would publish' : 'Publishing'} ${count(publishDecisions.length)}:`, publishDecisions, labelOf),
    ...section(`${dryRun ? 'Would leave out' : 'Holding back'} ${count(heldDecisions.length)}:`, heldDecisions, labelOf),
    `${dryRun ? 'A real run' : 'This'} replaces the whole set of global commands: a command that is registered now `
      + 'and is not in the first list is removed from every server.',
  ];
}

module.exports = { ENGAGEMENT, MEMORY, COMMAND_SWITCHES, readSwitches, declaresAnySwitch, planCommands, describePlan };
