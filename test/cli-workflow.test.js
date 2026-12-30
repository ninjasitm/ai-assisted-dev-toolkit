'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// Focused tests for the install/patch/upgrade workflow: dry runs, group selection,
// persisted selection, handoff, version, manifest and stale-file safety.
// Run with: npm test  (node --test). No network: upgrade tests inject npm and spawn stubs.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync: runChild } = require('child_process');
const toolStub = require('./helpers/tool-stub.js');
const symlink = require('./helpers/symlink.js');

const cli = require('../bin/cli.js');
const spawnSync = (file, args, options) => {
  const result = runChild(file, args, { timeout: 90000, ...options });
  assert.ifError(result.error);
  return result;
};

const SRC = path.join(__dirname, '..', 'src');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;
const FIXTURE = path.join(__dirname, 'data', 'ponytail-3.0.23.mjs.fixture');
const BOOTSTRAP_SRC = path.join(SRC, 'repo', '.claude', 'prompt-snippets', 'bootstrap.md');
const EXCLUDED = ['factory', 'prisma', 'bkt-cli', 'gh-cli', 'codex'];
const openCode = (bin, version = '2.4.3') => toolStub(bin, 'opencode', `console.log(${JSON.stringify(version)});`);
const keptAgentsNotice = (command, dryRun = false) =>
  `Your AGENTS.md ${dryRun ? 'will be' : 'was'} kept. Plain requests won't follow the toolkit's rules until you run ${command}.`;
const agentsNotices = (out) => out.split(/\r?\n/).filter((line) => line.startsWith('Your AGENTS.md '));
const globalEnv = (home, bin) => ({
  ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  PATH: bin + path.delimiter + process.env.PATH,
});

function globalFixture(t) {
  const d = tmp(t), home = path.join(d, 'home'), project = path.join(d, 'project'), bin = path.join(d, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  openCode(bin);
  const env = globalEnv(home, bin);
  const invoke = (extra, ...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), ...args], { cwd: project, env: { ...env, ...extra }, encoding: 'utf8' });
  const token = (r) => { assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout.match(/Review token: ([a-f0-9]{64})/)[1]; };
  const apply = (...args) => invoke({}, ...args, '--expect', token(invoke({}, ...args, '--dry-run')));
  return { d, home, project, invoke, token, apply };
}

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

function treeHash(root) {
  const hash = crypto.createHash('sha256');
  function visit(dir, rel) {
    for (const name of fs.readdirSync(dir).sort()) {
      const key = rel ? `${rel}/${name}` : name;
      const file = path.join(dir, name), st = fs.lstatSync(file);
      hash.update(`${key}\0${st.mode}\0`);
      if (st.isDirectory()) visit(file, key);
      else if (st.isSymbolicLink()) hash.update(fs.readlinkSync(file));
      else hash.update(fs.readFileSync(file));
    }
  }
  if (fs.existsSync(root)) visit(root, '');
  else hash.update('missing');
  return hash.digest('hex');
}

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

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-flow-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function sha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// Every file and directory under root, with content hashes. Directories end in '/'.
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p).split(path.sep).join('/');
      if (e.isDirectory()) {
        out[rel + '/'] = '';
        walk(p);
      } else {
        out[rel] = sha(p);
      }
    }
  };
  walk(root);
  return out;
}

function listFiles(root) {
  return Object.keys(snapshot(root)).filter((k) => !k.endsWith('/')).sort();
}

// Runs fn with console output captured and process.exitCode isolated.
function run(fn) {
  const lines = [];
  const log = console.log;
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args) => lines.push(args.join(' '));
  let result;
  let exitCode;
  try {
    result = fn();
  } finally {
    console.log = log;
    exitCode = process.exitCode || 0;
    process.exitCode = prevExit;
  }
  return { result, out: lines.join('\n'), exitCode };
}

// npm stub: `npm view <spec> <field>` returns the given text and is recorded as "<spec> <field>" in .queries.
function fakeNpm(text) {
  const fn = (spec, field) => { fn.queries.push(`${spec} ${field}`); return text; };
  fn.queries = [];
  return fn;
}

// ---- dry runs ----

test('kept root AGENTS.md gets exactly one bootstrap notice in both layouts', (t) => {
  for (const [type, env, command] of [['repo', 'codex', '$nitm-bootstrap'], ['monorepo', 'cursor', '/nitm-bootstrap']]) {
    const d = tmp(t), file = path.join(d, 'AGENTS.md');
    const own = Buffer.from('My project notes\n');
    fs.writeFileSync(file, own);
    const flags = { [type]: true, env };
    const install = run(() => cli.cmdInstall(d, { ...flags, dryRun: true }));
    assert.equal(install.exitCode, 1, 'the existing install conflict is unchanged');
    assert.deepEqual(agentsNotices(install.out), [keptAgentsNotice(command, true)]);
    for (const dryRun of [true, false]) {
      const patch = run(() => cli.cmdPatch(d, { ...flags, dryRun }));
      assert.equal(patch.exitCode, 0);
      assert.deepEqual(agentsNotices(patch.out), [keptAgentsNotice(command, dryRun)]);
    }
    const doctor = run(() => cli.cmdDoctor(d, {}));
    assert.equal(doctor.exitCode, 0);
    assert.deepEqual(agentsNotices(doctor.out), [keptAgentsNotice(command)]);
    assert.deepEqual(fs.readFileSync(file), own);
  }
});

