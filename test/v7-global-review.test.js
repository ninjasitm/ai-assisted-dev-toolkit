'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const toolStub = require('./helpers/tool-stub.js');
const dist = require('../scripts/v7-dist.js');

function packageFixture(root) {
  const src = path.resolve(__dirname, '..'), pkg = path.join(root, 'package');
  fs.mkdirSync(pkg);
  for (const name of ['bin', 'src', 'scripts']) fs.cpSync(path.join(src, name), path.join(pkg, name), { recursive: true });
  // The staged bytes exercise engine verification, not native execution.
  if (process.platform === 'win32') fs.appendFileSync(path.join(pkg, 'bin/engine.js'),
    `\nmodule.exports.runEngine = () => ({ status: 0, stdout: '{"status":"ok","wrote":[],"requiredActions":[]}' });\n`);
  fs.copyFileSync(path.join(src, 'package.json'), path.join(pkg, 'package.json'));
  const candidate = path.join(pkg, 'candidate.json');
  const result = spawnSync(process.execPath, [path.join(pkg, 'bin/skill-integrity.js'), 'snapshot', candidate], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  fs.copyFileSync(candidate, path.join(pkg, 'bin/skill-integrity.manifest.json'));
  return pkg;
}

function stageBundle(pkg, variant) {
  const dir = path.join(pkg, 'bin/nitm-engine');
  fs.mkdirSync(dir, { recursive: true });
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const bytes = Buffer.from(`#!/bin/sh\n# ${variant}\nprintf '{"status":"ok","wrote":[],"requiredActions":[]}\\n'\n`);
  const artifacts = dist.targets.map((target) => {
    const file = dist.filename(target);
    fs.writeFileSync(path.join(dir, file), bytes);
    return { target, file, sha256: sha(bytes) };
  });
  const manifest = Buffer.from(JSON.stringify({ schema: 1, goVersion: 'go1.22.0', sourceRevision: 'a'.repeat(40), artifacts }) + '\n');
  fs.writeFileSync(path.join(dir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(pkg, 'bin/nitm-engine.sha256'), sha(manifest) + '\n');
}

test('global review binds engine, disposition, jobs and roadmap before writes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-global-review-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), project = path.join(root, 'project'), bin = path.join(root, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir, { mode: 0o700 });
  toolStub(bin, 'opencode', "console.log('2.4.3');");
  const pkg = packageFixture(root), cli = path.join(pkg, 'bin/cli.js');
  stageBundle(pkg, 'a');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    PATH: bin + path.delimiter + process.env.PATH };
  const run = (extra, ...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: project, env: { ...env, ...extra }, encoding: 'utf8',
  });
  const args = ['install', '--mode', 'global', '--only', 'opencode'];
  const preview = run({}, ...args, '--dry-run');
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  const token = preview.stdout.match(/Review token: ([a-f0-9]{64})/)[1];
  const rejected = (extra, command = args) => {
    const result = run(extra, ...command, '--expect', token);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.existsSync(path.join(home, '.config', 'opencode')), false);
    assert.equal(fs.existsSync(path.join(project, '.nitm')), false);
  };
  stageBundle(pkg, 'b');
  rejected({});
  stageBundle(pkg, 'a');
  fs.mkdirSync(path.join(project, 'docs'));
  fs.writeFileSync(path.join(project, 'docs/roadmap.md'), 'changed');
  rejected({});
  fs.unlinkSync(path.join(project, 'docs/roadmap.md'));
  fs.rmdirSync(path.join(project, 'docs'));
  const applied = run({}, ...args, '--expect', token);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.match(applied.stdout, /Roadmap/);
});

test('recovery completes final setup with the reviewed engine', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-global-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), project = path.join(root, 'project'), bin = path.join(root, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir, { mode: 0o700 });
  toolStub(bin, 'opencode', "console.log('2.4.3');");
  const pkg = packageFixture(root);
  stageBundle(pkg, 'recovery');
  const preload = path.join(root, 'preload.js');
  fs.writeFileSync(preload, `const g = require(${JSON.stringify(path.join(pkg, 'bin/global.js'))});
const apply = g.apply;
g.apply = (opts) => apply(process.env.INTERRUPT ? { ...opts, projectStep: (...args) => { opts.projectStep(...args); throw Error('interrupted'); } } : opts);\n`);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    PATH: bin + path.delimiter + process.env.PATH };
  const run = (extra, ...args) => spawnSync(process.execPath, ['--require', preload, path.join(pkg, 'bin/cli.js'), ...args], {
    cwd: project, env: { ...env, ...extra }, encoding: 'utf8',
  });
  const args = ['install', '--mode', 'global', '--only', 'opencode'];
  const preview = run({}, ...args, '--dry-run');
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  const token = preview.stdout.match(/Review token: ([a-f0-9]{64})/)[1];
  const engineFile = preview.stdout.match(/Engine installation: (.*?) \(sha256 [a-f0-9]{64}; create\)/)[1];
  const interrupted = run({ INTERRUPT: '1' }, ...args, '--expect', token);
  assert.notEqual(interrupted.status, 0);
  const engineBytes = fs.readFileSync(engineFile);
  const state = path.join(home, '.config/opencode/.nitm');
  // Locate the private lock without assuming the transaction state directory name.
  const locks = [];
  const walk = (dir) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file); else if (entry.name === 'lock') locks.push(file);
  } };
  walk(home);
  assert.equal(locks.length, 1, state);
  fs.unlinkSync(locks[0]);
  fs.unlinkSync(engineFile);
  const missing = run({}, ...args, '--dry-run');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout + missing.stderr, /Reviewed engine installation changed/);
  fs.writeFileSync(engineFile, engineBytes, { mode: 0o700 });
  const recovery = run({}, ...args, '--dry-run');
  assert.equal(recovery.status, 0, recovery.stdout + recovery.stderr);
  const recoveryToken = recovery.stdout.match(/Review token: ([a-f0-9]{64})/)[1];
  const result = run({}, ...args, '--expect', recoveryToken);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Roadmap \(ok\)/);
  assert.match(result.stdout, /Engine available:/);
});
