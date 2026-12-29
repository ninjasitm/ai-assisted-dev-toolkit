'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { spawnSync } = require('node:child_process');
const dist = require('../scripts/v7-dist.js');
const engine = require('../bin/engine.js');
const toolStub = require('./helpers/tool-stub.js');

const root = path.join(__dirname, '..');
const hash = (b) => crypto.createHash('sha256').update(b).digest('hex');
let fixture;
before(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-engine-install-'));
  for (const name of ['bin', 'src', 'scripts']) fs.cpSync(path.join(root, name), path.join(fixture, name), { recursive: true });
  // These tests verify installation bytes and recovery, not execution of the shell stand-in.
  if (process.platform === 'win32') fs.appendFileSync(path.join(fixture, 'bin/engine.js'),
    `\nmodule.exports.runEngine = () => ({ status: 0, stdout: '{"outcome":"ok","status":"consistent","wrote":[],"requiredActions":[]}' });\n`);
  fs.writeFileSync(path.join(fixture, 'bin/earlier-template-history.json.gz'),
    gzipSync(JSON.stringify({ versions: ['6.0.0'], files: {}, origins: {} })));
  fs.copyFileSync(path.join(root, 'package.json'), path.join(fixture, 'package.json'));
  const manifest = path.join(fixture, 'bin', 'skill-integrity.manifest.json');
  const candidate = path.join(fixture, 'candidate.json');
  const snapshot = spawnSync(process.execPath, [path.join(fixture, 'bin', 'skill-integrity.js'), 'snapshot', candidate], { encoding: 'utf8' });
  assert.equal(snapshot.status, 0, snapshot.stderr);
  fs.copyFileSync(candidate, manifest);
  const bundle = path.join(fixture, 'bin', 'nitm-engine');
  fs.mkdirSync(bundle);
  const bytes = Buffer.from('#!/bin/sh\nprintf \'{"outcome":"ok","status":"consistent","wrote":[],"requiredActions":[]}\\n\'\n');
  const artifacts = dist.targets.map((target) => {
    const file = dist.filename(target);
    fs.writeFileSync(path.join(bundle, file), bytes);
    return { target, file, sha256: hash(bytes) };
  });
  const contents = Buffer.from(JSON.stringify({ schema: 1, goVersion: 'go1.22.0', sourceRevision: 'a'.repeat(40), artifacts }) + '\n');
  fs.writeFileSync(path.join(bundle, 'manifest.json'), contents);
  fs.writeFileSync(path.join(fixture, 'bin', 'nitm-engine.sha256'), hash(contents) + '\n');
});
after(() => { if (fixture) fs.rmSync(fixture, { recursive: true, force: true }); });

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-engine-home-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home'), project = path.join(dir, 'project'), bin = path.join(dir, 'bin');
  for (const p of [home, project, bin]) fs.mkdirSync(p, { mode: 0o700 });
  toolStub(bin, 'opencode', "console.log('2.6.7');");
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const run = (...args) => spawnSync(process.execPath, [path.join(fixture, 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8' });
  return { dir, home, project, env, run };
}
const clean = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
function token(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const match = clean(result.stdout).match(/Review token: ([a-f0-9]{64})/);
  assert.ok(match, result.stdout);
  return match[1];
}
function destination(home, mode) {
  const base = mode === 'global' ? path.join(home, '.config', 'opencode', 'nitm') : path.join(home, '.nitm');
  const bytes = fs.readFileSync(path.join(fixture, 'bin', 'nitm-engine', dist.filename(engine.hostTarget())));
  return path.join(base, 'engines', require('../package.json').version, engine.hostTarget(), hash(bytes), process.platform === 'win32' ? 'nitm.exe' : 'nitm');
}

test('project install is previewed, immutable, and does not create OpenCode config', (t) => {
  const s = sandbox(t), file = destination(s.home, 'project');
  const dry = s.run('install', '--repo', '--dry-run');
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /Engine installation:/);
  assert.equal(fs.existsSync(path.join(s.home, '.nitm')), false);
  const install = s.run('install', '--repo');
  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.equal(hash(fs.readFileSync(file)), path.basename(path.dirname(file)));
  assert.ok(clean(install.stdout).includes(file));
  assert.equal(fs.existsSync(path.join(s.home, '.config', 'opencode')), false);
  const before = fs.statSync(file).mtimeMs;
  const review = token(s.run('patch', '--repo', '--dry-run'));
  const apply = s.run('patch', '--repo', '--expect', review);
  assert.equal(apply.status, 0, apply.stdout + apply.stderr);
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test('unsafe and mismatched installations stop before project writes', (t) => {
  const s = sandbox(t), file = destination(s.home, 'project');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, 'wrong', { mode: 0o700 });
  const bad = s.run('install', '--repo');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout + bad.stderr, /digest mismatch/);
  assert.equal(fs.existsSync(path.join(s.project, '.nitm')), false);
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(s.dir, 'elsewhere'), file);
  const linked = s.run('install', '--repo');
  assert.notEqual(linked.status, 0);
  assert.match(linked.stdout + linked.stderr, /Unsafe engine installation path/);
  assert.equal(fs.existsSync(path.join(s.project, '.nitm')), false);
});