test('bootstrap notice names every selected command, even with an older harness record', (t) => {
  const d = tmp(t);
  assert.equal(run(() => cli.cmdInstall(d, { env: 'codex' })).exitCode, 0);
  fs.writeFileSync(path.join(d, 'AGENTS.md'), 'My project notes\n');
  for (const [only, command] of [
    [['codex'], '$nitm-bootstrap'],
    [['cursor'], '/nitm-bootstrap'],
    [['claude', 'opencode'], '/nitm:bootstrap'],
    [['codex', 'cursor'], '$nitm-bootstrap (OpenAI Codex) or /nitm-bootstrap (Cursor)'],
  ]) {
    const patch = run(() => cli.cmdPatch(d, { only, dryRun: true }));
    assert.equal(patch.exitCode, 0);
    assert.deepEqual(agentsNotices(patch.out), [keptAgentsNotice(command, true)]);
  }
});

test('an incidental toolkit rule reference alone does not suppress the notice', (t) => {
  const d = tmp(t);
  const example = 'Example from another repo: `.claude/rules-snippets/agent-conduct.md`.\n';
  for (const references of [example, example.repeat(2)]) {
    fs.writeFileSync(path.join(d, 'AGENTS.md'), `My project notes.\n${references}`);
    const result = run(() => cli.cmdDoctor(d, { env: 'codex' }));
    assert.deepEqual(agentsNotices(result.out), [keptAgentsNotice('$nitm-bootstrap')]);
  }
});

test('a shortened v6 AGENTS.md with two distinct rule links is still recognized', (t) => {
  const d = tmp(t);
  const saved = spawnSync('git', ['show', '6.0.0:src/repo/AGENTS.md'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stdout, /^\|.*coding-standards\.instructions\.md.*$/m);
  // The tag also links the documentation checklist in an optional exception.
  const shortened = saved.stdout.replace(/^.*\.claude\/rules-snippets\/documentation\.md.*$\r?\n/m, '')
    .replace(/^\|.*coding-standards\.instructions\.md.*$\r?\n/m, '')
    .replace(/\{\{[A-Z0-9_]+\}\}/g, 'example');
  fs.writeFileSync(path.join(d, 'AGENTS.md'), shortened);
  assert.deepEqual(agentsNotices(run(() => cli.cmdDoctor(d, { env: 'codex' })).out), []);
});

test('all tagged and current root templates have two toolkit references', () => {
  const cwd = path.join(__dirname, '..');
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  const tags = git('tag', '--list');
  assert.equal(tags.status, 0, tags.stderr);
  let checked = 0;
  for (const type of ['repo', 'monorepo']) {
    assert.ok(cli.hasToolkitAgents(fs.readFileSync(path.join(SRC, type, 'AGENTS.md'), 'utf8')), `current ${type}`);
    checked++;
    for (const tag of tags.stdout.trim().split(/\r?\n/)) {
      const revision = `${tag}:src/${type}/AGENTS.md`;
      const file = git('show', revision);
      assert.equal(file.status, 0, file.stderr);
      assert.ok(cli.hasToolkitAgents(file.stdout), revision);
      checked++;
    }
  }
  assert.ok(checked >= 112, `expected at least 112 root templates, checked ${checked}`);
});

test('Doctor keeps the bootstrap notice out of the engine JSON exchange', (t) => {
  const d = tmp(t), engine = require('../bin/engine.js');
  fs.writeFileSync(path.join(d, 'AGENTS.md'), 'My project notes\n');
  let request;
  const resolveEngine = engine.resolveEngine, runEngine = engine.runEngine;
  engine.resolveEngine = () => ({ status: 'verified', target: 'test' });
  engine.runEngine = (_, args, { input }) => {
    if (args[0] === 'roadmap') return { status: 0, stdout: '{"status":"consistent"}' };
    request = JSON.parse(input);
    return { status: 0, stdout: '{"schemaVersion":1,"setup":{"status":"passed","gaps":[],"unchecked":[]}}' };
  };
  try {
    const result = run(() => cli.cmdDoctor(d, { env: 'codex' }));
    assert.equal(request?.schema, 1);
    assert.equal(result.result.engine.setup.setup.status, 'passed');
    assert.deepEqual(agentsNotices(result.out), [keptAgentsNotice('$nitm-bootstrap')]);
  } finally {
    Object.assign(engine, { resolveEngine, runEngine });
  }
});

test('shipped, bootstrapped and edited toolkit AGENTS.md do not get the kept-file notice', (t) => {
  for (const type of ['repo', 'monorepo']) {
    const d = tmp(t), file = path.join(d, 'AGENTS.md'), flags = { [type]: true };
    const fresh = run(() => cli.cmdInstall(d, flags));
    assert.deepEqual(agentsNotices(fresh.out), []);
    if (type === 'monorepo') {
      const app = path.join(d, 'apps', 'orders');
      fs.mkdirSync(app, { recursive: true });
      fs.writeFileSync(path.join(app, 'AGENTS.md'), 'My app notes\n');
    }
    const doctor = () => run(() => cli.cmdDoctor(d, flags));
    const unbootstrapped = doctor();
    assert.ok(unbootstrapped.result.placeholders.includes('AGENTS.md'));
    assert.deepEqual(agentsNotices(unbootstrapped.out), []);
    for (const old of ['1.0.0', '3.0.0', '6.0.0', null]) {
      const read = old && spawnSync('git', ['show', `${old}:src/${type}/AGENTS.md`], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
      if (read) assert.equal(read.status, 0, read.stderr);
      const original = read ? read.stdout : fs.readFileSync(path.join(SRC, type, 'AGENTS.md'), 'utf8');
      fs.writeFileSync(file, original.replace(/\{\{[A-Z0-9_]+\}\}/g, 'example') + '\nMy additional rules.\n');
      assert.deepEqual(agentsNotices(doctor().out), [], `${type} ${old || 'current'}`);
    }
  }
});

test('dry-run install: lists adds, writes nothing, exits 0 on an empty repo', (t) => {
  const d = tmp(t);
  const before = snapshot(d);
  const r = run(() => cli.cmdInstall(d, { repo: true, dryRun: true }));
  assert.deepEqual(snapshot(d), before);
  assert.equal(r.exitCode, 0);
  assert.ok(r.result.planned.add > 0);
  assert.equal(r.result.planned.overwrite + r.result.planned.conflict, 0);
  assert.equal(r.result.copied, 0);
  assert.match(r.out, /Would add \(\d+\):/);
  assert.match(r.out, /\.nitm[\\/]BOOTSTRAP\.md: create/);
});

test('dry-run install: existing files are conflicts (exit 1); --force lists overwrites instead', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  fs.writeFileSync(path.join(d, 'AGENTS.md'), 'mine');
  const before = snapshot(d);
  const plain = run(() => cli.cmdInstall(d, { repo: true, dryRun: true }));
  assert.deepEqual(snapshot(d), before);
  assert.equal(plain.exitCode, 1);
  assert.ok(plain.result.conflicts > 0);
  assert.ok(plain.out.includes(`This project already has toolkit ${PKG_VERSION}. Nothing was changed.`), plain.out);
  assert.doesNotMatch(plain.out, /AGENTS\.md|--force/);
  const forced = run(() => cli.cmdInstall(d, { repo: true, force: true, dryRun: true }));
  assert.deepEqual(snapshot(d), before);
  assert.equal(forced.exitCode, 0);
  assert.ok(forced.result.planned.overwrite > 0);
  assert.equal(forced.result.planned.conflict, 0);
});

test('dry-run patch: lists adds and skips, writes nothing', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  fs.rmSync(path.join(d, 'AGENTS.md'));
  fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'mine');
  const before = snapshot(d);
  const r = run(() => cli.cmdPatch(d, { repo: true, dryRun: true }));
  assert.deepEqual(snapshot(d), before);
  assert.equal(r.exitCode, 0);
  assert.equal(r.result.planned.add, 1);
  assert.ok(r.result.skipped > 0);
  assert.match(r.out, /Would add \(1\):\n\s+- AGENTS\.md/);
  assert.match(r.out, /- CLAUDE\.md \(kept, differs from template\)/);
});

