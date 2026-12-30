'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cli = require('../bin/cli.js');
const { spawnSync, SRC, openCode, globalEnv, globalFixture, treeHash, tmp, run } = require('./helpers/cli-workflow.js');

test('doctor classifications and switch removals respect global and local ownership', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8' });
  const apply = (args) => {
    const preview = invoke(...args, '--dry-run');
    assert.equal(preview.status, 0, preview.stdout + preview.stderr);
    const result = invoke(...args, '--expect', preview.stdout.match(/Review token: ([a-f0-9]{64})/)[1]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  apply(['install', '--mode', 'global', '--only', 'opencode']);
  const root = path.join(home, '.config', 'opencode');
  const stateDir = path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  const statePath = path.join(stateDir, 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath));
  delete state.units['skills/using-superpowers'];
  const prior = Buffer.from('older toolkit baseline');
  const priorHash = crypto.createHash('sha256').update(prior).digest('hex');
  fs.writeFileSync(path.join(stateDir, 'blobs', priorHash), prior, { mode: 0o600 });
  state.units['skills/test-driven-development'].files['SKILL.md'] = priorHash;
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.writeFileSync(path.join(root, 'skills', 'test-driven-development', 'SKILL.md'), 'global held edit');
  fs.writeFileSync(path.join(root, 'skills', 'code-review', 'SKILL.md'), 'global customized edit');
  fs.rmSync(path.join(root, 'skills', 'brainstorming'), { recursive: true });
  const doctor = invoke('doctor');
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  for (const expected of [/Global skills\/using-superpowers: unowned/, /Global skills\/test-driven-development: held for review/,
    /Global skills\/code-review: customized/, /Global skills\/brainstorming: missing/, /Global skills\/systematic-debugging: intact/])
    assert.match(doctor.stdout, expected);
  apply(['patch', '--mode', 'project']);
  const local = (name) => path.join(project, '.agents', 'skills', name);
  const extra = path.join(local('brainstorming'), 'operator.txt');
  fs.writeFileSync(extra, 'operator file');
  const edited = path.join(local('systematic-debugging'), 'SKILL.md');
  fs.writeFileSync(edited, 'project edit');
  const preserved = ['using-superpowers', 'test-driven-development', 'brainstorming', 'systematic-debugging'];
  const before = Object.fromEntries(preserved.map((name) => [name, treeHash(local(name))]));
  const clean = path.join(local('code-review'), 'SKILL.md');
  const cleanBytes = fs.readFileSync(clean);
  const backupHash = crypto.createHash('sha256').update(cleanBytes).digest('hex');
  const output = apply(['patch', '--mode', 'global']);
  for (const name of preserved) {
    assert.equal(treeHash(local(name)), before[name], name);
    assert.match(output, new RegExp(`Keep (?:project copy|customized or unowned project copy).*${name}`));
  }
  assert.match(output, /Global skills\/test-driven-development: held for review/);
  assert.match(output, /Global skills\/code-review: customized/);
  assert.equal(fs.existsSync(clean), false);
  assert.deepEqual(fs.readFileSync(path.join(stateDir, 'blobs', backupHash)), cleanBytes);
  assert.equal(fs.readFileSync(path.join(root, 'skills', 'code-review', 'SKILL.md'), 'utf8'), 'global customized edit');
});