test('unavailable or unsupported engines never plan a persistent write', (t) => {
  const s = sandbox(t);
  for (const status of ['unavailable', 'unsupported']) {
    assert.equal(engine.installedPlan({ status }, '7.0.0', s.project, 'project', s.home), null);
  }
  assert.deepEqual(fs.readdirSync(s.home), []);
});

test('engine staging under a long home does not need legacy mkdtemp paths', (t) => {
  const s = sandbox(t);
  const home = path.join(s.home, 'long-home-'.repeat(10));
  fs.mkdirSync(home, { mode: 0o700 });
  const artifact = engine.resolveEngine({ binDir: path.join(fixture, 'bin') });
  const plan = engine.installedPlan(artifact, '7.0.0', s.project, 'global', home);
  t.mock.method(fs, 'mkdtempSync', () => { throw Object.assign(new Error('legacy path limit'), { code: 'ENAMETOOLONG' }); });
  assert.equal(engine.installVerified(artifact, plan, home).file, plan.file);
  assert.equal(engine.inspectInstalled(plan, home), 'reuse');
});

test('global review binds the path and rejects stale tokens without installing', (t) => {
  const s = sandbox(t), file = destination(s.home, 'global');
  const args = ['install', '--repo', '--mode', 'global', '--only', 'opencode'];
  const review = token(s.run(...args, '--dry-run'));
  assert.equal(fs.existsSync(file), false);
  const refused = s.run(...args, '--expect', '0'.repeat(64));
  assert.notEqual(refused.status, 0);
  assert.equal(fs.existsSync(file), false);
  const applied = s.run(...args, '--expect', review);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.ok(fs.existsSync(file));
  assert.equal(fs.existsSync(path.join(s.home, '.nitm')), false);
});

test('patch token binds the home and refuses a destination changed after preview', (t) => {
  const s = sandbox(t), file = destination(s.home, 'project');
  const review = token(s.run('patch', '--repo', '--dry-run'));
  const otherHome = path.join(s.dir, 'other-home');
  fs.mkdirSync(otherHome, { mode: 0o700 });
  const other = spawnSync(process.execPath, [path.join(fixture, 'bin', 'cli.js'), 'patch', '--repo', '--expect', review], {
    cwd: s.project, env: { ...s.env, HOME: otherHome, USERPROFILE: otherHome, XDG_CONFIG_HOME: path.join(otherHome, '.config') }, encoding: 'utf8',
  });
  assert.notEqual(other.status, 0);
  assert.equal(fs.existsSync(path.join(otherHome, '.nitm')), false);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, 'wrong', { mode: 0o700 });
  const refused = s.run('patch', '--repo', '--expect', review);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /digest mismatch/);
  assert.equal(fs.existsSync(path.join(s.project, '.nitm')), false);
});

test('reviewed reuse becoming missing invalidates patch and global tokens', (t) => {
  for (const mode of ['project', 'global']) {
    const s = sandbox(t);
    const args = mode === 'global' ? ['install', '--repo', '--mode', 'global', '--only', 'opencode'] : ['install', '--repo'];
    const install = mode === 'global' ? s.run(...args, '--expect', token(s.run(...args, '--dry-run'))) : s.run(...args);
    assert.equal(install.status, 0, install.stdout + install.stderr);
    const patch = mode === 'global' ? ['patch', '--repo', '--mode', 'global', '--global-update', '--only', 'opencode'] : ['patch', '--repo'];
    const review = token(s.run(...patch, '--dry-run'));
    const file = destination(s.home, mode);
    fs.unlinkSync(file);
    const rejected = s.run(...patch, '--expect', review);
    assert.notEqual(rejected.status, 0, rejected.stdout + rejected.stderr);
    assert.match(clean(rejected.stdout + rejected.stderr), /token mismatch|token does not match/i);
    assert.equal(fs.existsSync(file), false);
  }
});

