'use strict';

const fs = require('fs');
const path = require('path');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');
const commandSet = require('../commandSet');

const { ENGAGEMENT, MEMORY, COMMAND_SWITCHES, readSwitches, planCommands, describePlan } = commandSet;

const COMMANDS_DIR = path.join(__dirname, '..', 'commands');
const FILES = fs.readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.js')).sort();
const names = (items) => items.map((i) => (typeof i === 'string' ? i : i.file).replace(/\.js$/, ''));

// What the README promises, written out by hand (not read back from the table under test):
// the command names that are published for each state of the two switches.
const ALWAYS = ['daily', 'forgetme', 'library', 'mymemory', 'ping', 'quote'];
const EXPECTED = {
  neither: [...ALWAYS],
  engagementOnly: [...ALWAYS, 'engage', 'quiet'],
  memoryOnly: [...ALWAYS, 'memory', 'quiet'],
  both: [...ALWAYS, 'engage', 'memory', 'quiet'],
};
const sorted = (list) => [...list].sort();

const ENV = {
  neither: {},
  engagementOnly: { ENGAGEMENT: 'on' },
  memoryOnly: { MEMORY: 'on' },
  both: { ENGAGEMENT: 'on', MEMORY: 'on' },
};

describe('the table of which command needs which switch', () => {
  test('the scan sees the commands it is meant to guard (so an empty folder cannot pass)', () => {
    expect(FILES).toEqual(expect.arrayContaining(['engage.js', 'quiet.js', 'memory.js', 'mymemory.js', 'forgetme.js', 'ping.js']));
    expect(FILES.length).toBe(9);
  });

  test('every file in commands/ is listed, and nothing that is not there is listed', () => {
    // Adding a command must force the decision of whether it needs a switch.
    expect(Object.keys(COMMAND_SWITCHES).sort()).toEqual(FILES);
  });

  test('each entry names only switches that exist, and no switch twice', () => {
    for (const [file, needs] of Object.entries(COMMAND_SWITCHES)) {
      expect(Array.isArray(needs)).toBe(true);
      expect(new Set(needs).size).toBe(needs.length);
      for (const name of needs) expect([ENGAGEMENT, MEMORY]).toContain(name);
      expect(file.endsWith('.js')).toBe(true);
    }
  });

  test('the table cannot be changed from outside', () => {
    expect(Object.isFrozen(COMMAND_SWITCHES)).toBe(true);
    expect(Object.values(COMMAND_SWITCHES).every((needs) => Object.isFrozen(needs))).toBe(true);
  });

  test('each command file declares the name its file name says (the dry run shows files by file name)', () => {
    for (const file of FILES) {
      const source = fs.readFileSync(path.join(COMMANDS_DIR, file), 'utf8');
      expect(source).toContain(`.setName('${file.replace(/\.js$/, '')}')`);
    }
  });
});

describe('which commands are published', () => {
  test.each(Object.keys(EXPECTED))('switches: %s', (state) => {
    const plan = planCommands(FILES, ENV[state]);
    expect(sorted(names(plan.publish))).toEqual(sorted(EXPECTED[state]));
    expect(sorted(names(plan.held))).toEqual(sorted(names(FILES).filter((n) => !EXPECTED[state].includes(n))));
  });

  test('with both switches off, the engagement and memory admin commands and /quiet are not published', () => {
    const published = names(planCommands(FILES, {}).publish);
    for (const hidden of ['engage', 'memory', 'quiet']) expect(published).not.toContain(hidden);
  });

  test('/engage follows ENGAGEMENT alone, and /memory follows MEMORY alone', () => {
    expect(names(planCommands(FILES, { ENGAGEMENT: 'on' }).publish)).toContain('engage');
    expect(names(planCommands(FILES, { ENGAGEMENT: 'on' }).publish)).not.toContain('memory');
    expect(names(planCommands(FILES, { MEMORY: 'on' }).publish)).toContain('memory');
    expect(names(planCommands(FILES, { MEMORY: 'on' }).publish)).not.toContain('engage');
  });

  test('/quiet serves both features: either switch is enough', () => {
    expect(names(planCommands(FILES, { ENGAGEMENT: 'on' }).publish)).toContain('quiet');
    expect(names(planCommands(FILES, { MEMORY: 'on' }).publish)).toContain('quiet');
    expect(names(planCommands(FILES, {}).publish)).not.toContain('quiet');
  });

  test('/mymemory and /forgetme are published whatever the switches say: nobody is locked out of their own data', () => {
    for (const state of Object.keys(ENV)) {
      const published = names(planCommands(FILES, ENV[state]).publish);
      expect(published).toContain('mymemory');
      expect(published).toContain('forgetme');
    }
  });

  test('a command that needs no switch is published in every state', () => {
    for (const state of Object.keys(ENV)) {
      const published = names(planCommands(FILES, ENV[state]).publish);
      for (const always of ['daily', 'library', 'ping', 'quote']) expect(published).toContain(always);
    }
  });

  test('a command that is not in the table is published, and says so (adding one is flagged by the table test above)', () => {
    const plan = planCommands(['brand-new.js'], {});
    expect(names(plan.publish)).toEqual(['brand-new']);
    expect(plan.decisions[0].reason).toMatch(/not listed/);
    // ...and a name that is only an Object prototype key is not mistaken for a listed one.
    expect(names(planCommands(['constructor', '__proto__', 'toString'], {}).publish)).toEqual(['constructor', '__proto__', 'toString']);
  });
});