test('switch recovery resumes even when interrupted after the mode was saved', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (extra, ...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf8' });
  const token = (r) => { assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout.match(/Review token: ([a-f0-9]{64})/)[1]; };
  const install = ['install', '--mode', 'global', '--only', 'opencode'];
  assert.equal(invoke({}, ...install, '--expect', token(invoke({}, ...install, '--dry-run'))).status, 0);
  const pending = path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit', 'pending.json');
  const inject = path.join(d, 'inject.js');
  fs.writeFileSync(inject, `const fs=require('fs');const old=fs.unlinkSync;fs.unlinkSync=function(p,...a){if(p===${JSON.stringify(pending)})throw Error('injected pending crash');return old.call(this,p,...a)};`);
  const args = ['patch', '--mode', 'project'];
  const first = token(invoke({}, ...args, '--dry-run'));
  assert.equal(invoke({ NODE_OPTIONS: `--require=${inject}` }, ...args, '--expect', first).status, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'))).mode, 'project');
  assert.equal(invoke({}, ...args, '--expect', first).status, 1);
  const fresh = token(invoke({}, ...args, '--dry-run'));
  assert.notEqual(fresh, first);
  const done = invoke({}, ...args, '--expect', fresh);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(fs.existsSync(pending), false);
});

test('switch keeps shared skills when another harness is in scope', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8' });
  assert.equal(invoke('install').status, 0);
  const local = path.join(project, '.agents', 'skills', 'using-superpowers', 'SKILL.md');
  const before = fs.readFileSync(local);
  const args = ['patch', '--mode', 'global'];
  const preview = invoke(...args, '--dry-run');
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  const applied = invoke(...args, '--expect', preview.stdout.match(/Review token: ([a-f0-9]{64})/)[1]);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.deepEqual(fs.readFileSync(local), before);
  assert.match(applied.stdout, /Keep project copy \.agents\/skills\/using-superpowers\/SKILL\.md: another harness needs it/);
});

test('global doctor reports state, exclusions, denies, missing locals and unfinished work without writes', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8' });
  const args = ['install', '--mode', 'global', '--exclude', 'factory'];
  const preview = invoke(...args, '--dry-run');
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  const installed = invoke(...args, '--expect', preview.stdout.match(/Review token: ([a-f0-9]{64})/)[1]);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.match(installed.stdout, /skill still available globally: factory/i);
  const config = path.join(project, '.nitm', 'toolkit.json');
  const saved = JSON.parse(fs.readFileSync(config));
  saved.denyRules = ['factory'];
  fs.writeFileSync(config, JSON.stringify(saved));
  fs.writeFileSync(path.join(project, '.nitm', 'retired.json'), JSON.stringify({ retired: [{ path: '.agents/skills/using-superpowers', reason: 'not needed', date: '2026-01-01' }] }));
  const report = invoke('patch', '--dry-run');
  assert.equal(report.status, 0, report.stdout + report.stderr);
  assert.match(report.stdout, /skill still available globally: factory/i);
  assert.match(report.stdout, /deny rules:.*factory/i);
  fs.rmSync(path.join(project, '.agents', 'skills', 'logging', 'SKILL.md'));
  const state = path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  fs.writeFileSync(path.join(state, 'pending.json'), '{}', { mode: 0o600 });
  const before = fs.readFileSync(config);
  const result = invoke('doctor');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const pattern of [/Mode: global/, /harness scope:/, /Global root:/, /Global version:/,
    /Global skills\/factory: intact/, /skill still available globally: factory/i,
    /skill still available globally: using-superpowers/i, /deny rules:.*factory/i, /pending\.json/,
    /\.agents[\\/]skills[\\/]logging[\\/]SKILL\.md/, /global content stays after switch-back/i])
    assert.match(result.stdout, pattern);
  assert.deepEqual(fs.readFileSync(config), before);
});

test('switch refuses needed content missing from the project when the global unit is unowned', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8' });
  assert.equal(invoke('install', '--only', 'opencode').status, 0);
  const local = path.join(project, '.agents', 'skills', 'using-superpowers');
  fs.rmSync(local, { recursive: true });
  const foreign = path.join(home, '.config', 'opencode', 'skills', 'using-superpowers');
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, 'SKILL.md'), 'not toolkit owned');
  const config = fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'));
  const result = invoke('patch', '--mode', 'global', '--skip-path', '.agents/skills/using-superpowers', '--dry-run');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Needed content/);
  const apply = invoke('patch', '--mode', 'global', '--skip-path', '.agents/skills/using-superpowers', '--expect', '0'.repeat(64));
  assert.equal(apply.status, 1, apply.stdout + apply.stderr);
  assert.deepEqual(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json')), config);
  assert.equal(fs.existsSync(local), false);
  assert.equal(fs.readFileSync(path.join(foreign, 'SKILL.md'), 'utf8'), 'not toolkit owned');
  assert.equal(fs.existsSync(path.join(require('../bin/global.js').locations({ home, xdg: null }).state, 'state.json')), false);
});

