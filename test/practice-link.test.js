'use strict';
require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const contain = require('../bin/practice/contain.js');
const { createPractice } = require('../bin/practice-link.js');

test('practice exposes a read-only clock for the intake date', { skip: process.platform !== 'linux' }, (t) => {
  const { spawnSync } = require('node:child_process');
  const profile = require('../bin/practice/profile.js');
  const repo = require('../bin/practice/git.js');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'practice-date-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project'), state = path.join(root, 'state');
  fs.mkdirSync(project); fs.mkdirSync(state);
  fs.writeFileSync(path.join(project, 'README.md'), 'practice\n');
  repo.createRepository(project);
  const calls = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'date', arguments: {} } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'date', arguments: { command: 'anything' } } },
  ];
  const child = spawnSync(process.execPath, [path.join(__dirname, '../bin/practice/tools.js'), project, state, process.execPath, process.execPath, '--already-contained'],
    { input: `${calls.map(JSON.stringify).join('\n')}\n`, encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
  const replies = Object.fromEntries(child.stdout.trim().split('\n').map((line) => { const value = JSON.parse(line); return [value.id, value]; }));
  assert.ok(replies[1].result.tools.some((tool) => tool.name === 'date'));
  assert.match(replies[2].result.content[0].text, /^exit 0\n\d{4}-\d\d-\d\dT/);
  assert.equal(replies[3].result.isError, true);
  assert.ok(profile.OPERATIONS.includes('practice_date'));
  assert.match(fs.readFileSync(profile.INSTRUCTIONS, 'utf8'), /`date`.*`practice_date`/);
});

test('practice disables titles and exposes only the announced model to subagents', () => {
  const { globalConfig } = require('../bin/practice/profile.js');
  for (const [provider, model] of [
    ['anthropic', 'claude-sonnet-5-6'], ['openrouter', 'anthropic/claude-sonnet-5.6'], ['openai', 'gpt-5.6'],
  ]) {
    const config = globalConfig({ provider, model, agents: { lead: { mode: 'primary' }, planner: { mode: 'subagent' } } });
    assert.equal(config.agents.title?.disabled, true);
    const id = config.model.slice(0, -(model.length + 1));
    assert.equal(config.model, `${id}/${model}`);
    assert.notEqual(id, provider, 'the built-in provider exposes other models');
    assert.equal(config.providers[id].canonical, provider);
    assert.deepEqual(Object.keys(config.providers[id].models), [model]);
    assert.deepEqual(config.policies.filter((p) => p.action === 'provider.use').map((p) => [p.resource, p.effect]), [['*', 'deny'], [id, 'allow']]);
  }
});

test('simulated WSL kernels and Ubuntu AppArmor refusal give specific next steps', (t) => {
  const subprocess = require('node:child_process');
  const file = require.resolve('../bin/practice/contain.js');
  const original = require.cache[file];
  const read = fs.readFileSync;
  let kernel = '4.4.0-19041-Microsoft';
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  t.mock.method(os, 'release', () => kernel);
  t.mock.method(fs, 'existsSync', () => true);
  t.mock.method(fs, 'readFileSync', (name, ...args) => name === '/proc/sys/kernel/apparmor_restrict_unprivileged_userns' ? '1\n' : read(name, ...args));
  t.mock.method(subprocess, 'spawnSync', () => ({ status: 1 }));
  delete require.cache[file];
  try {
    const simulated = require(file);
    assert.equal(simulated.supported().code, 'wsl1');
    assert.match(simulated.supported().message, /wsl --set-version <name> 2/);
    kernel = '5.15.167.4-microsoft-standard-WSL2';
    assert.equal(simulated.supported(), null);
    assert.throws(() => simulated.launch(['/usr/bin/true']), {
      code: 'namespaces_blocked',
      message: /AppArmor profile for bubblewrap alone: https:\/\/discourse\.ubuntu\.com\/.*Define bwrap profile/,
    });
  } finally {
    require.cache[file] = original;
  }
});

