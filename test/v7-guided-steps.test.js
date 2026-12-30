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
const PANEL = 'Add the Factory panel to OpenChamber? [Y/n]';
const PANEL_UPDATE = 'Update the Factory panel in OpenChamber? [Y/n]';
const count = (text, part) => text.split(part).length - 1;
const promptOf = (out) => out.slice(out.lastIndexOf('Read and follow .nitm/BOOTSTRAP.md'));
const run = (f, answers, args = ['patch'], extra = {}) => inTerminal(f, args, answers, { ...ENV, ...extra });
const real = (name, fn) => test(name, { skip: !PTY && 'needs a pseudo-terminal' }, fn);
const registered = (f) => fs.existsSync(path.join(f.project, '.opencode', 'opencode.jsonc')) && f.read('.opencode/opencode.jsonc').includes(SPEC);
const hooks = (f) => (fs.existsSync(path.join(f.project, '.nitm', 'toolkit.json')) ? f.config().hooks : undefined);
const table = (f) => f.read('factory/README.md').split('## Project settings')[1];

// A claude stub on top of the fixture: lists, adds, installs and removes. A folder source is a "directory"
// marketplace; a marketplace of the same name from elsewhere is refused, like the real CLI.
function claude(f) {
  toolStub(f.bin, 'claude', `const fs = require('fs'), path = require('path'), args = process.argv.slice(2);
const file = path.join(process.env.STUB, 'claude.json');
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { markets: [], plugins: [] };
const scope = args.includes('--scope') ? args[args.indexOf('--scope') + 1] : 'user';
if (args[1] === 'marketplace' && args[2] === 'list') console.log(JSON.stringify(state.markets));
else if (args[1] === 'list') console.log(JSON.stringify(state.plugins));
else {
  fs.appendFileSync(path.join(process.env.STUB, 'calls.log'), 'claude ' + args.join(' ') + '\\n');
  if (args[1] === 'marketplace' && args[2] === 'add') {
    const next = path.isAbsolute(args[3]) ? { name: 'nitm-tools', source: 'directory', path: args[3] }
      : { name: 'nitm-tools', source: 'github', repo: args[3] };
    const old = state.markets.find((m) => m.name === next.name);
    if (old && (old.source !== next.source || old.path !== next.path)) process.exit(1);
    if (!old) state.markets.push(next);
  } else if (args[1] === 'marketplace') state.markets = state.markets.filter((m) => m.name !== args[3]);
  else if (args[1] === 'install') state.plugins.push({ id: args[2], version: '7.0.0', scope, projectPath: process.cwd() });
  else state.plugins = state.plugins.filter((p) => !(p.id === args[2] && p.scope === scope && p.projectPath === process.cwd()));
  fs.writeFileSync(file, JSON.stringify(state));
}`);
}
const claudeState = (f) => JSON.parse(fs.readFileSync(path.join(f.stub, 'claude.json'), 'utf8'));
const claudeCalls = (f) => f.calls().filter((line) => line.startsWith('claude '));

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
  assert.match(r.out, /work in OpenCode and Claude Code\./);
  assert.match(r.out, /hooks off/);
  assert.ok(registered(f), r.out);
  assert.equal(hooks(f), true);
  assert.deepEqual(f.config().setupPluginHosts, ['claude', 'opencode']);
  assert.match(promptOf(r.out), /Already settled by the installer[^\n]*setup plugin registered, hooks on/);
  assert.match(r.out, /Restart OpenCode and Claude Code to load/);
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
  // DEFAULT_BRANCH is still unfilled on a fresh install, so bootstrap finishes it.
  assert.match(yes.out, /Left for you:[\s\S]*Automatic pull requests: bootstrap finishes this\./);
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

test('the Factory panel defaults to yes when missing, and a no is not saved', (t) => {
  const f = fixture(t);
  assert.ok(!run(f, 'y\nn\nn\n').out.includes(PANEL));
  const data = path.join(f.home, 'custom data');
  fs.mkdirSync(data);
  const env = { OPENCHAMBER_DATA_DIR: data };
  const declined = run(f, 'n\nn\nn\n', ['patch'], env);
  assert.match(promptOf(declined.out), /Declined[^\n]*Factory panel/);
  const offered = run(f, 'n\nn\n\n', ['patch'], env);
  assert.equal(count(offered.out, PANEL), 1, offered.out);
  // The stub engine has no program to pack: the step fails, says so and names the command.
  assert.match(offered.out, /Left for you:[\s\S]*Factory panel step failed[\s\S]*factory panel/);
  assert.equal(offered.status, 0, offered.out);
});