test('failed staged write is cleaned and the reviewed create can be retried', (t) => {
  const s = sandbox(t), file = destination(s.home, 'project');
  const review = token(s.run('patch', '--repo', '--dry-run'));
  const bytes = fs.readFileSync(path.join(fixture, 'bin', 'nitm-engine', dist.filename(engine.hostTarget())));
  const preload = path.join(s.dir, 'fail-write.js');
  fs.writeFileSync(preload, `const fs=require('node:fs'),write=fs.writeFileSync;
fs.writeFileSync=function(file,data,...rest){
 if(typeof file==='number' && Buffer.isBuffer(data) && data.equals(Buffer.from('${bytes.toString('base64')}','base64')))
  throw Object.assign(new Error('forced staged write failure'),{code:'EIO'});
 return write.call(this,file,data,...rest);
};`);
  const failed = spawnSync(process.execPath, ['--require', preload, path.join(fixture, 'bin', 'cli.js'), 'patch', '--repo', '--expect', review], {
    cwd: s.project, env: s.env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
  });
  assert.ifError(failed.error);
  assert.notEqual(failed.status, 0);
  assert.match((failed.stdout + failed.stderr).slice(-2000), /forced staged write failure/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(s.project, '.nitm')), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
  const retried = s.run('patch', '--repo', '--expect', review);
  assert.equal(retried.status, 0, retried.stdout + retried.stderr);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('interruption after publication is recovered only after a new reviewed preview', (t) => {
  const s = sandbox(t), file = destination(s.home, 'project');
  const review = token(s.run('patch', '--repo', '--dry-run'));
  const preload = path.join(s.dir, 'fail-cleanup.js');
  fs.writeFileSync(preload, `const fs=require('node:fs'),remove=fs.rmSync;
fs.rmSync=function(p,...args){if(String(p).includes('.nitm-stage-')) throw Error('forced cleanup interruption');return remove.call(this,p,...args)};`);
  const interrupted = spawnSync(process.execPath, ['--require', preload, path.join(fixture, 'bin', 'cli.js'), 'patch', '--repo', '--expect', review], {
    cwd: s.project, env: s.env, encoding: 'utf8',
  });
  assert.ifError(interrupted.error);
  assert.notEqual(interrupted.status, 0);
  assert.match(interrupted.stdout + interrupted.stderr, /forced cleanup interruption/);
  assert.equal(fs.statSync(file).nlink, 2);
  assert.equal(fs.existsSync(path.join(s.project, '.nitm')), false);
  const preview = s.run('patch', '--repo', '--dry-run');
  const recovery = token(preview);
  assert.match(preview.stdout, /; recover\)/);
  assert.equal(fs.statSync(file).nlink, 2);
  const stale = s.run('patch', '--repo', '--expect', review);
  assert.notEqual(stale.status, 0);
  assert.equal(fs.statSync(file).nlink, 2);
  const stage = fs.readdirSync(path.dirname(file)).find((name) => name.startsWith('.nitm-stage-'));
  const original = path.join(path.dirname(file), stage), moved = original + '-moved';
  fs.renameSync(original, moved);
  const movedStage = s.run('patch', '--repo', '--expect', recovery);
  assert.notEqual(movedStage.status, 0);
  assert.equal(fs.statSync(file).nlink, 2);
  fs.renameSync(moved, original);
  const applied = s.run('patch', '--repo', '--expect', recovery);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.equal(fs.statSync(file).nlink, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('unrelated hard links never qualify for recovery', (t) => {
  const s = sandbox(t), file = destination(s.home, 'project');
  const install = s.run('install', '--repo');
  assert.equal(install.status, 0, install.stdout + install.stderr);
  fs.linkSync(file, path.join(s.dir, 'unrelated'));
  const refused = s.run('patch', '--repo', '--dry-run');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /Unsafe engine installation hard links/);
  assert.equal(fs.statSync(file).nlink, 2);
});

test('a lookalike stage directory never qualifies for recovery', (t) => {
  const s = sandbox(t), file = destination(s.home, 'project');
  const install = s.run('install', '--repo');
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const lookalike = path.join(path.dirname(file), '.nitm-stage-backup');
  fs.mkdirSync(lookalike, { mode: 0o700 });
  fs.linkSync(file, path.join(lookalike, path.basename(file)));
  const refused = s.run('patch', '--repo', '--dry-run');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /Unsafe engine installation hard links/);
  assert.equal(fs.statSync(file).nlink, 2);
  assert.ok(fs.existsSync(lookalike));
});

test('global transaction can review and complete interrupted engine cleanup', (t) => {
  const s = sandbox(t), file = destination(s.home, 'global');
  const args = ['install', '--repo', '--mode', 'global', '--only', 'opencode'];
  const review = token(s.run(...args, '--dry-run'));
  const preload = path.join(s.dir, 'fail-cleanup.js');
  fs.writeFileSync(preload, `const fs=require('node:fs'),remove=fs.rmSync;
fs.rmSync=function(p,...args){if(String(p).includes('.nitm-stage-')) throw Error('forced cleanup interruption');return remove.call(this,p,...args)};`);
  const interrupted = spawnSync(process.execPath, ['--require', preload, path.join(fixture, 'bin', 'cli.js'), ...args, '--expect', review], {
    cwd: s.project, env: s.env, encoding: 'utf8',
  });
  assert.notEqual(interrupted.status, 0);
  assert.match(interrupted.stdout + interrupted.stderr, /forced cleanup interruption/);
  assert.equal(fs.statSync(file).nlink, 2);
  const preview = s.run(...args, '--dry-run');
  const recovery = token(preview);
  assert.match(preview.stdout, /; recover\)/);
  assert.equal(fs.statSync(file).nlink, 2);
  const applied = s.run(...args, '--expect', recovery);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.equal(fs.statSync(file).nlink, 1);
});

test('a linked engine ancestor is refused before global transaction writes', (t) => {
  const s = sandbox(t), args = ['install', '--repo', '--mode', 'global', '--only', 'opencode'];
  const review = token(s.run(...args, '--dry-run'));
  const config = path.join(s.home, '.config');
  fs.symlinkSync(s.dir, config);
  const refused = s.run(...args, '--expect', review);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /Unsafe engine installation path/);
  assert.equal(fs.existsSync(path.join(s.project, '.nitm')), false);
  assert.equal(fs.existsSync(path.join(s.home, '.local')), false);
});