test('dry-run and real patch: a file where a directory must go is a conflict, never overwritten', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  fs.rmSync(path.join(d, 'docs'), { recursive: true, force: true });
  fs.writeFileSync(path.join(d, 'docs'), 'a file, not a directory');
  const before = snapshot(d);
  const dry = run(() => cli.cmdPatch(d, { repo: true, dryRun: true }));
  assert.deepEqual(snapshot(d), before);
  assert.equal(dry.exitCode, 1);
  assert.ok(dry.result.conflicts > 0);
  const real = run(() => cli.cmdPatch(d, { repo: true }));
  assert.equal(real.exitCode, 1);
  assert.equal(fs.readFileSync(path.join(d, 'docs'), 'utf8'), 'a file, not a directory');
});

test('dry-run never persists the selection', (t) => {
  const d = tmp(t);
  const before = snapshot(d);
  run(() => cli.cmdInstall(d, { repo: true, dryRun: true, exclude: ['factory'] }));
  assert.deepEqual(snapshot(d), before);
  assert.equal(fs.existsSync(path.join(d, '.nitm')), false);
});

// ---- upgrade: pinned version, dry run ----

test('upgrade --dry-run: resolves and pins the version, runs its dry run, writes nothing', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  fs.writeFileSync(path.join(d, 'AGENTS.md'), 'My project notes\n');
  const before = snapshot(d);
  const calls = [];
  const npmView = fakeNpm('7.0.0\n');
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    cli.cmdPatch(opts.cwd, cli.parseFlags(args.slice(2)));
    return { status: process.exitCode || 0 };
  };
  const r = run(() => cli.cmdUpgrade(d, { _: ['upgrade'], dryRun: true, env: 'codex' }, { npmView, spawn, platform: 'linux' }));
  assert.deepEqual(snapshot(d), before);
  assert.deepEqual(npmView.queries, ['nitm-ai-assisted-dev-toolkit dist-tags.latest']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'npx');
  assert.deepEqual(calls[0].args, ['--yes', 'nitm-ai-assisted-dev-toolkit@7.0.0', 'patch', '--env', 'codex', '--dry-run']);
  assert.equal(calls[0].cwd, d);
  assert.match(r.out, /Resolved nitm-ai-assisted-dev-toolkit@7\.0\.0/);
  assert.match(r.out, /Dry run complete; nothing was written/);
  assert.deepEqual(agentsNotices(r.out), [keptAgentsNotice('$nitm-bootstrap', true)]);
  assert.equal(r.exitCode, 0);
});

