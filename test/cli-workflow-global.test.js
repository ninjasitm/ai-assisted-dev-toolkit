'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const symlink = require('./helpers/symlink.js');
const cli = require('../bin/cli.js');
const { spawnSync, PKG_VERSION, openCode, keptAgentsNotice, agentsNotices, globalEnv, globalFixture, treeHash, tmp, sha } = require('./helpers/cli-workflow.js');

test('ordinary global-mode patch checks global transactions without following foreign skills', async (t) => {
  const f = globalFixture(t), g = require('../bin/global.js');
  const install = f.apply('install', '--mode', 'global', '--only', 'opencode');
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const { root, state } = g.locations({ home: f.home, xdg: null });
  const lock = path.join(state, 'lock');
  const snapshot = () => Object.fromEntries(fs.readdirSync(f.project, { recursive: true }).flatMap((key) => {
    const file = path.join(f.project, key);
    return fs.lstatSync(file).isFile() ? [[key, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]] : [];
  }));
  const agents = path.join(f.project, 'AGENTS.md');
  const rejected = (pattern) => {
    fs.rmSync(agents, { force: true });
    const before = snapshot();
    const result = f.invoke({}, 'patch');
    assert.deepEqual(snapshot(), before, result.stdout + result.stderr);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, pattern);
  };
  await t.test('foreign link', (t) => {
    const link = path.join(root, 'skills', 'personal');
    if (!symlink(t, 'missing-personal-skill', link, 'dir')) return;
    const result = f.invoke({}, 'patch');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.readlinkSync(link), 'missing-personal-skill');
  });
  await t.test('held lock', () => {
    fs.writeFileSync(lock, '', { mode: 0o600 });
    try { rejected(/lock/i); }
    finally { fs.unlinkSync(lock); }
  });
  await t.test('unrelated pending transaction', () => {
    const other = path.join(f.d, 'other-project');
    fs.mkdirSync(other);
    const options = { home: f.home, xdg: null, version: PKG_VERSION, units: {}, globalPlan: 'none',
      context: { checkout: other, command: 'patch', migration: { project: { version: '6.0.0' } } },
      project: { root: other, writes: [] } };
    const { token } = g.preview(options);
    assert.throws(() => g.apply({ ...options, expect: token,
      projectStep() { throw Error('interrupted'); } }), /interrupted/);
    fs.unlinkSync(lock);
    rejected(/interrupted operation differs/i);
  });
});

test('project patch refusals explain recovery even with options before the command', (t) => {
  const f = globalFixture(t), globalInstall = require('../bin/global.js');
  const options = { home: f.home, xdg: null, version: PKG_VERSION, units: {}, globalPlan: 'none',
    context: { checkout: f.project, migration: { project: { version: '6.0.0' } } },
    project: { root: f.project, writes: [] } };
  const plan = globalInstall.preview(options);
  assert.throws(() => globalInstall.apply({ ...options, expect: plan.token,
    projectStep() { throw Error('interrupted'); } }), /interrupted/);
  const state = globalInstall.locations(options).state;
  const refused = f.invoke({}, '--dry-run', 'patch', '--bogus');
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stdout + refused.stderr, /To undo the interrupted upgrade/);

  fs.writeFileSync(path.join(state, 'pending.json'), '{');
  for (const args of [['--dry-run', 'patch'], ['--mode', 'bogus', 'patch']]) {
    const damaged = f.invoke({}, ...args);
    const output = damaged.stdout + damaged.stderr;
    assert.equal(damaged.status, 1, output);
    assert.match(output, /Damaged or unsupported pending\.json/);
    assert.ok(output.includes(`Upgrade backups: ${path.join(state, 'upgrade-backups')}`), output);
    assert.match(output, /copy.*aside[\s\S]*move .*pending\.json aside/i);
  }
});