test('a successful guided panel build hands off one install link, and -y only suggests it', (t) => {
  const f = fixture(t);
  const data = path.join(f.home, 'openchamber data');
  fs.mkdirSync(data);
  const options = { OPENCHAMBER_DATA_DIR: data, STUB_PANEL_BUILD: 'yes' };
  const apply = f.cli(['patch', '-y'], { ...ENV, ...options });
  assert.match(apply.out, /Optional, the Factory panel for OpenChamber: .* factory panel/);
  assert.doesNotMatch(apply.out, /openchamber:\/\/|zip built/);
  const result = run(f, 'n\nn\n\n', ['patch'], options);
  assert.match(result.out, /Left for you:[\s\S]*Settings > Extensions > Add/);
  const prompt = promptOf(result.out);
  assert.match(prompt, /Factory panel zip built/);
  const handoff = prompt.split('\n').find((line) => line.startsWith('Factory panel:'));
  assert.ok(handoff, prompt);
  const link = /\[Install the Factory panel\]\(openchamber:\/\/extensions\/install\?path=([^)]+)\)/.exec(handoff);
  assert.ok(link, result.out);
  const zip = decodeURIComponent(link[1]);
  t.after(() => fs.rmSync(path.dirname(zip), { recursive: true, force: true }));
  assert.equal(fs.readFileSync(zip).readUInt32LE(), 0x04034b50);
  assert.match(handoff, /node "\$SOURCE_ROOT\/bin\/cli\.js" factory panel --link/);
  assert.deepEqual(fs.readdirSync(data), []);
  assert.match(handoff, /\bif\b[^.]*\bfinal\b[^.]*\bdoctor\b[^.]*\bstill reports\b[^.]*\bmissing or out of date\b/i);
  assert.match(handoff, /Suggestion: the Factory panel is/);
  assert.match(handoff, /doctor (?:can't|cannot) run/);
  assert.match(handoff, /\botherwise\b[^.]*\b(?:don't|do not) mention\b[^.]*\binstallation\b/i);
});

test('doctor suggests the missing Factory panel without changing its exit code', (t) => {
  const f = fixture(t);
  f.cli(['patch', '-y'], ENV);
  const before = f.cli(['doctor'], ENV);
  const data = path.join(f.home, 'openchamber data');
  fs.mkdirSync(data);
  const after = f.cli(['doctor'], { ...ENV, OPENCHAMBER_DATA_DIR: data });
  assert.equal(after.status, before.status, after.out);
  assert.match(after.out, /Suggestion: the Factory panel is missing[^\n]*factory panel/);
  assert.doesNotMatch(before.out, /Suggestion: the Factory panel/);
});

test('doctor suggests the missing Factory panel for a toolkit project below the checkout root', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, '.git'));
  const data = path.join(f.home, 'openchamber data');
  fs.mkdirSync(data);
  const env = { ...ENV, OPENCHAMBER_DATA_DIR: data };
  const patch = f.cli(['patch', '-y'], env);
  assert.equal(patch.status, 0, patch.out);
  assert.match(patch.out, /Optional, the Factory panel for OpenChamber/);
  const current = f.cli(['doctor'], { ...env, STUB_PANEL_STATE: 'current' });
  assert.doesNotMatch(current.out, /Suggestion: the Factory panel/);
  const missing = f.cli(['doctor'], env);
  assert.ok(missing.out.includes(`Checking checkout root: ${f.root}.`), missing.out);
  assert.match(missing.out, /Suggestion: the Factory panel is missing[^\n]*factory panel/);
});

for (const damage of ['malformed', 'symlinked']) {
  test(`doctor ignores ${damage} nested toolkit metadata for the optional panel suggestion`, (t) => {
    const f = fixture(t);
    fs.mkdirSync(path.join(f.root, '.git'));
    const data = path.join(f.home, 'openchamber data');
    fs.mkdirSync(data);
    const env = { ...ENV, OPENCHAMBER_DATA_DIR: data };
    assert.equal(f.cli(['patch', '-y'], env).status, 0);
    const marker = path.join(f.project, '.toolkit-version');
    const version = fs.readFileSync(marker);
    fs.unlinkSync(marker);
    const baseline = f.cli(['doctor'], env);
    assert.equal(baseline.status, 0, baseline.out);
    fs.writeFileSync(marker, version);
    const config = path.join(f.project, '.nitm', 'toolkit.json');
    if (damage === 'malformed') fs.writeFileSync(config, '{');
    else {
      // Junctions do not need symlink privileges in Windows CI.
      fs.rmSync(config, { force: true });
      fs.symlinkSync(f.home, config, 'junction');
    }
    const checked = f.cli(['doctor'], env);
    assert.equal(checked.status, baseline.status, checked.out);
    assert.equal(checked.out, baseline.out);
  });
}