test('upgrade: forwards selection flags to the pinned run', () => {
  const args = cli.upgradeArgs({ exclude: ['factory', 'codex'], only: [] }, '5.0.1');
  assert.deepEqual(args, ['--yes', 'nitm-ai-assisted-dev-toolkit@5.0.1', 'patch', '--exclude', 'factory,codex', '--only', '']);
});

test('upgrade: accepts an exact version as argument, upgrade@version, or --version', () => {
  assert.equal(cli.parseUpgradeTarget({ _: ['upgrade'] }), undefined);
  assert.equal(cli.parseUpgradeTarget({ _: ['upgrade', '5.0.1'] }), '5.0.1');
  assert.equal(cli.parseUpgradeTarget({ _: ['upgrade', 'nitm-ai-assisted-dev-toolkit@5.0.1'] }), '5.0.1');
  assert.equal(cli.parseUpgradeTarget({ _: ['upgrade'], version: '5.0.1-beta.2' }), '5.0.1-beta.2');
});

test('upgrade: refuses ranges, tags, unknown extras and two versions at once', () => {
  for (const args of [['upgrade', 'latest'], ['upgrade', 'nitm-ai-assisted-dev-toolkit@latest'], ['upgrade', '^5.0.0'], ['upgrade', '5']]) {
    assert.throws(() => cli.parseUpgradeTarget({ _: args }), /Pin an exact version/, args.join(' '));
  }
  assert.throws(() => cli.parseUpgradeTarget({ _: ['upgrade', '5.0.1'], version: '5.0.2' }), /once/);
  assert.throws(() => cli.parseUpgradeTarget({ _: ['upgrade', '5.0.1', 'extra'] }), /Unknown option/);
});

test('upgrade: resolves the requested version against npm, or the latest dist-tag', () => {
  const npm = fakeNpm("nitm-ai-assisted-dev-toolkit@5.0.1 '5.0.1'\n");
  assert.equal(cli.resolveUpgradeVersion('5.0.1', npm), '5.0.1');
  assert.deepEqual(npm.queries, ['nitm-ai-assisted-dev-toolkit@5.0.1 version']);
  const latest = fakeNpm('5.0.3\n');
  assert.equal(cli.resolveUpgradeVersion(undefined, latest), '5.0.3');
  assert.deepEqual(latest.queries, ['nitm-ai-assisted-dev-toolkit dist-tags.latest']);
  assert.throws(() => cli.resolveUpgradeVersion('9.9.9', fakeNpm('')), /not published/);
  assert.throws(() => cli.resolveUpgradeVersion(undefined, fakeNpm('latest\n')), /no usable latest/);
});

test('upgrade: the real run pins the resolved version and prints it first', (t) => {
  const d = tmp(t);
  const calls = [];
  const spawn = (cmd, args) => { calls.push(args); return { status: 0 }; };
  const r = run(() => cli.cmdUpgrade(d, { _: ['upgrade', '7.0.0'] }, { npmView: fakeNpm('7.0.0'), spawn, platform: 'linux' }));
  assert.deepEqual(calls, [['--yes', 'nitm-ai-assisted-dev-toolkit@7.0.0', 'patch']]);
  assert.match(r.out, /Resolved nitm-ai-assisted-dev-toolkit@7\.0\.0/);
  assert.ok(calls.every((args) => !args.some((a) => a.includes('@latest'))));
});

// ---- group selection ----

test('install --exclude removes only the named groups; shared files stay', (t) => {
  const full = tmp(t);
  const ex = tmp(t);
  run(() => cli.cmdInstall(full, { repo: true }));
  run(() => cli.cmdInstall(ex, { repo: true, exclude: EXCLUDED }));
  // .nitm/ holds the install state (handoff, manifest, saved selection), not template files.
  const all = listFiles(full).filter((f) => !f.startsWith('.nitm/'));
  const kept = listFiles(ex).filter((f) => !f.startsWith('.nitm/'));
  const removed = all.filter((f) => !kept.includes(f));
  assert.ok(removed.length > 0);
  assert.deepEqual(kept.filter((f) => !all.includes(f)), []);
  for (const f of removed) assert.match(f, /factory|prisma|bkt-cli|gh-cli|^\.codex\//, f);
  for (const rel of ['factory/README.md', '.codex/config.toml', '.agents/skills/bkt-cli/SKILL.md',
    '.claude/rules/prisma-migrations.md']) {
    assert.ok(all.includes(rel), `${rel} is in the full install`);
    assert.ok(!kept.includes(rel), `${rel} is excluded`);
  }
  for (const rel of ['AGENTS.md', '.claude/prompt-snippets/bootstrap.md', '.agents/skills/ponytail/SKILL.md']) {
    assert.ok(kept.includes(rel), `${rel} is kept`);
  }
  assert.deepEqual(run(() => cli.cmdDoctor(ex, { repo: true, exclude: EXCLUDED })).result.missingFiles, []);
});

test('install --only keeps the named groups plus shared files', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true, only: ['codex'] }));
  const files = listFiles(d);
  assert.ok(files.includes('.codex/config.toml'));
  assert.ok(files.includes('AGENTS.md'));
  assert.ok(files.includes('.agents/skills/ponytail/SKILL.md'));
  assert.ok(!files.some((f) => f.startsWith('factory/')));
  assert.ok(!files.some((f) => f.startsWith('.cursor/')));
  assert.ok(!files.some((f) => f.startsWith('.vscode/')));
  assert.ok(!files.some((f) => f.startsWith('.claude/commands/')));
});

