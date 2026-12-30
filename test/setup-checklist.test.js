'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cli = require('../bin/cli.js');
const engine = require('../bin/engine.js');
const { setupFacts } = require('../bin/doctor-facts.js');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const run = (cwd, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
const read = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

function installed(t, ...args) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = run(root, 'install', '--repo', '--env', 'opencode', ...args);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return root;
}

const config = '.opencode/opencode.jsonc';
function editCommands(root, edit) {
  const text = fs.readFileSync(path.join(root, config), 'utf8');
  const value = require('../bin/v7-setup.js').parseJsonc(text);
  assert.ok(value);
  const names = require('../bin/opencode-commands.js').values(text);
  const commands = Object.fromEntries(Object.entries(names).map(([name, raw]) => [name, JSON.parse(raw)]));
  edit(commands);
  put(root, config, JSON.stringify({ commands }));
}

test('shipped OpenCode commands that no settings define are named; turned off, retired and file commands are not', (t) => {
  const root = installed(t);
  assert.deepEqual(setupFacts(root).absent, undefined);
  editCommands(root, (commands) => {
    delete commands['nitm:review'];
    delete commands['nitm:plan'];
    delete commands['nitm:tasks'];
    commands['nitm:specify'] = null;
  });
  put(root, '.opencode/commands/plan.md', 'Plan.\n');
  put(root, '.nitm/retired.json', JSON.stringify({ retired: [{ path: '.opencode/commands/tasks.md', reason: 'unused', date: '2026-01-01' }] }));
  assert.deepEqual(setupFacts(root).absent, ['nitm:review']);
  assert.equal(setupFacts(root, { env: 'claude' }).absent, undefined);
});

test('project mode sees a global command without reading unrelated OpenCode files', (t) => {
  const root = installed(t), global = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-global-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = global;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    fs.rmSync(global, { recursive: true, force: true });
  });
  editCommands(root, (commands) => { delete commands['nitm:review']; });
  put(global, 'opencode/opencode.json', '{"commands":{"nitm:review":{"template":"review"}}}');
  put(global, 'opencode/node_modules/unrelated/package.json', 'not JSON');
  assert.equal(setupFacts(root).absent, undefined);
});

test('Factory is checked unless it is excluded or retired', (t) => {
  assert.equal(setupFacts(installed(t)).factory.requested, true);
  assert.equal(setupFacts(installed(t, '--exclude', 'factory')).factory.requested, false);
  const root = installed(t);
  put(root, '.nitm/retired.json', JSON.stringify({ retired: [{ path: '.agents/skills/factory', reason: 'unused', date: '2026-01-01' }] }));
  assert.equal(setupFacts(root).factory.requested, false);
});

test('the OpenCode version reaches the check when the runtime plugin is expected', { skip: process.platform === 'win32' }, (t) => {
  const root = installed(t);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-opencode-'));
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; fs.rmSync(bin, { recursive: true, force: true }); });
  const packageDir = 'node_modules/@opencode/cli';
  put(bin, `${packageDir}/package.json`, JSON.stringify({ name: '@opencode/cli', version: '2.3.4', bin: { opencode: 'bin/cli' } }));
  const ran = path.join(bin, 'ran');
  put(bin, `${packageDir}/bin/cli`, `#!/bin/sh\ntouch '${ran}'\necho 2.3.4\n`);
  fs.chmodSync(path.join(bin, packageDir, 'bin/cli'), 0o755);
  fs.symlinkSync(`${packageDir}/bin/cli`, path.join(bin, 'opencode'));
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  assert.equal(setupFacts(root).hooks.opencode, null);
  put(root, '.nitm/toolkit.json', JSON.stringify({ exclude: [], only: [], setupPluginHosts: ['opencode'] }));
  assert.equal(setupFacts(root).hooks.opencode, '2.3.4');
  assert.equal(fs.existsSync(ran), false);
  fs.unlinkSync(path.join(bin, packageDir, 'package.json'));
  assert.equal(setupFacts(root).hooks.opencode, null);
});