test('DEPLOY.md is project-local across harnesses and an existing copy stays for review', (t) => {
  for (const layout of ['repo', 'monorepo']) {
    const f = globalFixture(t), key = path.join(f.project, 'DEPLOY.md');
    const result = f.invoke({}, 'install', `--${layout}`, '--env', 'cursor', '--only', 'cursor');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(fs.existsSync(key), `${layout}: environment selection omitted DEPLOY.md`);
    fs.writeFileSync(key, 'operator deployment settings\n');
    const forced = f.invoke({}, 'install', `--${layout}`, '--env', 'cursor', '--force');
    assert.equal(forced.status, 0, forced.stdout + forced.stderr);
    assert.match(forced.stdout, /DEPLOY\.md.*kept/);
    const patch = f.invoke({}, 'patch', `--${layout}`, '--env', 'cursor', '--dry-run');
    assert.match(patch.stdout, /DEPLOY\.md.*kept/);
    assert.equal(fs.readFileSync(key, 'utf8'), 'operator deployment settings\n');
  }
  const f = globalFixture(t);
  assert.equal(f.apply('install', '--mode', 'global', '--only', 'opencode').status, 0);
  assert.equal(fs.existsSync(path.join(f.home, '.config/opencode/DEPLOY.md')), false);
});

test('initial global install --force preserves and reports unowned project files without toolkit metadata', (t) => {
  const f = globalFixture(t);
  const agent = path.join(f.project, 'AGENTS.md');
  const skill = path.join(f.project, '.agents', 'skills', 'logging', 'SKILL.md');
  const handoff = path.join(f.project, '.nitm', 'BOOTSTRAP.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.mkdirSync(path.dirname(handoff));
  fs.writeFileSync(agent, 'operator instructions');
  fs.writeFileSync(skill, 'operator logging skill');
  fs.writeFileSync(handoff, 'operator handoff');
  assert.equal(fs.existsSync(path.join(f.project, '.nitm', 'toolkit.json')), false);
  const args = ['install', '--mode', 'global', '--only', 'opencode', '--force'];
  const preview = f.invoke({}, ...args, '--dry-run');
  const token = f.token(preview);
  assert.match(preview.stdout, /AGENTS\.md: review required/);
  assert.match(preview.stdout, /logging\/SKILL\.md: review required/);
  assert.match(preview.stdout, /BOOTSTRAP\.md: review required/);
  assert.deepEqual(agentsNotices(preview.stdout), [keptAgentsNotice('/nitm:bootstrap', true)]);
  const applied = f.invoke({}, ...args, '--expect', token);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.match(applied.stdout, /AGENTS\.md: review required/);
  assert.match(applied.stdout, /logging\/SKILL\.md: review required/);
  assert.deepEqual(agentsNotices(applied.stdout), [keptAgentsNotice('/nitm:bootstrap')]);
  assert.equal(fs.readFileSync(agent, 'utf8'), 'operator instructions');
  assert.equal(fs.readFileSync(skill, 'utf8'), 'operator logging skill');
  assert.equal(fs.readFileSync(handoff, 'utf8'), 'operator handoff');
});

test('global install --force keeps customized project-owned and unowned files', (t) => {
  const f = globalFixture(t);
  const args = ['install', '--mode', 'global', '--only', 'opencode'];
  assert.equal(f.apply(...args).status, 0);
  const file = path.join(f.project, '.agents', 'skills', 'logging', 'SKILL.md');
  fs.writeFileSync(file, 'custom project skill');
  const unowned = path.join(f.project, '.agents', 'skills', 'issue-tracker', 'SKILL.md');
  fs.writeFileSync(unowned, 'unowned project skill');
  const manifestPath = path.join(f.project, '.nitm', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath));
  delete manifest.files['.agents/skills/issue-tracker/SKILL.md'];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const result = f.apply('install', '--force');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), 'custom project skill');
  assert.equal(fs.readFileSync(unowned, 'utf8'), 'unowned project skill');
  assert.match(result.stdout, /logging\/SKILL\.md: review required/);
});