test('persisted selection: saved by install, applied by patch and doctor, cleared by an explicit empty list', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true, exclude: ['factory'] }));
  const configPath = path.join(d, '.nitm', 'toolkit.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { exclude: ['factory'], only: [] });
  assert.equal(fs.existsSync(path.join(d, 'factory')), false);

  const patched = run(() => cli.cmdPatch(d, { repo: true }));
  assert.equal(patched.result.planned.add, 0);
  assert.equal(fs.existsSync(path.join(d, 'factory')), false);

  const doc = run(() => cli.cmdDoctor(d, { repo: true }));
  assert.deepEqual(doc.result.missingFiles, []);
  assert.deepEqual(doc.result.selection.exclude, ['factory']);
  assert.match(doc.out, /Selection \(\.nitm[\\/]toolkit\.json\): exclude \[factory\]/);

  const cleared = run(() => cli.cmdPatch(d, { repo: true, exclude: [] }));
  assert.ok(cleared.result.planned.add > 0);
  assert.ok(fs.existsSync(path.join(d, 'factory', 'README.md')));
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { exclude: [], only: [] });
});

test('unknown groups are refused before any write', (t) => {
  const d = tmp(t);
  const before = snapshot(d);
  assert.throws(() => run(() => cli.cmdInstall(d, { repo: true, exclude: ['nope'] })),
    /Unknown group "nope" for --exclude/);
  assert.throws(() => run(() => cli.cmdPatch(d, { repo: true, only: ['bogus'] })),
    /Unknown group "bogus" for --only/);
  assert.deepEqual(snapshot(d), before);
});

test('parseFlags: --exclude/--only take comma lists, an empty value clears; --version pins', () => {
  assert.deepEqual(cli.parseFlags(['patch', '--exclude', 'factory,prisma']).exclude, ['factory', 'prisma']);
  assert.deepEqual(cli.parseFlags(['patch', '--only=codex, cursor']).only, ['codex', 'cursor']);
  assert.deepEqual(cli.parseFlags(['patch', '--exclude', '']).exclude, []);
  assert.equal(cli.parseFlags(['upgrade', '--version', '5.0.1']).version, '5.0.1');
  assert.equal(cli.parseFlags(['upgrade', '--version=5.0.1']).version, '5.0.1');
  assert.throws(() => cli.parseFlags(['patch', '--exclude']), /requires a value/);
  assert.throws(() => cli.parseFlags(['upgrade', '--version']), /requires a value/);
});

// ---- handoff, version, manifest ----

test('handoff: a customised one is kept and never backed up; a toolkit-owned, unchanged one is refreshed', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const handoff = path.join(d, '.nitm', 'BOOTSTRAP.md');
  const release = cli.envHeader('repo', undefined) + '\n\n' + fs.readFileSync(BOOTSTRAP_SRC, 'utf8');
  const first = snapshot(d);
  run(() => cli.cmdPatch(d, { repo: true }));
  assert.deepEqual(snapshot(d), first);
  assert.equal(fs.existsSync(path.join(d, '.nitm', 'backups')), false);

  // Customised: kept byte for byte, no backup, and the decision is shown in the dry run.
  fs.writeFileSync(handoff, 'user edited handoff\n');
  const dry = run(() => cli.cmdPatch(d, { repo: true, dryRun: true }));
  assert.match(dry.out, /\.nitm\/BOOTSTRAP\.md: keep \(customized/);
  const patched = run(() => cli.cmdPatch(d, { repo: true }));
  assert.equal(fs.readFileSync(handoff, 'utf8'), 'user edited handoff\n');
  assert.equal(fs.existsSync(path.join(d, '.nitm', 'backups')), false);
  assert.match(patched.out, /customized or of unknown origin: kept as is/);

  const again = snapshot(d);
  run(() => cli.cmdPatch(d, { repo: true }));
  assert.deepEqual(snapshot(d), again);

  // An exact handoff variant produced by this package is proven without the manifest.
  const older = cli.envHeader('repo', 'claude') + '\n\n' + fs.readFileSync(BOOTSTRAP_SRC, 'utf8');
  fs.writeFileSync(handoff, older);
  const manifestPath = path.join(d, '.nitm', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files['.nitm/BOOTSTRAP.md'] = sha(handoff);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  run(() => cli.cmdPatch(d, { repo: true }));
  assert.equal(fs.readFileSync(handoff, 'utf8'), release);
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).files['.nitm/BOOTSTRAP.md'], crypto.createHash('sha256').update(release).digest('hex'));
  assert.equal(fs.existsSync(path.join(d, '.nitm', 'backups')), false);
});

test('install --force explicitly backs up and replaces a handoff that differs', (t) => {
  const d = tmp(t);
  fs.mkdirSync(path.join(d, '.nitm'), { recursive: true });
  fs.writeFileSync(path.join(d, '.nitm', 'BOOTSTRAP.md'), 'user edited handoff\n');
  const result = run(() => cli.cmdInstall(d, { repo: true, force: true }));
  const backup = result.out.match(/Restorable backup: (.+)/)?.[1];
  assert.ok(backup, result.out);
  assert.equal(fs.readFileSync(path.join(backup, 'project/.nitm/BOOTSTRAP.md'), 'utf8'), 'user edited handoff\n');
  assert.equal(fs.readFileSync(path.join(d, '.nitm', 'BOOTSTRAP.md'), 'utf8'),
    cli.envHeader('repo', undefined) + '\n\n' + fs.readFileSync(BOOTSTRAP_SRC, 'utf8'));
  // Install now records the handoff it wrote, so a later patch can tell it apart from an edit.
  const manifest = JSON.parse(fs.readFileSync(path.join(d, '.nitm', 'manifest.json'), 'utf8'));
  assert.equal(manifest.files['.nitm/BOOTSTRAP.md'], sha(path.join(d, '.nitm', 'BOOTSTRAP.md')));
});

