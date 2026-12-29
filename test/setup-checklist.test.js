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
  put(bin, 'opencode', '#!/bin/sh\necho 2.3.4\n');
  fs.chmodSync(path.join(bin, 'opencode'), 0o755);
  process.env.PATH = `${bin}${path.delimiter}${before}`;
  assert.equal(setupFacts(root).hooks.opencode, null);
  put(root, '.nitm/toolkit.json', JSON.stringify({ exclude: [], only: [], setupPluginHosts: ['opencode'] }));
  assert.equal(setupFacts(root).hooks.opencode, '2.3.4');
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

test('not-needed refuses every other check and never overwrites a damaged file', (t) => {
  const root = installed(t);
  for (const args of [['version.major'], ['entry.missing'], [], ['design.guide', 'deploy.guide']]) {
    assert.equal(run(root, 'not-needed', ...args).status, 1, args.join(' '));
  }
  put(root, '.nitm/toolkit.json', '{"exclude":[');
  assert.equal(run(root, 'not-needed', 'design.guide').status, 1);
  assert.equal(fs.readFileSync(path.join(root, '.nitm/toolkit.json'), 'utf8'), '{"exclude":[');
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

test('doctor says each finding once', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-once-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(root, 'AGENTS.md', '# {{PROJECT_NAME}}\n');
  const saved = { resolveEngine: engine.resolveEngine, runEngine: engine.runEngine, log: console.log };
  const output = [];
  t.after(() => { Object.assign(engine, { resolveEngine: saved.resolveEngine, runEngine: saved.runEngine }); console.log = saved.log; });
  engine.resolveEngine = () => ({ status: 'verified', target: 'linux-amd64' });
  engine.runEngine = (_engine, args) => ({ status: 0, stdout: args[0] === 'roadmap' ? '{}' : JSON.stringify({ schemaVersion: 1, setup: {
    status: 'gaps', unchecked: [],
    gaps: ['files.placeholders', 'files.undecided', 'files.wrappers', 'files.missing']
      .map((id) => ({ id, title: `Title of ${id}`, detail: 'D' })),
  } }) });
  console.log = (...args) => output.push(args.join(' '));
  cli.cmdDoctor(root, {});
  console.log = saved.log;
  const text = output.join('\n');
  assert.doesNotMatch(text, /Title of files\.(placeholders|undecided|wrappers)/);
  assert.match(text, /Title of files\.missing/);
});
