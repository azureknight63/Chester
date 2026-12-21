'use strict';

const fs = require('fs');
const path = require('path');
const engagement = require('../engagement');
const memoryStore = require('../memoryStore');
const commandSet = require('../commandSet');

const { ENGAGEMENT, MEMORY, COMMAND_SWITCHES, readSwitches, declaresAnySwitch, planCommands, describePlan } = commandSet;

const COMMANDS_DIR = path.join(__dirname, '..', 'commands');
const FILES = fs.readdirSync(COMMANDS_DIR).filter((f) => f.endsWith('.js')).sort();
const stem = (file) => file.replace(/\.js$/, '');
const names = (items) => items.map((i) => stem(typeof i === 'string' ? i : i.file));
const sorted = (list) => [...list].sort();

// The states of the two switches, as the list of those that are on, and as an environment.
const STATES = { neither: [], engagementOnly: [ENGAGEMENT], memoryOnly: [MEMORY], both: [ENGAGEMENT, MEMORY] };
const ENV = Object.fromEntries(Object.entries(STATES).map(([state, on]) => [state, Object.fromEntries(on.map((name) => [name, 'on']))]));

// What each state publishes, worked out from the table (COMMAND_SWITCHES) by the plainest rule: a command that lists no
// switch is always published, one that lists switches when any of them is on. Not read back from planCommands.
const publishedIn = (on) => FILES.filter((file) => COMMAND_SWITCHES[file].length === 0 || COMMAND_SWITCHES[file].some((name) => on.includes(name))).map(stem);
const heldIn = (on) => FILES.map(stem).filter((name) => !publishedIn(on).includes(name));
const ALWAYS = publishedIn([]);

// The policy, stated on its own (the README says the same): what member data there is, and the way to see and delete
// it, outlive the MEMORY switch, so these three are published whatever the switches say. Only /engage and /quiet are ever left out.
const DATA_COMMANDS = ['forgetme', 'memory', 'mymemory'];
const GATED = ['engage', 'quiet'];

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
      expect(source).toContain(`.setName('${stem(file)}')`);
    }
  });

  test('the data commands list no switch, and only /engage and /quiet list one', () => {
    for (const name of DATA_COMMANDS) expect(COMMAND_SWITCHES[`${name}.js`]).toEqual([]);
    expect(COMMAND_SWITCHES['engage.js']).toEqual([ENGAGEMENT]);
    expect(sorted(COMMAND_SWITCHES['quiet.js'])).toEqual(sorted([ENGAGEMENT, MEMORY]));
    expect(FILES.filter((file) => COMMAND_SWITCHES[file].length > 0).map(stem)).toEqual(GATED);
  });
});

describe('what the module exports', () => {
  test('exactly this, so a rename or a stray export is noticed', () => {
    expect(Object.keys(commandSet).sort()).toEqual(['COMMAND_SWITCHES', 'ENGAGEMENT', 'MEMORY', 'declaresAnySwitch', 'describePlan', 'planCommands', 'readSwitches']);
  });
});

describe('which commands are published', () => {
  test.each(Object.keys(STATES))('switches: %s', (state) => {
    const plan = planCommands(FILES, ENV[state]);
    expect(sorted(names(plan.publish))).toEqual(sorted(publishedIn(STATES[state])));
    expect(sorted(names(plan.held))).toEqual(sorted(heldIn(STATES[state])));
  });

  test('with both switches off, only /engage and /quiet are left out: 7 are published and 2 held', () => {
    const plan = planCommands(FILES, {});
    expect(sorted(names(plan.held))).toEqual(sorted(GATED));
    expect(plan.publish).toHaveLength(FILES.length - GATED.length);
    expect(plan.publish).toHaveLength(ALWAYS.length);
    expect(plan.held).toHaveLength(GATED.length);
  });

  test('/engage follows ENGAGEMENT alone, and MEMORY has no say over it', () => {
    expect(names(planCommands(FILES, { ENGAGEMENT: 'on' }).publish)).toContain('engage');
    expect(names(planCommands(FILES, { MEMORY: 'on' }).publish)).not.toContain('engage');
    expect(names(planCommands(FILES, {}).publish)).not.toContain('engage');
  });

  test('/quiet serves both features: either switch is enough', () => {
    expect(names(planCommands(FILES, { ENGAGEMENT: 'on' }).publish)).toContain('quiet');
    expect(names(planCommands(FILES, { MEMORY: 'on' }).publish)).toContain('quiet');
    expect(names(planCommands(FILES, {}).publish)).not.toContain('quiet');
  });

  test('/memory, /mymemory and /forgetme are published whatever the switches say: nobody is locked out of their own data, and an admin can clear what is left', () => {
    for (const state of Object.keys(ENV)) {
      const published = names(planCommands(FILES, ENV[state]).publish);
      for (const name of DATA_COMMANDS) expect(published).toContain(name);
    }
    // ...even with MEMORY off, which is when the leftover files are all that remains of the feature
    const reason = planCommands(FILES, { ENGAGEMENT: 'on' }).decisions.find((d) => d.file === 'memory.js').reason;
    expect(reason).toBe('needs no switch');
  });

  test('a command that needs no switch is published in every state', () => {
    for (const state of Object.keys(ENV)) {
      const published = names(planCommands(FILES, ENV[state]).publish);
      for (const always of ALWAYS) expect(published).toContain(always);
    }
    expect(ALWAYS).toEqual(expect.arrayContaining(['daily', 'library', 'ping', 'quote']));
  });
});