test('.toolkit-version: written by install and patch, mismatch and missing reported by doctor', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const versionFile = path.join(d, '.toolkit-version');
  assert.equal(fs.readFileSync(versionFile, 'utf8'), PKG_VERSION + '\n');
  const matched = run(() => cli.cmdDoctor(d, { repo: true }));
  assert.equal(matched.result.version.status, 'match');
  assert.match(matched.out, /matches toolkit/);

  fs.writeFileSync(versionFile, '4.0.0\n');
  const mismatch = run(() => cli.cmdDoctor(d, { repo: true }));
  assert.equal(mismatch.result.version.status, 'mismatch');
  assert.match(mismatch.out, /\.toolkit-version is 4\.0\.0, toolkit is /);
  run(() => cli.cmdPatch(d, { repo: true }));
  assert.equal(fs.readFileSync(versionFile, 'utf8'), PKG_VERSION + '\n');

  fs.rmSync(versionFile);
  assert.equal(run(() => cli.cmdDoctor(d, { repo: true })).result.version.status, 'missing');
  run(() => cli.cmdPatch(d, { repo: true }));
  const settled = snapshot(d);
  run(() => cli.cmdPatch(d, { repo: true }));
  assert.deepEqual(snapshot(d), settled);
});

test('manifest: records owned template paths and hashes; a user-changed file is not recorded as owned', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const manifestPath = path.join(d, '.nitm', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.toolkit, PKG_VERSION);
  const expected = {};
  for (const rel of cli.templateFiles('repo')) {
    if (rel === path.join('.opencode', 'opencode.jsonc')) continue;
    expected[cli.installName(rel).split(path.sep).join('/')] = sha(path.join(SRC, 'repo', rel));
  }
  expected['.nitm/BOOTSTRAP.md'] = sha(path.join(d, '.nitm', 'BOOTSTRAP.md'));
  assert.deepEqual(manifest.files, expected);

  const bytes = fs.readFileSync(manifestPath, 'utf8');
  run(() => cli.cmdPatch(d, { repo: true }));
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), bytes);

  fs.writeFileSync(path.join(d, 'AGENTS.md'), 'mine');
  run(() => cli.cmdPatch(d, { repo: true }));
  const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(after.files['AGENTS.md'], expected['AGENTS.md']);
  assert.deepEqual(run(() => cli.cmdDoctor(d, { repo: true })).result.customized, ['AGENTS.md']);
});

// ---- stale toolkit files: flagged, never deleted ----

test('known historical hash matches the recovered 3.0.23 template fixture', () => {
  assert.equal(sha(FIXTURE), cli.KNOWN_HISTORICAL['.opencode/plugins/ponytail.mjs'][0]);
});

test('stale: a file matching the historical ponytail.mjs is reported by doctor and patch, never deleted', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const plugin = path.join(d, '.opencode', 'plugins', 'ponytail.mjs');
  fs.mkdirSync(path.dirname(plugin), { recursive: true });
  fs.copyFileSync(FIXTURE, plugin);
  const custom = path.join(d, '.opencode', 'plugins', 'custom.mjs');
  fs.writeFileSync(custom, 'export default () => {};\n');
  const rel = path.join('.opencode', 'plugins', 'ponytail.mjs');

  const doc = run(() => cli.cmdDoctor(d, { repo: true }));
  assert.deepEqual(doc.result.stale, [rel]);
  assert.match(doc.out, /stale toolkit file/);

  const patched = run(() => cli.cmdPatch(d, { repo: true }));
  assert.deepEqual(patched.result.stale, [rel]);
  assert.equal(patched.exitCode, 0);
  assert.equal(sha(plugin), cli.KNOWN_HISTORICAL['.opencode/plugins/ponytail.mjs'][0]);
  assert.equal(fs.readFileSync(custom, 'utf8'), 'export default () => {};\n');
});

test('stale: a user file at the same path with different content is never flagged or touched', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const plugin = path.join(d, '.opencode', 'plugins', 'ponytail.mjs');
  fs.mkdirSync(path.dirname(plugin), { recursive: true });
  fs.writeFileSync(plugin, '// my own plugin\n');
  assert.deepEqual(run(() => cli.cmdDoctor(d, { repo: true })).result.stale, []);
  run(() => cli.cmdPatch(d, { repo: true }));
  assert.equal(fs.readFileSync(plugin, 'utf8'), '// my own plugin\n');
});

// ---- doctor placeholder allowlist ----

