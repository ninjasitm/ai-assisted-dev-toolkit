'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// --setup-plugin for OpenCode, Claude Code and Codex. Stub host CLIs only, isolated homes, PATH limited to
// the stubs: no real opencode, claude or codex runs and nothing is downloaded.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const setupPlugin = require('../bin/setup-plugin.js');
const toolStub = require('./helpers/tool-stub.js');
const { npmStub } = require('./helpers/guided-fixture.js');

const ROOT = path.join(__dirname, '..');
const VERSION = require('../package.json').version;
const SPEC = `nitm-ai-assisted-dev-toolkit@${VERSION}`;
const PLUGIN = 'nitm-setup@nitm-tools';
const REPO = 'ninjasitm/ai-assisted-dev-toolkit';
const shimName = host => process.platform === 'win32' ? `${host}.cmd` : host;
const shim = (f, host) => path.join(f.bin, shimName(host));

// One stub serves all three hosts; behaviour follows the file name. State and the call log live in $STUB.
const STUB = `'use strict';
const fs = require('fs'), path = require('path');
const host = path.basename(process.argv[1]), args = process.argv.slice(2), line = args.join(' ');
const dir = process.env.STUB;
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify([host, ...args, process.cwd()]) + '\\n');
if (process.env.STUB_FAIL && (host + ' ' + line).startsWith(process.env.STUB_FAIL)) {
  console.error('boom https://user:secret@example.test/x Authorization: Bearer FAKE_INSTALL_MARKER _authToken=ghp_FAKE_INSTALL_MARKER not published'); process.exit(1);
}
const file = path.join(dir, host + '.json');
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { markets: [], plugins: [] };
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const out = (v) => console.log(JSON.stringify(v));
if (process.env.STUB_TOUCH && line.includes(' list')) fs.writeFileSync(process.env.STUB_TOUCH, '{}');
const scope = () => args[args.indexOf('--scope') + 1];
if (host === 'opencode') {
  if (line === '--version') { console.log(process.env.OPENCODE_STUB_VERSION || '2.6.7'); process.exit(0); }
  const cfg = path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'opencode.json');
  const config = fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg)) : {};
  const plugins = config.plugins || [];
  if (args[1] === 'add') config.plugins = [...plugins.filter((p) => !String(p).startsWith('nitm-ai-assisted-dev-toolkit')), args[2]];
  else if (args[1] === 'remove') config.plugins = plugins.filter((p) => p !== args[2]);
  else process.exit(2);
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify(config));
} else if (host === 'claude') {
  if (line === 'plugin marketplace list --json') out(state.markets);
  else if (line === 'plugin list --json') out(state.plugins);
  else if (args[1] === 'marketplace' && args[2] === 'add') {
    if (!state.markets.some((m) => m.name === 'nitm-tools')) state.markets.push({ name: 'nitm-tools', source: 'github', repo: args[3] });
    save();
  } else if (args[1] === 'install') {
    state.plugins.push({ id: args[2], version: '7.0.0', enabled: true, scope: scope(), ...(scope() === 'user' ? {} : { projectPath: process.cwd() }) });
    save();
  } else if (args[1] === 'uninstall') {
    state.plugins = state.plugins.filter((p) => !(p.id === args[2] && p.scope === scope()));
    save();
  } else process.exit(2);
} else {
  if (line === 'plugin marketplace list --json') out({ marketplaces: state.markets });
  else if (line === 'plugin list --json --marketplace nitm-tools') out({ installed: state.plugins, available: [] });
  else if (args[1] === 'marketplace' && args[2] === 'add') {
    if (!state.markets.length) state.markets.push({ name: 'nitm-tools', root: '/x', marketplaceSource: { sourceType: 'git', source: 'https://github.com/' + args[3] + '.git' } });
    save();
  } else if (args[1] === 'add') { state.plugins.push({ pluginId: args[2], version: '7.0.0', installed: true, enabled: true }); save(); }
  else if (args[1] === 'remove') { state.plugins = state.plugins.filter((p) => p.pluginId !== args[2]); save(); }
  else process.exit(2);
}
`;