test('an older panel offers Reinstall, while a current panel needs no action', (t) => {
  const f = fixture(t);
  const data = path.join(f.home, '.config', 'openchamber');
  fs.mkdirSync(data, { recursive: true });
  const env = { STUB_PANEL_BUILD: 'yes' };
  const current = run(f, 'y\nn\nn\n', ['patch'], { ...env, STUB_PANEL_STATE: 'current' });
  assert.match(current.out, /Factory panel: already up to date in OpenChamber\./);
  assert.ok(!current.out.includes(PANEL) && !current.out.includes(PANEL_UPDATE));
  const update = run(f, 'n\nn\n\n', ['patch'], { ...env, STUB_PANEL_STATE: 'older' });
  assert.ok(update.out.includes(PANEL_UPDATE), update.out);
  const match = /openchamber:\/\/extensions\/install\?path=([^)]+)/.exec(update.out);
  assert.ok(match, update.out);
  t.after(() => fs.rmSync(path.dirname(decodeURIComponent(match[1])), { recursive: true, force: true }));
  assert.match(update.out, /Left for you:[\s\S]*Settings > Extensions > Add, choose Reinstall, then approve it/);
  const doctor = f.cli(['doctor'], { ...ENV, STUB_PANEL_STATE: 'older' });
  assert.match(doctor.out, /Suggestion: the Factory panel is out of date[^\n]*factory panel/);
  const fresh = fixture(t);
  fs.mkdirSync(path.join(fresh.home, '.config', 'openchamber'), { recursive: true });
  assert.doesNotMatch(fresh.cli(['patch', '-y'], { ...ENV, STUB_PANEL_STATE: 'current' }).out,
    /Optional, the Factory panel/);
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

const LOCAL = 'Use the local folder for OpenCode and Claude Code? [y/N]';
const EITHER = '[local/published/N]';
const ROOT = path.join(__dirname, '..');
const namedSource = `use the package that ran this installer, ${JSON.stringify(ROOT)}.`;
const sourceLine = (out) => promptOf(out).split('\n').find((line) => line.startsWith('Toolkit source:'));
const fallbackSource = `Toolkit source: if npm can't supply version ${VERSION}, ${namedSource}`;
const npmCalls = (f) => f.calls().filter((line) => line.startsWith('npm '));
const entries = (f) => JSON.parse(f.read('.opencode/opencode.jsonc').replace(/^\s*\/\/.*$/gm, '')).plugins || [];
const folderOffer = (out) => out.split('\n').find((line) => line.includes("can load this package's own folder instead:"));
const folderChanges = (out) => out.split('\n').find((line) => line.includes('only on this computer, for this project'));

for (const mode of ['guided', '-y']) {
  test(`${mode}: an OpenCode registration from the npx cache warns what happens if the folder is removed`, (t) => {
    const f = fixture(t);
    const pkg = f.packageAt(path.join('_npx', 'fixture-id', 'node_modules', SPEC.split('@')[0]));
    const engine = path.join(pkg, 'test', 'helpers', 'stub-engine.js');
    fs.cpSync(ENGINE, engine);
    const extra = { NODE_OPTIONS: `--require=${JSON.stringify(engine)}`, STUB_NPM: 'missing' };
    const r = mode === 'guided' ? run(f, 'y\n\ny\n', ['patch'], extra)
      : f.cli(['patch', '--setup-plugin', 'project', '-y'], extra);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(entries(f), [pkg]);
    assert.match(r.out, /(?:npx|npm)[^\n]*cache/i);
    assert.match(r.out, /(?:if|when)[^\n]*(?:folder|cache)[^\n]*(?:removed|deleted|cleared)/i);
    assert.match(r.out, /install[^\n]*globally or from[^\n]*file[^\n]*(?:repeat|run[^\n]*again)/i);
  });
}

test('explicit setup keeps the published plugin sources and hooks', (t) => {
  const f = fixture(t);
  claude(f);
  const r = f.cli(['install', '--setup-plugin', 'global', '-y'], ENV);
  assert.equal(r.status, 0, r.out);
  assert.ok(f.calls().includes(`opencode plugin add ${SPEC}`));
  assert.deepEqual(claudeCalls(f), ['claude plugin marketplace add ninjasitm/ai-assisted-dev-toolkit --scope user',
    'claude plugin install nitm-setup@nitm-tools --scope user']);
  assert.equal(hooks(f), true);
  assert.deepEqual(npmCalls(f), [`npm view ${SPEC} version`]);
  assert.doesNotMatch(r.out, /only on this computer|Could not check npm|is not on npm/);
});

test('explicit setup with a public npm 404 applies the local project sources and reuses a shared Claude marketplace', (t) => {
  const f = fixture(t);
  claude(f);
  const market = { name: 'nitm-tools', source: 'directory', path: ROOT };
  const shared = { id: 'nitm-setup@nitm-tools', version: VERSION, scope: 'local', projectPath: path.join(f.root, 'other') };
  fs.mkdirSync(shared.projectPath);
  fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify({ markets: [market], plugins: [shared] }));

  const r = f.cli(['patch', '--setup-plugin', 'project', '-y'], { ...ENV, STUB_NPM: 'never' });
  assert.deepEqual(entries(f), [ROOT]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /only on this computer/);
  assert.match(r.out, /don.t commit[^\n]*OpenCode|OpenCode[^\n]*don.t commit/i);
  assert.match(r.out, /settings\.local\.json/);
  assert.ok(!r.out.includes(LOCAL), r.out);
  assert.deepEqual(claudeState(f), { markets: [market], plugins: [shared, { ...shared, projectPath: f.project }] });
  assert.ok(claudeCalls(f).includes('claude plugin install nitm-setup@nitm-tools --scope local'));
  assert.equal(hooks(f), true);
  assert.deepEqual(f.config().setupPluginHosts, ['claude', 'opencode']);
  assert.ok(!f.read('.nitm/toolkit.json').includes(ROOT), 'local paths stay out of the toolkit config');
  assert.equal(f.cli(['patch', '--setup-plugin', 'none', '-y'], ENV).status, 0);
  assert.deepEqual(claudeState(f), { markets: [market], plugins: [shared] });
});