describe('a command file that is not in the table', () => {
  const UNLISTED_REASON = 'not listed in commandSet.js; add it there';

  test('is held back, even with every switch on: nobody has said whether it needs one (adding one is also flagged by the table test above)', () => {
    for (const state of Object.keys(ENV)) {
      const plan = planCommands(['brand-new.js', 'ping.js'], ENV[state]);
      expect(names(plan.publish)).toEqual(['ping']);
      expect(names(plan.held)).toEqual(['brand-new']);
      expect(plan.decisions[0]).toMatchObject({ file: 'brand-new.js', publish: false, reason: UNLISTED_REASON });
    }
  });

  test('is not mistaken for a listed one when its name is an Object prototype key', () => {
    const plan = planCommands(['constructor', '__proto__', 'toString', 'hasOwnProperty'], ENV.both);
    expect(plan.publish).toEqual([]);
    expect(plan.held).toEqual(['constructor', '__proto__', 'toString', 'hasOwnProperty']);
  });

  test('is published by --all, which says that it was only because of --all', () => {
    const plan = planCommands(['brand-new.js'], {}, { all: true });
    expect(names(plan.publish)).toEqual(['brand-new']);
    expect(plan.held).toEqual([]);
    expect(plan.decisions[0].reason).toBe(`published because of --all (${UNLISTED_REASON})`);
  });

  test('is shown with its reason in the held-back section of the summary', () => {
    const lines = describePlan(planCommands(['brand-new.js', 'ping.js'], {}));
    expect(lines.join('\n')).toMatch(/Holding back 1 command:\n {2}brand-new\.js {2}not listed in commandSet\.js; add it there/);
    expect(describePlan(planCommands(['brand-new.js'], {}), { dryRun: true }).join('\n')).toContain('Would leave out 1 command:');
  });
});