function fixture(t, hosts = ['opencode', 'claude', 'codex']) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-setup-plugin-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  const stub = path.join(root, 'stub');
  for (const dir of [home, project, bin, stub]) fs.mkdirSync(dir, { mode: 0o700 });
  // Keep real hosts out of PATH even when one shares Node's install directory.
  if (process.platform !== 'win32') fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const host of hosts) toolStub(bin, host, STUB);
  toolStub(bin, 'npm', npmStub);
  const env = {
    ...process.env,
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: bin, STUB: stub, STUB_NPM_QUIET: '1',
  };
  const cli = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cli.js'), ...args], { cwd: project, encoding: 'utf8', env: { ...env, ...extra } });
    return { ...r, out: r.stdout + r.stderr };
  };
  const token = (args, extra) => {
    const r = cli([...args, '--dry-run'], extra);
    const found = /Review token: ([0-9a-f]{64})/.exec(r.out);
    assert.ok(found, r.out);
    return { token: found[1], out: r.out };
  };
  // Preview, then apply with the token.
  const reviewed = (args, extra) => {
    const preview = token(args, extra);
    const r = cli([...args, '--expect', preview.token], extra);
    return { ...r, preview: preview.out };
  };
  const read = (rel) => fs.readFileSync(path.join(project, rel), 'utf8');
  const config = () => JSON.parse(read('.nitm/toolkit.json'));
  const calls = () => {
    const log = path.join(stub, 'calls.log');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };
  // Commands that change something, without the cwd column.
  const changes = () => calls().filter((c) => !c.includes('list') && !c.includes('--version')).map((c) => c.slice(0, -1).join(' '));
  const host = (name) => {
    const file = path.join(stub, `${name}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { markets: [], plugins: [] };
  };
  const globalFile = path.join(home, '.config', 'opencode', 'opencode.json');
  const globalPlugins = () => (fs.existsSync(globalFile) ? JSON.parse(fs.readFileSync(globalFile)).plugins || [] : []);
  return { root, home, project, bin, stub, env, cli, token, reviewed, read, config, calls, changes, host, globalFile, globalPlugins };
}

const install = (choice) => ['install', '--setup-plugin', choice];
const patch = (choice) => ['patch', '--setup-plugin', choice];

test('unset choice inspects and registers nothing', (t) => {
  const f = fixture(t);
  const r = f.cli(['install']);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(f.calls(), []);
  assert.equal(fs.existsSync(path.join(f.project, '.nitm', 'toolkit.json')), false);
  assert.ok(!f.read('.opencode/opencode.jsonc').includes('nitm-ai-assisted-dev-toolkit'));
  // Doctor reads each selected tool; it changes nothing.
  const doctor = f.cli(['doctor']);
  assert.match(doctor.out, /Setup plugin: saved unset\. OpenCode: project none, global none\. Claude Code: project none, global none\. Codex: project none, global none\./);
  assert.deepEqual(f.changes(), []);
});

test('global: preview shows exact commands and changes nothing; apply needs the token; every host is read back', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.globalFile), { recursive: true });
  fs.writeFileSync(f.globalFile, '{"provider":{"x":{"apiKey":"sk-secret"}}}');
  const bare = f.cli(install('global'));
  assert.notEqual(bare.status, 0);
  assert.match(bare.out, /--expect <token>.*Nothing was written/);
  assert.deepEqual(fs.readdirSync(f.project), []);
  const r = f.reviewed(install('global'));
  for (const command of [
    `${shim(f, 'opencode')} plugin add ${SPEC}`,
    `${shim(f, 'claude')} plugin marketplace add ${REPO} --scope user`,
    `${shim(f, 'claude')} plugin install ${PLUGIN} --scope user`,
    `${shim(f, 'codex')} plugin marketplace add ${REPO}`,
    `${shim(f, 'codex')} plugin add ${PLUGIN}`,
  ]) assert.ok(r.preview.includes(command), r.preview);
  assert.match(r.preview, /about 22 MB/);
  assert.match(r.preview, /affects every project of this user/);
  assert.match(r.preview, /only after merge to main/);
  assert.equal(r.status, 0, r.out);
  assert.ok(!(r.preview + r.out).includes('sk-secret'));
  assert.deepEqual(f.changes(), [
    `opencode plugin add ${SPEC}`,
    `claude plugin marketplace add ${REPO} --scope user`,
    `claude plugin install ${PLUGIN} --scope user`,
    `codex plugin marketplace add ${REPO}`,
    `codex plugin add ${PLUGIN}`,
  ]);
  // toolkit.json may be committed: nothing about this user's registrations is kept in it, only that hooks are on.
  assert.deepEqual(f.config(), { exclude: [], only: [], hooks: true });
  const backups = path.join(f.home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit', 'plugin-backups');
  const [backup] = fs.readdirSync(backups);
  const backupPath = path.join(backups, backup);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), '{"provider":{"x":{"apiKey":"sk-secret"}}}');
  if (process.platform !== 'win32') assert.equal(fs.statSync(backupPath).mode & 0o077, 0);
  const doctor = f.cli(['doctor']);
  assert.match(doctor.out, new RegExp(`saved unset\\. OpenCode: project none, global ${SPEC.replace(/[.+]/g, '\\$&')}`));

  // Repeating it changes nothing and needs no token.
  const before = f.changes().length;
  const again = f.cli(patch('global'));
  assert.equal(again.status, 0, again.out);
  assert.equal(f.changes().length, before);

  // none from any machine only reports registrations for all projects, with the command to remove each.
  const none = f.cli(patch('none'));
  assert.equal(none.status, 0, none.out);
  for (const command of [`opencode plugin remove ${SPEC}`, `claude plugin uninstall ${PLUGIN} --scope user`, `codex plugin remove ${PLUGIN}`]) {
    assert.ok(none.out.includes(`to remove it yourself: ${command}`), none.out);
  }
  assert.equal(f.changes().length, before);
  assert.deepEqual(f.globalPlugins(), [SPEC]);
  assert.equal(f.config().setupPlugin, 'none');
});

test('project: OpenCode config is edited, Claude uses project scope, Codex is skipped and patch keeps the entry', (t) => {
  for (const layout of ['--repo', '--monorepo']) {
    const f = fixture(t);
    const r = f.reviewed([...install('project'), layout]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.preview, /teammates load it too if the file is committed/);
    assert.match(r.preview, /Codex has no project scope.*codex plugin marketplace add/);
    assert.deepEqual(f.changes(), [
      `claude plugin marketplace add ${REPO} --scope project`, `claude plugin install ${PLUGIN} --scope project`,
    ]);
    const edited = f.read('.opencode/opencode.jsonc');
    assert.ok(edited.includes(`"${SPEC}"`));
    const template = setupPlugin.removeEntry(edited);
    const { values, entries } = require('../bin/opencode-commands.js');
    assert.deepEqual(Object.fromEntries(Object.entries(values(template)).map(([name, raw]) => [name, JSON.parse(raw)])),
      entries('project', layout.slice(2)));
    assert.deepEqual(f.config().setupPluginHosts, ['claude', 'opencode']);

    // The next patch does not treat the entry as a user edit, and does not drop it.
    const next = f.cli(['patch', layout]);
    assert.equal(next.status, 0, next.out);
    assert.equal(f.read('.opencode/opencode.jsonc'), edited);
    assert.ok(!next.out.includes('.opencode/opencode.jsonc'), next.out);
    const doctor = f.cli(['doctor', layout]);
    assert.ok(!/differ from the install record/.test(doctor.out), doctor.out);

    // Nor does install --force.
    const forced = f.cli(['install', '--force', layout]);
    assert.equal(forced.status, 0, forced.out);
    assert.equal(f.read('.opencode/opencode.jsonc'), edited);

    const none = f.reviewed([...patch('none'), layout]);
    assert.equal(none.status, 0, none.out);
    assert.equal(f.read('.opencode/opencode.jsonc'), template);
    assert.deepEqual(f.host('claude').plugins, []);
  }
});

test('patch keeps packaged and customized non-command config bytes under the plugin entry', (t) => {
  const f = fixture(t, ['opencode']);
  assert.equal(f.reviewed(install('project')).status, 0);
  const file = path.join(f.project, '.opencode', 'opencode.jsonc');
  const manifestFile = path.join(f.project, '.nitm', 'manifest.json');
  const template = fs.readFileSync(path.join(ROOT, 'src', 'repo', '.opencode', 'opencode.jsonc'), 'utf8');
  // Exact 6.0.0 template from the release tag, with only our plugin added.
  const older = template.replace('\t\t// "opentmux"', '\t\t"@tarquinen/opencode-dcp@latest"\n\t\t// "opentmux"');
  fs.writeFileSync(file, setupPlugin.addEntry(older, SPEC));
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  delete manifest.files['.opencode/opencode.jsonc'];
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const r = f.cli(['patch']);
  assert.equal(r.status, 0, r.out);
  assert.equal(f.read('.opencode/opencode.jsonc'), setupPlugin.addEntry(older, SPEC));
  const entry = `${JSON.stringify(SPEC)},`;
  const duplicate = setupPlugin.addEntry(older, SPEC).replace(entry, `${entry}\n\t\t${entry}`);
  fs.writeFileSync(file, duplicate);
  assert.equal(f.cli(['patch']).status, 0);
  assert.ok(f.read('.opencode/opencode.jsonc') === duplicate, 'patch must not infer provenance by stripping multiple entries');
  // User settings beside the entry are kept even if their hash is in the manifest.
  const settings = '{\n\t"lsp": false,\n\t"model": "custom/project-model"\n}\n';
  const custom = setupPlugin.addEntry(settings, SPEC);
  fs.writeFileSync(file, custom);
  manifest.files['.opencode/opencode.jsonc'] = require('node:crypto').createHash('sha256').update(settings).digest('hex');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  assert.equal(f.cli(['patch']).status, 0);
  const updated = f.read('.opencode/opencode.jsonc');
  assert.ok(updated.endsWith(custom.slice(1)), 'only the commands block was added');
  assert.ok(Object.hasOwn(require('../bin/opencode-commands.js').values(updated), 'nitm:plan'));
});

test('config edits keep every byte outside the insertion', () => {
  for (const text of [
    '{}\n', '// head\n{\n  "a": 1, // keep\n}\n', '{ "plugins": [] }', '{"plugins":["x"]}',
    '{\r\n\t"plugins": [\r\n\t\t"x", // why\r\n\t\t{ "package": "y" }\r\n\t]\r\n}\r\n',
    '{\n\t"plugins": [\n\t\t// note\n\t]\n}\n',
  ]) {
    const added = setupPlugin.addEntry(text, SPEC);
    assert.equal(added.split(SPEC).length, 2, added);
    const removed = setupPlugin.removeEntry(added);
    if (text === '{}\n') assert.equal(removed.replace(/\s/g, ''), '{}');
    else assert.equal(removed, text, added);
  }
  assert.equal(setupPlugin.addEntry('{"plugins":["nitm-ai-assisted-dev-toolkit@6.0.0"]}', SPEC), `{"plugins":["${SPEC}"]}`);
  assert.throws(() => setupPlugin.addEntry('{"plugins": "x"}', SPEC));
  assert.throws(() => setupPlugin.addEntry('{"plugin": ["x"]}', SPEC));
});

test('an existing project config is used, comments intact', (t) => {
  const f = fixture(t, ['opencode']);
  const text = '// mine\n{\n  "plugins": [\n    "other" // keep\n  ]\n}\n';
  fs.writeFileSync(path.join(f.project, 'opencode.json'), text);
  const bare = f.cli(patch('project'));
  assert.match(bare.out, /--expect <token>.*Nothing was written/);
  assert.equal(f.read('opencode.json'), text);
  const r = f.reviewed(patch('project'));
  assert.equal(r.status, 0, r.out);
  const updated = f.read('opencode.json');
  const rest = text.replace('[\n', `[\n    "${SPEC}",\n`);
  assert.ok(updated.endsWith(rest.slice(rest.indexOf('{') + 1)), updated);
  assert.ok(updated.startsWith('// mine\n'));
  assert.ok(Object.hasOwn(require('../bin/opencode-commands.js').values(updated), 'nitm:plan'));
});

test('switching from project to global removes the recorded entry first; back again is left to the user', (t) => {
  const f = fixture(t);
  assert.equal(f.reviewed(install('project')).status, 0);
  let mark = f.changes().length;
  const toGlobal = f.reviewed(patch('global'));
  assert.equal(toGlobal.status, 0, toGlobal.out);
  assert.match(toGlobal.preview, /teammates lose it too/);
  assert.deepEqual(f.changes().slice(mark), [
    `opencode plugin add ${SPEC}`,
    `claude plugin uninstall ${PLUGIN} --scope project`,
    `claude plugin marketplace add ${REPO} --scope user`,
    `claude plugin install ${PLUGIN} --scope user`,
    `codex plugin marketplace add ${REPO}`,
    `codex plugin add ${PLUGIN}`,
  ]);
  assert.ok(!f.read('.opencode/opencode.jsonc').includes(SPEC));
  assert.equal(f.config().setupPlugin, undefined);
  assert.equal(f.config().setupPluginHosts, undefined);
  mark = f.changes().length;
  const back = f.cli(patch('project'));
  assert.notEqual(back.status, 0);
  assert.match(back.out, /already registered for all your projects .*remove it yourself first: claude plugin uninstall/);
  assert.equal(f.changes().length, mark);
});

test("a teammate's none never touches their own registration, even when the project records one", (t) => {
  const f = fixture(t);
  assert.equal(f.reviewed(install('project')).status, 0);
  fs.mkdirSync(path.dirname(f.globalFile), { recursive: true });
  fs.writeFileSync(f.globalFile, JSON.stringify({ plugins: [SPEC] }));
  const state = f.host('claude');
  state.plugins.push({ id: PLUGIN, scope: 'user', enabled: true });
  fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify(state));
  const mark = f.changes().length;
  const none = f.reviewed(patch('none'));
  assert.equal(none.status, 0, none.out);
  assert.deepEqual(f.changes().slice(mark), [`claude plugin uninstall ${PLUGIN} --scope project`]);
  assert.deepEqual(f.globalPlugins(), [SPEC]);
  assert.deepEqual(f.host('claude').plugins.map((p) => p.scope), ['user']);
  assert.ok(!f.read('.opencode/opencode.jsonc').includes(SPEC));
});

test('registrations this project did not add are left alone and never duplicated', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.globalFile), { recursive: true });
  fs.writeFileSync(f.globalFile, JSON.stringify({ plugins: [SPEC] }));
  fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify({ markets: [], plugins: [{ id: PLUGIN, scope: 'user', enabled: true }] }));
  const none = f.cli(patch('none'));
  assert.equal(none.status, 0, none.out);
  assert.match(none.out, /Left in place/);
  assert.deepEqual(f.changes(), []);
  const project = f.cli(patch('project'));
  assert.notEqual(project.status, 0);
  assert.match(project.out, /OpenCode: blocked: already registered for all your projects/);
  assert.match(project.out, /Claude Code: blocked: already registered for all your projects/);
  assert.deepEqual(f.changes(), []);
});

test('a registration removed by hand is forgotten, and Codex alone with project saves nothing', (t) => {
  const f = fixture(t, ['claude']);
  assert.equal(f.reviewed(install('project')).status, 0);
  assert.deepEqual(f.config().setupPluginHosts, ['claude']);
  fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify({ markets: [], plugins: [] }));
  assert.equal(f.cli(patch('none')).status, 0);
  assert.equal(f.config().setupPluginHosts, undefined);

  const codex = fixture(t, ['codex']);
  const r = codex.cli(install('project'));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /For all your projects: codex plugin marketplace add/);
  assert.deepEqual(codex.changes(), []);
  assert.equal(fs.existsSync(path.join(codex.project, '.nitm', 'toolkit.json')), false);
});

// A terminal for both ends, and the answer on stdin: the preload only reports a TTY.
function inTerminal(f, args, answer) {
  const shim = path.join(f.root, 'tty.js');
  fs.writeFileSync(shim, "require('tty').isatty = () => true;\n");
  const r = spawnSync(process.execPath, ['--require', shim, path.join(ROOT, 'bin', 'cli.js'), ...args], { cwd: f.project, encoding: 'utf8', env: f.env, input: answer });
  return { ...r, out: r.stdout + r.stderr };
}

const QUESTION = 'Apply these changes? [y/N]';

test('in a terminal: one preview, one question, default no', (t) => {
  for (const command of ['install', 'patch']) {
    for (const answer of ['', '\n', 'n\n', 'yess\n']) {
      const f = fixture(t);
      const r = inTerminal(f, [command, '--setup-plugin', 'global'], answer);
      assert.equal(r.status, 0, r.out);
      assert.ok(r.out.includes(`${shim(f, 'opencode')} plugin add ${SPEC}`), r.out);
      assert.match(r.out, /registers the setup skill and runtime hooks for all your projects; this is not --mode global/);
      assert.equal(r.out.split(QUESTION).length, 2, r.out);
      assert.ok(r.out.indexOf(`${shim(f, 'opencode')} plugin add`) < r.out.indexOf(QUESTION));
      assert.match(r.out, /Nothing was changed\./);
      assert.deepEqual(f.changes(), []);
      assert.deepEqual(fs.readdirSync(f.project), []);
    }
    const f = fixture(t);
    const r = inTerminal(f, [command, '--setup-plugin', 'project'], 'y\n');
    assert.equal(r.status, 0, r.out);
    assert.equal(r.out.split(QUESTION).length, 2, r.out);
    assert.ok(f.read('.opencode/opencode.jsonc').includes(SPEC));
    assert.deepEqual(f.changes(), [`claude plugin marketplace add ${REPO} --scope project`, `claude plugin install ${PLUGIN} --scope project`]);
    // Nothing left to change: nothing to ask.
    const again = inTerminal(f, ['patch', '--setup-plugin', 'project'], '');
    assert.equal(again.status, 0, again.out);
    assert.ok(!again.out.includes(QUESTION), again.out);
  }
});

test('in a terminal the token pair still works, and a dry run or --expect asks nothing', (t) => {
  const f = fixture(t, ['opencode']);
  const plain = f.cli(['install']);
  assert.equal(plain.status, 0, plain.out);
  const preview = inTerminal(f, [...patch('global'), '--dry-run'], '');
  assert.ok(!preview.out.includes(QUESTION), preview.out);
  const token = /Review token: ([0-9a-f]{64})/.exec(preview.out)[1];
  const applied = inTerminal(f, [...patch('global'), '--expect', token], '');
  assert.equal(applied.status, 0, applied.out);
  assert.ok(!applied.out.includes(QUESTION), applied.out);
});

test('in a terminal, global install mode asks once for the whole transaction', (t) => {
  const f = fixture(t, ['opencode']);
  const args = [...install('global'), '--mode', 'global', '--only', 'opencode'];
  const no = inTerminal(f, args, 'n\n');
  assert.equal(no.status, 0, no.out);
  assert.match(no.out, /Nothing was changed\./);
  assert.deepEqual(fs.readdirSync(f.project), []);
  const yes = inTerminal(f, args, 'y\n');
  assert.equal(yes.status, 0, yes.out);
  assert.equal(yes.out.split(QUESTION).length, 2, yes.out);
  assert.deepEqual(f.changes(), [`opencode plugin add ${SPEC}`]);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(f.globalFile)).commands).length, 7);
});

test('global plugin apply will not accept an unreviewed hash after the command transaction', (t) => {
  const f = fixture(t, ['opencode']);
  const args = [...install('global'), '--mode', 'global', '--only', 'opencode'];
  const hook = path.join(f.root, 'after-plan.js');
  fs.writeFileSync(hook, `
const fs = require('node:fs');
const g = require(${JSON.stringify(path.join(ROOT, 'bin', 'global.js'))});
const original = g.apply;
g.apply = (...args) => {
  const result = original(...args);
  fs.appendFileSync(${JSON.stringify(f.globalFile)}, '\\n ');
  return result;
};`);
  const preview = f.token(args);
  const result = f.cli([...args, '--expect', preview.token], { NODE_OPTIONS: `--require=${hook}` });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /configuration changed after review/);
  assert.deepEqual(f.changes(), []);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(f.globalFile)).commands).length, 7);
});

test('patch moves the recorded project pin to this release in the reviewed plan; a global one is only reported', (t) => {
  const OLD = 'nitm-ai-assisted-dev-toolkit@0.0.1';
  const f = fixture(t, ['opencode']);
  assert.equal(f.reviewed(install('project')).status, 0);
  const rel = '.opencode/opencode.jsonc';
  const file = path.join(f.project, rel);
  for (const customize of [(s) => s, (s) => s.replace('{', '{\n  "mine": true,')]) {
    const older = customize(f.read(rel).replace(SPEC, OLD));
    fs.writeFileSync(file, older);
    const preview = f.token(['patch']);
    assert.match(preview.out, /opencode\.jsonc: the setup plugin entry this project added moves to/);
    assert.equal(f.read(rel), older);
    const r = f.cli(['patch', '--expect', preview.token]);
    assert.equal(r.status, 0, r.out);
    assert.equal(f.read(rel), older.replace(OLD, SPEC));
  }
  // --skip-path leaves it, and a newer pin is never moved back.
  fs.writeFileSync(file, f.read(rel).replace(SPEC, OLD));
  assert.equal(f.reviewed(['patch', '--skip-path', rel]).status, 0);
  assert.ok(f.read(rel).includes(OLD));
  fs.writeFileSync(file, f.read(rel).replace(OLD, 'nitm-ai-assisted-dev-toolkit@999.0.0'));
  assert.equal(f.cli(['patch']).status, 0);
  assert.ok(f.read(rel).includes('@999.0.0'));

  // An entry this project did not record stays as the user wrote it.
  const other = fixture(t, ['opencode']);
  assert.equal(other.cli(['install']).status, 0);
  const text = `{ "plugins": ["${OLD}"] }`;
  fs.writeFileSync(path.join(other.project, 'opencode.json'), text);
  fs.mkdirSync(path.dirname(other.globalFile), { recursive: true });
  fs.writeFileSync(other.globalFile, text);
  const r = other.cli(['patch']);
  assert.equal(r.status, 0, r.out);
  assert.equal(other.read('opencode.json'), text);
  assert.match(r.out, new RegExp(`to update it, run: opencode plugin add ${SPEC.replace(/[.+]/g, '\\$&')}`));
  assert.equal(fs.readFileSync(other.globalFile, 'utf8'), text);
  assert.deepEqual(other.calls(), []);
});

test('foreign entries and marketplaces refuse without changes', (t) => {
  const f = fixture(t, ['opencode', 'claude']);
  const text = `{ "plugins": [{ "package": "${SPEC}", "options": {} }] }`;
  fs.writeFileSync(path.join(f.project, 'opencode.json'), text);
  fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify({ markets: [{ name: 'nitm-tools', source: 'github', repo: 'other/repo' }], plugins: [] }));
  const r = f.cli(['patch', '--setup-plugin', 'project']);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /cannot be registered\. Nothing was written/);
  assert.match(r.out, /options or a non-registry source/);
  assert.match(r.out, /different marketplace/);
  assert.deepEqual(fs.readdirSync(f.project), ['opencode.json']);
  assert.equal(f.read('opencode.json'), text);
  assert.deepEqual(f.changes(), []);
});

test('one host failing is reported, redacted, and undoes neither setup nor the other hosts', (t) => {
  const f = fixture(t);
  const fail = { STUB_FAIL: `opencode plugin add` };
  const r = f.reviewed(install('global'), fail);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /OpenCode: FAILED: opencode(?:\.cmd)? plugin add failed \(exit 1\).*--dry-run/);
  assert.doesNotMatch(r.out, /FAKE_INSTALL_MARKER|not published|Authorization/);
  assert.ok(!r.out.includes('user:secret'), r.out);
  assert.match(r.out, /Project setup is complete; setup plugin registration is not/);
  assert.ok(fs.existsSync(path.join(f.project, '.toolkit-version')));
  assert.equal(f.host('claude').plugins.length, 1);
});

test('when every host fails the choice is not saved', (t) => {
  const f = fixture(t, ['opencode']);
  const r = f.reviewed(install('global'), { STUB_FAIL: 'opencode plugin add' });
  assert.equal(r.status, 1, r.out);
  assert.equal(fs.existsSync(path.join(f.project, '.nitm', 'toolkit.json')), false);
});

test('a command that succeeds without effect is not reported as registered', (t) => {
  const f = fixture(t, ['opencode']);
  toolStub(f.bin, 'opencode', "if (process.argv[2] === '--version') console.log('2.6.7');");
  const r = f.reviewed(install('global'));
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /not visible on read-back/);
});

test('missing CLI, old OpenCode, unselected harness and a stale token', (t) => {
  const partial = fixture(t, ['claude']);
  const r = partial.reviewed(install('global'));
  assert.equal(r.status, 0, r.out);
  assert.match(r.preview, /OpenCode: absent: opencode is not on PATH/);
  assert.match(r.out, /OpenCode: not installed; skipped/);
  assert.equal(partial.host('claude').plugins.length, 1);

  const old = fixture(t, ['opencode']);
  const refused = old.cli(install('global'), { OPENCODE_STUB_VERSION: '1.9.0' });
  assert.match(refused.out, /OpenCode V2 or later is required/);
  assert.deepEqual(fs.readdirSync(old.project), []);

  const unselected = fixture(t);
  const cursor = unselected.cli([...install('global'), '--env', 'cursor']);
  assert.match(cursor.out, /needs OpenCode, Claude Code or Codex/);
  assert.deepEqual(fs.readdirSync(unselected.project), []);
  const only = unselected.token([...install('global'), '--env', 'codex']);
  assert.ok(!only.out.includes(`${shimName('claude')} plugin`) && !only.out.includes(`${shimName('opencode')} plugin`), only.out);
  const excluded = unselected.token([...install('global'), '--exclude', 'claude,opencode']);
  assert.ok(!excluded.out.includes(`${shimName('claude')} plugin`) && excluded.out.includes(`${shimName('codex')} plugin add`), excluded.out);

  const stale = fixture(t, ['opencode']);
  const { token } = stale.token(install('global'));
  fs.mkdirSync(path.dirname(stale.globalFile), { recursive: true });
  fs.writeFileSync(stale.globalFile, '{"theme":"x"}');
  const changed = stale.cli([...install('global'), '--expect', token]);
  assert.match(changed.out, /Review token does not match/);
  const other = stale.cli([...install('project'), '--expect', token]);
  assert.match(other.out, /Review token does not match/);
  assert.deepEqual(fs.readdirSync(stale.project), []);
  assert.deepEqual(stale.changes(), []);
});

test('a binary inside the project is never run', (t) => {
  const f = fixture(t, ['opencode']);
  const local = path.join(f.project, 'node_modules', '.bin');
  fs.mkdirSync(local, { recursive: true });
  toolStub(local, 'claude', STUB);
  fs.mkdirSync(path.join(f.project, 'tools'));
  toolStub(path.join(f.project, 'tools'), 'codex', STUB);
  const PATH = [local, path.join(f.project, 'tools'), 'relative', f.env.PATH].join(path.delimiter);
  const { out } = f.token(install('global'), { PATH });
  assert.match(out, /Claude Code: absent/);
  assert.match(out, /Codex: absent/);
});

test('usage errors and upgrade forwarding', (t) => {
  const f = fixture(t, []);
  assert.match(f.cli(['install', '--setup-plugin', 'user']).out, /must be one of project, global, none/);
  assert.match(f.cli(['doctor', '--setup-plugin', 'none']).out, /only for install, patch and upgrade/);
  const cli = require('../bin/cli.js');
  assert.deepEqual(cli.upgradeArgs({ setupPlugin: 'project' }, VERSION).slice(-2), ['--setup-plugin', 'project']);
  assert.throws(() => cli.cmdUpgrade(f.project, { _: ['upgrade', '6.0.0'], setupPlugin: 'none' }, { npmView: () => '6.0.0' }), /7\.0\.0 or later/);
});

test('global install mode covers the choice with its own token', (t) => {
  const f = fixture(t);
  const args = [...install('global'), '--mode', 'global', '--only', 'opencode'];
  const r = f.reviewed(args);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(f.changes(), [`opencode plugin add ${SPEC}`]);
  assert.equal(f.config().mode, 'global');
  assert.equal(f.config().setupPlugin, undefined);
});

test('packed package: the server entry resolves through exports and registers one skill', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-server-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = require('../package.json');
  assert.ok(pkg.files.includes('plugins/nitm-setup/server.js') && pkg.files.includes('plugins/nitm-setup/skills'));
  const installed = path.join(root, 'node_modules', pkg.name);
  for (const rel of ['package.json', 'bin/runtime-v7', 'bin/strict-json.js', 'plugins/nitm-setup/server.js', 'plugins/nitm-setup/lib', 'plugins/nitm-setup/skills']) {
    fs.cpSync(path.join(ROOT, rel), path.join(installed, rel), { recursive: true });
  }
  const from = require('node:module').createRequire(path.join(root, 'x.js'));
  assert.equal(from.resolve(`${pkg.name}/server`), fs.realpathSync(path.join(installed, 'plugins/nitm-setup/server.js')));
  assert.equal(from(`${pkg.name}/package.json`).version, VERSION);
  // As OpenCode loads it: import(), then the default export's id and setup.
  const plugin = (await import(require('node:url').pathToFileURL(from.resolve(`${pkg.name}/server`)))).default;
  assert.equal(plugin.id, 'nitm-setup');
  const added = [];
  await plugin.setup({ skill: { transform: async (edit) => edit({ add: (s) => added.push(s) }) } });
  assert.equal(added.length, 1);
  const [skill] = added;
  assert.deepEqual(Object.keys(skill), ['id', 'name', 'description', 'path', 'content']);
  assert.equal(skill.id, 'nitm-project-setup');
  assert.equal(skill.name, 'nitm-project-setup');
  assert.ok(path.isAbsolute(skill.path) && skill.path.endsWith('SKILL.md'));
  const meta = require('yaml').parse(/^---\n([\s\S]*?)\n---\n/.exec(fs.readFileSync(skill.path, 'utf8'))[1]);
  assert.equal(skill.description, meta.description);
  assert.ok(skill.content.trimStart().startsWith('# NITM project setup') && !skill.content.includes('\ndescription:'));
});

// ---- Review regressions ----

const OLD = 'nitm-ai-assisted-dev-toolkit@0.0.1';
const CONFIG = '.opencode/opencode.jsonc';

// Runs plan and apply in this process under the fixture's environment, so a file can change between them.
function inProcess(f, choice, mutate, hosts = ['opencode'], saved_ = null) {
  const { pathState } = require('../bin/cli.js');
  const saved = { ...process.env };
  Object.assign(process.env, f.env);
  try {
    const ctx = { cwd: f.project, spec: SPEC, pathState, saved: saved_, write: (key, content) => fs.writeFileSync(path.join(f.project, key), content) };
    const planned = setupPlugin.plan(ctx, choice, hosts);
    mutate();
    return setupPlugin.apply(ctx, planned);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

test('review: the install token is bound to the whole plan, not only the plugin step', (t) => {
  const f = fixture(t, ['opencode']);
  const { token } = f.token([...install('project'), '--repo']);
  for (const other of [['--monorepo'], ['--repo', '--force'], ['--repo', '--exclude', 'cursor']]) {
    const r = f.cli([...install('project'), ...other, '--expect', token]);
    assert.match(r.out, /Review token does not match/, other.join(' '));
    assert.deepEqual(fs.readdirSync(f.project), [], other.join(' '));
  }
  // A reviewed file that changed.
  fs.writeFileSync(path.join(f.project, 'AGENTS.md'), 'mine\n');
  const changed = f.cli([...install('project'), '--repo', '--expect', token]);
  assert.match(changed.out, /Review token does not match/);
  assert.deepEqual(fs.readdirSync(f.project), ['AGENTS.md']);
});

test('review: a plugin step that would write a --skip-path path is refused before any write', (t) => {
  const f = fixture(t, ['opencode']);
  assert.equal(f.cli(['install']).status, 0);
  fs.rmSync(path.join(f.project, CONFIG));
  const before = f.read('.nitm/manifest.json');
  for (const skip of [CONFIG, '.opencode']) {
    const r = f.cli([...patch('project'), '--skip-path', skip, '--dry-run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /--skip-path leaves out .*opencode\.jsonc.*Nothing was written/);
    assert.ok(!r.out.includes('Review token:'), r.out);
    assert.equal(fs.existsSync(path.join(f.project, CONFIG)), false);
    assert.equal(f.read('.nitm/manifest.json'), before);
  }
});

test('review: removal edits only the top-level plugin list', () => {
  const nested = `{\n  "other": {\n    "plugins": ["${SPEC}"]\n  },\n  "plugins": ["x", "${SPEC}"]\n}\n`;
  assert.equal(setupPlugin.removeEntry(nested), nested.replace(`"x", "${SPEC}"`, '"x"'));
  const added = setupPlugin.addEntry(`{\n  "other": {\n    "plugins": ["${SPEC}"]\n  }\n}\n`, SPEC);
  assert.equal(setupPlugin.removeEntry(added), `{\n  "other": {\n    "plugins": ["${SPEC}"]\n  }\n}\n`);
  // A comma inside a comment is never taken for the separator.
  const commented = `{"plugins": ["x", // a,\n "${SPEC}"]}`;
  assert.doesNotThrow(() => JSON.parse(setupPlugin.removeEntry(commented).replace(/\/\/.*\n/g, '\n').replace(/,(\s*\])/, '$1')));
});

test('review: a symlinked global config is shown and bound by its real path', (t) => {
  const f = fixture(t, ['opencode']);
  const dots = path.join(f.root, 'dotfiles');
  fs.mkdirSync(dots);
  fs.writeFileSync(path.join(dots, 'a.json'), '{}');
  fs.writeFileSync(path.join(dots, 'b.json'), '{}');
  fs.mkdirSync(path.dirname(f.globalFile), { recursive: true });
  fs.symlinkSync(path.join(dots, 'a.json'), f.globalFile);
  const preview = f.token(install('global'));
  assert.ok(preview.out.includes(path.join(dots, 'a.json')), preview.out);
  const retarget = () => { fs.rmSync(f.globalFile); fs.symlinkSync(path.join(dots, 'b.json'), f.globalFile); };
  // Same bytes, another file.
  retarget();
  assert.match(f.cli([...install('global'), '--expect', preview.token]).out, /Review token does not match/);
  assert.deepEqual(f.changes(), []);
  const [result] = inProcess(f, 'global', () => { fs.rmSync(f.globalFile); fs.symlinkSync(path.join(dots, 'a.json'), f.globalFile); });
  assert.match(result.message, /changed after review/);
  assert.deepEqual(f.changes(), []);
});

test('review: hard-linked global config, project config leaving the project, and project drift are refused', (t) => {
  const linked = fixture(t, ['opencode']);
  fs.mkdirSync(path.dirname(linked.globalFile), { recursive: true });
  fs.writeFileSync(linked.globalFile, '{}');
  fs.linkSync(linked.globalFile, path.join(linked.root, 'other-name'));
  const r = linked.cli(install('global'));
  assert.match(r.out, /hard-linked/);
  assert.deepEqual(linked.changes(), []);

  const outside = fixture(t, ['claude']);
  fs.writeFileSync(path.join(outside.root, 'elsewhere.json'), '{}');
  fs.mkdirSync(path.join(outside.project, '.claude'));
  fs.symlinkSync(path.join(outside.root, 'elsewhere.json'), path.join(outside.project, '.claude', 'settings.json'));
  const refused = outside.cli(patch('project'));
  assert.match(refused.out, /symbolic link/);
  assert.deepEqual(outside.changes(), []);

  for (const [host, rel] of [['opencode', 'opencode.json'], ['claude', '.claude/settings.json']]) {
    const f = fixture(t, [host]);
    const file = path.join(f.project, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    const [result] = inProcess(f, 'project', () => fs.writeFileSync(file, '{"mine":true}'), [host]);
    assert.match(result.message, /changed after review/, host);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"mine":true}');
    assert.deepEqual(f.changes(), []);
  }
});

test("review: moving a user's own pin does not make it this project's", (t) => {
  const f = fixture(t, ['opencode']);
  const file = path.join(f.project, 'opencode.json');
  fs.writeFileSync(file, `{ "plugins": ["${OLD}"] }`);
  const r = f.reviewed(patch('project'));
  assert.equal(r.status, 0, r.out);
  assert.ok(f.read('opencode.json').includes(SPEC));
  assert.equal(f.config().setupPluginHosts, undefined);
  assert.equal(f.cli(patch('none')).status, 0);
  assert.ok(f.read('opencode.json').includes(SPEC));
  assert.ok(r.preview.includes(OLD), r.preview);
  assert.ok(r.preview.includes(SPEC), r.preview);
});

test('review: plain patch moves the recorded pin only when it was confirmed', (t) => {
  const f = fixture(t, ['opencode']);
  const installed = f.reviewed(install('project'));
  assert.equal(installed.status, 0, installed.out);
  const file = path.join(f.project, CONFIG);
  const older = f.read(CONFIG).replace(SPEC, OLD);
  const stale = () => { fs.writeFileSync(file, older); fs.rmSync(path.join(f.project, '.toolkit-version'), { force: true }); };
  // In a terminal the preview names the move, and a no changes nothing at all.
  stale();
  const no = inTerminal(f, ['patch'], 'n\n');
  assert.match(no.out, /the setup plugin entry this project added moves to/);
  assert.equal(f.read(CONFIG), older);
  assert.equal(fs.existsSync(path.join(f.project, '.toolkit-version')), false);
  for (const args of [['patch'], ['patch', '--apply']]) {
    stale();
    const r = f.cli(args);
    assert.equal(r.status, 0, r.out);
    assert.equal(f.read(CONFIG), older);
    assert.equal(f.read('.toolkit-version').trim(), VERSION);
    assert.match(r.out, /Setup plugin pin left as is in \.opencode\/opencode\.jsonc/);
  }
  stale();
  const yes = inTerminal(f, ['patch'], 'y\n');
  assert.equal(yes.status, 0, yes.out);
  assert.equal(f.read(CONFIG), older.replace(OLD, SPEC));
});

test('review: none on an unreadable project config fails and keeps the record', (t) => {
  const f = fixture(t, ['opencode']);
  assert.equal(f.reviewed(install('project')).status, 0);
  fs.writeFileSync(path.join(f.project, CONFIG), '{ "plugins": [');
  const r = f.cli(patch('none'));
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /cannot be checked \(not valid JSONC\)/);
  assert.deepEqual(f.config().setupPluginHosts, ['opencode']);
  assert.equal(f.config().setupPlugin, 'project');
});

test('review: a partly completed registration says what is done, what remains and how to retry or undo', (t) => {
  for (const [host, fail, undo] of [
    ['claude', 'claude plugin install', 'claude plugin marketplace remove nitm-tools --scope user'],
    ['codex', 'codex plugin add', 'codex plugin marketplace remove nitm-tools'],
  ]) {
    const f = fixture(t, [host]);
    const r = f.reviewed(install('global'), { STUB_FAIL: fail });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, new RegExp(`Completed: ${host} plugin marketplace add`));
    assert.match(r.out, new RegExp(`Not done: ${fail} `));
    assert.match(r.out, /To retry, run this command again/);
    assert.ok(r.out.includes(`To undo: ${undo}`), r.out);
  }
});