test('switch removes only whole clean owned skills after backups and recovers interrupted removal', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (extra, ...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf8' });
  const token = (r) => { assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout.match(/Review token: ([a-f0-9]{64})/)[1]; };
  assert.equal(invoke({}, 'install', '--only', 'opencode').status, 0);
  const skill = path.join(project, '.agents', 'skills', 'test-driven-development');
  const custom = path.join(skill, 'operator.txt');
  fs.writeFileSync(custom, 'mine');
  const clean = path.join(project, '.agents', 'skills', 'using-superpowers', 'SKILL.md');
  const cleanBytes = fs.readFileSync(clean);
  const cleanHash = crypto.createHash('sha256').update(cleanBytes).digest('hex');
  const inject = path.join(d, 'inject.js');
  // A removal first moves the file aside, so that is the step to interrupt.
  fs.writeFileSync(inject, `const fs=require('fs');const old=fs.renameSync;fs.renameSync=function(p,...a){if(p===${JSON.stringify(clean)})throw Error('injected removal crash');return old.call(this,p,...a)};`);
  const args = ['patch', '--mode', 'global'];
  const first = token(invoke({}, ...args, '--dry-run'));
  const interrupted = invoke({ NODE_OPTIONS: `--require=${inject}` }, ...args, '--expect', first);
  assert.equal(interrupted.status, 1, interrupted.stdout + interrupted.stderr);
  const state = path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  assert.deepEqual(fs.readFileSync(path.join(state, 'blobs', cleanHash)), cleanBytes);
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'))).mode, 'global');
  fs.unlinkSync(path.join(state, 'lock'));
  assert.equal(invoke({}, ...args, '--expect', first).status, 1);
  fs.writeFileSync(clean, 'changed during interruption');
  const mismatch = invoke({}, ...args, '--dry-run');
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr + mismatch.stdout, /inspect backups/i);
  fs.writeFileSync(clean, cleanBytes);
  const fresh = token(invoke({}, ...args, '--dry-run'));
  assert.notEqual(fresh, first);
  const completed = invoke({}, ...args, '--expect', fresh);
  assert.equal(completed.status, 0, completed.stdout + completed.stderr);
  assert.equal(fs.existsSync(clean), false);
  assert.equal(fs.readFileSync(custom, 'utf8'), 'mine');
  assert.ok(fs.existsSync(path.join(skill, 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(skill, 'testing-anti-patterns.md')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'))).mode, 'global');
});

test('switching back restores packaged project content without changing global files', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8' });
  const apply = (args) => {
    const preview = invoke(...args, '--dry-run');
    assert.equal(preview.status, 0, preview.stderr + preview.stdout);
    const result = invoke(...args, '--expect', preview.stdout.match(/Review token: ([a-f0-9]{64})/)[1]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result;
  };
  apply(['install', '--mode', 'global', '--only', 'opencode']);
  const root = path.join(home, '.config', 'opencode');
  fs.writeFileSync(path.join(root, 'skills', 'using-superpowers', 'SKILL.md'), 'custom global content');
  const snapshot = (dir) => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? snapshot(full) : [[path.relative(root, full), crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')]];
  });
  const before = snapshot(root);
  const result = apply(['patch', '--mode', 'project']);
  assert.match(result.stdout, /Global content stays/);
  assert.match(result.stdout, /Global skills\/using-superpowers: customized/);
  assert.deepEqual(snapshot(root), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'))).mode, 'project');
  assert.deepEqual(fs.readFileSync(path.join(project, '.agents', 'skills', 'using-superpowers', 'SKILL.md')),
    fs.readFileSync(path.join(SRC, 'repo', '.agents', 'skills', 'using-superpowers', 'SKILL.md')));
});

test('global CLI previews, binds apply, and resolves skill and settings units', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8' });
  const token = (r) => { assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout.match(/Review token: ([a-f0-9]{64})/)[1]; };
  const args = ['install', '--mode', 'global', '--only', 'opencode'];
  const first = token(invoke(...args, '--dry-run'));
  fs.mkdirSync(path.join(project, '.nitm'));
  fs.writeFileSync(path.join(project, '.nitm', 'toolkit.json'), '{"other":"changed"}');
  assert.equal(invoke(...args, '--expect', first).status, 1);
  assert.equal(fs.existsSync(path.join(home, '.config')), false);
  const current = token(invoke(...args, '--dry-run'));
  assert.equal(invoke(...args, '--expect', current).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'))).mode, 'global');
  const merge = path.join(d, 'merge'); fs.mkdirSync(merge);
  fs.writeFileSync(path.join(merge, 'SKILL.md'), 'approved merge');
  const skill = ['global', 'resolve', 'skills/acli', '--merge', merge];
  const skillToken = token(invoke(...skill, '--dry-run'));
  assert.equal(invoke(...skill, '--expect', skillToken).status, 0);
  assert.equal(fs.readFileSync(path.join(home, '.config', 'opencode', 'skills', 'acli', 'SKILL.md'), 'utf8'), 'approved merge');
  const file = path.join(d, 'settings.md'); fs.writeFileSync(file, 'approved settings');
  const wrong = invoke('global', 'resolve', 'agents/planner.md', '--merge', merge, '--dry-run');
  assert.equal(wrong.status, 1);
  const settings = ['global', 'resolve', 'agents/planner.md', '--merge', file];
  assert.equal(invoke(...settings, '--expect', token(invoke(...settings, '--dry-run'))).status, 0);
  assert.equal(fs.readFileSync(path.join(home, '.config', 'opencode', 'agents', 'planner.md'), 'utf8'), 'approved settings');
  const keep = ['global', 'resolve', 'agents/planner.md', '--keep-mine'];
  assert.equal(invoke(...keep, '--expect', token(invoke(...keep, '--dry-run'))).status, 0);
  assert.equal(fs.readFileSync(path.join(home, '.config', 'opencode', 'agents', 'planner.md'), 'utf8'), 'approved settings');
});

test('global CLI recovers an interrupted project step only after fresh preview', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const inject = path.join(d, 'inject.js');
  fs.writeFileSync(inject, `const fs=require('fs'); const original=fs.openSync; fs.openSync=function(p,flags,...args){if(typeof p==='string' && p.startsWith(${JSON.stringify(project + path.sep)}) && typeof flags==='number' && (flags & (fs.constants.O_WRONLY|fs.constants.O_RDWR))) throw Error('injected project crash'); return original.call(this,p,flags,...args)};`);
  const env = globalEnv(home, bin);
  const invoke = (extra, ...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf8' });
  const args = ['install', '--mode', 'global', '--only', 'opencode'];
  const getToken = (r) => { assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout.match(/Review token: ([a-f0-9]{64})/)[1]; };
  const first = getToken(invoke({}, ...args, '--dry-run'));
  const crashed = invoke({ NODE_OPTIONS: `--require=${inject}` }, ...args, '--expect', first);
  assert.equal(crashed.status, 1, crashed.stdout + crashed.stderr);
  const state = path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  const journal = JSON.parse(fs.readFileSync(path.join(state, 'pending.json')));
  assert.ok(!Object.hasOwn(journal, 'blobs'));
  for (const w of [...journal.writes, ...journal.project.writes]) {
    assert.ok(!Object.hasOwn(w, 'bytes'));
    if (w.after) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(state, 'blobs', w.after))).digest('hex'), w.after);
  }
  fs.unlinkSync(path.join(state, 'lock'));
  assert.equal(invoke({}, ...args, '--expect', first).status, 1);
  const fresh = getToken(invoke({}, ...args, '--dry-run'));
  assert.equal(invoke({}, ...args, '--expect', fresh).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'))).mode, 'global');
});

for (const phase of ['staging', 'journal', 'global', 'state', 'project', 'retire']) test(`full global install resumes after interruption at ${phase}`, (t) => {
  const f = globalFixture(t), state = path.join(f.home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  const root = path.join(f.home, '.config', 'opencode'), pending = path.join(state, 'pending.json');
  const inject = path.join(f.d, 'phase.js');
  const condition = {
    staging: `to.startsWith(${JSON.stringify(path.join(state, 'blobs') + path.sep)})`,
    journal: `to===${JSON.stringify(pending)}`,
    global: `to.startsWith(${JSON.stringify(root + path.sep)})`,
    state: `to===${JSON.stringify(path.join(state, 'state.json'))}`,
    project: `to.startsWith(${JSON.stringify(f.project + path.sep)})`,
  }[phase];
  fs.writeFileSync(inject, condition ?
    `const fs=require('fs'),rename=fs.renameSync;fs.renameSync=function(from,to){const out=rename.apply(this,arguments);
      if(${condition})throw Error('crash ${phase}');return out;};` :
    `const fs=require('fs'),unlink=fs.unlinkSync;fs.unlinkSync=function(p){if(p===${JSON.stringify(pending)})throw Error('crash ${phase}');return unlink.apply(this,arguments);};`);
  const args = ['install', '--mode', 'global', '--only', 'opencode'];
  const first = f.token(f.invoke({}, ...args, '--dry-run'));
  const crashed = f.invoke({ NODE_OPTIONS: `--require=${inject}` }, ...args, '--expect', first);
  assert.equal(crashed.status, 1, crashed.stdout + crashed.stderr);
  assert.match(crashed.stdout + crashed.stderr, new RegExp(`crash ${phase}`));
  const lock = path.join(state, 'lock');
  if (fs.existsSync(lock)) fs.unlinkSync(lock);
  assert.equal(fs.existsSync(pending), phase !== 'staging');
  if (phase !== 'staging') assert.equal(f.invoke({}, ...args, '--expect', first).status, 1);
  const fresh = f.token(f.invoke({}, ...args, '--dry-run'));
  if (phase !== 'staging') assert.notEqual(first, fresh);
  const applied = f.invoke({}, ...args, '--expect', fresh);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const installed = JSON.parse(fs.readFileSync(path.join(state, 'state.json')));
  assert.ok(Object.keys(installed.units).length >= 30);
  for (const [unit, entry] of Object.entries(installed.units)) {
    for (const [name, expected] of Object.entries(entry.files)) {
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root, unit, name))).digest('hex'), expected, `${unit}/${name}`);
    }
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.project, '.nitm', 'toolkit.json'))).mode, 'global');
  assert.equal(fs.existsSync(pending), false);
});