test('explicit setup review binds the plugin source before writing any install files', (t) => {
  const f = fixture(t);
  const args = ['install', '--setup-plugin', 'project'];
  const missing = { ...ENV, STUB_NPM: 'missing' };
  const before = f.snapshot();
  const preview = f.cli([...args, '--dry-run'], missing);
  assert.equal(preview.status, 0, preview.out);
  const token = /Review token: ([0-9a-f]{64})/.exec(preview.out)?.[1];
  assert.ok(token, preview.out);
  assert.deepEqual(f.snapshot(), before);
  const apply = [...args, '--expect', token];

  const changed = f.cli(apply, ENV);
  assert.notEqual(changed.status, 0, 'a published release must not use approval for the local folder');
  assert.match(changed.out, /review token does not match|nothing was written/i);
  assert.deepEqual(f.snapshot(), before);
  assert.ok(preview.out.includes(ROOT), 'the dry-run must identify the approved folder');
  assert.match(preview.out, /only on this computer/);
  assert.match(folderOffer(preview.out), /^.*OpenCode can load/, preview.out);
  assert.doesNotMatch(folderOffer(preview.out), /Claude Code/);
  assert.doesNotMatch(folderChanges(preview.out), /settings\.local\.json/);

  const agreed = f.cli(apply, missing);
  assert.equal(agreed.status, 0, agreed.out);
  assert.deepEqual(entries(f), [ROOT]);
  assert.equal(hooks(f), true);
});

for (const [cmd, scope, mode, reason] of [
  ['patch', 'project', 'offline', /could not (check|verify)[^\n]*npm/i],
  ['patch', 'project', 'mirror', /could not (check|verify)[^\n]*npm/i],
  ['install', 'global', 'missing', /not (on npm|published)/i],
]) {
  test(`explicit setup leaves only the plugin undone (${mode}, ${scope}) and names how to retry`, (t) => {
    const f = fixture(t);
    claude(f);
    const r = f.cli([cmd, '--setup-plugin', scope, '-y'], { ...ENV, STUB_NPM: mode });
    assert.equal(f.read('.toolkit-version').trim(), VERSION);
    assert.ok(fs.existsSync(path.join(f.project, 'AGENTS.md')), 'scaffolding still applies');
    assert.equal(hooks(f), undefined, 'refused plugin must not enable hooks');
    assert.ok(!registered(f));
    assert.ok(!fs.existsSync(path.join(f.home, '.config', 'opencode', 'opencode.json')));
    assert.deepEqual(claudeCalls(f), []);
    assert.doesNotMatch(r.out, /hooks will be turned on|hooks: on|setup plugin registered, hooks on/i);
    assert.match(r.out, reason);
    assert.match(r.out, new RegExp(`(?:install|patch) --setup-plugin ${scope}\\b`));
  });
}