test('not-needed is stored beside other settings, survives patch and can be undone', (t) => {
  const root = installed(t);
  put(root, '.nitm/toolkit.json', JSON.stringify({ exclude: [], only: [], mine: { keep: 1 } }));
  assert.equal(run(root, 'not-needed', 'design.guide').status, 0);
  assert.equal(run(root, 'not-needed', 'deploy.guide').status, 0);
  assert.equal(run(root, 'patch', '--env', 'opencode').status, 0);
  assert.equal(run(root, 'hooks', 'off').status, 0);
  let saved = read(root, '.nitm/toolkit.json');
  assert.deepEqual(saved.notNeeded, ['deploy.guide', 'design.guide']);
  assert.deepEqual(saved.mine, { keep: 1 });
  assert.equal(run(root, 'not-needed', 'deploy.guide', '--undo').status, 0);
  assert.equal(run(root, 'not-needed', 'design.guide', '--undo').status, 0);
  saved = read(root, '.nitm/toolkit.json');
  assert.equal(saved.notNeeded, undefined);
  assert.deepEqual(saved.mine, { keep: 1 });
});

test('doctor names placeholderDocs excluded by exact path after patch and other settings writes', (t) => {
  const root = installed(t);
  const config = '.nitm/toolkit.json';
  const existing = ['README.md', '.claude/prompt-snippets/plan.md'];
  const placeholderDocs = [...existing, 'docs/from-another-branch.md'];
  for (const rel of [...existing, 'AGENTS.md']) {
    put(root, rel, 'Project value: {{UNFILLED_DOC_VALUE}}\n');
  }
  put(root, config, JSON.stringify({ exclude: [], only: [], placeholderDocs }));
  for (const args of [['patch', '--only', 'claude,opencode'], ['not-needed', 'design.guide'], ['hooks', 'off']]) {
    const result = run(root, ...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(read(root, config).placeholderDocs, placeholderDocs, args[0]);
  }
  const { stdout } = run(root, 'doctor');
  const findings = setupFacts(root).files.placeholders.filter(({ name }) => name === 'UNFILLED_DOC_VALUE');
  assert.deepEqual(findings, [{ path: 'AGENTS.md', name: 'UNFILLED_DOC_VALUE' }]);
  const excluded = stdout.split('\n').find((line) => line.includes('Placeholder scan excludes configured paths:')) || '';
  for (const rel of existing) {
    assert.ok(excluded.includes(rel), `doctor should name the excluded file ${rel} on that line`);
    assert.ok(!stdout.includes(`{{UNFILLED_DOC_VALUE}} in ${rel}`), rel);
  }
});

test('not-needed refuses every other check and never overwrites a damaged file', (t) => {
  const root = installed(t);
  for (const args of [['version.major'], ['entry.missing'], [], ['design.guide', 'deploy.guide']]) {
    assert.equal(run(root, 'not-needed', ...args).status, 1, args.join(' '));
  }
  put(root, '.nitm/toolkit.json', '{"exclude":[');
  assert.equal(run(root, 'not-needed', 'design.guide').status, 1);
  assert.equal(fs.readFileSync(path.join(root, '.nitm/toolkit.json'), 'utf8'), '{"exclude":[');
  for (const malformed of ['{"notNeeded":[42]}', '{"notNeeded":["version.major"]}']) {
    put(root, '.nitm/toolkit.json', malformed);
    assert.equal(run(root, 'not-needed', 'design.guide').status, 1);
    assert.equal(fs.readFileSync(path.join(root, '.nitm/toolkit.json'), 'utf8'), malformed);
  }
});

test('the app marks through the parent with the same writer, and gets fresh facts', async (t) => {
  const root = installed(t);
  const { EventEmitter } = require('node:events');
  const { setupFactsLink } = require('../bin/setup-facts-link.js');
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  const lines = [];
  let heard = () => {};
  child.stdin = { write: (text) => { lines.push(JSON.parse(text)); heard(); } };
  const link = setupFactsLink(child, { root, onLine: () => {}, onError: () => {}, facts: () => ({ ok: true }) });
  t.after(() => link.close());
  link.hello();
  assert.ok(lines[0].ops.includes('setup.mark'));
  const ask = (id, mark) => new Promise((resolve) => {
    heard = () => resolve(lines.at(-1));
    child.stdout.emit('data', `${JSON.stringify({ v: 1, type: 'request', id, op: 'setup.mark', mark })}\n`);
  });
  let reply = await ask('a'.repeat(32), { id: 'design.guide', notNeeded: true });
  assert.equal(reply.ok, true);
  assert.deepEqual(read(root, '.nitm/toolkit.json').notNeeded, ['design.guide']);
  reply = await ask('b'.repeat(32), { id: 'version.major', notNeeded: true });
  assert.equal(reply.ok, false);
  put(root, '.nitm/toolkit.json', '[');
  reply = await ask('c'.repeat(32), { id: 'design.guide', notNeeded: false });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'refused');
});

