'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cli = path.join(__dirname, '../bin/cli.js');
const version = require('../package.json').version;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-hooks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project'), home = path.join(root, 'home');
  fs.mkdirSync(path.join(project, '.nitm'), { recursive: true });
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(project, '.toolkit-version'), version + '\n');
  fs.writeFileSync(path.join(project, '.nitm/manifest.json'), JSON.stringify({ harnesses: ['opencode'], files: {} }));
  const record = path.join(project, '.nitm/toolkit.json');
  fs.writeFileSync(record, '{"only":["opencode"],"exclude":[],"extra":42}\n');
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'), XDG_STATE_HOME: path.join(home, '.local/state'), XDG_CACHE_HOME: path.join(home, '.cache'), TMPDIR: root };
  delete env.OPENCODE_SESSION_ID; delete env.CLAUDE_CODE_SESSION_ID; delete env.CODEX_THREAD_ID;
  const runAt = (cwd, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
    return { ...result, out: result.stdout + result.stderr };
  };
  const run = (...args) => runAt(project, ...args);
  return { project, home, record, run, runAt, env };
}

test('all hooks commands refuse invalid or duplicate settings without rewriting', (t) => {
  const f = fixture(t);
  for (const text of ['{"mode":"invalid","hooks":true}', '{"hooks":false,"hooks":true}', '{"only":["not-a-group"],"hooks":true}']) {
    fs.writeFileSync(f.record, text);
    for (const action of ['on', 'off', 'status']) {
      assert.notEqual(f.run('hooks', action).status, 0, `${action}: ${text}`);
      assert.equal(fs.readFileSync(f.record, 'utf8'), text);
    }
  }
});

test('invalid records identify the first field, value, and duplicate key safely', (t) => {
  const f = fixture(t);
  const cases = [
    ['[]', /record.*\[\]/],
    ['{"only":["oldtool"]}', /Unknown group "oldtool" for --only\. Valid groups:/],
    ['{"exclude":["oldtool"]}', /Unknown group "oldtool" for --exclude\. Valid groups:/],
    ['{"exclude":"bad"}', /exclude.*"bad"/],
    ['{"mode":"wrong","hooks":"bad"}', /mode.*"wrong"/],
    ['{"hooks":"bad"}', /hooks.*"bad"/],
    ['{"denyRules":"bad"}', /denyRules.*"bad"/],
    ['{"setupPluginHosts":"bad"}', /setupPluginHosts.*"bad"/],
    ['{"setupPluginHosts":["bad"]}', /setupPluginHosts.*"bad"/],
    ['{"hooks":false,"hooks":true}', /Duplicate JSON key at position 15/],
  ];
  for (const [text, expected] of cases) {
    fs.writeFileSync(f.record, text);
    const result = f.run('hooks', 'status');
    assert.notEqual(result.status, 0);
    assert.match(result.out, expected);
    assert.equal(fs.readFileSync(f.record, 'utf8'), text);
  }
  fs.writeFileSync(f.record, '{"only":["oldtool"]}');
  const patch = f.run('patch', '--dry-run', '--repo');
  assert.notEqual(patch.status, 0);
  assert.match(patch.out, /Unknown group "oldtool" for --only\. Valid groups:/);
  fs.writeFileSync(f.record, JSON.stringify({ only: [`bad\u001b[2J${'x'.repeat(2000)}`] }));
  const output = f.run('hooks', 'status').out.replace(/\x1b\[[0-9;]*m/g, '');
  assert.ok(!output.includes('\x1b') && output.length < 800);
  assert.match(output, /Valid groups:/);
});

test('project JSON syntax errors report only the file and position', (t) => {
  const f = fixture(t);
  const marker = 'ghp_' + 'x'.repeat(30);
  fs.writeFileSync(f.record, `{"hooks":${marker}}`);
  const toolkit = f.run('hooks', 'status');
  assert.notEqual(toolkit.status, 0);
  assert.match(toolkit.out, /toolkit\.json.*position 9/);
  assert.doesNotMatch(toolkit.out, new RegExp(marker));
  fs.writeFileSync(f.record, '{}');
  fs.writeFileSync(path.join(path.dirname(f.record), 'manifest.json'), `{"files":${marker}}`);
  const manifest = f.run('install', '--dry-run', '--repo');
  assert.notEqual(manifest.status, 0);
  assert.match(manifest.out, /manifest\.json.*position 9/);
  assert.doesNotMatch(manifest.out, new RegExp(marker));
});

test('status reports inherited hooks from a real linked worktree', (t) => {
  const f = fixture(t), work = path.join(f.home, 'worktree');
  const config = path.join(f.home, 'gitconfig');
  fs.writeFileSync(config, '');
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: f.project, env: { ...f.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'initial');
  git('worktree', 'add', '-b', 'hook-test', work);
  fs.writeFileSync(path.join(work, '.toolkit-version'), version + '\n');
  fs.writeFileSync(f.record, '{"hooks":true}');
  assert.match(f.runAt(work, 'hooks', 'status').out, /Hooks: on.*from the main checkout/);
  fs.mkdirSync(path.join(work, '.nitm'));
  fs.writeFileSync(path.join(work, '.nitm/toolkit.json'), '{"hooks":false}');
  assert.match(f.runAt(work, 'hooks', 'status').out, /Hooks: off/);
});

test('enabling outside a Git repository explains the limitation', (t) => {
  const f = fixture(t);
  const result = f.run('hooks', 'on');
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /hooks need a Git repository/i);
});