test('explicit local setup keeps a differing user OpenCode entry while registering Claude locally', (t) => {
  const f = fixture(t);
  claude(f);
  const custom = { package: 'nitm-ai-assisted-dev-toolkit@6.0.0', options: { custom: true } };
  const file = path.join(f.project, '.opencode', 'opencode.jsonc');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ plugins: [custom] }));
  const r = f.cli(['patch', '--setup-plugin', 'project', '-y'], { ...ENV, STUB_NPM: 'missing' });
  assert.deepEqual(entries(f), [custom]);
  assert.match(r.out, /OpenCode[^\n]*entry with options/);
  assert.ok(claudeCalls(f).includes('claude plugin install nitm-setup@nitm-tools --scope local'), r.out);
  assert.deepEqual(f.config().setupPluginHosts, ['claude']);
  assert.match(folderOffer(r.out), /^.*Claude Code can load/, r.out);
  assert.doesNotMatch(folderOffer(r.out), /OpenCode/);
  assert.match(folderChanges(r.out), /Changes \.claude\/settings\.local\.json/, r.out);
  assert.doesNotMatch(folderChanges(r.out), /OpenCode/);
});

test('npm is asked only after a yes to the plugin', (t) => {
  const f = fixture(t);
  const declined = run(f, 'y\nn\nn\n');
  assert.equal(sourceLine(declined.out), fallbackSource);
  assert.deepEqual(npmCalls(f), []);
  const published = run(f, 'y\n');
  assert.equal(sourceLine(published.out), undefined);
  assert.deepEqual(npmCalls(f), [`npm view ${SPEC} version`]);
  assert.ok(registered(f));
});

test('-y names the running package as a fallback without asking npm', (t) => {
  const f = fixture(t);
  const result = f.cli(['patch', '-y'], ENV);
  assert.equal(result.status, 0, result.out);
  assert.equal(sourceLine(result.out), fallbackSource);
  assert.deepEqual(npmCalls(f), []);
});

