'use strict';

// deploy-commands.js is never run for real here: every reader, and the REST client, is passed in.
// (Loading the real command files is avoided too: quote.js starts fetching quotes from the web when it is loaded.)

const fs = require('fs');
const path = require('path');
const { REST, Routes, SlashCommandBuilder } = require('discord.js');
const deploy = require('../deploy-commands');

const { main, parseArgs, credentialsFrom, readCredentials, defaults } = deploy;

const FILES = fs.readdirSync(path.join(__dirname, '..', 'commands')).filter((f) => f.endsWith('.js')).sort();
const ALWAYS = ['daily', 'forgetme', 'library', 'mymemory', 'ping', 'quote'];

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
    loadEnv: jest.fn(() => true),
    listFiles: jest.fn(() => FILES),
    loadData: jest.fn((file) => new SlashCommandBuilder().setName(file.replace(/\.js$/, '')).setDescription(`The ${file} command`)),
    readConfig: jest.fn(() => ({ clientId: CLIENT_ID, token: TOKEN })),
    makeRest: jest.fn(() => ({ put })),
    log: jest.fn((line) => { events.push('log'); out.push(line); }),
    logError: jest.fn((line) => { events.push('error'); err.push(line); }),
    ...over,
  };
  return { deps, put, events, out, err, run: () => main(deps), text: () => [...out, ...err].join('\n') };
}

const bodyNames = (put) => put.mock.calls[0][1].body.map((b) => b.name).sort();
const nothingSent = (h) => {
  expect(h.deps.makeRest).not.toHaveBeenCalled();
  expect(h.put).not.toHaveBeenCalled();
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
    expect(h.deps.readConfig).not.toHaveBeenCalled();
    expect(h.deps.listFiles).not.toHaveBeenCalled();
    expect(h.deps.loadData).not.toHaveBeenCalled();
    nothingSent(h);
  });

  test('--help prints the usage and does nothing else', async () => {
    const h = harness({ argv: ['--help'] });
    expect(await h.run()).toBe(0);
    expect(h.out.join('\n')).toMatch(/--dry-run/);
    expect(h.out.join('\n')).toMatch(/--all/);
    expect(h.deps.readConfig).not.toHaveBeenCalled();
    nothingSent(h);
  });
});

