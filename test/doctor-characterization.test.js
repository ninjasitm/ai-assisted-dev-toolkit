'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const cli = require('../bin/cli.js');

function capture(fn) {
  const lines = [];
  const log = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try { return { result: fn(), output: lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '') }; }
  finally { console.log = log; }
}

test('doctor preserves its result and output for a normal edited install', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-characterization-'));
  try {
    capture(() => cli.cmdInstall(root, {}));
    fs.unlinkSync(path.join(root, 'AGENTS.md'));
    const file = path.join(root, 'CLAUDE.md');
    fs.appendFileSync(file, '\n{{PROJECT_NAME}}\n');
    const exitCode = process.exitCode;
    const { result, output } = capture(() => cli.cmdDoctor(root, {}));
    assert.equal(process.exitCode, exitCode);
    assert.equal(result.type, 'repo');
    assert.deepEqual(result.missingFiles, ['AGENTS.md']);
    assert.ok(result.placeholders.includes('CLAUDE.md'));
    assert.ok(result.notRelevant.includes('.mcp.json'));
    assert.equal(result.version.status, 'match');
    assert.equal(result.selectionSource, '.nitm/toolkit.json');
    assert.match(output, /Mode: project; harness scope: claude, codex, copilot, cursor, opencode\./);
    assert.match(output, /1 missing file\(s\):\n     - AGENTS\.md/);
    assert.match(output, /still contain \{\{PLACEHOLDER\}\} values/);
    assert.match(output, /Doctor does not write|matches toolkit/);
    assert.match(output, /Run your AI agent on \.nitm\/BOOTSTRAP\.md/);
    assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function project(t, flags = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-characterization-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  capture(() => cli.cmdInstall(root, flags));
  return root;
}
const doctor = (root, flags = {}) => capture(() => cli.cmdDoctor(root, flags));

test('doctor: a monorepo is detected and its missing and edited files are reported', (t) => {
  const root = project(t, { monorepo: true });
  fs.mkdirSync(path.join(root, 'apps'), { recursive: true });
  fs.mkdirSync(path.join(root, 'packages'), { recursive: true });
  fs.unlinkSync(path.join(root, 'CLAUDE.md'));
  fs.appendFileSync(path.join(root, 'AGENTS.md'), '\nmine\n');
  const { result, output } = doctor(root);
  assert.equal(result.type, 'monorepo');
  assert.deepEqual(result.missingFiles, ['CLAUDE.md']);
  assert.deepEqual(result.customized, ['AGENTS.md']);
  assert.match(output, /1 toolkit-installed file\(s\) differ from the install record/);
});

test('doctor started inside a monorepo app checks and names the checkout root', (t) => {
  const root = project(t, { monorepo: true, env: 'codex' });
  execFileSync('git', ['init', '-q', root]);
  const app = path.join(root, 'apps', 'orders');
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(path.join(root, 'packages'));
  fs.writeFileSync(path.join(app, 'package.json'), '{"name":"nested"}');
  fs.unlinkSync(path.join(root, 'AGENTS.md'));
  const { result, output } = doctor(app);
  assert.equal(result.type, 'monorepo');
  assert.ok(result.missingFiles.includes('AGENTS.md'));
  assert.ok(output.includes(fs.realpathSync(root)));
});

test('doctor: excluded groups are neither missing nor listed', (t) => {
  const root = project(t, { exclude: ['cursor', 'factory'] });
  const { result, output } = doctor(root);
  assert.deepEqual(result.missingFiles, []);
  assert.deepEqual(result.selection, { exclude: ['cursor', 'factory'], only: [] });
  assert.match(output, /harness scope: claude, codex, copilot, opencode\./);
  assert.match(output, /Selection \(\.nitm\/toolkit\.json\): exclude \[cursor, factory\], only \[\]\./);
});

test('doctor: the git origin picks the tracker, and retired.json overrides it', (t) => {
  const root = project(t);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'git@gitlab.com:group/project.git']);
  let { result, output } = doctor(root);
  assert.deepEqual(result.facts.trackers, ['gitlab']);
  assert.match(output, /tracker gitlab \(git origin\)/);
  const skill = (name) => path.join('.agents', 'skills', name, 'SKILL.md');
  assert.ok(result.notRelevant.includes(skill('gh-cli')) && !result.notRelevant.includes(skill('glab-cli')));
  fs.unlinkSync(path.join(root, skill('glab-cli')));
  fs.unlinkSync(path.join(root, skill('gh-cli')));
  ({ result } = doctor(root));
  assert.deepEqual(result.missingFiles, [skill('glab-cli')]);
  assert.deepEqual(result.undecided, []);
  fs.writeFileSync(path.join(root, '.nitm', 'retired.json'), '{"trackers":["jira"],"retired":[]}');
  ({ result, output } = doctor(root));
  assert.match(output, /tracker jira \(configured in \.nitm[\\/]retired\.json\)/);
  // Jira tracks the issues, but pull requests are still on the origin host, so its guide stays relevant.
  assert.deepEqual(result.missingFiles, [skill('glab-cli')]);
  fs.unlinkSync(path.join(root, skill('acli')));
  assert.deepEqual(doctor(root).result.missingFiles.sort(), [skill('acli'), skill('glab-cli')]);
});

test('doctor: a global install reports each unit and leaves global copies out of the project', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-home-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.XDG_CONFIG_HOME;
  const root = project(t, { env: 'opencode' });
  const global = require('../bin/global.js');
  const options = { version: require('../package.json').version };
  global.apply({ ...options, expect: global.preview(options).token });
  const config = path.join(root, '.nitm', 'toolkit.json');
  fs.writeFileSync(config, JSON.stringify({ exclude: ['claude', 'codex', 'copilot', 'cursor'], only: [], mode: 'global' }));
  fs.rmSync(path.join(root, '.agents', 'skills', 'ponytail'), { recursive: true });
  fs.appendFileSync(path.join(home, '.config', 'opencode', 'skills', 'retro', 'SKILL.md'), 'x');
  const { result, output } = doctor(root, { env: 'opencode' });
  assert.match(output, /Mode: global; harness scope: opencode\./);
  assert.match(output, /Global skills\/ponytail: intact\./);
  assert.match(output, /Global skills\/retro: customized\./);
  assert.ok(!result.missingFiles.some((f) => f.includes('ponytail' + path.sep)));
});