test('hooks on, status, and off preserve other settings and explain setup', (t) => {
  const f = fixture(t);
  const on = f.run('hooks', 'on');
  assert.equal(on.status, 0, on.out);
  assert.match(on.out, /They check workflow steps, deliver your app answers at once and show notices\./);
  assert.match(on.out, /patch --setup-plugin project/);
  assert.equal(JSON.parse(fs.readFileSync(f.record)).hooks, true);
  assert.match(f.run('hooks', 'status').out, /Hooks: on/);
  const off = f.run('hooks', 'off');
  assert.equal(off.status, 0, off.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.record)), { only: ['opencode'], exclude: [], extra: 42, hooks: false });
});

test('registration status and older pin are reported without changing plugin files', (t) => {
  const f = fixture(t);
  const file = path.join(f.project, 'opencode.json');
  const text = '{"plugins":["nitm-ai-assisted-dev-toolkit@1.0.0"]}\n';
  fs.writeFileSync(file, text);
  const result = f.run('hooks', 'on');
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /npx nitm-ai-assisted-dev-toolkit patch/);
  assert.match(f.run('hooks', 'status').out, /registered/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('global registration is reported and older global version gets the update command', (t) => {
  const f = fixture(t);
  const dir = path.join(f.home, '.config/opencode');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'opencode.json');
  const text = '{"plugins":["nitm-ai-assisted-dev-toolkit@1.0.0"]}\n';
  fs.writeFileSync(file, text);
  const result = f.run('hooks', 'on');
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /opencode plugin add nitm-ai-assisted-dev-toolkit@/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('a no is recorded, so it is not asked again, and help describes the command', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.record, '{"only":["opencode"]}\n');
  assert.equal(f.run('hooks', 'off').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.record)).hooks, false);
  assert.match(f.run('--help').out, /hooks on\|off\|status/);
});

test('rejects malformed settings, linked record, missing install, and tools without hooks', (t) => {
  const f = fixture(t);
  for (const text of ['{', '{"hooks":"yes"}']) {
    fs.writeFileSync(f.record, text);
    assert.notEqual(f.run('hooks', 'on').status, 0);
    assert.equal(fs.readFileSync(f.record, 'utf8'), text);
  }
  fs.unlinkSync(f.record);
  const target = path.join(f.home, 'target');
  fs.writeFileSync(target, '{}');
  fs.symlinkSync(target, f.record);
  assert.notEqual(f.run('hooks', 'on').status, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), '{}');
  fs.unlinkSync(f.record);
  fs.linkSync(target, f.record);
  assert.notEqual(f.run('hooks', 'on').status, 0);
  assert.equal(fs.readFileSync(target, 'utf8'), '{}');
  fs.unlinkSync(f.record);
  fs.writeFileSync(f.record, '{"only":["codex"]}');
  assert.notEqual(f.run('hooks', 'on').status, 0);
  fs.unlinkSync(path.join(f.project, '.toolkit-version'));
  assert.notEqual(f.run('hooks', 'on').status, 0);
});

test('Claude Code alone can have hooks; status checks the copy it installed', (t) => {
  const f = fixture(t);
  const bin = path.join(f.home, 'bin'), list = path.join(f.home, 'list.json'), copy = path.join(f.home, 'copy');
  fs.mkdirSync(bin);
  require('./helpers/tool-stub.js')(bin, 'claude', `console.log(process.argv[3] === 'list' ? require('fs').readFileSync(${JSON.stringify(list)}, 'utf8') : '[]')`);
  f.env.PATH = `${bin}${path.delimiter}${f.env.PATH}`;
  fs.writeFileSync(f.record, '{"only":["claude"]}');
  fs.writeFileSync(path.join(f.project, '.nitm/manifest.json'), JSON.stringify({ harnesses: ['claude'], files: {} }));
  const plugins = (...items) => fs.writeFileSync(list, JSON.stringify(items.map((item) => ({ id: 'nitm-setup@nitm-tools', version: '7.0.0', enabled: true, installPath: copy, ...item }))));
  plugins();
  const on = f.run('hooks', 'on');
  assert.equal(on.status, 0, on.out);
  assert.match(on.out, /Claude Code: not present: the setup plugin is not registered here/);
  assert.match(on.out, /patch --setup-plugin project/);
  assert.match(on.out, /Restart Claude Code afterwards/);
  assert.doesNotMatch(on.out, /OpenCode/);
  const status = () => f.run('hooks', 'status').out;
  plugins({ scope: 'local', projectPath: f.project });
  assert.match(status(), /not present: the installed setup plugin has no hooks yet.*claude plugin update nitm-setup@nitm-tools --scope local/);
  fs.mkdirSync(path.join(copy, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(copy, 'hooks/claude.json'), '{}');
  assert.match(status(), /Claude Code: plugin registered; hooks present.*\/hooks/);
  assert.match(f.run('doctor').out, /Hooks: on\. In Claude Code: plugin registered; hooks present/);
  plugins({ scope: 'project', projectPath: f.home });
  assert.match(status(), /not registered here/, 'another project');
  plugins({ scope: 'user', enabled: false });
  assert.match(status(), /not registered here/, 'turned off');
  plugins({ scope: 'user', errors: ['x'] });
  assert.match(status(), /reports a problem/);
  plugins({ scope: 'user', installPath: undefined });
  assert.match(status(), /could not check/);
});