for (const type of ['repo', 'monorepo']) test(`switches edit only OpenCode command entries: ${type}`, (t) => {
  const f = globalFixture(t);
  const init = f.invoke({}, 'install', `--${type}`, '--only', 'opencode');
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const file = path.join(f.project, '.opencode', 'opencode.jsonc');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('{\n', '{\n  // keep\n  "model":"mine",\n'));
  const before = require('../bin/opencode-commands.js').values(fs.readFileSync(file, 'utf8'));
  for (const mode of ['global', 'project']) {
    const result = f.apply('patch', `--${type}`, '--mode', mode);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const config = fs.readFileSync(file, 'utf8');
    const after = require('../bin/opencode-commands.js').values(config);
    assert.match(config, /{\n  \/\/ keep\n  "model":"mine",\n/);
    assert.equal(after['nitm:plan'], before['nitm:plan']);
    assert.equal(Object.hasOwn(after, 'nitm:factory'), mode === 'project');
  }
});

test('switch skip-path retains the whole matching skill unit', (t) => {
  const f = globalFixture(t);
  assert.equal(f.invoke({}, 'install', '--only', 'opencode').status, 0);
  const skill = path.join(f.project, '.agents', 'skills', 'using-superpowers');
  const before = treeHash(skill);
  const multi = path.join(f.project, '.agents', 'skills', 'test-driven-development');
  const beforeMulti = treeHash(multi);
  const result = f.apply('patch', '--mode', 'global', '--skip-path', '.agents/skills/using-superpowers',
    '--skip-path', '.agents/skills/test-driven-development/SKILL.md');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(treeHash(skill), before);
  assert.equal(treeHash(multi), beforeMulti);
  assert.match(result.stdout, /Keep skipped project copy/);
});