test('offline simulated upgrade installs the verified destination', (t) => {
  const s = sandbox(t), cli = path.join(fixture, 'bin/cli.js');
  const install = s.run('install', '--repo');
  assert.equal(install.status, 0, install.stdout + install.stderr);
  assert.equal(fs.readFileSync(path.join(s.project, '.toolkit-version'), 'utf8').trim(), '7.0.0');
  const script = `const cli=require(process.argv[1]);
const result=cli.cmdUpgrade(process.cwd(),cli.parseFlags(['upgrade','7.0.0','--repo']),{
  platform: 'linux',
  npmView:()=> '7.0.0',
  spawn:(cmd,args,opts)=>require('node:child_process').spawnSync(process.execPath,[process.argv[1],...args.slice(2)],opts)
});
process.exitCode=result.status;`;
  const result = spawnSync(process.execPath, ['-e', script, cli], { cwd: s.project, env: s.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(fs.existsSync(destination(s.home, 'project')));
});

test('a pre-7 upgrade without its catalogue still refuses', (t) => {
  const s = sandbox(t), pkg = path.join(s.dir, 'missing-catalogue');
  fs.cpSync(fixture, pkg, { recursive: true });
  fs.unlinkSync(path.join(pkg, 'bin/earlier-template-history.json.gz'));
  fs.writeFileSync(path.join(s.project, '.toolkit-version'), '6.0.0\n');
  const result = spawnSync(process.execPath, [path.join(pkg, 'bin/cli.js'), 'patch', '--repo', '--dry-run'],
    { cwd: s.project, env: s.env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /no earlier template catalogue.*nothing was changed/i);
  assert.equal(fs.readFileSync(path.join(s.project, '.toolkit-version'), 'utf8'), '6.0.0\n');
});
