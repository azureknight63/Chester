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
 *   - a command that is not listed needs no switch and is always published;
 *   - a command listing one switch is published only when that switch is on;
 *   - a command listing two serves both features and is published when EITHER is on.
 */

'use strict';

const engagement = require('./engagement');
const memoryStore = require('./memoryStore');

const ENGAGEMENT = 'ENGAGEMENT';
const MEMORY = 'MEMORY';

/** How each switch is read: the bot's own functions, called with the environment they are given. */
const READERS = Object.freeze({
  [ENGAGEMENT]: (env) => engagement.isEnabled(env),
  [MEMORY]: (env) => memoryStore.isEnabled(env),
});

const needs = (...switches) => Object.freeze(switches);

/**
 * The switches each command file needs, any one of them being enough. Every file in commands/ must
 * be listed (an empty list means "always published"); a test fails when one is not, so that adding a
 * command forces the decision.
 */
const COMMAND_SWITCHES = Object.freeze({
  'daily.js': needs(),
  'engage.js': needs(ENGAGEMENT),      // the server admin's settings for proactive engagement
  // /forgetme and /mymemory work whatever the switches say (see their headers and the README), so nobody is locked
  // out of seeing or deleting their own data: memory files outlive the switch for up to memoryStore.TTL_DAYS days,
  // so a member can still need them after the operator has set MEMORY off. Hence they are never held back.
  'forgetme.js': needs(),
  'library.js': needs(),
  'memory.js': needs(MEMORY),          // the server admin's settings for memory
  'mymemory.js': needs(),
  'ping.js': needs(),
  // The member's opt-out from both features: from proactive engagement, and "remember nothing about me".
  'quiet.js': needs(ENGAGEMENT, MEMORY),
  'quote.js': needs(),
});

/** The state of both switches, as the bot would read them from `env`. @returns {{ENGAGEMENT: boolean, MEMORY: boolean}} */
function readSwitches(env = process.env) {
  return { [ENGAGEMENT]: READERS[ENGAGEMENT](env), [MEMORY]: READERS[MEMORY](env) };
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

/** What to do with one command file, and why. @returns {{ publish: boolean, forced: boolean, needs: string[], reason: string }} */
function decide(file, switches, all) {
  if (!Object.hasOwn(COMMAND_SWITCHES, file)) {
    return { publish: true, forced: false, needs: [], reason: 'not listed in commandSet.js, so it is treated as needing no switch' };
  }
  const required = COMMAND_SWITCHES[file];
  if (required.length === 0) return { publish: true, forced: false, needs: [], reason: 'needs no switch' };

  const wanted = required.map((name) => `${name}=on`).join(' or ');
  const on = required.filter((name) => switches[name]);
  if (on.length > 0) return { publish: true, forced: false, needs: [...required], reason: `needs ${wanted}: ${stateOf(on, 'on')}` };

  const held = `needs ${wanted}, but ${stateOf(required, 'off')}`;
  return all
    ? { publish: true, forced: true, needs: [...required], reason: `published because of --all (${held})` }
    : { publish: false, forced: false, needs: [...required], reason: held };
}

/**
 * Which of the commands to publish.
 *
 * @param {Array<string|{file: string}>} commands  the command files, by name ("engage.js") or as objects
 *        with a `file` (whatever else they carry, such as the module, is passed through untouched)
 * @param {object} [env]  the parsed environment (default process.env); only ENGAGEMENT and MEMORY are read
 * @param {{ all?: boolean }} [options]  all: publish every command whatever the switches say
 * @returns {{
 *   switches: {ENGAGEMENT: boolean, MEMORY: boolean}, all: boolean,
 *   publish: Array, held: Array,
 *   decisions: Array<{item: *, file: string, publish: boolean, forced: boolean, needs: string[], reason: string}>
 * }}  publish and held keep the order given; decisions says why for each
 */
function planCommands(commands, env = process.env, { all = false } = {}) {
  const switches = readSwitches(env);
  const decisions = commands.map((item) => {
    const file = fileOf(item);
    return { item, file, ...decide(file, switches, all) };
  });
  return {
    switches,
    all,
    publish: decisions.filter((d) => d.publish).map((d) => d.item),
    held: decisions.filter((d) => !d.publish).map((d) => d.item),
    decisions,
  };
}

const labelOf = (decision) => (decision.item?.name ? `/${decision.item.name}` : decision.file);

function section(heading, decisions) {
  if (decisions.length === 0) return [];
  const width = Math.max(...decisions.map((d) => labelOf(d).length));
  return [heading, ...decisions.map((d) => `  ${labelOf(d).padEnd(width)}  ${d.reason}`)];
}

/**
 * What to print before anything is sent: the switches, what is published and what is held back, and why.
 * @param {ReturnType<typeof planCommands>} plan
 * @param {{ dryRun?: boolean }} [options]  dryRun: say "would", since nothing will be sent
 * @returns {string[]} lines
 */
function describePlan(plan, { dryRun = false } = {}) {
  const published = plan.decisions.filter((d) => d.publish);
  const held = plan.decisions.filter((d) => !d.publish);
  const state = (name) => `${name}=${plan.switches[name] ? 'on' : 'off'}`;
  const count = (n) => `${n} command${n === 1 ? '' : 's'}`;
  return [
    `Switches: ${state(ENGAGEMENT)}, ${state(MEMORY)}${plan.all ? ' (--all: every command is published whatever they say)' : ''}`,
    ...section(`${dryRun ? 'Would publish' : 'Publishing'} ${count(published.length)}:`, published),
    ...(held.length === 0 ? [] : section(`${dryRun ? 'Would leave out' : 'Holding back'} ${count(held.length)}:`, held)),
    `${dryRun ? 'A real run' : 'This'} replaces the whole set of global commands: a command that is registered now `
      + 'and is not in the first list is removed from every server.',
  ];
}

module.exports = { ENGAGEMENT, MEMORY, COMMAND_SWITCHES, readSwitches, planCommands, describePlan };