test('switch keeps clean files inside a nested repository and names them', (t) => {
  const f = globalFixture(t);
  assert.equal(f.invoke({}, 'install', '--only', 'opencode').status, 0);
  const nested = path.join(f.project, '.opencode', 'agents');
  assert.equal(spawnSync('git', ['init', nested], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).status, 0);
  const file = path.join(nested, 'planner.md');
  const before = fs.readFileSync(file);
  const preview = f.invoke({}, 'patch', '--mode', 'global', '--dry-run');
  const token = f.token(preview);
  assert.match(preview.stdout, /Keep .*\.opencode\/agents\/planner\.md.*nested repository/i);
  const applied = f.invoke({}, 'patch', '--mode', 'global', '--expect', token);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('a project manifest cannot vouch for a customized agent during patch or switch', (t) => {
  const f = globalFixture(t);
  assert.equal(f.invoke({}, 'install', '--only', 'opencode').status, 0);
  const key = '.opencode/agents/planner.md';
  const file = path.join(f.project, key);
  fs.writeFileSync(file, 'operator planner\n');
  const manifestPath = path.join(f.project, '.nitm/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath));
  manifest.files[key] = sha(file);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const switchArgs = ['patch', '--mode', 'global'];
  const preview = f.invoke({}, ...switchArgs, '--dry-run');
  const token = f.token(preview);
  assert.match(preview.stdout, /Keep customized or unowned project copy: \.opencode\/agents\/planner\.md/);
  assert.equal(f.invoke({}, ...switchArgs, '--expect', token).status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'operator planner\n');
});

test('patch does not update customized agent or handoff bytes listed in its manifest', (t) => {
  const f = globalFixture(t);
  assert.equal(f.invoke({}, 'install', '--only', 'opencode').status, 0);
  const manifestPath = path.join(f.project, '.nitm/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath));
  const keys = ['.opencode/agents/planner.md', '.nitm/BOOTSTRAP.md'];
  for (const key of keys) {
    const file = path.join(f.project, key);
    fs.writeFileSync(file, `customized ${key}\n`);
    manifest.files[key] = sha(file);
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const patched = f.invoke({}, 'patch');
  assert.equal(patched.status, 0, patched.stdout + patched.stderr);
  for (const key of keys) assert.equal(fs.readFileSync(path.join(f.project, key), 'utf8'), `customized ${key}\n`);
});

test('install without force keeps a pre-existing customized handoff', (t) => {
  const f = globalFixture(t);
  const handoff = path.join(f.project, '.nitm/BOOTSTRAP.md');
  fs.mkdirSync(path.dirname(handoff));
  fs.writeFileSync(handoff, 'operator handoff');
  const result = f.invoke({}, 'install', '--only', 'opencode');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(handoff, 'utf8'), 'operator handoff');
  assert.match(result.stdout + result.stderr, /BOOTSTRAP\.md.*customized.*kept/i);
});

test('switch reports the exact held file immediately and on a fresh preview', (t) => {
  const f = globalFixture(t);
  assert.equal(f.invoke({}, 'install', '--only', 'opencode').status, 0);
  const target = path.join(f.project, '.opencode', 'agents', 'planner.md');
  const inject = path.join(f.d, 'hold.js');
  fs.writeFileSync(inject, `const fs=require('fs'), rename=fs.renameSync;
    fs.renameSync=function(from,to){const r=rename.apply(this,arguments);
      if(from===${JSON.stringify(target)} && to.includes(require('node:path').sep+'removing-')) {
        fs.writeFileSync(to,'unreviewed held bytes');fs.writeFileSync(from,'new operator file');
      }return r;
    };`);
  const args = ['patch', '--mode', 'global'];
  const failed = f.invoke({ NODE_OPTIONS: `--require=${inject}` }, ...args, '--expect', f.token(f.invoke({}, ...args, '--dry-run')));
  assert.equal(failed.status, 1);
  const projectNit = path.join(f.project, '.nitm');
  const holder = fs.readdirSync(projectNit).find((key) => key.startsWith('removing-'));
  const held = path.join(projectNit, holder, '.opencode', 'agents', 'planner.md');
  assert.ok((failed.stdout + failed.stderr).includes(held), failed.stdout + failed.stderr);
  const state = path.join(f.home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  const pending = JSON.parse(fs.readFileSync(path.join(state, 'pending.json')));
  assert.equal(path.join(f.project, pending.project.held), held);
  const locked = f.invoke({}, ...args, '--dry-run');
  assert.equal(locked.status, 1);
  assert.ok((locked.stdout + locked.stderr).includes(held), locked.stdout + locked.stderr);
  fs.unlinkSync(path.join(state, 'lock'));
  const resumed = f.invoke({}, ...args, '--dry-run');
  assert.equal(resumed.status, 1);
  assert.ok((resumed.stdout + resumed.stderr).includes(held), resumed.stdout + resumed.stderr);
  assert.equal(fs.readFileSync(held, 'utf8'), 'unreviewed held bytes');
  assert.equal(fs.readFileSync(target, 'utf8'), 'new operator file');
});

test('project staging crash leaves journaled paths at before or after hashes and recovers', { skip: process.platform !== 'linux' && 'fault injection requires Linux /proc/self/fd' }, (t) => {
  const f = globalFixture(t);
  assert.equal(f.invoke({}, 'install', '--only', 'opencode').status, 0);
  const inject = path.join(f.d, 'partial.js');
  fs.writeFileSync(inject, `const fs=require('fs'),old=fs.writeSync;fs.writeSync=function(fd,b,o,l,p){let n='';try{n=fs.readlinkSync('/proc/self/fd/'+fd)}catch{}if(n.startsWith(${JSON.stringify(f.project + '/')})&&n.includes('/.nitm-')){old.call(this,fd,b,o,Math.min(3,l),p);throw Error('partial staged write')}return old.apply(this,arguments)};`);
  const args = ['patch', '--mode', 'global'];
  const first = f.token(f.invoke({}, ...args, '--dry-run'));
  const failed = f.invoke({ NODE_OPTIONS: `--require=${inject}` }, ...args, '--expect', first);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  const state = path.join(f.home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  const pending = JSON.parse(fs.readFileSync(path.join(state, 'pending.json')));
  for (const w of pending.project.writes) {
    const file = path.join(f.project, w.path);
    const hash = fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
    assert.ok(hash === w.before || hash === w.after, w.path);
  }
  fs.unlinkSync(path.join(state, 'lock'));
  const fresh = f.token(f.invoke({}, ...args, '--dry-run'));
  assert.notEqual(first, fresh);
  const recovered = f.invoke({}, ...args, '--expect', fresh);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
});

test('switch-back permits newer global content without changing it, while global downgrade fails', (t) => {
  const f = globalFixture(t);
  assert.equal(f.apply('install', '--mode', 'global', '--only', 'opencode').status, 0);
  const root = path.join(f.home, '.config', 'opencode');
  const state = path.join(f.home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit', 'state.json');
  // Newer than this package, whatever its version.
  const pkgMajor = Number(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version.split('.')[0]);
  const data = JSON.parse(fs.readFileSync(state)); data.version = `${pkgMajor + 1}.1.0`;
  fs.writeFileSync(state, JSON.stringify(data));
  const before = treeHash(root), stateBytes = fs.readFileSync(state);
  const denied = f.invoke({}, 'patch', '--global-update', '--dry-run');
  assert.equal(denied.status, 1);
  assert.match(denied.stdout + denied.stderr, /downgrade/i);
  const result = f.apply('patch', '--mode', 'project');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(treeHash(root), before);
  assert.deepEqual(fs.readFileSync(state), stateBytes);
});

test('usage describes global mode review and switch-back behavior', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /global writes.*--dry-run.*--expect/i);
  assert.match(result.stdout, /global content stays.*project mode/i);
});

test('global preflight accepts prefixed OpenCode V2 and rejects V1 without writes', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  const env = globalEnv(home, bin);
  const invoke = () => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'install', '--mode', 'global', '--only', 'opencode', '--dry-run'], { cwd: project, env, encoding: 'utf8' });
  openCode(bin, 'opencode v2.4.3');
  const before = [treeHash(home), treeHash(project)];
  const v2 = invoke();
  assert.equal(v2.status, 0, v2.stdout + v2.stderr);
  assert.match(v2.stdout, /Review token: [a-f0-9]{64}/);
  assert.deepEqual([treeHash(home), treeHash(project)], before);
  openCode(bin, 'opencode v1.9.0');
  const v1 = invoke();
  assert.equal(v1.status, 1, v1.stdout + v1.stderr);
  assert.match(v1.stdout + v1.stderr, /OpenCode V2 or later is required/);
  assert.deepEqual([treeHash(home), treeHash(project)], before);
});

test('switch fails without writes when needed content is absent in both scopes', (t) => {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8' });
  const install = ['install', '--mode', 'global', '--only', 'opencode'];
  const preview = invoke(...install, '--dry-run');
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  const applied = invoke(...install, '--expect', preview.stdout.match(/Review token: ([a-f0-9]{64})/)[1]);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  const globalRoot = path.join(home, '.config', 'opencode');
  fs.rmSync(path.join(globalRoot, 'skills', 'using-superpowers'), { recursive: true });
  assert.equal(fs.existsSync(path.join(project, '.agents', 'skills', 'using-superpowers')), false);
  const before = [treeHash(project), treeHash(globalRoot)];
  const result = invoke('patch', '--mode', 'project', '--skip-path', '.agents/skills/using-superpowers', '--expect', '0'.repeat(64));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Needed content/);
  assert.deepEqual([treeHash(project), treeHash(globalRoot)], before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'))).mode, 'global');
});