describe('how the switches are read (as the bot reads them)', () => {
  const VALUES = ['on', 'ON', ' On ', 'yes', 'YES', '1', 'true', 'TRUE', 'off', 'OFF', '0', 'false', 'no', '', '  ', 'enabled', 'onn', 'y', undefined, null, 1, true];

  test.each(VALUES.map((v) => [JSON.stringify(v) ?? 'undefined', v]))('ENGAGEMENT=%s is on exactly when engagement.isEnabled says so', (_label, value) => {
    const published = names(planCommands(FILES, { ENGAGEMENT: value }).publish);
    expect(published.includes('engage')).toBe(engagement.isEnabled({ ENGAGEMENT: value }));
    expect(published.includes('memory')).toBe(false);
  });

  test.each(VALUES.map((v) => [JSON.stringify(v) ?? 'undefined', v]))('MEMORY=%s is on exactly when memoryStore.isEnabled says so', (_label, value) => {
    const published = names(planCommands(FILES, { MEMORY: value }).publish);
    expect(published.includes('memory')).toBe(memoryStore.isEnabled({ MEMORY: value }));
    expect(published.includes('engage')).toBe(false);
  });

  test('the spellings the README documents are on, and a near miss is not', () => {
    for (const on of ['on', 'ON', ' on ', '1', 'true', 'yes']) {
      expect(readSwitches({ ENGAGEMENT: on, MEMORY: on })).toEqual({ ENGAGEMENT: true, MEMORY: true });
    }
    for (const off of ['', 'off', '0', 'false', 'no', 'enabled', 'onn']) {
      expect(readSwitches({ ENGAGEMENT: off, MEMORY: off })).toEqual({ ENGAGEMENT: false, MEMORY: false });
    }
  });

  test('it reads the environment it is given, and the process environment only when it is given none', () => {
    const saved = { e: process.env.ENGAGEMENT, m: process.env.MEMORY };
    try {
      process.env.ENGAGEMENT = 'on';
      process.env.MEMORY = 'on';
      expect(names(planCommands(FILES, {}).publish)).not.toContain('engage');            // the one passed in wins
      process.env.ENGAGEMENT = 'off';
      process.env.MEMORY = 'off';
      expect(names(planCommands(FILES, { ENGAGEMENT: 'on' }).publish)).toContain('engage');
      process.env.ENGAGEMENT = 'on';
      expect(names(planCommands(FILES).publish)).toContain('engage');                    // none passed: process.env
      expect(names(planCommands(FILES).publish)).not.toContain('memory');
    } finally {
      for (const [key, value] of [['ENGAGEMENT', saved.e], ['MEMORY', saved.m]]) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});

describe('--all', () => {
  test('publishes every command whatever the switches say', () => {
    for (const state of Object.keys(ENV)) {
      const plan = planCommands(FILES, ENV[state], { all: true });
      expect(sorted(names(plan.publish))).toEqual(sorted(names(FILES)));
      expect(plan.held).toEqual([]);
    }
  });

  test('says which commands only --all published, and why, and leaves the others as they were', () => {
    const plan = planCommands(FILES, {}, { all: true });
    const reason = (name) => plan.decisions.find((d) => d.file === `${name}.js`).reason;
    for (const forced of ['engage', 'memory', 'quiet']) expect(reason(forced)).toMatch(/published because of --all \(needs .*=on/);
    expect(reason('ping')).toBe('needs no switch');
    const normal = planCommands(FILES, { ENGAGEMENT: 'on' }, { all: true });
    expect(normal.decisions.find((d) => d.file === 'engage.js').reason).not.toMatch(/--all/);
    expect(normal.decisions.find((d) => d.file === 'memory.js').reason).toMatch(/--all/);
  });

  test('is off unless asked for', () => {
    expect(planCommands(FILES, {}).all).toBe(false);
    expect(planCommands(FILES, {}, {}).held.length).toBeGreaterThan(0);
  });
});

describe('the result', () => {
  test('keeps the objects it was given, in the order given, and carries a reason for each', () => {
    const items = [{ file: 'quiet.js', tag: 1 }, { file: 'ping.js', tag: 2 }, { file: 'memory.js', tag: 3 }, { file: 'engage.js', tag: 4 }];
    const plan = planCommands(items, { ENGAGEMENT: 'on' });
    expect(plan.publish).toEqual([items[0], items[1], items[3]]);
    expect(plan.publish[0]).toBe(items[0]);
    expect(plan.held).toEqual([items[2]]);
    expect(plan.held[0]).toBe(items[2]);
    expect(plan.decisions.map((d) => d.file)).toEqual(['quiet.js', 'ping.js', 'memory.js', 'engage.js']);
    for (const d of plan.decisions) expect(d.reason).toEqual(expect.any(String));
    expect(plan.switches).toEqual({ ENGAGEMENT: true, MEMORY: false });
  });

  test('says what a held command was waiting for', () => {
    const plan = planCommands(['engage.js', 'memory.js', 'quiet.js'], {});
    const reason = (file) => plan.decisions.find((d) => d.file === file).reason;
    expect(reason('engage.js')).toBe('needs ENGAGEMENT=on, but ENGAGEMENT is off');
    expect(reason('memory.js')).toBe('needs MEMORY=on, but MEMORY is off');
    expect(reason('quiet.js')).toBe('needs ENGAGEMENT=on or MEMORY=on, but ENGAGEMENT and MEMORY are off');
  });

  test('says what a published command was waiting for', () => {
    const plan = planCommands(['engage.js', 'quiet.js'], { MEMORY: 'on', ENGAGEMENT: 'on' });
    expect(plan.decisions[0].reason).toBe('needs ENGAGEMENT=on: ENGAGEMENT is on');
    expect(plan.decisions[1].reason).toBe('needs ENGAGEMENT=on or MEMORY=on: ENGAGEMENT and MEMORY are on');
  });

  test('refuses something that is not a file name', () => {
    for (const bad of [undefined, null, 42, {}, { file: '' }, { file: 7 }, '']) {
      expect(() => planCommands([bad], {})).toThrow(TypeError);
    }
  });

  test('an empty list gives an empty plan', () => {
    const plan = planCommands([], {});
    expect(plan.publish).toEqual([]);
    expect(plan.held).toEqual([]);
  });
});

describe('describePlan', () => {
  const items = FILES.map((file) => ({ file, name: file.replace(/\.js$/, '') }));
  /** The command names listed under the heading that starts with `heading`. */
  const under = (lines, heading) => {
    const start = lines.findIndex((l) => l.startsWith(heading));
    if (start === -1) return null;
    const out = [];
    for (let i = start + 1; i < lines.length && lines[i].startsWith('  '); i += 1) out.push(lines[i].trim().split(/\s+/)[0]);
    return out;
  };

  test('lists what is published and what is held back, each with its reason', () => {
    const lines = describePlan(planCommands(items, {}));
    expect(lines[0]).toBe('Switches: ENGAGEMENT=off, MEMORY=off');
    expect(sorted(under(lines, 'Publishing 6 commands:'))).toEqual(sorted(ALWAYS.map((n) => `/${n}`)));
    expect(sorted(under(lines, 'Holding back 3 commands:'))).toEqual(['/engage', '/memory', '/quiet']);
    expect(lines.join('\n')).toContain('/engage  needs ENGAGEMENT=on, but ENGAGEMENT is off');
  });

  test('says "would" when it is a dry run, and not otherwise', () => {
    const plan = planCommands(items, { MEMORY: 'on' });
    const dry = describePlan(plan, { dryRun: true });
    expect(under(dry, 'Would publish 8 commands:')).not.toBeNull();
    expect(under(dry, 'Would leave out 1 command:')).toEqual(['/engage']);
    expect(dry.join('\n')).not.toMatch(/Publishing|Holding back/);
    const real = describePlan(plan);
    expect(under(real, 'Publishing 8 commands:')).not.toBeNull();
    expect(under(real, 'Holding back 1 command:')).toEqual(['/engage']);
    expect(real.join('\n')).not.toMatch(/Would/);
  });

  test('has no held-back section when nothing is held back', () => {
    const lines = describePlan(planCommands(items, ENV.both));
    expect(lines.join('\n')).not.toMatch(/Holding back|leave out/);
    expect(under(lines, 'Publishing 9 commands:')).toHaveLength(9);
  });

  test('says that the whole set is replaced, so a held-back command that is registered now disappears', () => {
    for (const dryRun of [true, false]) {
      expect(describePlan(planCommands(items, {}), { dryRun }).join('\n')).toMatch(/replaces the whole set of global commands.*removed from every server/);
    }
  });

  test('says when --all is in force', () => {
    expect(describePlan(planCommands(items, {}, { all: true }))[0]).toMatch(/^Switches: ENGAGEMENT=off, MEMORY=off \(--all/);
    expect(describePlan(planCommands(items, {}))[0]).not.toMatch(/--all/);
  });

  test('shows the file name when a command has no name yet', () => {
    const lines = describePlan(planCommands(['ping.js'], {}));
    expect(under(lines, 'Publishing 1 command:')).toEqual(['ping.js']);
  });
});