test('review: doctor sees a registration for all projects without a saved choice', (t) => {
  const f = fixture(t, ['claude']);
  fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify({ markets: [], plugins: [{ id: PLUGIN, scope: 'user', enabled: true }] }));
  assert.match(f.cli(['doctor']).out, /Claude Code: project none, global nitm-setup@nitm-tools/);
  assert.ok(!f.cli(['doctor', '--env', 'cursor']).out.includes('Claude Code: project'));
});

test('doctor recognizes a Claude project registration recorded under a Windows path alias', {
  skip: process.platform !== 'win32' && 'Windows checkout path aliases',
}, t => {
  const f = fixture(t, ['claude']);
  const alias = path.join(f.root, 'PROJECT');
  if (!fs.existsSync(alias)) return t.skip('checkout is on a case-sensitive volume');
  const state = path.join(f.stub, 'claude.json');
  const record = projectPath => ({ markets: [], plugins: [{ id: PLUGIN, version: VERSION, scope: 'project', projectPath }] });
  fs.writeFileSync(state, JSON.stringify(record(alias)));
  assert.match(f.cli(['doctor']).out, /Claude Code: project nitm-setup@nitm-tools.*\[project\], global none/);
  fs.writeFileSync(state, JSON.stringify(record(f.root)));
  assert.match(f.cli(['doctor']).out, /Claude Code: project none, global none/);
});