test('a mark stays saved when the helper cannot refresh facts', async (t) => {
  const { EventEmitter } = require('node:events');
  const { setupFactsLink } = require('../bin/setup-facts-link.js');
  for (const facts of [() => { throw Error('facts failed'); }, () => new Promise((resolve) => setTimeout(resolve, 10000))]) {
    const root = installed(t);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    let hear;
    child.stdin = { write: (text) => { if (hear) hear(JSON.parse(text)); } };
    const link = setupFactsLink(child, { root, facts, onLine() {}, onError() {}, timeout: 3000 }); // a cold worker needs time to save on Windows
    t.after(() => link.close());
    link.hello();
    const reply = await new Promise((resolve) => {
      hear = resolve;
      child.stdout.emit('data', `${JSON.stringify({ v: 1, type: 'request', id: 'a'.repeat(32), op: 'setup.mark',
        mark: { id: 'design.guide', notNeeded: true } })}\n`);
    });
    assert.equal(reply.saved, true);
    assert.equal(reply.ok, false);
    assert.deepEqual(read(root, '.nitm/toolkit.json').notNeeded, ['design.guide']);
  }
});

test('doctor says each finding once', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-once-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(root, 'AGENTS.md', '# {{PROJECT_NAME}}\n');
  const saved = { resolveEngine: engine.resolveEngine, runEngine: engine.runEngine, log: console.log };
  const output = [];
  const gaps = [
    { id: 'files.placeholders', level: 'blocker', title: 'Some placeholders aren’t filled in', prompt: 'Find each unfilled placeholder’s value in project files or ask for it' },
    { id: 'files.undecided', level: 'suggestion', title: 'Choose whether some optional parts apply', prompt: 'Ask which optional parts apply.' },
    { id: 'files.wrappers', level: 'suggestion', title: 'Some tool files hold their own copy of shared text', prompt: 'Move shared text to the snippet.' },
    { id: 'files.missing', level: 'blocker', title: 'Files this project needs are missing', prompt: 'Preview patch with --dry-run.' },
  ];
  t.after(() => { Object.assign(engine, { resolveEngine: saved.resolveEngine, runEngine: saved.runEngine }); console.log = saved.log; });
  engine.resolveEngine = () => ({ status: 'verified', target: 'linux-amd64' });
  engine.runEngine = (_engine, args) => ({ status: 0, stdout: args[0] === 'roadmap' ? '{}' : JSON.stringify({ schemaVersion: 1, setup: {
    status: 'gaps', unchecked: [],
    gaps: gaps.map((gap) => ({ ...gap, detail: '{{PROJECT_NAME}} in AGENTS.md' })),
  } }) });
  console.log = (...args) => output.push(args.join(' '));
  cli.cmdDoctor(root, {});
  console.log = saved.log;
  const text = output.join('\n');
  for (const { level, title, prompt } of gaps) {
    const severity = level === 'blocker' ? 'Must fix' : 'Suggestion';
    assert.equal(text.split(title).length - 1, 1, text);
    const heading = output.findIndex((line) => line.includes(`${severity}: ${title}`));
    assert.notEqual(heading, -1, text);
    assert.ok(output[heading + 1]?.includes(prompt), text);
  }
  assert.equal(text.split('{{PROJECT_NAME}} in AGENTS.md').length - 1, 1, text);
});
