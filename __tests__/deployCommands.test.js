'use strict';

// deploy-commands.js is never run for real here: every reader, and the REST client, is passed in.
// (Loading the real command files is avoided too: quote.js starts fetching quotes from the web when it is loaded.)
// The one exception is a dry run in a child process, which reads no config.json, loads no command and makes no network call.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { REST, Routes, SlashCommandBuilder } = require('discord.js');
const deploy = require('../deploy-commands');
const { ENGAGEMENT, MEMORY, COMMAND_SWITCHES } = require('../commandSet');

const { main, parseArgs, credentialsFrom, readCredentials, safeReason, endProcess, defaults } = deploy;

const FILES = fs.readdirSync(path.join(__dirname, '..', 'commands')).filter((f) => f.endsWith('.js')).sort();
const stem = (file) => file.replace(/\.js$/, '');

// What each state of the switches publishes, worked out from the table by the plainest rule (no switch listed: always;
// otherwise when any listed switch is on). Not read back from the code under test.
const publishedIn = (on) => FILES.filter((file) => COMMAND_SWITCHES[file].length === 0 || COMMAND_SWITCHES[file].some((name) => on.includes(name))).map(stem);
const heldIn = (on) => FILES.map(stem).filter((name) => !publishedIn(on).includes(name));
const ALWAYS = publishedIn([]);
const envOf = (...on) => Object.fromEntries(on.map((name) => [name, 'on']));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const TOKEN = 'FAKE-TOKEN.abcdefghijklmnopqrstuvwxyz.0123456789';
const CLIENT_ID = '123456789012345678';

/** A harness: every dependency of main() as a spy, with the output kept in order. */
function harness(over = {}) {
  const events = [];
  const out = [];
  const err = [];
  const put = jest.fn(async (route, options) => { events.push('put'); return options.body.map((b) => ({ id: '1', name: b.name })); });
  const deps = {
    argv: [],
    env: {},
    loadEnv: () => true,
    listFiles: () => FILES,
    loadData: (file) => new SlashCommandBuilder().setName(stem(file)).setDescription(`The ${file} command`),
    readConfig: () => ({ clientId: CLIENT_ID, token: TOKEN }),
    makeRest: () => ({ put }),
    log: (line) => { events.push('log'); out.push(line); },
    logError: (line) => { events.push('error'); err.push(line); },
    ...over,
  };
  // Every dependency is a spy that also notes when it was called, whether or not the test replaced it, so the ORDER of the steps can be checked.
  const traced = { loadEnv: () => 'env', listFiles: () => 'list', readConfig: () => 'config', makeRest: () => 'rest', loadData: (file) => `load ${file}` };
  for (const [key, label] of Object.entries(traced)) {
    const real = deps[key];
    deps[key] = jest.fn((...args) => { events.push(label(...args)); return real(...args); });
  }
  deps.log = jest.fn(deps.log);
  deps.logError = jest.fn(deps.logError);
  return { deps, put, events, out, err, run: () => main(deps), text: () => [...out, ...err].join('\n') };
}

const bodyNames = (put) => put.mock.calls[0][1].body.map((b) => b.name).sort();
const nothingSent = (h) => {
  expect(h.deps.makeRest).not.toHaveBeenCalled();
  expect(h.put).not.toHaveBeenCalled();
};
/** What a run that stopped before the credentials did not touch. */
const noConfigNoLoadNoSend = (h) => {
  expect(h.deps.readConfig).not.toHaveBeenCalled();
  expect(h.deps.loadData).not.toHaveBeenCalled();
  nothingSent(h);
};
/** The command names listed under the heading that starts with `heading`, as shown ("/engage"). */
const listedUnder = (lines, heading) => {
  const start = lines.findIndex((l) => l.startsWith(heading));
  if (start === -1) return null;
  const listed = [];
  for (let i = start + 1; i < lines.length && lines[i].startsWith('  '); i += 1) listed.push(lines[i].trim().split(/\s+/)[0]);
  return listed;
};

describe('requiring the script', () => {
  test('does nothing: no output, no exit code, no configuration read', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const before = process.exitCode;
    try {
      jest.isolateModules(() => { require('../deploy-commands'); });
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(before);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  test('exports what a test needs, and nothing that runs by itself', () => {
    expect(typeof main).toBe('function');
    expect(Object.keys(defaults).sort()).toEqual(['createRest', 'listCommandFiles', 'loadCommand', 'loadConfig', 'loadEnvFile']);
  });

  test('exports exactly these names, so a rename or a stray export is noticed', () => {
    expect(Object.keys(deploy).sort()).toEqual(['credentialsFrom', 'defaults', 'endProcess', 'main', 'parseArgs', 'readCredentials', 'safeReason']);
  });
});

describe('run directly (a child process: a dry run, which reads no config.json, loads no command and sends nothing)', () => {
  const SCRIPT = path.join(__dirname, '..', 'deploy-commands.js');
  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ENGAGEMENT: 'on', MEMORY: 'off' },   // the shell wins over any .env beside the script
  });

  test('prints the plan and exits with 0', () => {
    const result = run(['--dry-run']);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Dry run: nothing will be sent to Discord');
    expect(result.stdout).toContain('Switches: ENGAGEMENT=on, MEMORY=off');
    expect(listedUnder(result.stdout.split('\n'), `Would publish ${publishedIn([ENGAGEMENT]).length} commands:`).sort()).toEqual(publishedIn([ENGAGEMENT]).map((n) => `/${n}`).sort());
  });

  test('a mistyped option is refused with exit code 2 (the code main() returned is the code the process ends with)', () => {
    const result = run(['--dry-run', '--bogus']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Unknown option: --bogus');
    expect(result.stdout).toBe('');
  });
});