test('review: one 7.0.0 floor for upgrade, and no downgrade of a newer project', (t) => {
  const f = fixture(t, []);
  const cli = require('../bin/cli.js');
  const spawn = () => { throw new Error('must not run'); };
  for (const extra of [{}, { force: true }, { dryRun: true }]) {
    assert.throws(() => cli.cmdUpgrade(f.project, { _: ['upgrade', '6.9.9'], ...extra }, { npmView: () => '6.9.9', spawn }), /7\.0\.0 or later/);
  }
  fs.writeFileSync(path.join(f.project, '.toolkit-version'), '999.0.0\n');
  assert.throws(() => cli.cmdUpgrade(f.project, { _: ['upgrade', '7.0.0'] }, { npmView: () => '7.0.0', spawn }), /downgrade/i);
  for (const args of [['patch'], ['install', '--force'], ['install', '--mode', 'global']]) {
    const r = f.cli(args);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /downgrade/i, args.join(' '));
    assert.deepEqual(fs.readdirSync(f.project), ['.toolkit-version']);
  }
});

test('review: upgrade --force can apply a reviewed setup plugin token', (t) => {
  const f = fixture(t, []);
  const cli = require('../bin/cli.js');
  const calls = [];
  cli.cmdUpgrade(f.project, { _: ['upgrade', VERSION], force: true, setupPlugin: 'project', expect: '0'.repeat(64) },
    { npmView: () => VERSION, spawn: (_, args) => { calls.push(args); return { status: 0 }; }, platform: 'linux' });
  assert.ok(calls[0].includes('--expect') && calls[0].includes('--force'));
});