test('doctor: intentional placeholders in docs/, bootstrap*.md, constitution.md are not flagged; project values in create-skill.md are', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  for (const rel of ['.claude/prompt-snippets/bootstrap.md', '.claude/prompt-snippets/constitution.md',
    '.claude/prompt-snippets/create-skill.md', 'docs/api/README.md']) {
    assert.match(fs.readFileSync(path.join(d, rel), 'utf8'), /\{\{[A-Z]/, `${rel} ships placeholders`);
  }
  const res = run(() => cli.cmdDoctor(d, { repo: true })).result;
  for (const f of res.placeholders) {
    assert.ok(!/(^|[\\/])(bootstrap[^\\/]*\.md|constitution\.md)$/.test(f) && !f.startsWith('docs'), f);
  }
  assert.ok(res.placeholders.includes(path.join('.claude', 'prompt-snippets', 'create-skill.md')));
  fs.appendFileSync(path.join(d, 'AGENTS.md'), '\nProject: {{PROJECT_NAME}}\n');
  assert.ok(run(() => cli.cmdDoctor(d, { repo: true })).result.placeholders.includes('AGENTS.md'));
});

// ---- review fixes ----

test('saved selection: a config that exists but does not parse throws before any write', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true, exclude: ['factory'] }));
  fs.writeFileSync(path.join(d, '.nitm', 'toolkit.json'), '{ "exclude": ["factory"'); // truncated JSON
  fs.rmSync(path.join(d, 'factory'), { recursive: true, force: true });
  const before = snapshot(d);
  assert.throws(() => run(() => cli.cmdPatch(d, { repo: true })), /not valid JSON/);
  assert.deepEqual(snapshot(d), before);
  assert.throws(() => run(() => cli.cmdInstall(d, { repo: true, dryRun: true })), /not valid JSON/);
  assert.throws(() => run(() => cli.cmdDoctor(d, { repo: true })), /not valid JSON/);
  assert.equal(fs.existsSync(path.join(d, 'factory')), false);
});

test('--exclude and --only together are refused before any write', (t) => {
  const d = tmp(t);
  const before = snapshot(d);
  const msg = /Use either --exclude or --only, not both/;
  assert.throws(() => run(() => cli.cmdInstall(d, { repo: true, exclude: ['factory'], only: ['codex'] })), msg);
  assert.throws(() => run(() => cli.cmdPatch(d, { repo: true, exclude: [], only: [] })), msg);
  assert.throws(() => run(() => cli.cmdUpgrade(d, { _: ['upgrade', '7.0.0'], exclude: [], only: [] },
    { npmView: fakeNpm('7.0.0'), spawn: () => ({ status: 0 }) })), msg);
  assert.deepEqual(snapshot(d), before);
});

test('compareVersions: a prerelease of X sorts below X, and prerelease identifiers compare per semver', () => {
  assert.ok(cli.compareVersions('5.0.1-beta.0', '5.0.1') < 0);
  assert.ok(cli.compareVersions('5.0.1', '5.0.1-beta.0') > 0);
  assert.equal(cli.compareVersions('5.0.1-beta.0', '5.0.1-beta.0'), 0);
  assert.ok(cli.compareVersions('5.0.1-alpha', '5.0.1-beta') < 0);
  assert.ok(cli.compareVersions('5.0.1-beta.2', '5.0.1-beta.10') < 0);
  assert.ok(cli.compareVersions('5.0.1-1', '5.0.1-alpha') < 0);
  assert.ok(cli.compareVersions('5.0.0', '5.0.1-beta.0') < 0);
  assert.ok(cli.compareVersions('5.0.1', '5.0.1') === 0);
});

test('upgrade: npm is queried with argv, and crafted versions are refused before any query', () => {
  for (const v of ['5.0.1;rm -rf ~', '5.0.1 $(id)', '5.0.1`id`', '^5.0.0']) {
    const npm = fakeNpm('5.0.1');
    assert.throws(() => cli.resolveUpgradeVersion(v, npm), /Pin an exact version/, v);
    assert.throws(() => cli.parseUpgradeTarget({ _: ['upgrade', v] }), /Pin an exact version/, v);
    assert.deepEqual(npm.queries, []);
  }
});

test('omo-slim-starter install --dry-run prints the command and runs nothing', (t) => {
  const d = tmp(t);
  const before = snapshot(d);
  const r = run(() => cli.cmdOmoStarter(d, { _: ['omo-slim-starter', 'install'], dryRun: true }));
  assert.match(r.out, /would run `npx --yes nitm-opencode-starter install`/);
  assert.deepEqual(snapshot(d), before);
});

test('upgrade dry run that finds conflicts reports that, not a failed upgrade', (t) => {
  const d = tmp(t);
  const r = run(() => cli.cmdUpgrade(d, { _: ['upgrade', '7.0.0'], dryRun: true },
    { npmView: fakeNpm('7.0.0'), spawn: () => ({ status: 1 }), platform: 'linux' }));
  assert.match(r.out, /dry run found conflicts/);
  assert.doesNotMatch(r.out, /Upgrade failed/);
  assert.equal(r.exitCode, 1);
});

test('backups: patch writes none, so repeated patches never create or replace backup files', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const handoff = path.join(d, '.nitm', 'BOOTSTRAP.md');
  fs.writeFileSync(handoff, 'first edit\n');
  run(() => cli.cmdPatch(d, { repo: true }));
  fs.writeFileSync(handoff, 'second edit\n');
  run(() => cli.cmdPatch(d, { repo: true }));
  assert.equal(fs.existsSync(path.join(d, '.nitm', 'backups')), false);
  assert.equal(fs.readFileSync(handoff, 'utf8'), 'second edit\n');
});

test('customizedOwned: manifest keys that are absolute or escape the target are ignored; keys use /', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const outside = path.join(path.dirname(d), `outside-${process.pid}.md`);
  fs.writeFileSync(outside, 'outside');
  t.after(() => fs.rmSync(outside, { force: true }));
  const manifestPath = path.join(d, '.nitm', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files['../' + path.basename(outside)] = 'x';
  manifest.files[outside] = 'x';
  manifest.files['AGENTS.md'] = 'not-the-hash';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const customized = run(() => cli.cmdDoctor(d, { repo: true })).result.customized;
  assert.deepEqual(customized, ['AGENTS.md']);
});