describe('how the process ends when the script is run directly', () => {
  /** A stand-in for `process` and for setImmediate that record what happens, in order. */
  function fakes() {
    const events = [];
    const proc = {
      set exitCode(code) { events.push(`exitCode=${code}`); },
      exit: jest.fn((...args) => { events.push(`exit(${args.join(',')})`); }),
    };
    const defer = jest.fn((fn) => { events.push('deferred'); fn(); });
    return { events, proc, defer };
  }

  test('a run that ran no command file just sets the exit code: the process ends by itself', () => {
    const { events, proc, defer } = fakes();
    endProcess(1, { commandsRan: false, proc, defer });
    expect(events).toEqual(['exitCode=1']);
    expect(defer).not.toHaveBeenCalled();
    expect(proc.exit).not.toHaveBeenCalled();
  });

  test('once a command file has run, the exit code is set first and the process is left on the next tick, with that code', () => {
    const { events, proc, defer } = fakes();
    endProcess(2, { commandsRan: true, proc, defer });
    // the code is set first, the exit comes on the next tick, and with the same code (given or already set)
    expect(events).toEqual(['exitCode=2', 'deferred', expect.stringMatching(/^exit\((2)?\)$/)]);
    expect(defer).toHaveBeenCalledTimes(1);
  });

  test('nothing is exited from on the same tick (so what was printed has been handed over first)', () => {
    const proc = { exit: jest.fn() };
    const queue = [];
    endProcess(0, { commandsRan: true, proc, defer: (fn) => queue.push(fn) });
    expect(proc.exitCode).toBe(0);
    expect(proc.exit).not.toHaveBeenCalled();
    queue[0]();
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  test('it is decided by whether a command file was loaded: a fresh copy of the script has run none, and loading one changes that', () => {
    jest.isolateModules(() => {
      const fresh = require('../deploy-commands');
      const before = fakes();
      fresh.endProcess(0, { proc: before.proc, defer: before.defer });
      expect(before.defer).not.toHaveBeenCalled();
      fresh.defaults.loadCommand('ping.js');                       // a real command that does nothing as it loads
      const after = fakes();
      fresh.endProcess(0, { proc: after.proc, defer: after.defer });
      expect(after.defer).toHaveBeenCalledTimes(1);
    });
  });

  test('a command file that fails to load still counts (it ran before it failed)', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chester-deploy-'));
    try {
      fs.writeFileSync(path.join(dir, 'nodata.js'), 'module.exports = {};');
      jest.isolateModules(() => {
        const fresh = require('../deploy-commands');
        expect(() => fresh.defaults.loadCommand('nodata.js', dir)).toThrow(/has no "data"/);
        const { proc, defer } = fakes();
        fresh.endProcess(1, { proc, defer });
        expect(defer).toHaveBeenCalledTimes(1);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the options', () => {
  test('--dry-run and --all are understood, anywhere and together', () => {
    expect(parseArgs([])).toEqual({ dryRun: false, all: false, help: false, unknown: [] });
    expect(parseArgs(['--dry-run'])).toMatchObject({ dryRun: true, all: false, unknown: [] });
    expect(parseArgs(['--all', '--dry-run'])).toMatchObject({ dryRun: true, all: true, unknown: [] });
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
  });

  test('anything else is reported, not ignored', () => {
    expect(parseArgs(['--dryrun', 'now', '-n']).unknown).toEqual(['--dryrun', 'now', '-n']);
    expect(parseArgs(['--DRY-RUN']).unknown).toEqual(['--DRY-RUN']);
  });

  test.each([['--dryrun'], ['--dry_run'], ['-d'], ['dry-run'], ['--all', '--dry-run', '--force']])('a mistyped option (%s) is refused, and nothing is read or sent', async (...argv) => {
    const h = harness({ argv });
    expect(await h.run()).toBe(2);
    expect(h.err.join('\n')).toMatch(/Unknown option/);
    expect(h.err.join('\n')).toMatch(/Usage: node deploy-commands\.js/);
    expect(h.deps.loadEnv).not.toHaveBeenCalled();
    expect(h.deps.listFiles).not.toHaveBeenCalled();
    noConfigNoLoadNoSend(h);
  });

  test('--help prints the usage and does nothing else', async () => {
    const h = harness({ argv: ['--help'] });
    expect(await h.run()).toBe(0);
    expect(h.out.join('\n')).toMatch(/--dry-run/);
    expect(h.out.join('\n')).toMatch(/--all/);
    expect(h.deps.loadEnv).not.toHaveBeenCalled();
    expect(h.deps.listFiles).not.toHaveBeenCalled();
    noConfigNoLoadNoSend(h);
  });
});

describe('--dry-run', () => {
  test('prints what would be published and what left out, and why', async () => {
    const h = harness({ argv: ['--dry-run'], env: envOf(MEMORY) });
    expect(await h.run()).toBe(0);
    const text = h.text();
    expect(text).toMatch(/Dry run: nothing will be sent to Discord/);
    expect(text).toContain('Switches: ENGAGEMENT=off, MEMORY=on');
    expect(text).toContain(`Would publish ${plural(publishedIn([MEMORY]).length, 'command')}:`);
    expect(text).toContain(`Would leave out ${plural(heldIn([MEMORY]).length, 'command')}:`);
    expect(text).toContain('/engage  needs ENGAGEMENT=on, but ENGAGEMENT is off');
    expect(text).toMatch(/\/quiet +needs ENGAGEMENT=on or MEMORY=on: MEMORY is on/);
    expect(text).toMatch(/\/memory +needs no switch/);
  });

  test('never reads config.json and never touches the network', async () => {
    for (const env of [{}, envOf(ENGAGEMENT), envOf(MEMORY), envOf(ENGAGEMENT, MEMORY)]) {
      for (const extra of [[], ['--all']]) {
        const h = harness({ argv: ['--dry-run', ...extra], env });
        expect(await h.run()).toBe(0);
        noConfigNoLoadNoSend(h);
      }
    }
  });

  test('works with no config.json at all, and runs no command file', async () => {
    const h = harness({
      argv: ['--dry-run'],
      readConfig: () => { throw Object.assign(new Error('Cannot find module ./config.json'), { code: 'MODULE_NOT_FOUND' }); },
    });
    expect(await h.run()).toBe(0);
    expect(h.err).toEqual([]);
    expect(h.deps.loadData).not.toHaveBeenCalled();
  });

  test('names each command by its file name, and the published list is the table\'s for each state', async () => {
    const states = { neither: [], engagement: [ENGAGEMENT], memory: [MEMORY], both: [ENGAGEMENT, MEMORY] };
    for (const [, on] of Object.entries(states)) {
      const h = harness({ argv: ['--dry-run'], env: envOf(...on) });
      await h.run();
      const expected = publishedIn(on);
      expect(listedUnder(h.out, 'Would publish').sort()).toEqual(expected.map((n) => `/${n}`).sort());
    }
  });

  test('with both switches off, 7 commands would be published and /engage and /quiet left out', async () => {
    const h = harness({ argv: ['--dry-run'], env: {} });
    await h.run();
    expect(h.out.join('\n')).toContain(`Would publish ${ALWAYS.length} commands:`);
    expect(listedUnder(h.out, 'Would leave out').sort()).toEqual(['/engage', '/quiet']);
    expect(ALWAYS).toHaveLength(7);
  });

  test('--all lists every command as published', async () => {
    const h = harness({ argv: ['--dry-run', '--all'] });
    expect(await h.run()).toBe(0);
    expect(h.out.join('\n')).toContain(`Would publish ${FILES.length} commands:`);
    expect(h.out.join('\n')).not.toMatch(/leave out/);
    expect(h.out.join('\n')).toMatch(/\/engage .*published because of --all/);
  });

  test('says when there is no .env, since the switches then come from the shell alone', async () => {
    const without = harness({ argv: ['--dry-run'], loadEnv: () => false });
    await without.run();
    expect(without.out.join('\n')).toMatch(/No \.env was found/);
    const withEnv = harness({ argv: ['--dry-run'] });
    await withEnv.run();
    expect(withEnv.out.join('\n')).not.toMatch(/No \.env/);
  });

  test('says so, and sends nothing, when the commands cannot be listed', async () => {
    const h = harness({ argv: ['--dry-run'], listFiles: () => { throw new Error('ENOENT: no such directory'); } });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(/Could not list the commands: ENOENT.*Nothing was sent/);
    nothingSent(h);
  });

  test('holds back a command file the table does not list, and says why', async () => {
    const h = harness({ argv: ['--dry-run'], env: envOf(ENGAGEMENT, MEMORY), listFiles: () => [...FILES, 'brand-new.js'] });
    expect(await h.run()).toBe(0);
    expect(listedUnder(h.out, 'Would leave out')).toEqual(['/brand-new']);
    expect(h.out.join('\n')).toContain('/brand-new  not listed in commandSet.js; add it there');
  });
});

describe('a real run', () => {
  test('registers only the commands the switches allow, to the global route of the application', async () => {
    const h = harness({ env: envOf(ENGAGEMENT) });
    expect(await h.run()).toBe(0);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.put.mock.calls[0][0]).toBe(Routes.applicationCommands(CLIENT_ID));
    expect(bodyNames(h.put)).toEqual([...publishedIn([ENGAGEMENT])].sort());
    expect(h.deps.makeRest).toHaveBeenCalledWith(TOKEN);
  });

  test.each([
    ['neither switch', []],
    ['MEMORY alone', [MEMORY]],
    ['ENGAGEMENT alone', [ENGAGEMENT]],
    ['both', [ENGAGEMENT, MEMORY]],
  ])('with %s', async (_label, on) => {
    const h = harness({ env: envOf(...on) });
    expect(await h.run()).toBe(0);
    expect(bodyNames(h.put)).toEqual([...publishedIn(on)].sort());
    expect(h.out[h.out.length - 1]).toBe(`Registered ${publishedIn(on).length} global commands.`);
  });

  test('with neither switch it still publishes /memory, /mymemory and /forgetme (and not /engage or /quiet)', async () => {
    const h = harness({ env: { SOMETHING_ELSE: 'x' } });
    expect(await h.run()).toBe(0);
    expect(bodyNames(h.put)).toEqual(expect.arrayContaining(['forgetme', 'memory', 'mymemory']));
    expect(bodyNames(h.put)).not.toContain('engage');
    expect(bodyNames(h.put)).not.toContain('quiet');
    expect(bodyNames(h.put)).toHaveLength(7);
  });

  test('with --all, registers every command whatever the switches say', async () => {
    const h = harness({ argv: ['--all'], env: {} });
    expect(await h.run()).toBe(0);
    expect(bodyNames(h.put)).toEqual(FILES.map(stem).sort());
  });

  test('loads only the commands it publishes (loading runs the file)', async () => {
    const h = harness({ env: {} });
    await h.run();
    expect(h.deps.loadData.mock.calls.map((c) => c[0]).sort()).toEqual(ALWAYS.map((n) => `${n}.js`).sort());
  });

  test('prints the summary, with what is held back, before it sends anything', async () => {
    const h = harness({ env: envOf(MEMORY) });
    await h.run();
    const firstPut = h.events.indexOf('put');
    const published = publishedIn([MEMORY]).length;
    const summaryAt = h.out.findIndex((l) => l.startsWith(`Publishing ${published} commands:`));
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    // every line but the last ("Registered ...") is logged before the put
    expect(firstPut).toBeGreaterThan(0);
    expect(h.events.slice(0, firstPut).filter((e) => e === 'log').length).toBe(h.out.length - 1);
    expect(summaryAt).toBeLessThan(h.out.length - 1);
    expect(h.out.join('\n')).toContain(`Holding back ${plural(heldIn([MEMORY]).length, 'command')}:`);
    expect(h.out.join('\n')).toContain('/engage  needs ENGAGEMENT=on, but ENGAGEMENT is off');
    expect(h.out[h.out.length - 1]).toBe(`Registered ${published} global commands.`);
  });

  test('shows the name each command has once it is loaded, and a held-back one by its file name\'s', async () => {
    const h = harness({ loadData: (file) => new SlashCommandBuilder().setName(file === 'ping.js' ? 'pong' : stem(file)).setDescription('x') });
    await h.run();
    expect(h.out.join('\n')).toMatch(/\/pong /);
    expect(h.out.join('\n')).not.toMatch(/\/ping /);
    expect(h.out.join('\n')).toMatch(/\/engage /);   // held back, so never loaded: shown by the name its file name gives
  });

  test('sends the definitions (toJSON), not the builders', async () => {
    const h = harness();
    await h.run();
    for (const entry of h.put.mock.calls[0][1].body) {
      expect(entry).toEqual(expect.objectContaining({ name: expect.any(String), description: expect.any(String) }));
      expect(entry).not.toBeInstanceOf(SlashCommandBuilder);
    }
  });

  test('says when there is no .env (the switches then have to be in the shell)', async () => {
    const h = harness({ loadEnv: () => false, env: envOf(ENGAGEMENT) });
    expect(await h.run()).toBe(0);
    expect(h.out.join('\n')).toMatch(/No \.env was found/);
  });

  test('refuses to replace the whole set with an empty one, and reads no config', async () => {
    const h = harness({ listFiles: () => [] });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(/no command to publish.*Nothing was sent/);
    noConfigNoLoadNoSend(h);
  });

  test('a file that is not a command stops the run before anything is sent', async () => {
    const h = harness({ loadData: () => { throw new Error('commands/ping.js has no "data" (a SlashCommandBuilder), so it cannot be registered'); } });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(/Could not read the commands: commands\/ping\.js has no "data".*Nothing was sent/);
    nothingSent(h);
  });

  test('does the safe steps in order: the .env, the list, the credentials, the command files, and only then the send', async () => {
    const h = harness({ env: envOf(ENGAGEMENT) });
    await h.run();
    const steps = h.events.filter((e) => e !== 'log');
    expect(steps.slice(0, 3)).toEqual(['env', 'list', 'config']);
    expect(steps.slice(3, -2).every((e) => e.startsWith('load '))).toBe(true);
    expect(steps.slice(3, -2)).toHaveLength(publishedIn([ENGAGEMENT]).length);
    expect(steps.slice(-2)).toEqual(['rest', 'put']);
  });

  test('a dry run stops after the list; a refused plan stops before the credentials', async () => {
    const dry = harness({ argv: ['--dry-run'] });
    await dry.run();
    expect(dry.events.filter((e) => e !== 'log')).toEqual(['env', 'list']);
    const empty = harness({ listFiles: () => [] });
    await empty.run();
    expect(empty.events.filter((e) => !['log', 'error'].includes(e))).toEqual(['env', 'list']);
    const unknown = harness({ loadEnv: () => false });
    await unknown.run();
    expect(unknown.events.filter((e) => !['log', 'error'].includes(e))).toEqual(['env', 'list']);
  });
});

describe('a command file the table does not list', () => {
  const withNew = () => [...FILES, 'brand-new.js'];

  test('is held back in a real run: not loaded, not sent, and the summary says why', async () => {
    const h = harness({ env: envOf(ENGAGEMENT, MEMORY), listFiles: withNew });
    expect(await h.run()).toBe(0);
    expect(h.deps.loadData.mock.calls.map((c) => c[0])).not.toContain('brand-new.js');
    expect(bodyNames(h.put)).not.toContain('brand-new');
    expect(bodyNames(h.put)).toEqual([...publishedIn([ENGAGEMENT, MEMORY])].sort());
    expect(h.out.join('\n')).toContain('Holding back 1 command:');
    expect(h.out.join('\n')).toContain('/brand-new  not listed in commandSet.js; add it there');
  });

  test('is published by --all, and the summary says it was only because of --all', async () => {
    const h = harness({ argv: ['--all'], listFiles: withNew });
    expect(await h.run()).toBe(0);
    expect(h.deps.loadData.mock.calls.map((c) => c[0])).toContain('brand-new.js');
    expect(bodyNames(h.put)).toContain('brand-new');
    expect(h.out.join('\n')).toContain('published because of --all (not listed in commandSet.js; add it there)');
  });
});

describe('the .env, and the switches', () => {
  test('a .env that cannot be read stops the run with a fixed message that holds nothing from the error', async () => {
    for (const argv of [[], ['--dry-run']]) {
      const h = harness({ argv, loadEnv: () => { throw new Error(`EACCES: permission denied, ${TOKEN} MEMORY=on`); } });
      expect(await h.run()).toBe(1);
      expect(h.err).toEqual([expect.stringMatching(/^Could not read \.env beside deploy-commands\.js\. Nothing was sent\.$/)]);
      expect(h.text()).not.toContain('EACCES');
      expect(h.text()).not.toContain(TOKEN);
      expect(h.deps.listFiles).not.toHaveBeenCalled();
      noConfigNoLoadNoSend(h);
    }
  });

  test('the plan failing for any reason stops the run with a fixed message that holds nothing from the error', async () => {
    const leaky = { get file() { throw new Error(`leaked ${TOKEN}`); } };
    for (const listFiles of [() => [leaky], () => [42], () => null, () => 'engage.js']) {
      for (const argv of [[], ['--dry-run']]) {
        const h = harness({ argv, listFiles });
        expect(await h.run()).toBe(1);
        expect(h.err).toEqual(['Could not work out which commands to publish. Nothing was sent.']);
        expect(h.text()).not.toContain('leaked');
        expect(h.text()).not.toContain(TOKEN);
        noConfigNoLoadNoSend(h);
      }
    }
  });

  test('an unexpected error that is not a refusal is not turned into a message: it reaches the caller', async () => {
    const h = harness({ argv: ['--dry-run'], log: () => { throw new RangeError('the log broke'); } });
    await expect(h.run()).rejects.toThrow('the log broke');
    expect(h.err).toEqual([]);
  });

  test('main reads the switches from the env it is given, not from the process environment (loadEnv fills that one)', async () => {
    const saved = process.env.ENGAGEMENT;
    try {
      const loadEnv = () => { process.env.ENGAGEMENT = 'on'; return true; };
      const injected = harness({ argv: ['--dry-run'], env: {}, loadEnv });
      await injected.run();
      expect(injected.out.join('\n')).toContain('Switches: ENGAGEMENT=off, MEMORY=off');

      const filledByLoadEnv = harness({ argv: ['--dry-run'], loadEnv });
      delete filledByLoadEnv.deps.env;                  // no env given: process.env, as the real run has it
      expect(await main({ ...filledByLoadEnv.deps })).toBe(0);
      expect(filledByLoadEnv.out.join('\n')).toContain('Switches: ENGAGEMENT=on');
    } finally {
      if (saved === undefined) delete process.env.ENGAGEMENT; else process.env.ENGAGEMENT = saved;
    }
  });
});

describe('a real run that does not know the switches', () => {
  const NO_ENV = { loadEnv: () => false };

  test('is refused when there is no .env and neither switch is in the environment, and sends nothing', async () => {
    const h = harness({ ...NO_ENV, env: {} });
    expect(await h.run()).toBe(1);
    expect(h.err).toHaveLength(1);
    expect(h.err[0]).toMatch(/No \.env was found beside deploy-commands\.js/);
    expect(h.err[0]).toMatch(/neither ENGAGEMENT nor MEMORY is set in the shell/);
    expect(h.err[0]).toMatch(/every switch would read as off/);
    expect(h.err[0]).toMatch(/app folder/);
    expect(h.err[0]).toMatch(/set ENGAGEMENT and MEMORY in the shell/);
    expect(h.err[0]).toMatch(/--all/);
    expect(h.err[0]).toMatch(/Nothing was sent\.$/);
    expect(h.out).toEqual([]);
    noConfigNoLoadNoSend(h);
  });

  test('is refused whatever else the environment holds', async () => {
    for (const env of [{ PATH: '/bin', MEMORY_DIR: 'memory', ENGAGEMENT_FILE: 'x.json' }, { ENGAGEMENT: undefined, MEMORY: undefined }]) {
      const h = harness({ ...NO_ENV, env });
      expect(await h.run()).toBe(1);
      expect(h.err[0]).toMatch(/neither ENGAGEMENT nor MEMORY/);
      noConfigNoLoadNoSend(h);
    }
  });

  test.each([
    ['ENGAGEMENT on', { ENGAGEMENT: 'on' }],
    ['MEMORY on', { MEMORY: 'on' }],
    ['ENGAGEMENT off', { ENGAGEMENT: 'off' }],
    ['MEMORY off', { MEMORY: 'off' }],
    ['ENGAGEMENT empty', { ENGAGEMENT: '' }],
  ])('goes ahead when either switch is set in the environment, even without a .env (%s)', async (_label, env) => {
    const h = harness({ ...NO_ENV, env });
    expect(await h.run()).toBe(0);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.out.join('\n')).toMatch(/No \.env was found/);
    expect(h.err).toEqual([]);
  });

  test('goes ahead with --all, which does not depend on the switches', async () => {
    const h = harness({ ...NO_ENV, env: {}, argv: ['--all'] });
    expect(await h.run()).toBe(0);
    expect(bodyNames(h.put)).toEqual(FILES.map(stem).sort());
    expect(h.out.join('\n')).toMatch(/No \.env was found/);
  });

  test('goes ahead when there is a .env, even one that says nothing about the switches', async () => {
    const h = harness({ loadEnv: () => true, env: {} });
    expect(await h.run()).toBe(0);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.out.join('\n')).not.toMatch(/No \.env/);
  });

  test('is only a note in a dry run, which prints the plan as usual', async () => {
    const h = harness({ ...NO_ENV, env: {}, argv: ['--dry-run'] });
    expect(await h.run()).toBe(0);
    expect(h.err).toEqual([]);
    expect(h.out.join('\n')).toMatch(/No \.env was found/);
    expect(h.out.join('\n')).toContain(`Would publish ${ALWAYS.length} commands:`);
    noConfigNoLoadNoSend(h);
  });

  test('is refused before the credentials are read (the refusal needs none)', async () => {
    const h = harness({ ...NO_ENV, env: {} });
    await h.run();
    expect(h.deps.readConfig).not.toHaveBeenCalled();
    expect(h.events).not.toContain('config');
  });
});

describe('the credentials', () => {
  test('are read from config.json only when something is about to be sent', async () => {
    const dry = harness({ argv: ['--dry-run'] });
    await dry.run();
    expect(dry.deps.readConfig).not.toHaveBeenCalled();
    const real = harness();
    await real.run();
    expect(real.deps.readConfig).toHaveBeenCalledTimes(1);
  });

  const noConfig = () => { throw Object.assign(new Error(`Cannot find module '/x/config.json'`), { code: 'MODULE_NOT_FOUND' }); };
  const BOTH_BOTS = {
    PROD_DISCORD_CLIENT_ID: '111111111111111111', PROD_DISCORD_TOKEN: 'PROD.token-of-the-real-bot-0123456789',
    TEST_DISCORD_CLIENT_ID: '222222222222222222', TEST_DISCORD_TOKEN: 'TEST.token-of-the-test-bot-0123456789',
  };

  test('with no config.json and nothing in the .env, the run is refused, naming what is missing, and nothing is sent', async () => {
    const h = harness({ readConfig: noConfig });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(/no config\.json.*TEST_DISCORD_CLIENT_ID or TEST_DISCORD_TOKEN.*Nothing was sent/);
    nothingSent(h);
  });

  test.each([
    ['prod', 'PROD', 'the production bot'],
    ['dev', 'TEST', 'the test bot'],
    [undefined, 'TEST', 'the test bot'],
    ['PROD ', 'TEST', 'the test bot'],   // chester.js takes exactly "prod": anything else is the test bot there too
  ])('with no config.json and APP_ENV=%j the %s credentials are used, and the run says which bot', async (appEnv, prefix, which) => {
    const makeRest = jest.fn(() => ({ put: jest.fn(async (route, options) => options.body) }));
    const h = harness({ readConfig: noConfig, env: { ...BOTH_BOTS, APP_ENV: appEnv }, makeRest });
    expect(await h.run()).toBe(0);
    expect(makeRest).toHaveBeenCalledWith(BOTH_BOTS[`${prefix}_DISCORD_TOKEN`]);
    expect(h.out.join('\n')).toContain(`from .env (${which})`);
    expect(h.text()).not.toContain('token-of-the');
  });

  test('a config.json wins over the .env, as before', async () => {
    const makeRest = jest.fn(() => ({ put: jest.fn(async (route, options) => options.body) }));
    const h = harness({ env: { ...BOTH_BOTS, APP_ENV: 'prod' }, makeRest });
    expect(await h.run()).toBe(0);
    expect(makeRest).toHaveBeenCalledWith(TOKEN);
    expect(h.out.join('\n')).not.toContain('from .env');
  });

  test.each([
    ['no clientId', { token: TOKEN }, /clientId/],
    ['no token', { clientId: CLIENT_ID }, /token/],
    ['neither', {}, /clientId and token/],
    ['an empty token', { clientId: CLIENT_ID, token: '   ' }, /token/],
    ['a clientId that is not text', { clientId: 123456789012345678, token: TOKEN }, /clientId/],
    ['a token that is not text', { clientId: CLIENT_ID, token: 12345 }, /token/],
    ['nothing at all', null, /clientId and token/],
  ])('%s is refused, naming the field, and nothing is sent', async (_label, config, field) => {
    const h = harness({ readConfig: () => config });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(field);
    expect(h.err.join('\n')).toMatch(/Nothing was sent/);
    expect(h.text()).not.toContain(TOKEN);
    nothingSent(h);
    // ...and the commands are not even loaded for a run that cannot go ahead
    expect(h.deps.loadData).not.toHaveBeenCalled();
  });

  test('a config.json that cannot be parsed is refused without quoting it (a parse error can show the token)', async () => {
    const h = harness({ readConfig: () => { throw new SyntaxError(`Unexpected token 'x', "{"token":"${TOKEN}" is not valid JSON`); } });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(/config\.json could not be read.*Nothing was sent/);
    expect(h.text()).not.toContain(TOKEN);
    expect(h.text()).not.toContain('abcdefghij');
    nothingSent(h);
  });

  test('the token is never printed, on success or on failure', async () => {
    const ok = harness({ env: envOf(ENGAGEMENT, MEMORY) });
    await ok.run();
    expect(ok.text()).not.toContain(TOKEN);

    for (const message of [`401: Unauthorized for ${TOKEN}`, `bad\nsecond line with ${TOKEN} inside`, TOKEN, `${'x'.repeat(1480)}${TOKEN}`]) {
      const failing = harness({ makeRest: () => ({ put: async () => { throw new Error(message); } }) });
      expect(await failing.run()).toBe(1);
      expect(failing.text()).not.toContain(TOKEN);
      expect(failing.text()).not.toContain(TOKEN.slice(0, 12));
      expect(failing.err.join('\n')).toMatch(/Discord did not accept the commands/);
    }
  });

  test('validates in isolation, and never puts a value in its message', () => {
    expect(credentialsFrom({ clientId: ` ${CLIENT_ID} `, token: ` ${TOKEN} ` })).toEqual({ clientId: CLIENT_ID, token: TOKEN });
    expect(() => credentialsFrom({ clientId: CLIENT_ID, token: '' })).toThrow(/token/);
    try { credentialsFrom({ clientId: '', token: TOKEN }); } catch (e) { expect(e.message).not.toContain(TOKEN); }
    expect(() => readCredentials(() => ({ clientId: CLIENT_ID, token: TOKEN }))).not.toThrow();
  });
});

describe('when Discord refuses', () => {
  test('says so, with the reason and the status, and exits 1', async () => {
    const h = harness({ makeRest: () => ({ put: async () => { throw Object.assign(new Error('Invalid Form Body\nname[BASE_TYPE_REQUIRED]: This field is required'), { status: 400 }); } }) });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toContain('Discord did not accept the commands: Invalid Form Body');
    expect(h.err.join('\n')).toContain('name[BASE_TYPE_REQUIRED]');
    expect(h.err.join('\n')).toContain('(HTTP 400)');
    expect(h.out.join('\n')).not.toMatch(/Registered/);
  });

  test('says it in one line, so the log keeps it as one record', async () => {
    const h = harness({ makeRest: () => ({ put: async () => { throw Object.assign(new Error('Invalid Form Body\nname[BASE_TYPE_REQUIRED]: This field is required\r\n\r\ndescription[X]: too long'), { status: 400 }); } }) });
    expect(await h.run()).toBe(1);
    expect(h.err).toEqual(['Discord did not accept the commands: Invalid Form Body | name[BASE_TYPE_REQUIRED]: This field is required | description[X]: too long (HTTP 400)']);
  });

  test('copes with an error that is not an Error, or has no message', async () => {
    for (const thrown of ['plain text', undefined, {}, new Error('')]) {
      const h = harness({ makeRest: () => ({ put: async () => { throw thrown; } }) });
      expect(await h.run()).toBe(1);
      expect(h.err.join('\n')).toMatch(/Discord did not accept the commands: \S/);
    }
  });

  test('a failure while it logs the result is not reported as Discord refusing', async () => {
    let calls = 0;
    const h = harness({ log: (line) => { calls += 1; if (String(line).startsWith('Registered')) throw new RangeError('the log broke'); } });
    await expect(h.run()).rejects.toThrow('the log broke');
    expect(calls).toBeGreaterThan(0);
    expect(h.err).toEqual([]);
  });
});

describe('what is said about a refusal (safeReason)', () => {
  const FIRST = TOKEN.split('.')[0];                       // 'FAKE-TOKEN': 10 characters, the part before the first dot
  const reason = (message, token = TOKEN, extra = {}) => safeReason(Object.assign(new Error(message), extra), token);

  describe('keeps the log to one record', () => {
    test('each line break becomes " | ", and empty lines and the spaces round them go', () => {
      expect(reason('one\ntwo')).toBe('one | two');
      expect(reason('one\r\ntwo')).toBe('one | two');
      expect(reason('one\n\n\n  two  \n')).toBe('one | two');
      expect(reason('\n\nonly\n')).toBe('only');
      expect(reason('a\nb\nc\nd')).toBe('a | b | c | d');
    });

    test('the Unicode line and paragraph separators are line breaks too', () => {
      const LS = String.fromCharCode(0x2028);
      const PS = String.fromCharCode(0x2029);
      expect(reason(`one${LS}two${PS}three`)).toBe('one | two | three');
    });

    test('the result never holds a line break', () => {
      const text = reason(`a\nb\r\nc\rd${String.fromCharCode(0x2028)}e${String.fromCharCode(0x85)}f\n`);
      expect(text).not.toMatch(/[\n\r\u2028\u2029\u0085]/);
    });

    test('a message that is only line breaks and spaces falls back to what names the error', () => {
      expect(reason('\n  \n')).toBe('Error');
      expect(safeReason(Object.assign(new Error('\n'), { code: 'ECONNRESET' }), TOKEN)).toBe('ECONNRESET');
    });
  });

  describe('control characters', () => {
    test('every one of them but the line feed becomes a space, and the line feed a separator', () => {
      for (let code = 0; code < 0x100; code += 1) {
        const ch = String.fromCharCode(code);
        const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);   // the Unicode category Cc
        const expected = code === 0x0a ? 'a | b' : (isControl ? 'a b' : `a${ch}b`);
        expect(reason(`a${ch}b`)).toBe(expected);
      }
    });

    test('an escape sequence cannot reach the terminal', () => {
      expect(reason(`\u001b[31mred\u001b[0m and ${String.fromCharCode(7)}bell`)).not.toMatch(/\u001b|\u0007/);
    });

    test('characters that are not control characters are left alone', () => {
      expect(reason('caf\u00e9 \u2013 \ud83d\ude00 \u00a0x')).toBe('caf\u00e9 \u2013 \ud83d\ude00 \u00a0x');
    });
  });

  describe('keeps the token out of it', () => {
    test('the whole token is hidden, wherever it is', () => {
      expect(reason(`401 for ${TOKEN}`)).toBe('401 for [hidden]');
      expect(reason(`${TOKEN} and again ${TOKEN}`)).toBe('[hidden] and again [hidden]');
      expect(reason(TOKEN)).toBe('[hidden]');
    });

    test('the whole token goes first, so the first segment hidden inside it does not leave the rest showing', () => {
      const text = reason(`the token ${TOKEN} was sent`);
      expect(text).toBe('the token [hidden] was sent');
      expect(text).not.toContain('abcdefghij');
      expect(text).not.toContain('0123456789');
    });

    test('the first dot-separated segment is hidden too, when it stands alone', () => {
      expect(reason(`bad header: Bot ${FIRST}`)).toBe('bad header: Bot [hidden]');
      expect(reason(`${FIRST}...`)).toBe('[hidden]...');
      expect(reason(`${FIRST} and ${TOKEN} and ${FIRST}`)).toBe('[hidden] and [hidden] and [hidden]');
    });

    test('only the first segment, and only from 8 characters on', () => {
      const secret = (first) => `${first}.second-part-here.third-part-here`;
      expect(reason('x ABCDEFGH y', secret('ABCDEFGH'))).toBe('x [hidden] y');          // 8 characters: hidden
      expect(reason('x ABCDEFG y', secret('ABCDEFG'))).toBe('x ABCDEFG y');             // 7: left (it would hit ordinary words)
      expect(reason('x ab y', secret('ab'))).toBe('x ab y');
      expect(reason('x second-part-here y', secret('ABCDEFGH'))).toBe('x second-part-here y');
      // a short first segment does not stop the whole token being hidden
      expect(reason(`x ${secret('ABCDEFG')} y`, secret('ABCDEFG'))).toBe('x [hidden] y');
    });

    test('a token with no dot is hidden whole, once', () => {
      const plain = 'plainsecret0123456789';
      expect(reason(`x ${plain} y`, plain)).toBe('x [hidden] y');
      expect(reason('x plain y', plain)).toBe('x plain y');
    });

    test('a token that is short or empty does not make the message unreadable, or throw', () => {
      for (const token of ['', undefined, null, 12345, {}]) {
        expect(safeReason(new Error('nothing to hide here'), token)).toBe('nothing to hide here');
      }
      expect(reason('a secret abc', 'abc')).toBe('a secret [hidden]');
    });

    test('it is hidden before the message is cut to length, so no piece of it survives the cut (the whole token, and its first segment)', () => {
      for (const secret of [TOKEN, FIRST]) {
        for (const lead of [1480, 1495, 1499, 1488]) {
          const text = reason(`${'x'.repeat(lead)}${secret}${'y'.repeat(50)}`);
          expect(text).not.toContain(FIRST.slice(0, 4));
          expect(text).not.toContain('FAKE');
          expect(text).not.toContain('abcdef');
        }
      }
    });

    test('the cut is made on the one-line text, so " | " in place of line breaks cannot make it longer than 1500', () => {
      const text = reason(`${'x\n'.repeat(1400)}${TOKEN}`);   // 2800 characters, about 5600 once flattened
      expect(text).toHaveLength(1500);
      expect(text).not.toContain('FAKE');
    });

    test('and the token is hidden in a thrown string, and in a thrown object that has a message', () => {
      expect(safeReason(`oops ${TOKEN}`, TOKEN)).toBe('oops [hidden]');
      expect(safeReason({ message: `oops ${FIRST}` }, TOKEN)).toBe('oops [hidden]');
    });
  });

  describe('the cut and the rest', () => {
    test('a long message is cut to 1500 characters', () => {
      expect(reason('x'.repeat(5000))).toHaveLength(1500);
      expect(reason('x'.repeat(1500))).toHaveLength(1500);
      expect(reason('x'.repeat(1499))).toHaveLength(1499);
    });

    test('says the HTTP status after the text, only for a whole number', () => {
      expect(reason('nope', TOKEN, { status: 429 })).toBe('nope (HTTP 429)');
      expect(reason('nope', TOKEN, { status: '429' })).toBe('nope');
      expect(reason('nope', TOKEN, { status: 4.5 })).toBe('nope');
      expect(reason('nope')).toBe('nope');
    });

    test('falls back to the code, the name, or a plain "an error" when there is no message', () => {
      expect(safeReason(new Error(''), TOKEN)).toBe('Error');
      expect(safeReason(Object.assign(new Error(''), { code: 'ETIMEDOUT' }), TOKEN)).toBe('ETIMEDOUT');
      expect(safeReason(undefined, TOKEN)).toBe('an error');
      expect(safeReason(null, TOKEN)).toBe('an error');
      expect(safeReason({}, TOKEN)).toMatch(/\S/);
      expect(safeReason('plain text', TOKEN)).toBe('plain text');
    });
  });
});

describe('the real readers', () => {
  test('listCommandFiles lists the real commands folder, running none of them', () => {
    expect(defaults.listCommandFiles()).toEqual(FILES);
    expect(defaults.listCommandFiles(path.join(__dirname, '..', 'commands'))).toEqual(FILES);
  });

  test('listCommandFiles lists only .js files, sorted', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chester-deploy-'));
    try {
      for (const name of ['b.js', 'a.js', 'notes.txt', 'c.json']) fs.writeFileSync(path.join(dir, name), '');
      expect(defaults.listCommandFiles(dir)).toEqual(['a.js', 'b.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loadCommand returns a definition, and refuses a file that is not a command', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chester-deploy-'));
    try {
      fs.writeFileSync(path.join(dir, 'good.js'), `module.exports = { data: { name: 'good', toJSON: () => ({ name: 'good' }) } };`);
      fs.writeFileSync(path.join(dir, 'nodata.js'), 'module.exports = {};');
      fs.writeFileSync(path.join(dir, 'noname.js'), 'module.exports = { data: { toJSON: () => ({}) } };');
      expect(defaults.loadCommand('good.js', dir).toJSON()).toEqual({ name: 'good' });
      expect(() => defaults.loadCommand('nodata.js', dir)).toThrow(/commands\/nodata\.js has no "data"/);
      expect(() => defaults.loadCommand('noname.js', dir)).toThrow(/commands\/noname\.js has no "data"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loadCommand loads a real command that does nothing as it loads', () => {
    const data = defaults.loadCommand('ping.js');
    expect(data.name).toBe('ping');
    expect(data.toJSON().name).toBe('ping');
  });

  test('loadConfig reads config.json beside the script (mocked here: the real one is never read)', () => {
    jest.isolateModules(() => {
      jest.doMock('../config.json', () => ({ clientId: 'mocked-id', token: 'mocked-token' }), { virtual: true });
      expect(require('../deploy-commands').defaults.loadConfig()).toEqual({ clientId: 'mocked-id', token: 'mocked-token' });
    });
    jest.isolateModules(() => {
      jest.doMock('../config.json', () => { throw Object.assign(new Error('gone'), { code: 'MODULE_NOT_FOUND' }); }, { virtual: true });
      expect(() => readCredentials(require('../deploy-commands').defaults.loadConfig)).toThrow(/no config\.json/);
    });
    jest.dontMock('../config.json');
  });

  test('loadEnvFile loads .env with dotenv, from beside the script, quietly, and says whether one was there', () => {
    // Run from some other folder: the .env that counts is still the one beside the script, not one in the working folder.
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(require('os').tmpdir());
    try {
      for (const [result, expected] of [[{ parsed: {} }, true], [{ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }, false]]) {
        const config = jest.fn(() => result);
        jest.isolateModules(() => {
          jest.doMock('dotenv', () => ({ config }));
          expect(require('../deploy-commands').defaults.loadEnvFile()).toBe(expected);
        });
        expect(config).toHaveBeenCalledWith({ path: path.join(__dirname, '..', '.env'), quiet: true });
      }
    } finally {
      cwd.mockRestore();
    }
    jest.dontMock('dotenv');
  });

  test('loadEnvFile does not treat a .env it cannot read as no .env', () => {
    const unreadable = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    jest.isolateModules(() => {
      jest.doMock('dotenv', () => ({ config: () => ({ error: unreadable }) }));
      expect(() => require('../deploy-commands').defaults.loadEnvFile()).toThrow(unreadable);
    });
    jest.dontMock('dotenv');
  });

  test('loadEnvFile keeps what the shell already set (dotenv does not override it)', () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'chester-deploy-'));
    const saved = { e: process.env.ENGAGEMENT, m: process.env.MEMORY };
    try {
      fs.writeFileSync(path.join(dir, '.env'), 'ENGAGEMENT=on\nMEMORY=on\n');
      process.env.ENGAGEMENT = 'off';            // set in the shell
      delete process.env.MEMORY;                 // only in the .env
      const { error } = require('dotenv').config({ path: path.join(dir, '.env'), quiet: true });
      expect(error).toBeUndefined();
      expect(process.env.ENGAGEMENT).toBe('off');
      expect(process.env.MEMORY).toBe('on');
    } finally {
      for (const [key, value] of [['ENGAGEMENT', saved.e], ['MEMORY', saved.m]]) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createRest makes a REST client with the token set', () => {
    const rest = defaults.createRest(TOKEN);
    expect(rest).toBeInstanceOf(REST);
    expect(typeof rest.put).toBe('function');
  });

  test('a dry run with the real readers and no config.json: lists the real folder, sends nothing', async () => {
    const out = [];
    const code = await main({ argv: ['--dry-run'], env: envOf(ENGAGEMENT), loadEnv: () => true, log: (l) => out.push(l), logError: (l) => out.push(l) });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain(`Would publish ${publishedIn([ENGAGEMENT]).length} commands:`);
    expect(out.join('\n')).toMatch(/\/memory +needs no switch/);
  });
});