test('review: a plugin step never writes a retired file', (t) => {
  for (const [host, rel] of [['opencode', CONFIG], ['claude', '.claude/settings.json']]) {
    for (const command of ['install', 'patch']) {
      const f = fixture(t, [host]);
      fs.mkdirSync(path.join(f.project, '.nitm'));
      fs.writeFileSync(path.join(f.project, '.nitm', 'retired.json'), JSON.stringify({ retired: [{ path: rel, reason: 'unused', date: '2026-12-01' }] }));
      for (const extra of [['--dry-run'], []]) {
        const r = f.cli([command, '--setup-plugin', 'project', ...extra]);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, /is listed in \.nitm\/retired\.json.*Nothing was written/);
        assert.deepEqual(fs.readdirSync(f.project), ['.nitm']);
        assert.deepEqual(f.changes(), []);
      }
    }
  }
});

test('review: project is refused while the global OpenCode config is unreadable', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.globalFile), { recursive: true });
  fs.writeFileSync(f.globalFile, '{ "plugins": [');
  for (const args of [install('project'), [...patch('project'), '--dry-run']]) {
    const r = f.cli(args);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /opencode\.json cannot be checked \(not valid JSONC\), so it is unknown whether the plugin is already registered for all your projects.*Nothing was written/);
    assert.deepEqual(fs.readdirSync(f.project), []);
    assert.deepEqual(f.changes(), []);
  }
});

