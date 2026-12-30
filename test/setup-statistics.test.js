'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// Setup turns usage statistics on for a new user, says so, and never changes an earlier choice.
// The engine-running cases build ./cmd/nitm and skip when Go is unavailable.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const toolStub = require('./helpers/tool-stub.js');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const INSTALL_TIMEOUT_MS = 240_000; // The test runner allows 20 minutes for this whole file.
const engine = require('../bin/engine.js');
const setup = require('../bin/v7-setup.js');
const dist = require('../scripts/v7-dist.js');

const COMMAND = 'npx nitm-ai-assisted-dev-toolkit engine run -- analytics';
const ON = `Usage statistics are on. They stay on this computer. Turn them off with: ${COMMAND} off. Erase them with: ${COMMAND} erase`;
const WOULD = ON.replace('are on', 'would be turned on');
const KEPT = `Usage statistics are off (setup leaves an earlier choice as it is). Turn them on with: ${COMMAND} on`;

test('statistics step: every answer the engine can give, and none', () => {
  const verified = { status: 'verified' };
  const say = (run, write = true, e = verified) => setup.statisticsStep('/x', e, { write, run });
  const answer = (out, status = 0) => () => ({ status, stdout: typeof out === 'string' ? out : JSON.stringify(out) });
  assert.equal(say(answer({ enabled: true, changed: true })), ON);
  assert.equal(say(answer({ enabled: true, changed: false })), ON);
  assert.equal(say(answer({ enabled: true, changed: true }), false), WOULD);
  assert.equal(say(answer({ enabled: true, changed: false }), false), ON);
  for (const write of [true, false]) assert.equal(say(answer({ enabled: false, changed: false }), write), KEPT);
  const failed = [answer(''), answer('{}'), answer('null'), answer({ enabled: true, changed: true }, 1), () => { throw new Error('ENOENT'); }];
  for (const run of failed) assert.match(say(run), /^Usage statistics are off \(they couldn't be set up.*analytics on$/);
  for (const e of [null, { status: 'unavailable' }, { status: 'unsupported' }]) {
    assert.match(say(() => assert.fail('ran'), true, e), /^Usage statistics are off \(the engine can't run here\).*analytics on$/);
  }
  let args;
  say((_e, given) => { args = given; return { status: 0, stdout: '{}' }; }, false);
  assert.deepEqual(args, ['analytics', 'setup', '--root', '/x', '--dry-run']);
});

let work;
let bin;
let bare;
before(() => {
  const host = engine.hostTarget();
  if (!host) return;
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-stats-')));
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const copy = (name) => {
    const pkg = path.join(work, name);
    for (const part of ['bin', 'scripts', 'src', 'package.json']) fs.cpSync(path.join(ROOT, part), path.join(pkg, part), { recursive: true });
    for (const f of [engine.PIN_FILE, engine.BUNDLE_DIR]) fs.rmSync(path.join(pkg, 'bin', f), { recursive: true, force: true });
    return path.join(pkg, 'bin');
  };
  const file = path.join(work, 'nitm');
  const r = spawnSync('go', ['build', '-trimpath', '-o', file, './cmd/nitm'], {
    cwd: ROOT, encoding: 'utf8', timeout: 170000,
    env: { ...process.env, GOTOOLCHAIN: 'local', GOPROXY: 'off', GOFLAGS: '', CGO_ENABLED: '0' },
  });
  if (r.error && r.error.code === 'ENOENT') return;
  assert.equal(r.status, 0, r.stderr);
  bare = copy('bare');
  bin = copy('pkg');
  const dir = path.join(bin, engine.BUNDLE_DIR);
  fs.mkdirSync(dir);
  const artifacts = dist.targets.map((target) => {
    const bytes = target === host ? fs.readFileSync(file) : Buffer.from(`dummy ${target}\n`);
    fs.writeFileSync(path.join(dir, dist.filename(target)), bytes);
    return { target, file: dist.filename(target), sha256: sha(bytes) };
  });
  const manifest = Buffer.from(`${JSON.stringify({ schema: 1, goVersion: 'go1.22.0', sourceRevision: 'b'.repeat(40), artifacts }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(bin, engine.PIN_FILE), `${sha(manifest)}\n`);
});
after(() => { if (work) fs.rmSync(work, { recursive: true, force: true }); });

let count = 0;
// A new user with one project, and what setup does there.
function user(t) {
  if (!bin) { t.skip('Go toolchain or host target unavailable'); return null; }
  const base = path.join(work, `user-${count++}`);
  const home = path.join(base, 'home');
  const project = (name) => {
    const cwd = path.join(base, name);
    fs.mkdirSync(cwd, { recursive: true });
    assert.equal(spawnSync('git', ['init', '-q', cwd]).status, 0);
    return cwd;
  };
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const host = path.join(base, 'bin');
  fs.mkdirSync(host);
  toolStub(host, 'opencode', "console.log('2.4.3');"); // global mode asks its version
  const config = path.join(home, '.config');
  const engineConfig = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : config;
  const run = (args, cwd, from = bin) => {
    const r = spawnSync(process.execPath, [path.join(from, 'cli.js'), ...args], {
      cwd, encoding: 'utf8', timeout: INSTALL_TIMEOUT_MS,
      env: { ...process.env, PATH: host + path.delimiter + process.env.PATH, HOME: home, USERPROFILE: home, APPDATA: config,
        XDG_CONFIG_HOME: config, XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local', 'share') },
    });
    const command = `nitm ${args.join(' ')}`;
    assert.notEqual(r.error?.code, 'ETIMEDOUT', `${command} timed out after ${INSTALL_TIMEOUT_MS} ms`);
    if (r.error) throw r.error;
    assert.equal(r.signal, null, `${command} was killed by ${r.signal}`);
    return r;
  };
  const says = (args, cwd, from) => {
    const r = run(args, cwd, from);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout.split('\n').filter((l) => l.includes('Usage statistics')).map((l) => l.replace(/^.*?Usage/, 'Usage'));
  };
  const files = () => {
    const dir = path.join(engineConfig, 'nitm', 'factory');
    if (!fs.existsSync(dir)) return {};
    return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath || e.path, e.name)).map((p) => [p, fs.readFileSync(p, 'utf8')]));
  };
  const settings = () => Object.keys(files()).find((p) => path.basename(p) === 'settings');
  const analytics = (what, cwd) => assert.equal(run(['engine', 'run', '--', 'analytics', what], cwd).status, 0);
  return { project, run, says, files, settings, analytics };
}

test('install turns them on once and says so; a dry run writes nothing', (t) => {
  const u = user(t);
  if (!u) return;
  const cwd = u.project('a');
  assert.deepEqual(u.says(['install', '--dry-run'], cwd), [WOULD]);
  assert.deepEqual(u.files(), {});
  assert.deepEqual(u.says(['install'], cwd), [ON]);
  assert.match(fs.readFileSync(u.settings(), 'utf8'), /"on":true/);
  const before = u.files();
  assert.deepEqual(u.says(['install', '--force'], cwd), [ON]);
  assert.deepEqual(u.says(['install', '--force', '--dry-run'], cwd), [ON]);
  assert.deepEqual(u.says(['patch'], cwd), [], 'an upgrade has nothing to say');
  assert.deepEqual(u.files(), before);
});

test('an earlier choice, damaged or lost settings stay as they are', (t) => {
  const reach = {
    off: (u, cwd) => u.analytics('off', cwd),
    erased: (u, cwd) => u.analytics('erase', cwd),
    damaged: (u) => fs.writeFileSync(u.settings(), 'x'),
    missing: (u) => fs.rmSync(u.settings()),
  };
  for (const [name, change] of Object.entries(reach)) {
    const u = user(t);
    if (!u) return;
    const cwd = u.project('a');
    u.says(['install'], cwd);
    change(u, cwd);
    const before = u.files();
    for (const args of [['install', '--force', '--dry-run'], ['install', '--force']]) {
      assert.deepEqual(u.says(args, cwd), [KEPT], `${name}: ${args.join(' ')}`);
    }
    assert.deepEqual(u.says(['patch'], cwd), [], name);
    assert.deepEqual(u.files(), before, name);
    assert.deepEqual(u.says(['install'], u.project('b')), [ON], `${name}: another project is still new`);
  }
});

test('patch on a new project leaves them off', (t) => {
  const u = user(t);
  if (!u) return;
  assert.deepEqual(u.says(['patch'], u.project('a')), []);
  assert.equal(u.settings(), undefined);
});

test('global mode follows the same rule', (t) => {
  const u = user(t);
  if (!u) return;
  const cwd = u.project('a');
  const args = ['install', '--mode', 'global', '--only', 'opencode'];
  const dry = u.run([...args, '--dry-run'], cwd);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.ok(dry.stdout.includes(WOULD), dry.stdout);
  assert.equal(u.settings(), undefined);
  const token = /Review token: ([0-9a-f]{64})/.exec(dry.stdout)[1];
  assert.deepEqual(u.says([...args, '--expect', token], cwd), [ON]);
  assert.match(fs.readFileSync(u.settings(), 'utf8'), /"on":true/);
  u.analytics('off', cwd);
  const again = u.run([...args, '--dry-run'], cwd);
  assert.ok(again.stdout.includes(KEPT), again.stdout);
});

test('without an engine or a repository, setup succeeds and says they are off', (t) => {
  const u = user(t);
  if (!u) return;
  assert.match(u.says(['install'], u.project('a'), bare)[0], /^Usage statistics are off \(the engine can't run here\)/);
  const plain = path.join(path.dirname(u.project('b')), 'plain');
  fs.mkdirSync(plain);
  assert.match(u.says(['install'], plain)[0], /^Usage statistics are off \(they couldn't be set up/);
  assert.deepEqual(u.files(), {});
});
