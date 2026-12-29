'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// The optional steps a guided run offers after applying.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const toolStub = require('./helpers/tool-stub.js');
const { fixture, inTerminal, inPty, PTY, VERSION, SPEC } = require('./helpers/guided-fixture.js');

const ENGINE = path.join(__dirname, 'helpers', 'stub-engine.js');
const ENV = { NODE_OPTIONS: `--require=${JSON.stringify(ENGINE)}` };
const APPLY = 'Apply these changes? [y/N]';
const PLUGIN = 'turn on hooks? [Y/n]';
const PR = 'open pull requests by itself? [y/N]';
const RETRO = 'retrospective after Factory jobs you accept? [y/N]';
const PANEL = 'Build the Factory panel zip for OpenChamber? [y/N]';
const count = (text, part) => text.split(part).length - 1;
const promptOf = (out) => out.slice(out.lastIndexOf('Read and follow .nitm/BOOTSTRAP.md'));
const run = (f, answers, args = ['patch'], extra = {}) => inTerminal(f, args, answers, { ...ENV, ...extra });
const real = (name, fn) => test(name, { skip: !PTY && 'needs a pseudo-terminal' }, fn);
const registered = (f) => fs.existsSync(path.join(f.project, '.opencode', 'opencode.jsonc')) && f.read('.opencode/opencode.jsonc').includes(SPEC);
const hooks = (f) => (fs.existsSync(path.join(f.project, '.nitm', 'toolkit.json')) ? f.config().hooks : undefined);
const table = (f) => f.read('factory/README.md').split('## Project settings')[1];

// A claude stub on top of the fixture: lists, adds and installs.
function claude(f) {
  toolStub(f.bin, 'claude', `const fs = require('fs'), path = require('path'), args = process.argv.slice(2);
const file = path.join(process.env.STUB, 'claude.json');
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { markets: [], plugins: [] };
if (args[1] === 'marketplace' && args[2] === 'list') console.log(JSON.stringify(state.markets));
else if (args[1] === 'list') console.log(JSON.stringify(state.plugins));
else if (args[1] === 'marketplace') state.markets.push({ name: 'nitm-tools', source: 'github', repo: args[3] });
else state.plugins.push({ id: args[2], version: '7.0.0', scope: 'project', projectPath: process.cwd() });
fs.writeFileSync(file, JSON.stringify(state));`);
}

const repo = (f, url = 'git@github.com:acme/app.git') => {
  for (const args of [['init', '-q'], ['remote', 'add', 'origin', url]]) {
    assert.equal(spawnSync('git', args, { cwd: f.project, env: f.env }).status, 0);
  }
};

test('one question covers the plugin and hooks, Enter is yes, and a rerun shows it as done', (t) => {
  const f = fixture(t);
  claude(f);
  const r = run(f, 'y\n\n');
  assert.equal(r.status, 0, r.out);
  assert.equal(count(r.out, PLUGIN), 1, r.out);
  assert.match(r.out, /NITM setup plugin to this project for OpenCode and Claude Code and turn on hooks/);
  assert.match(r.out, /work in OpenCode only/);
  assert.match(r.out, /hooks off/);
  assert.ok(registered(f), r.out);
  assert.equal(hooks(f), true);
  assert.deepEqual(f.config().setupPluginHosts, ['claude', 'opencode']);
  assert.match(promptOf(r.out), /Already settled by the installer[^\n]*setup plugin registered, hooks on/);
  assert.match(r.out, /Restart OpenCode/);
  const again = run(f, '');
  assert.ok(!again.out.includes(PLUGIN), again.out);
  assert.match(again.out, /Setup plugin: already set up[^\n]*patch --setup-plugin/);
  assert.match(again.out, /Hooks: on[^\n]*hooks off/);
  assert.match(promptOf(again.out), /setup plugin registered, hooks on/);
});