// A way to make a file unsafe to write. `outside` is a directory the project does not own.
const hardLink = (file, outside) => fs.linkSync(file, path.join(outside, `link-${path.basename(file)}`));
const linkOut = (file, outside) => {
  const to = path.join(outside, `out-${path.basename(file)}`);
  fs.renameSync(file, to);
  fs.symlinkSync(to, file);
};

test('review: removal targets are validated like additions, also for recorded hosts --env leaves out', (t) => {
  // Codex has no project scope, so it has no removal target.
  for (const [host, rel] of [['claude', '.claude/settings.json'], ['opencode', CONFIG]]) {
    for (const [unsafe, reason] of [[linkOut, /symbolic link/], [hardLink, /hard-linked/]]) {
      const f = fixture(t, [host]);
      assert.equal(f.reviewed([...install('project'), '--only', host]).status, 0);
      const file = path.join(f.project, rel);
      if (!fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '{}');
      }
      const args = [...patch('none'), '--env', host === 'claude' ? 'opencode' : 'claude'];
      const { token } = f.token(args);
      unsafe(file, f.root);
      const before = fs.readFileSync(file, 'utf8');
      const record = f.read('.nitm/toolkit.json');
      const version = fs.statSync(path.join(f.project, '.toolkit-version')).mtimeMs;
      const mark = f.changes().length;
      for (const extra of [['--dry-run'], ['--expect', token], []]) {
        const r = f.cli([...args, ...extra]);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, reason, `${host} ${extra[0]}`);
        assert.match(r.out, /Nothing was written/);
        assert.ok(!r.out.includes('Review token:'), r.out);
      }
      assert.equal(f.changes().length, mark);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.equal(f.read('.nitm/toolkit.json'), record);
      assert.equal(fs.statSync(path.join(f.project, '.toolkit-version')).mtimeMs, version);
    }
  }
  // Changed between the review and the removal.
  const f = fixture(t, ['claude']);
  const file = path.join(f.project, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{}');
  fs.writeFileSync(path.join(f.stub, 'claude.json'), JSON.stringify({ markets: [], plugins: [{ id: PLUGIN, scope: 'project', projectPath: f.project }] }));
  const [result] = inProcess(f, 'none', () => linkOut(file, f.root), [], { setupPluginHosts: ['claude'] });
  assert.match(result.message, /changed after review/);
  assert.deepEqual(f.changes(), []);
});