test('help: keeps the factory archive/prune --dry-run line and lists --exclude/--only on install', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), '--help'], { encoding: 'utf8' });
  assert.match(r.stdout, /factory archive\/prune: list only, change nothing/);
  assert.match(r.stdout, /install \[.*--exclude <groups>\|--only <groups>\]/);
  assert.match(r.stdout, /Feature groups apply everywhere, including factory\//);
});

test('regression: a dry run after a manual downgrade leaves handoff, version, manifest and no backups untouched', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  fs.writeFileSync(path.join(d, '.nitm', 'BOOTSTRAP.md'), 'edited handoff\n');
  fs.writeFileSync(path.join(d, '.toolkit-version'), '4.0.0\n');
  fs.rmSync(path.join(d, '.nitm', 'manifest.json'));
  const before = snapshot(d);
  const patchDry = run(() => cli.cmdPatch(d, { repo: true, exclude: ['factory'], dryRun: true }));
  assert.equal(patchDry.exitCode, 0);
  assert.deepEqual(snapshot(d), before);
  const forceDry = run(() => cli.cmdInstall(d, { repo: true, force: true, dryRun: true }));
  assert.ok(forceDry.result.planned.skip > 0);
  assert.deepEqual(snapshot(d), before);
  assert.equal(fs.existsSync(path.join(d, '.nitm', 'backups')), false);
  assert.equal(fs.readFileSync(path.join(d, '.nitm', 'BOOTSTRAP.md'), 'utf8'), 'edited handoff\n');
});

test('regression: install without --force leaves existing file content unchanged', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  fs.writeFileSync(path.join(d, 'AGENTS.md'), 'my own agents file\n');
  assert.equal(run(() => cli.cmdInstall(d, { repo: true })).exitCode, 1);
  assert.equal(fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8'), 'my own agents file\n');
});

// ---- removed factory-* agents (5.1.0): flagged as stale, never deleted ----

const FACTORY_FIXTURE = path.join(__dirname, 'data', 'factory-builder.agent.md');
const REMOVED_FACTORY = ['spec-writer', 'builder', 'reviewer-code', 'reviewer-security', 'reviewer-ux', 'reviewer-ui', 'approver']
  .flatMap(name => [
    `.claude/agents/factory-${name}.agent.md`,
    `.cursor/agents/factory-${name}.agent.md`,
    `.github/agents/factory-${name}.agent.md`,
    `.opencode/agents/factory-${name}.md`,
    `.claude/agents-snippets/factory-${name}.md`,
  ]);

test('removed factory-* files are known historical files, one set per harness path', () => {
  assert.equal(REMOVED_FACTORY.length, 35);
  for (const key of REMOVED_FACTORY) assert.ok(cli.KNOWN_HISTORICAL[key], `${key} is known historical`);
  assert.equal(Object.keys(cli.KNOWN_HISTORICAL).filter(key => key.includes('factory-')).length, 35);
});

test('removed factory-* files are not shipped by either template', () => {
  for (const type of ['repo', 'monorepo']) {
    for (const key of REMOVED_FACTORY) {
      assert.ok(!fs.existsSync(path.join(SRC, type, ...key.split('/'))), `${type}/${key} must not ship`);
    }
  }
});

test('stale: a leftover factory-builder agent from 5.0.0 is reported by doctor and patch, never deleted', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const rel = '.claude/agents/factory-builder.agent.md';
  const leftover = path.join(d, ...rel.split('/'));
  fs.mkdirSync(path.dirname(leftover), { recursive: true });
  fs.copyFileSync(FACTORY_FIXTURE, leftover);
  assert.ok(cli.KNOWN_HISTORICAL[rel].includes(sha(FACTORY_FIXTURE)), 'fixture matches the 5.0.0 hash');

  const doc = run(() => cli.cmdDoctor(d, { repo: true }));
  assert.deepEqual(doc.result.stale, [path.join(...rel.split('/'))]);
  assert.match(doc.out, /stale toolkit file/);

  const patched = run(() => cli.cmdPatch(d, { repo: true }));
  assert.deepEqual(patched.result.stale, [path.join(...rel.split('/'))]);
  assert.equal(patched.exitCode, 0);
  assert.ok(fs.existsSync(leftover), 'stale file is left in place');
});

test('stale: a leftover 5.0.0 OpenCode factory-approver agent is reported by doctor', (t) => {
  const d = tmp(t);
  run(() => cli.cmdInstall(d, { repo: true }));
  const rel = '.opencode/agents/factory-approver.md';
  const fixture = path.join(__dirname, 'data', 'factory-approver-5.0.0.opencode.fixture');
  const leftover = path.join(d, ...rel.split('/'));
  fs.mkdirSync(path.dirname(leftover), { recursive: true });
  fs.copyFileSync(fixture, leftover);
  assert.ok(cli.KNOWN_HISTORICAL[rel].includes(sha(fixture)), 'fixture matches the 5.0.0 hash');

  const doc = run(() => cli.cmdDoctor(d, { repo: true }));
  assert.deepEqual(doc.result.stale, [path.join(...rel.split('/'))]);
  assert.ok(fs.existsSync(leftover), 'stale file is left in place');
});