describe('how the switches are read (as the bot reads them)', () => {
  const VALUES = ['on', 'ON', ' On ', 'yes', 'YES', '1', 'true', 'TRUE', 'off', 'OFF', '0', 'false', 'no', '', '  ', 'enabled', 'onn', 'y', undefined, null, 1, true];

  test.each(VALUES.map((v) => [JSON.stringify(v) ?? 'undefined', v]))('ENGAGEMENT=%s is on exactly when engagement.isEnabled says so', (_label, value) => {
    const published = names(planCommands(FILES, { ENGAGEMENT: value }).publish);
    expect(published.includes('engage')).toBe(engagement.isEnabled({ ENGAGEMENT: value }));
    expect(published.includes('quiet')).toBe(engagement.isEnabled({ ENGAGEMENT: value }));
  });

  test.each(VALUES.map((v) => [JSON.stringify(v) ?? 'undefined', v]))('MEMORY=%s is on exactly when memoryStore.isEnabled says so', (_label, value) => {
    const published = names(planCommands(FILES, { MEMORY: value }).publish);
    expect(published.includes('quiet')).toBe(memoryStore.isEnabled({ MEMORY: value }));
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

  test('both switches are read, each by its own name, and nothing else is', () => {
    expect(Object.keys(readSwitches({}))).toEqual([ENGAGEMENT, MEMORY]);
    expect(readSwitches({ ENGAGEMENT: 'on' })).toEqual({ ENGAGEMENT: true, MEMORY: false });
    expect(readSwitches({ MEMORY: 'on' })).toEqual({ ENGAGEMENT: false, MEMORY: true });
    expect(readSwitches({ OTHER: 'on', ENGAGEMENT_X: 'on' })).toEqual({ ENGAGEMENT: false, MEMORY: false });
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
      expect(planCommands(FILES).switches).toEqual({ ENGAGEMENT: true, MEMORY: false });
      expect(readSwitches()).toEqual({ ENGAGEMENT: true, MEMORY: false });
    } finally {
      for (const [key, value] of [['ENGAGEMENT', saved.e], ['MEMORY', saved.m]]) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});

describe('whether the environment says anything about the switches', () => {
  test('is true when either is set, to anything, on or off', () => {
    for (const env of [{ ENGAGEMENT: 'on' }, { MEMORY: 'on' }, { ENGAGEMENT: 'off' }, { MEMORY: 'false' }, { ENGAGEMENT: '' }, { MEMORY: '0', ENGAGEMENT: 'no' }]) {
      expect(declaresAnySwitch(env)).toBe(true);
    }
  });

  test('is false when neither is there (an undefined value is not there), whatever else is', () => {
    for (const env of [{}, { ENGAGEMENT: undefined }, { MEMORY: undefined, ENGAGEMENT: undefined }, { PATH: '/bin', MEMORY_DIR: 'x', ENGAGEMENT_FILE: 'y' }]) {
      expect(declaresAnySwitch(env)).toBe(false);
    }
  });

  test('reads the process environment when it is given none', () => {
    const saved = { e: process.env.ENGAGEMENT, m: process.env.MEMORY };
    try {
      delete process.env.ENGAGEMENT;
      delete process.env.MEMORY;
      expect(declaresAnySwitch()).toBe(false);
      process.env.MEMORY = 'off';
      expect(declaresAnySwitch()).toBe(true);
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
    const reason = (name, p = plan) => p.decisions.find((d) => d.file === `${name}.js`).reason;
    for (const forced of heldIn([])) expect(reason(forced)).toMatch(/published because of --all \(needs .*=on/);
    for (const name of ALWAYS) expect(reason(name)).toBe('needs no switch');
    // with ENGAGEMENT on, /engage and /quiet need no help; with MEMORY on, /quiet needs none but /engage does
    const engagementOn = planCommands(FILES, { ENGAGEMENT: 'on' }, { all: true });
    expect(reason('engage', engagementOn)).not.toMatch(/--all/);
    expect(reason('quiet', engagementOn)).not.toMatch(/--all/);
    const memoryOn = planCommands(FILES, { MEMORY: 'on' }, { all: true });
    expect(reason('quiet', memoryOn)).not.toMatch(/--all/);
    expect(reason('engage', memoryOn)).toMatch(/--all/);
  });

  test('is off unless asked for', () => {
    expect(planCommands(FILES, {}).all).toBe(false);
    expect(planCommands(FILES, {}, {}).held.length).toBeGreaterThan(0);
  });
});

describe('the result', () => {
  test('keeps the objects it was given, in the order given, and carries a reason for each', () => {
    const items = [{ file: 'quiet.js', tag: 1 }, { file: 'ping.js', tag: 2 }, { file: 'memory.js', tag: 3 }, { file: 'engage.js', tag: 4 }];
    const plan = planCommands(items, { MEMORY: 'on' });
    expect(plan.publish).toEqual([items[0], items[1], items[2]]);
    expect(plan.publish[0]).toBe(items[0]);
    expect(plan.held).toEqual([items[3]]);
    expect(plan.held[0]).toBe(items[3]);
    expect(plan.decisions.map((d) => d.file)).toEqual(['quiet.js', 'ping.js', 'memory.js', 'engage.js']);
    for (const d of plan.decisions) expect(d.reason).toEqual(expect.any(String));
    expect(plan.switches).toEqual({ ENGAGEMENT: false, MEMORY: true });
  });

  test('each decision is the item, its file, whether it is published and why: nothing else', () => {
    const plan = planCommands(['engage.js', 'ping.js', 'brand-new.js'], { ENGAGEMENT: 'on' }, { all: true });
    for (const d of plan.decisions) expect(Object.keys(d).sort()).toEqual(['file', 'item', 'publish', 'reason']);
    expect(plan.decisions.map((d) => d.publish)).toEqual([true, true, true]);
    const held = planCommands(['engage.js', 'ping.js', 'brand-new.js'], {});
    for (const d of held.decisions) expect(Object.keys(d).sort()).toEqual(['file', 'item', 'publish', 'reason']);
    expect(held.decisions.map((d) => d.publish)).toEqual([false, true, false]);
  });

  test('also hands over the decisions split the same way, in the same order, so nothing has to sort them again', () => {
    const items = [{ file: 'quiet.js' }, { file: 'ping.js' }, { file: 'memory.js' }, { file: 'engage.js' }, { file: 'brand-new.js' }];
    const plan = planCommands(items, { MEMORY: 'on' });
    expect(plan.publishDecisions.map((d) => d.file)).toEqual(['quiet.js', 'ping.js', 'memory.js']);
    expect(plan.heldDecisions.map((d) => d.file)).toEqual(['engage.js', 'brand-new.js']);
    expect(plan.publishDecisions.every((d) => d.publish)).toBe(true);
    expect(plan.heldDecisions.some((d) => d.publish)).toBe(false);
    expect(plan.publishDecisions.map((d) => d.item)).toEqual(plan.publish);
    expect(plan.heldDecisions.map((d) => d.item)).toEqual(plan.held);
    expect(plan.publishDecisions.length + plan.heldDecisions.length).toBe(plan.decisions.length);
    for (const d of plan.decisions) expect(plan.decisions).toContain(d);
    expect(plan.publishDecisions[0]).toBe(plan.decisions[0]);   // the same objects, not copies
  });

  test('says what a held command was waiting for', () => {
    const plan = planCommands(['engage.js', 'memory.js', 'quiet.js'], {});
    const reason = (file) => plan.decisions.find((d) => d.file === file).reason;
    expect(reason('engage.js')).toBe('needs ENGAGEMENT=on, but ENGAGEMENT is off');
    expect(reason('memory.js')).toBe('needs no switch');
    expect(reason('quiet.js')).toBe('needs ENGAGEMENT=on or MEMORY=on, but ENGAGEMENT and MEMORY are off');
    expect(names(plan.held)).toEqual(['engage', 'quiet']);
  });

  test('says what a published command was waiting for', () => {
    const plan = planCommands(['engage.js', 'quiet.js'], { MEMORY: 'on', ENGAGEMENT: 'on' });
    expect(plan.decisions[0].reason).toBe('needs ENGAGEMENT=on: ENGAGEMENT is on');
    expect(plan.decisions[1].reason).toBe('needs ENGAGEMENT=on or MEMORY=on: ENGAGEMENT and MEMORY are on');
    const one = planCommands(['quiet.js'], { MEMORY: 'on' });
    expect(one.decisions[0].reason).toBe('needs ENGAGEMENT=on or MEMORY=on: MEMORY is on');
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
    expect(plan.publishDecisions).toEqual([]);
    expect(plan.heldDecisions).toEqual([]);
  });
});

describe('describePlan', () => {
  const items = FILES.map((file) => ({ file, name: stem(file) }));
  /** What the loaded files would call themselves: file -> name, here the file name without ".js". */
  const nameMap = new Map(FILES.map((file) => [file, stem(file)]));
  const nameOf = { names: nameMap };
  /** The command names listed under the heading that starts with `heading`. */
  const under = (lines, heading) => {
    const start = lines.findIndex((l) => l.startsWith(heading));
    if (start === -1) return null;
    const out = [];
    for (let i = start + 1; i < lines.length && lines[i].startsWith('  '); i += 1) out.push(lines[i].trim().split(/\s+/)[0]);
    return out;
  };
  const slashed = (list) => list.map((n) => `/${n}`);

  test('lists what is published and what is held back, each with its reason', () => {
    const lines = describePlan(planCommands(items, {}), nameOf);
    expect(lines[0]).toBe('Switches: ENGAGEMENT=off, MEMORY=off');
    expect(sorted(under(lines, `Publishing ${ALWAYS.length} commands:`))).toEqual(sorted(slashed(ALWAYS)));
    expect(sorted(under(lines, `Holding back ${GATED.length} commands:`))).toEqual(sorted(slashed(GATED)));
    expect(lines.join('\n')).toContain('/engage  needs ENGAGEMENT=on, but ENGAGEMENT is off');
  });

  test('says "would" when it is a dry run, and not otherwise', () => {
    const plan = planCommands(items, { MEMORY: 'on' });
    const published = publishedIn([MEMORY]).length;
    const held = slashed(heldIn([MEMORY]));
    const dry = describePlan(plan, { dryRun: true, ...nameOf });
    expect(under(dry, `Would publish ${published} commands:`)).not.toBeNull();
    expect(under(dry, `Would leave out ${held.length} command${held.length === 1 ? '' : 's'}:`)).toEqual(held);
    expect(dry.join('\n')).not.toMatch(/Publishing|Holding back/);
    const real = describePlan(plan, nameOf);
    expect(under(real, `Publishing ${published} commands:`)).not.toBeNull();
    expect(under(real, `Holding back ${held.length} command${held.length === 1 ? '' : 's'}:`)).toEqual(held);
    expect(real.join('\n')).not.toMatch(/Would/);
  });

  test('has no held-back section when nothing is held back', () => {
    const lines = describePlan(planCommands(items, ENV.both), nameOf);
    expect(lines.join('\n')).not.toMatch(/Holding back|leave out/);
    expect(under(lines, `Publishing ${FILES.length} commands:`)).toHaveLength(FILES.length);
    const dry = describePlan(planCommands(items, ENV.both), { dryRun: true, ...nameOf });
    expect(dry.join('\n')).not.toMatch(/Holding back|leave out/);
  });

  test('has no published section when nothing is published, and still says what is replaced', () => {
    const lines = describePlan(planCommands(['engage.js', 'quiet.js'], {}), nameOf);
    expect(lines.join('\n')).not.toMatch(/Publishing/);
    expect(under(lines, 'Holding back 2 commands:')).toEqual(['/engage', '/quiet']);
    expect(lines[lines.length - 1]).toMatch(/replaces the whole set of global commands/);
  });

  test('says that the whole set is replaced, so a held-back command that is registered now disappears', () => {
    for (const dryRun of [true, false]) {
      expect(describePlan(planCommands(items, {}), { dryRun, ...nameOf }).join('\n')).toMatch(/replaces the whole set of global commands.*removed from every server/);
    }
  });

  test('says when --all is in force', () => {
    expect(describePlan(planCommands(items, {}, { all: true }), nameOf)[0]).toMatch(/^Switches: ENGAGEMENT=off, MEMORY=off \(--all/);
    expect(describePlan(planCommands(items, {}), nameOf)[0]).not.toMatch(/--all/);
  });

  test('names the switches by what the module reads: each state of each, in the order they are read', () => {
    for (const [state, on] of Object.entries(STATES)) {
      const first = describePlan(planCommands(FILES, ENV[state]))[0];
      expect(first).toBe(`Switches: ENGAGEMENT=${on.includes(ENGAGEMENT) ? 'on' : 'off'}, MEMORY=${on.includes(MEMORY) ? 'on' : 'off'}`);
    }
  });

  test('shows the file name when a command has no name yet', () => {
    const lines = describePlan(planCommands(['ping.js'], {}));
    expect(under(lines, 'Publishing 1 command:')).toEqual(['ping.js']);
  });

  test('shows the name it was given for a file, with a slash, and the file name for one it was not given', () => {
    const lines = describePlan(planCommands(['ping.js', 'daily.js'], {}), { names: new Map([['ping.js', 'pong']]) });
    expect(under(lines, 'Publishing 2 commands:')).toEqual(['/pong', 'daily.js']);
  });

  test('takes names only from the map: a "name" an item happens to carry is not read', () => {
    const plan = planCommands([{ file: 'ping.js', name: 'wrong' }], {});
    expect(under(describePlan(plan), 'Publishing 1 command:')).toEqual(['ping.js']);
    expect(under(describePlan(plan, { names: new Map([['ping.js', 'right']]) }), 'Publishing 1 command:')).toEqual(['/right']);
  });

  test('lines the reasons up, whatever the width of the labels', () => {
    const lines = describePlan(planCommands(['ping.js', 'engage.js'], {}), { names: new Map([['ping.js', 'ping'], ['engage.js', 'engage']]) });
    expect(lines).toContain('  /ping  needs no switch');
    expect(lines).toContain('  /engage  needs ENGAGEMENT=on, but ENGAGEMENT is off');
    const mixed = describePlan(planCommands(['ping.js', 'memory.js'], {}), { names: new Map([['ping.js', 'ping']]) });
    expect(mixed).toContain('  /ping      needs no switch');
    expect(mixed).toContain('  memory.js  needs no switch');
  });

  test('does not change the plan it describes', () => {
    const plan = planCommands(items, { MEMORY: 'on' });
    const before = JSON.stringify(plan);
    describePlan(plan, { dryRun: true, ...nameOf });
    describePlan(plan, nameOf);
    expect(JSON.stringify(plan)).toBe(before);
    expect(nameMap.size).toBe(FILES.length);
  });
});