test('review: every global config is bound by real path and content, or as absent', (t) => {
  for (const [host, rel] of [['opencode', '.config/opencode/opencode.json'], ['claude', '.claude/settings.json'], ['codex', '.codex/config.toml']]) {
    const make = (content) => {
      const f = fixture(t, [host]);
      const file = path.join(f.home, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (content !== null) fs.writeFileSync(file, content);
      return { f, file };
    };
    const refused = (f, token, reason) => {
      const r = f.cli([...install('global'), '--expect', token]);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, reason, host);
      assert.deepEqual(f.changes(), [], host);
      assert.deepEqual(fs.readdirSync(f.project), [], host);
    };
    const stale = /Review token does not match/;

    let { f, file } = make('{}');
    hardLink(file, f.root);
    const linked = f.cli(install('global'));
    assert.match(linked.out, /hard-linked.*/, host);
    assert.deepEqual(f.changes(), [], host);

    ({ f, file } = make('{}'));
    let { token } = f.token(install('global'));
    hardLink(file, f.root);
    refused(f, token, /hard-linked/);

    ({ f, file } = make('{}'));
    ({ token } = f.token(install('global')));
    fs.writeFileSync(file, '{ }');
    refused(f, token, stale);

    ({ f, file } = make(null));
    ({ token } = f.token(install('global')));
    fs.writeFileSync(file, '{}');
    refused(f, token, stale);

    // A reviewed symlink is followed; another destination with the same bytes is not.
    ({ f, file } = make('{}'));
    linkOut(file, f.root);
    const preview = f.token(install('global'));
    assert.ok(preview.out.includes(`-> ${path.join(f.root, `out-${path.basename(file)}`)}`), preview.out);
    fs.writeFileSync(path.join(f.root, 'second'), '{}');
    fs.rmSync(file);
    fs.symlinkSync(path.join(f.root, 'second'), file);
    refused(f, preview.token, stale);
    const applied = f.reviewed(install('global'));
    assert.equal(applied.status, 0, applied.out);

    // Changed between the review and the apply.
    for (const [content, change] of [['{}', (p) => fs.writeFileSync(p, '{ }')], ['{}', (p, o) => hardLink(p, o)], [null, (p) => fs.writeFileSync(p, '{}')]]) {
      ({ f, file } = make(content));
      const [result] = inProcess(f, 'global', () => change(file, f.root), [host]);
      assert.match(result.message, /changed after review/, host);
      assert.deepEqual(f.changes(), [], host);
    }
  }
});

test('review: a config that appears while the host is being inspected stops that host', (t) => {
  for (const [host, rel] of [['claude', '.claude/settings.json'], ['codex', '.codex/config.toml']]) {
    const f = fixture(t, [host]);
    const file = path.join(f.home, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const [result] = inProcess(f, 'global', () => { process.env.STUB_TOUCH = file; }, [host]);
    assert.ok(fs.existsSync(file), 'the stub wrote the file during inspection');
    assert.equal(result.ok, false, host);
    assert.match(result.message, /changed after review/, host);
    assert.deepEqual(f.changes(), [], host);
  }
});