test('missing containment prerequisites are reported before probing OpenCode', async (t) => {
  for (const [file, code, install] of [
    ['bwrap', 'bubblewrap_missing', 'bubblewrap'],
    ['setpriv', 'util_linux_missing', 'util-linux'],
    ['git', 'git_missing', 'git'],
  ]) await t.test(file, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practice-link-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [name, body] of [['node', 'echo 25.0.0'], ['opencode', 'exit 1'], ['rg', 'exit 0']]) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const exists = fs.existsSync;
    t.mock.method(fs, 'existsSync', (name) => ['/usr/bin/bwrap', '/usr/bin/setpriv', '/usr/bin/git'].includes(name)
      ? name !== `/usr/bin/${file}` : exists(name));
    t.mock.method(contain, 'supported', () => null);
    const launch = t.mock.method(contain, 'launch', () => { throw new Error('version was probed'); });
    const practice = createPractice({ env: { PATH: dir }, engine: () => { throw new Error('unexpected engine'); } });
    t.after(() => practice.close());
    const result = await practice.handle('exercise.check', {});
    assert.equal(result.code, code);
    assert.ok(result.message.includes(`sudo apt install ${install}`));
    assert.equal(launch.mock.callCount(), 0);
  });
});

const posix = process.platform === 'win32' ? { skip: 'version stand-in uses a POSIX shell' } : {};

test('OpenCode version never runs when its process table is unavailable', posix, async (t) => {
  t.mock.method(contain, 'prerequisites', () => null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practice-link-test-'));
  const marker = path.join(dir, 'ran');
  for (const [name, body] of [['node', 'echo 25.0.0'], ['opencode', `touch '${marker}'; echo 2.6.7`], ['rg', 'exit 0']]) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const supported = contain.supported, launch = contain.launch;
  contain.supported = () => null;
  contain.launch = () => { throw Object.assign(new Error('process table unavailable'), { told: true, code: 'namespaces_blocked' }); };
  try {
    const practice = createPractice({ env: { PATH: dir }, engine: () => { throw Error('unexpected'); } });
    const result = await practice.handle('exercise.check', {});
    assert.equal(result.code, 'namespaces_blocked');
    assert.equal(result.message, contain.blocked());
    assert.equal(fs.existsSync(marker), false);
    await practice.close();
  } finally {
    contain.supported = supported; contain.launch = launch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenCode version uses the protected launch line', posix, async (t) => {
  t.mock.method(contain, 'prerequisites', () => null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practice-link-test-'));
  const { VERSION } = require('../bin/practice/session.js');
  for (const [name, body] of [['node', 'echo 25.0.0'], ['opencode', `echo ${VERSION}`], ['rg', 'exit 0']]) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const supported = contain.supported, launch = contain.launch;
  let command;
  contain.supported = () => null;
  contain.launch = (line) => { command = line; return { line, complete: true }; };
  try {
    const practice = createPractice({ contained: false, env: { PATH: dir }, engine: () => ({ file: process.execPath, cleanup() {} }) });
    assert.equal((await practice.handle('exercise.check', {})).ok, true);
    assert.deepEqual(command, [fs.realpathSync(path.join(dir, 'opencode')), '--version']);
    await practice.close();
  } finally {
    contain.supported = supported; contain.launch = launch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real relay keeps comma-space paths intact in its ended event', async () => {
  const relayModule = require('../bin/practice/relay.js');
  const session = require('../bin/practice/session.js');
  const profile = require('../bin/practice/profile.js');
  const repository = require('../bin/practice/git.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practice, relay-'));
  const practice = path.join(dir, 'project'), state = path.join(dir, 'state');
  fs.mkdirSync(practice); fs.mkdirSync(state);
  const saved = { serve: session.serve, checkpoint: profile.checkpoint, globalConfig: profile.globalConfig,
    writeProfile: profile.writeProfile, environment: profile.environment, assertRepository: repository.assertRepository };
  session.serve = async () => { throw Object.assign(new Error('stand-in'), { left: [{ pid: 7, path: '/stand-in' }], complete: true }); };
  profile.checkpoint = profile.writeProfile = repository.assertRepository = () => {};
  profile.globalConfig = profile.environment = () => ({});
  const relay = relayModule.createRelay({ contained: false, node: process.execPath, engine: process.execPath, agents: {}, skills: [] });
  try {
    const start = await relay.handle('exercise.start', { id: 'exercise-1', practice, state, provider: 'openai', model: 'm', key: 'test-key-123', request: 'go' });
    assert.equal(start.ok, true);
    const events = await relay.handle('exercise.events', { id: 'exercise-1', after: 0 });
    const ended = events.events.find((e) => e.type === 'ended');
    assert.deepEqual(ended.kept, [path.join(state, 'opencode')]);
    await relay.close();
  } finally {
    session.serve = saved.serve; profile.checkpoint = saved.checkpoint; profile.globalConfig = saved.globalConfig;
    profile.writeProfile = saved.writeProfile; profile.environment = saved.environment; repository.assertRepository = saved.assertRepository;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