describe('--dry-run', () => {
  test('prints what would be published and what left out, and why', async () => {
    const h = harness({ argv: ['--dry-run'], env: { MEMORY: 'on' } });
    expect(await h.run()).toBe(0);
    const text = h.text();
    expect(text).toMatch(/Dry run: nothing will be sent to Discord/);
    expect(text).toContain('Switches: ENGAGEMENT=off, MEMORY=on');
    expect(text).toContain('Would publish 8 commands:');
    expect(text).toContain('Would leave out 1 command:');
    expect(text).toContain('/engage  needs ENGAGEMENT=on, but ENGAGEMENT is off');
    expect(text).toContain('/memory    needs MEMORY=on: MEMORY is on');
  });

  test('never reads config.json and never touches the network', async () => {
    for (const env of [{}, { ENGAGEMENT: 'on' }, { MEMORY: 'on' }, { ENGAGEMENT: 'on', MEMORY: 'on' }]) {
      for (const extra of [[], ['--all']]) {
        const h = harness({ argv: ['--dry-run', ...extra], env });
        expect(await h.run()).toBe(0);
        expect(h.deps.readConfig).not.toHaveBeenCalled();
        nothingSent(h);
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

  test('names each command by its file name, and the published list is the README\'s for each state', async () => {
    const lists = {
      neither: [{}, ALWAYS],
      engagement: [{ ENGAGEMENT: 'on' }, [...ALWAYS, 'engage', 'quiet']],
      memory: [{ MEMORY: 'on' }, [...ALWAYS, 'memory', 'quiet']],
      both: [{ ENGAGEMENT: 'yes', MEMORY: '1' }, [...ALWAYS, 'engage', 'memory', 'quiet']],
    };
    for (const [, [env, expected]] of Object.entries(lists)) {
      const h = harness({ argv: ['--dry-run'], env });
      await h.run();
      const lines = h.out;
      const start = lines.findIndex((l) => l.startsWith('Would publish'));
      const listed = [];
      for (let i = start + 1; i < lines.length && lines[i].startsWith('  '); i += 1) listed.push(lines[i].trim().split(/\s+/)[0]);
      expect(listed.sort()).toEqual(expected.map((n) => `/${n}`).sort());
    }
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
    expect(h.err.join('\n')).toMatch(/Could not list the commands: ENOENT/);
    nothingSent(h);
  });
});

describe('a real run', () => {
  test('registers only the commands the switches allow, to the global route of the application', async () => {
    const h = harness({ env: { ENGAGEMENT: 'on' } });
    expect(await h.run()).toBe(0);
    expect(h.put).toHaveBeenCalledTimes(1);
    expect(h.put.mock.calls[0][0]).toBe(Routes.applicationCommands(CLIENT_ID));
    expect(bodyNames(h.put)).toEqual([...ALWAYS, 'engage', 'quiet'].sort());
    expect(h.deps.makeRest).toHaveBeenCalledWith(TOKEN);
  });

  test.each([
    ['neither switch', {}, ALWAYS],
    ['MEMORY alone', { MEMORY: 'on' }, [...ALWAYS, 'memory', 'quiet']],
    ['both', { ENGAGEMENT: 'on', MEMORY: 'on' }, [...ALWAYS, 'engage', 'memory', 'quiet']],
  ])('with %s', async (_label, env, expected) => {
    const h = harness({ env });
    expect(await h.run()).toBe(0);
    expect(bodyNames(h.put)).toEqual([...expected].sort());
  });

  test('with --all, registers every command whatever the switches say', async () => {
    const h = harness({ argv: ['--all'], env: {} });
    expect(await h.run()).toBe(0);
    expect(bodyNames(h.put)).toEqual(FILES.map((f) => f.replace(/\.js$/, '')).sort());
  });

  test('loads only the commands it publishes (loading runs the file)', async () => {
    const h = harness({ env: {} });
    await h.run();
    expect(h.deps.loadData.mock.calls.map((c) => c[0]).sort()).toEqual(ALWAYS.map((n) => `${n}.js`).sort());
  });

  test('prints the summary, with what is held back, before it sends anything', async () => {
    const h = harness({ env: { MEMORY: 'on' } });
    await h.run();
    const firstPut = h.events.indexOf('put');
    const summaryAt = h.out.findIndex((l) => l.startsWith('Publishing 8 commands:'));
    expect(summaryAt).toBeGreaterThanOrEqual(0);
    // every line but the last ("Registered ...") is logged before the put
    expect(firstPut).toBeGreaterThan(0);
    expect(h.events.slice(0, firstPut).filter((e) => e === 'log').length).toBe(h.out.length - 1);
    expect(summaryAt).toBeLessThan(h.out.length - 1);
    expect(h.out.join('\n')).toContain('Holding back 1 command:');
    expect(h.out.join('\n')).toContain('/engage  needs ENGAGEMENT=on, but ENGAGEMENT is off');
    expect(h.out[h.out.length - 1]).toBe('Registered 8 global commands.');
  });

  test('shows the name each command has once it is loaded', async () => {
    const h = harness({ loadData: (file) => new SlashCommandBuilder().setName(file === 'ping.js' ? 'pong' : file.replace(/\.js$/, '')).setDescription('x') });
    await h.run();
    expect(h.out.join('\n')).toMatch(/\/pong /);
    expect(h.out.join('\n')).not.toMatch(/\/ping /);
  });

  test('sends the definitions (toJSON), not the builders', async () => {
    const h = harness();
    await h.run();
    for (const entry of h.put.mock.calls[0][1].body) {
      expect(entry).toEqual(expect.objectContaining({ name: expect.any(String), description: expect.any(String) }));
      expect(entry).not.toBeInstanceOf(SlashCommandBuilder);
    }
  });

  test('says when there is no .env', async () => {
    const h = harness({ loadEnv: () => false });
    await h.run();
    expect(h.out.join('\n')).toMatch(/No \.env was found/);
  });

  test('refuses to replace the whole set with an empty one, and reads no config', async () => {
    const h = harness({ listFiles: () => [] });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(/no command to publish/);
    expect(h.deps.readConfig).not.toHaveBeenCalled();
    nothingSent(h);
  });

  test('a file that is not a command stops the run before anything is sent', async () => {
    const h = harness({ loadData: () => { throw new Error('commands/ping.js has no "data" (a SlashCommandBuilder), so it cannot be registered'); } });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(/Could not read the commands: commands\/ping\.js has no "data".*Nothing was sent/);
    nothingSent(h);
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

  test('a missing config.json is refused with a clear message, and nothing is sent', async () => {
    const h = harness({ readConfig: () => { throw Object.assign(new Error(`Cannot find module '/x/config.json'`), { code: 'MODULE_NOT_FOUND' }); } });
    expect(await h.run()).toBe(1);
    expect(h.err.join('\n')).toMatch(/config\.json was not found.*Nothing was sent/);
    nothingSent(h);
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
    const ok = harness({ env: { ENGAGEMENT: 'on', MEMORY: 'on' } });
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

  test('copes with an error that is not an Error, or has no message', async () => {
    for (const thrown of ['plain text', undefined, {}, new Error('')]) {
      const h = harness({ makeRest: () => ({ put: async () => { throw thrown; } }) });
      expect(await h.run()).toBe(1);
      expect(h.err.join('\n')).toMatch(/Discord did not accept the commands: \S/);
    }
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
      expect(() => readCredentials(require('../deploy-commands').defaults.loadConfig)).toThrow(/config\.json was not found/);
    });
    jest.dontMock('../config.json');
  });

  test('loadEnvFile loads .env with dotenv, from beside the script, quietly, and says whether one was there', () => {
    // Run from some other folder: the .env that counts is still the one beside the script, not one in the working folder.
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(require('os').tmpdir());
    try {
      for (const [result, expected] of [[{ parsed: {} }, true], [{ error: new Error('ENOENT') }, false]]) {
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

  test('createRest makes a REST client with the token set', () => {
    const rest = defaults.createRest(TOKEN);
    expect(rest).toBeInstanceOf(REST);
    expect(typeof rest.put).toBe('function');
  });

  test('a dry run with the real readers and no config.json: lists the real folder, sends nothing', async () => {
    const out = [];
    const code = await main({ argv: ['--dry-run'], env: { ENGAGEMENT: 'on' }, loadEnv: () => true, log: (l) => out.push(l), logError: (l) => out.push(l) });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('Would publish 8 commands:');
    expect(out.join('\n')).toContain('/memory  needs MEMORY=on, but MEMORY is off');
  });
});