test('selection rewrites retain unrelated saved toolkit fields', (t) => {
  const d = tmp(t);
  fs.mkdirSync(path.join(d, '.nitm'), { recursive: true });
  fs.writeFileSync(path.join(d, '.nitm', 'toolkit.json'), JSON.stringify({
    mode: 'global', denyRules: ['example'], extra: { retained: true },
  }));
  run(() => cli.cmdPatch(d, { exclude: ['factory'] }));
  const config = JSON.parse(fs.readFileSync(path.join(d, '.nitm', 'toolkit.json')));
  assert.equal(config.mode, 'global');
  assert.deepEqual(config.denyRules, ['example']);
  assert.deepEqual(config.extra, { retained: true });
  assert.deepEqual(config.exclude, ['factory']);
});

test('upgrade forwards global controls and refuses an old target', (t) => {
  const d = tmp(t);
  assert.deepEqual(cli.upgradeArgs({ mode: 'global', globalUpdate: true }, '7.0.0').slice(-3),
    ['--mode', 'global', '--global-update']);
  assert.throws(() => run(() => cli.cmdUpgrade(d, { _: ['upgrade', '5.5.0'], mode: 'global' },
    { npmView: () => '5.5.0', spawn: () => { throw new Error('must not run'); } })), /7\.0\.0 or later/);
});