test('a no is not remembered: the next run asks again, and a yes then applies it', (t) => {
  const f = fixture(t);
  const no = run(f, 'y\nn\nn\n');
  assert.equal(no.status, 0, no.out);
  assert.ok(!registered(f));
  assert.equal(fs.existsSync(path.join(f.project, '.nitm', 'toolkit.json')), false, 'a no is saved nowhere');
  assert.match(promptOf(no.out), /Declined in the installer just now, so don't ask again: setup plugin, hooks, retro reports\./);
  // An old saved "none" doesn't suppress the question either.
  fs.writeFileSync(path.join(f.project, '.nitm', 'toolkit.json'), JSON.stringify({ exclude: [], only: [], setupPlugin: 'none' }));
  const yes = run(f, 'y\nn\n');
  assert.ok(!yes.out.includes(APPLY), yes.out);
  assert.ok(registered(f), yes.out);
  assert.equal(hooks(f), true);
});

test('closed input is never a yes, and saved "hooks": false stays off', (t) => {
  const f = fixture(t);
  const closed = run(f, 'y\n');
  assert.equal(closed.status, 0, closed.out);
  assert.ok(closed.out.includes(PLUGIN), closed.out);
  assert.ok(!registered(f));
  assert.equal(hooks(f), undefined);
  fs.writeFileSync(path.join(f.project, '.nitm', 'toolkit.json'), JSON.stringify({ exclude: [], only: [], hooks: false }));
  const off = run(f, '\n');
  assert.ok(registered(f), off.out);
  assert.equal(hooks(f), false);
  assert.match(off.out, /Hooks: off[^\n]*hooks on/);
  assert.ok(!off.out.includes(PLUGIN), off.out);
});

test('"all" registers for all projects; hooks still go on for this project', (t) => {
  const f = fixture(t);
  const r = run(f, 'y\nall\n');
  assert.equal(r.status, 0, r.out);
  assert.ok(!registered(f), r.out);
  assert.match(fs.readFileSync(path.join(f.home, '.config', 'opencode', 'opencode.json'), 'utf8'), new RegExp(SPEC));
  assert.equal(hooks(f), true);
});

test('without a terminal or with -y nothing is added; --setup-plugin adds the plugin and hooks unless saved off', (t) => {
  const plain = fixture(t);
  assert.equal(plain.cli(['patch', '-y'], ENV).status, 0);
  assert.ok(!registered(plain));
  assert.equal(hooks(plain), undefined);
  for (const saved of [undefined, false]) {
    const f = fixture(t);
    if (saved === false) {
      fs.mkdirSync(path.join(f.project, '.nitm'));
      fs.writeFileSync(path.join(f.project, '.nitm', 'toolkit.json'), JSON.stringify({ exclude: [], only: [], hooks: false }));
    }
    const r = f.cli(['patch', '-y', '--setup-plugin', 'project'], ENV);
    assert.equal(r.status, 0, r.out);
    assert.ok(registered(f), r.out);
    assert.equal(hooks(f), saved === false ? false : true);
  }
  const reviewed = fixture(t);
  const preview = reviewed.cli(['patch', '--setup-plugin', 'project', '--dry-run'], ENV);
  assert.match(preview.out, /hooks will be turned on/i);
  const token = /Review token: ([0-9a-f]{64})/.exec(preview.out)[1];
  assert.equal(reviewed.cli(['patch', '--setup-plugin', 'project', '--expect', token], ENV).status, 0);
  assert.equal(hooks(reviewed), true);
});

test('a failing step keeps the upgrade, says how to repeat it, and the others still run', (t) => {
  const f = fixture(t);
  const r = run(f, 'y\nall\ny\n', ['patch'], { STUB_FAIL: 'opencode' });
  assert.equal(r.status, 0, r.out);
  assert.ok(fs.existsSync(path.join(f.project, '.toolkit-version')));
  assert.match(r.out, /Left for you:[\s\S]*setup plugin step failed[\s\S]*patch --setup-plugin global/i);
  assert.match(table(f), /\| RETRO \| on \|/);
  assert.equal(hooks(f), undefined);
  assert.ok(promptOf(r.out).startsWith('Read and follow'), r.out);
});

test('automatic pull requests are asked only with a supported remote, set both settings or say what is missing', (t) => {
  const none = fixture(t);
  assert.ok(!run(none, 'y\nn\nn\n').out.includes(PR));
  const other = fixture(t);
  repo(other, 'git@example.invalid:acme/app.git');
  assert.ok(!run(other, 'y\nn\nn\n').out.includes(PR));
  const f = fixture(t);
  repo(f);
  const no = run(f, 'y\nn\nn\nn\n');
  assert.equal(count(no.out, PR), 1, no.out);
  assert.match(table(f), /\| MERGE_MODE \| \{\{MERGE_MODE\}\} \|/);
  const yes = run(f, 'n\ny\nn\n');
  assert.equal(yes.status, 0, yes.out);
  assert.match(table(f), /\| MERGE_MODE \| push-mr \|/);
  // DEFAULT_BRANCH is still unfilled on a fresh install, so the engine's consent is left for later.
  assert.match(yes.out, /Left for you:[\s\S]*DEFAULT_BRANCH[\s\S]*factory auto-pr on/);
  assert.match(promptOf(yes.out), /merge mode set to push-mr/);
  fs.writeFileSync(path.join(f.project, 'factory', 'README.md'), f.read('factory/README.md').replace('{{DEFAULT_BRANCH}}', 'main'));
  const done = run(f, 'n\ny\nn\n');
  assert.match(done.out, /Automatic pull requests: on for github\.com\/acme\/app, into main\./);
  assert.match(promptOf(done.out), /automatic pull requests on/);
  const again = run(f, 'n\nn\n');
  assert.ok(!again.out.includes(PR), again.out);
  assert.match(again.out, /Automatic pull requests: on[^\n]*factory auto-pr off/);
  // A rerun of install still reaches the steps after the installer's own setting.
  const install = run(f, 'n\nn\n', ['install']);
  assert.equal(install.status, 0, install.out);
});

test('retro reports: yes is saved as the project default and shown as done, no is not saved', (t) => {
  const f = fixture(t);
  const no = run(f, 'y\nn\nn\n');
  assert.match(table(f), /\| RETRO \| off \|/);
  assert.equal(count(no.out, RETRO), 1, no.out);
  const yes = run(f, 'n\ny\n');
  assert.match(table(f), /\| RETRO \| on \|/);
  const again = run(f, 'n\n');
  assert.ok(!again.out.includes(RETRO), again.out);
  assert.match(again.out, /Retro reports: on[^\n]*factory\/README\.md/);
  // A kept older settings table gets the row.
  fs.writeFileSync(path.join(f.project, 'factory', 'README.md'), f.read('factory/README.md').replace(/\| RETRO \| on \|\n/, ''));
  run(f, 'n\ny\n');
  assert.match(table(f), /\| RETRO \| on \|\n$/);
});

test('the Factory panel is offered only when OpenChamber is installed, every time', (t) => {
  const f = fixture(t);
  assert.ok(!run(f, 'y\nn\nn\n').out.includes(PANEL));
  fs.mkdirSync(path.join(f.home, '.config', 'openchamber'), { recursive: true });
  const offered = run(f, 'n\nn\ny\n');
  assert.equal(count(offered.out, PANEL), 1, offered.out);
  // The stub engine has no program to pack: the step fails, says so and names the command.
  assert.match(offered.out, /Left for you:[\s\S]*Factory panel step failed[\s\S]*factory panel/);
  assert.equal(offered.status, 0, offered.out);
  assert.ok(run(f, 'n\nn\nn\n').out.includes(PANEL));
});

real('terminal: stopped at the plugin question the upgrade is complete, and a rerun finishes the rest', (t) => {
  const f = fixture(t);
  const stopped = inPty(f, ['patch'], [[APPLY, 'y\n'], [PLUGIN, '\x03']], ENV);
  assert.equal(stopped.status, 130, stopped.out);
  assert.equal(f.read('.toolkit-version').trim(), VERSION);
  assert.ok(!registered(f));
  const rest = inPty(f, ['patch'], [[PLUGIN, '\n'], [RETRO, 'y\n']], ENV);
  assert.equal(rest.status, 0, rest.out);
  assert.ok(!rest.out.includes(APPLY), rest.out);
  assert.ok(registered(f));
  assert.match(table(f), /\| RETRO \| on \|/);
});

real('terminal: Ctrl+D at the plugin question is not a yes', (t) => {
  const f = fixture(t);
  const r = inPty(f, ['patch'], [[APPLY, 'y\n'], [PLUGIN, '\x04'], [RETRO, '\x04']], ENV);
  assert.equal(r.status, 0, r.out);
  assert.ok(!registered(f));
});

test('--setup-plugin is part of the one confirmation and is not asked again', (t) => {
  for (const choice of ['project', 'none']) {
    const f = fixture(t);
    claude(f);
    const r = run(f, 'y\n', ['patch', '--setup-plugin', choice]);
    assert.equal(r.status, 0, r.out);
    assert.equal(count(r.out, APPLY), 1, r.out);
    assert.ok(!r.out.includes(PLUGIN), r.out);
    assert.equal(registered(f), choice === 'project', r.out);
  }
});

// ---- Installed from a local file: this version isn't on npm ----

const LOCAL = 'Use the local folder for OpenCode? [y/N]';
const EITHER = '[local/published/N]';
const ROOT = path.join(__dirname, '..');
const npmCalls = (f) => f.calls().filter((line) => line.startsWith('npm '));
const entries = (f) => JSON.parse(f.read('.opencode/opencode.jsonc').replace(/^\s*\/\/.*$/gm, '')).plugins || [];

test('npm is asked only after a yes to the plugin', (t) => {
  const f = fixture(t);
  run(f, 'y\nn\nn\n');
  assert.deepEqual(npmCalls(f), []);
  run(f, 'y\n');
  assert.deepEqual(npmCalls(f), [`npm view ${SPEC} version`]);
  assert.ok(registered(f));
});

test('a version that is not on npm offers this folder, for this project only; none removes exactly that entry', (t) => {
  const f = fixture(t);
  claude(f);
  const missing = { STUB_NPM: 'missing' };
  const no = run(f, 'y\n\nn\n', ['patch'], missing);
  assert.ok(no.out.includes(LOCAL), no.out);
  assert.match(no.out, /Claude Code needs the published version/);
  assert.ok(!entries(f).includes(ROOT), no.out);
  const yes = run(f, '\ny\n', ['patch'], missing);
  assert.equal(yes.status, 0, yes.out);
  assert.match(yes.out, /only on this computer[^\n]*commit/);
  assert.ok(entries(f).includes(ROOT), yes.out);
  assert.equal(hooks(f), true);
  assert.ok(!f.read('.nitm/toolkit.json').includes(ROOT), 'no local path in a file that may be committed');
  const again = run(f, 'n\n', ['patch'], missing);
  assert.match(again.out, /Setup plugin: already set up \(OpenCode, this project/);
  // An entry someone else wrote by hand is never removed.
  const file = path.join(f.project, '.opencode', 'opencode.jsonc');
  const mine = f.read('.opencode/opencode.jsonc').replace(JSON.stringify(ROOT), `${JSON.stringify(ROOT)}, "/elsewhere/nitm-ai-assisted-dev-toolkit"`);
  fs.writeFileSync(file, mine);
  const blocked = f.cli(['patch', '--setup-plugin', 'none', '-y'], ENV);
  assert.ok(entries(f).includes('/elsewhere/nitm-ai-assisted-dev-toolkit'), blocked.out);
  fs.writeFileSync(file, mine.replace(', "/elsewhere/nitm-ai-assisted-dev-toolkit"', ''));
  const removed = f.cli(['patch', '--setup-plugin', 'none', '-y'], ENV);
  assert.equal(removed.status, 0, removed.out);
  assert.ok(!entries(f).includes(ROOT), removed.out);
});

test('a failed npm lookup is not proof: both choices are offered', (t) => {
  for (const [answer, expected] of [['local', ROOT], ['published', SPEC], ['', null]]) {
    const f = fixture(t);
    const r = run(f, `y\n\n${answer}\n`, ['patch'], { STUB_NPM: 'offline' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Could not check npm/);
    assert.ok(r.out.includes(EITHER), r.out);
    const found = fs.existsSync(path.join(f.project, '.opencode', 'opencode.jsonc')) ? entries(f) : [];
    assert.equal(found.find((e) => e === ROOT || e === SPEC) || null, expected, r.out);
  }
});

test('the published version replaces the local entry instead of being added beside it', (t) => {
  const f = fixture(t);
  run(f, 'y\n\ny\n', ['patch'], { STUB_NPM: 'missing' });
  assert.ok(entries(f).includes(ROOT));
  const r = f.cli(['patch', '--setup-plugin', 'project', '-y'], ENV);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(entries(f).filter((e) => e === ROOT || e === SPEC), [SPEC]);
});