test('a version that is not on npm offers this folder, for this project only; none removes exactly that entry', (t) => {
  const f = fixture(t);
  claude(f);
  const missing = { STUB_NPM: 'missing' };
  const no = run(f, 'y\n\nn\n', ['patch'], missing);
  assert.equal(sourceLine(no.out), `Toolkit source: version ${VERSION} is not on npm; ${namedSource}`);
  assert.ok(no.out.includes(LOCAL), no.out);
  assert.match(no.out, /OpenCode and Claude Code can load this package's own folder/);
  assert.ok(!entries(f).includes(ROOT), no.out);
  const yes = run(f, '\ny\n', ['patch'], missing);
  assert.equal(yes.status, 0, yes.out);
  assert.match(yes.out, /only on this computer[^\n]*commit/);
  assert.ok(entries(f).includes(ROOT), yes.out);
  assert.equal(hooks(f), true);
  assert.ok(!f.read('.nitm/toolkit.json').includes(ROOT), 'no local path in a file that may be committed');
  const again = run(f, 'n\n', ['patch'], missing);
  assert.match(again.out, /Setup plugin: already set up \(OpenCode, this project/);
  assert.equal(sourceLine(again.out), `Toolkit source: this project registered the package that ran this installer; use ${JSON.stringify(ROOT)}.`);
  assert.deepEqual(npmCalls(f), [`npm view ${SPEC} version`, `npm view ${SPEC} version`]);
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
    assert.equal(sourceLine(r.out), fallbackSource);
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

test('Claude Code loads the local folder through a local-scope marketplace, and only what was added is removed', (t) => {
  const f = fixture(t);
  claude(f);
  const missing = { STUB_NPM: 'missing' };
  const yes = run(f, 'y\n\ny\n', ['patch'], missing);
  assert.equal(yes.status, 0, yes.out);
  assert.match(yes.out, /only on this computer/);
  assert.match(yes.out, /settings\.local\.json/);
  assert.deepEqual(claudeCalls(f), [`claude plugin marketplace add ${ROOT} --scope local`,
    'claude plugin install nitm-setup@nitm-tools --scope local']);
  assert.ok(!f.read('.nitm/toolkit.json').includes(ROOT), 'no local path in a file that may be committed');
  const again = run(f, 'n\n', ['patch'], missing);
  assert.match(again.out, /already set up[^\n]*Claude Code, this project/);
  const removed = f.cli(['patch', '--setup-plugin', 'none', '-y'], ENV);
  assert.equal(removed.status, 0, removed.out);
  assert.deepEqual(claudeState(f), { markets: [], plugins: [] });
});

test('the published version replaces the local Claude Code install, and a marketplace others use stays', (t) => {
  const f = fixture(t);
  claude(f);
  run(f, 'y\n\ny\n', ['patch'], { STUB_NPM: 'missing' });
  const r = f.cli(['patch', '--setup-plugin', 'project', '-y'], ENV);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /may differ from this installer/);
  assert.deepEqual(claudeState(f).markets.map((m) => m.source), ['github']);
  assert.deepEqual(claudeState(f).plugins.map((p) => p.scope), ['project']);
  // Another project installed from the folder marketplace: the marketplace is not removed with ours.
  const other = fixture(t);
  claude(other);
  run(other, 'y\n\ny\n', ['patch'], { STUB_NPM: 'missing' });
  const state = claudeState(other);
  state.plugins.push({ id: 'nitm-setup@nitm-tools', version: '7.0.0', scope: 'local', projectPath: '/elsewhere' });
  fs.writeFileSync(path.join(other.stub, 'claude.json'), JSON.stringify(state));
  other.cli(['patch', '--setup-plugin', 'none', '-y'], ENV);
  assert.equal(claudeState(other).markets.length, 1);
  assert.deepEqual(claudeState(other).plugins.map((p) => p.projectPath), ['/elsewhere']);
});

test('before the GitHub route the question says the published version may differ', (t) => {
  const f = fixture(t);
  claude(f);
  const r = run(f, 'y\nn\nn\n');
  assert.ok(r.out.slice(0, r.out.indexOf(PLUGIN)).includes('may differ'), r.out);
});

test('the package ships what Claude Code needs to load it as a folder marketplace', () => {
  const { files } = require('../package.json');
  assert.ok(files.includes('.claude-plugin/marketplace.json') && files.includes('plugins/nitm-setup/.claude-plugin'));
});

test('a yes to automatic pull requests that cannot be finished yet is handed to bootstrap, not to the user', (t) => {
  const f = fixture(t);
  repo(f);
  const r = run(f, 'y\nn\ny\nn\n');
  assert.equal(r.status, 0, r.out);
  const left = r.out.slice(r.out.indexOf('Left for you'), r.out.lastIndexOf('Read and follow'));
  assert.match(left, /Automatic pull requests: bootstrap finishes this\./);
  assert.ok(!left.includes('auto-pr'), r.out);
  assert.ok(promptOf(r.out).includes('Automatic pull requests: the user said yes; turn them on with `node "$SOURCE_ROOT/bin/cli.js" engine run -- factory auto-pr on` once the Factory settings are filled in.'), r.out);
  assert.ok(!/don't ask[^\n]*automatic pull requests/.test(promptOf(r.out)), r.out);
  assert.match(promptOf(run(f, 'n\nn\nn\n').out), /^(?![\s\S]*said yes)/);
});

test('the default output is short: no engine path or digest, a pointer for restoring; --verbose keeps the detail', (t) => {
  for (const layout of ['src/repo', 'src/monorepo']) {
    const text = fs.readFileSync(path.join(ROOT, layout, '.claude', 'prompt-snippets', 'bootstrap.md'), 'utf8');
    assert.match(text, /the user said yes, don't ask again/, layout);
  }
  assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /## Undoing an upgrade[\s\S]*restore\.json/);
  const engine = (extra) => run(fixture(t), 'y\nn\nn\n', ['patch', ...extra]);
  const short = engine([]);
  assert.equal(short.status, 0, short.out);
  assert.equal(count(short.out, 'Engine '), 1, short.out);
  assert.ok(!/Engine [^\n]*sha256|\.nitm\/engines\/7/.test(short.out), short.out);
  assert.equal(count(short.out, 'Paste this into a new chat with your AI agent:'), 1, short.out);
  assert.match(engine(['--verbose']).out, /Engine available: [^\n]*sha256/);
  // Without a terminal an agent or a script still reads the path and digest.
  assert.match(fixture(t).cli(['patch'], ENV).out, /Engine installation: [^\n]*sha256 [0-9a-f]{64}/);
  assert.match(fixture(t).cli(['patch', '--dry-run'], ENV).out, /Engine installation: [^\n]*sha256/);
  const upgrade = (extra) => {
    const f = fixture(t);
    f.sixProject({ 'AGENTS.md': '# mine\n', '.claude/skills/gh-cli/SKILL.md': 'six\n' });
    return run(f, 'y\nn\nn\n', ['patch', ...extra]);
  };
  const backup = upgrade([]);
  assert.match(backup.out, /Restorable backup: [^\n]+\n[^\n]*Undoing an upgrade/);
  assert.ok(!backup.out.includes('With no installer running'), backup.out);
  assert.match(upgrade(['--verbose']).out, /With no installer running/);
});

test('a marketplace the user replaced, or one with other plugins, is never removed', (t) => {
  const installed = () => {
    const f = fixture(t);
    claude(f);
    run(f, 'y\n\ny\n', ['patch'], { STUB_NPM: 'missing' });
    return f;
  };
  const write = (f, state) => fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify(state));
  const remove = (f) => f.cli(['patch', '--setup-plugin', 'none', '-y'], ENV);
  const replaced = installed();
  const theirs = { ...claudeState(replaced), markets: [{ name: 'nitm-tools', source: 'directory', path: replaced.home }] };
  write(replaced, theirs);
  const r = remove(replaced);
  assert.deepEqual(claudeState(replaced), theirs, r.out);
  assert.match(r.out, /Claude Code[^\n]*(Left in place|different marketplace)/);
  const shared = installed();
  const state = claudeState(shared);
  state.plugins.push({ id: 'other@nitm-tools', version: '1.0.0', scope: 'user', projectPath: shared.home });
  write(shared, state);
  remove(shared);
  assert.equal(claudeState(shared).markets.length, 1);
  assert.deepEqual(claudeState(shared).plugins.map((p) => p.id), ['other@nitm-tools']);
});

test('an unreadable ownership record is refused and kept', (t) => {
  const f = fixture(t);
  claude(f);
  const record = path.join(f.home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit', 'local-plugin.json');
  fs.mkdirSync(path.dirname(record), { recursive: true, mode: 0o700 });
  for (const bad of ['{', '[]', '{"/x":"y"}']) {
    fs.writeFileSync(record, bad);
    const r = run(f, 'y\n\ny\n', ['patch'], { STUB_NPM: 'missing' });
    assert.equal(fs.readFileSync(record, 'utf8'), bad, r.out);
    assert.match(r.out, /local-plugin\.json[^\n]*(Fix|move)/);
    assert.deepEqual(claudeCalls(f), []);
  }
});

test('an unexpected npm reply proves nothing: the user is offered both', (t) => {
  for (const mode of ['private', 'empty']) {
    const f = fixture(t);
    const r = run(f, 'y\n\n\n', ['patch'], { STUB_NPM: mode });
    assert.match(r.out, /Could not check npm/, mode);
    assert.ok(r.out.includes(EITHER), r.out);
  }
});

test('input that ends before a newline is never an answer', (t) => {
  const f = fixture(t);
  const cut = run(f, 'y', ['patch']);
  assert.match(cut.out, /Nothing was changed\./);
  assert.ok(!fs.existsSync(path.join(f.project, 'AGENTS.md')), cut.out);
  const blank = run(f, 'y\n  ', ['patch']);
  assert.ok(!registered(f), blank.out);
  assert.equal(hooks(f), undefined);
});

test('each question says first what runs, what changes and how to undo it', (t) => {
  const f = fixture(t);
  claude(f);
  repo(f);
  fs.mkdirSync(path.join(f.home, '.config', 'openchamber'), { recursive: true });
  const { out } = run(f, 'y\nn\nn\nn\nn\n');
  const before = (question) => out.slice(out.indexOf(APPLY), out.indexOf(question));
  assert.match(before(PLUGIN), /runs its code in OpenCode and Claude Code[\s\S]*\.claude\/settings\.json[\s\S]*Undo:[\s\S]*Undo: npx nitm-ai-assisted-dev-toolkit hooks off/);
  assert.match(before(PR), /factory\/README\.md[\s\S]*Undo: [^\n]*auto-pr off/);
  assert.match(before(RETRO), /Retro reports:[^\n]*factory\/README\.md\. Undo:/);
  assert.match(before(PANEL), /full account access\. OpenChamber asks for approval\. Undo: remove it under Settings > Extensions/);
});

test('without a terminal only what applies and is not set is suggested', (t) => {
  const none = fixture(t).cli(['patch'], ENV);
  assert.match(none.out, /Factory's retro reports: /);
  assert.ok(!none.out.includes('automatic pull requests and'), none.out);
  assert.equal(count(none.out, 'Paste this'), 1, none.out);
  assert.ok(!none.out.includes('Paste the prompt below'), none.out);
  const f = fixture(t);
  f.cli(['patch'], ENV);
  const file = path.join(f.project, 'factory', 'README.md');
  fs.writeFileSync(file, f.read('factory/README.md').replace('| RETRO | off |', '| RETRO | on |'));
  assert.ok(!f.cli(['patch'], ENV).out.includes('retro reports'));
});

test('a local record never claims a registration the user put at project scope', (t) => {
  const f = fixture(t);
  claude(f);
  run(f, 'y\n\ny\n', ['patch'], { STUB_NPM: 'missing' });
  const theirs = { markets: [{ name: 'nitm-tools', source: 'github', repo: 'ninjasitm/ai-assisted-dev-toolkit' }],
    plugins: [{ id: 'nitm-setup@nitm-tools', version: '7.0.0', scope: 'project', projectPath: f.project }] };
  fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify(theirs));
  const r = f.cli(['patch', '--setup-plugin', 'none', '-y'], ENV);
  assert.deepEqual(claudeState(f), theirs, r.out);
  assert.match(r.out, /Claude Code[^\n]*Left in place/);
});

test('registering for all projects names the undo that removes it, and nothing is repeated after the answer', (t) => {
  const f = fixture(t);
  claude(f);
  const r = run(f, 'y\nall\nn\n');
  const before = r.out.slice(0, r.out.indexOf(PLUGIN));
  assert.match(before, new RegExp(`opencode plugin remove ${SPEC.replace(/\./g, '\\.')}[^\\n]*claude plugin uninstall nitm-setup@nitm-tools --scope user`));
  const after = r.out.slice(r.out.indexOf(PLUGIN));
  assert.ok(!/runs its code|Undo: [^\n]*setup-plugin|hooks off/.test(after.slice(0, after.indexOf('Left for you'))), r.out);
  assert.match(after, /Setup plugin, OpenCode: registered \(global\)/);
  const flag = fixture(t).cli(['patch', '--setup-plugin', 'global', '-y'], ENV);
  assert.match(flag.out, /Undo: opencode plugin remove /);
  assert.ok(!/Undo: [^\n]*setup-plugin none/.test(flag.out), flag.out);
});

test('the local-folder question names only the selected tool and says it is for this project', (t) => {
  const f = fixture(t);
  const r = run(f, 'y\nall\ny\n', ['patch'], { STUB_NPM: 'missing' });
  const line = r.out.split('\n').find((l) => l.includes('only on this computer, for this project'));
  assert.match(line, /Changes your OpenCode config\. Don't commit/, r.out);
  assert.ok(!line.includes('settings.local.json'), line);
});

test('--setup-plugin names only the tools it registered in the restart line', (t) => {
  const only = fixture(t);
  const one = only.cli(['patch', '-y', '--setup-plugin', 'project'], ENV);
  assert.equal(one.status, 0, one.out);
  assert.match(one.out, /Restart OpenCode to load/);
  const both = fixture(t);
  claude(both);
  const two = both.cli(['patch', '-y', '--setup-plugin', 'project'], ENV);
  assert.equal(two.status, 0, two.out);
  assert.match(two.out, /Restart OpenCode and Claude Code to load/);
});

test('a tool whose registration did not change is not in the restart line', (t) => {
  const f = fixture(t);
  claude(f);
  assert.equal(f.cli(['patch', '-y', '--setup-plugin', 'project'], ENV).status, 0);
  fs.rmSync(path.join(f.project, '.opencode', 'opencode.jsonc'));
  const again = f.cli(['patch', '-y', '--setup-plugin', 'project'], ENV);
  assert.equal(again.status, 0, again.out);
  assert.ok(registered(f), again.out);
  assert.match(again.out, /Restart OpenCode to load/);
});

test('a package name the public npm registry does not have is not published; another registry proves nothing', (t) => {
  const f = fixture(t);
  claude(f);
  const never = run(f, 'y\n\ny\n', ['patch'], { STUB_NPM: 'never' });
  assert.match(never.out, /is not on npm, so it can't be downloaded/);
  assert.equal(count(never.out, LOCAL), 1, never.out);
  assert.equal(entries(f).length, 1, never.out);
  const g = fixture(t);
  claude(g);
  const mirror = run(g, 'y\n\n\n', ['patch'], { STUB_NPM: 'mirror' });
  assert.equal(count(mirror.out, EITHER), 1, mirror.out);
});

test('an answer the source question does not know is asked again, not taken as no', (t) => {
  const f = fixture(t);
  claude(f);
  const r = run(f, 'y\n\ny\nlocal\n', ['patch'], { STUB_NPM: 'offline' });
  assert.equal(count(r.out, EITHER), 2, r.out);
  assert.match(r.out, /Type local or published, or press Enter for neither/);
  assert.equal(entries(f).length, 1, r.out);
});

test('doctor says the plugin loads from this folder, not that it differs', (t) => {
  const f = fixture(t);
  run(f, 'y\n\ny\n', ['patch'], { STUB_NPM: 'missing' });
  assert.deepEqual(entries(f), [ROOT]);
  const { out } = f.cli(['doctor'], ENV);
  const line = out.split('\n').find((l) => l.includes('Setup plugin: saved'));
  assert.match(line, /project loads this package's own folder, on this computer only/, out);
  assert.doesNotMatch(line, /differs/);
});
