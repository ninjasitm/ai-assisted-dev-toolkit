'use strict';
require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const { update } = require('../bin/opencode-commands.js');
const commands = { 'nitm:plan': { description: 'Plan', template: 'Read and follow the shared plan.' }, 'nitm:tasks': { description: 'Tasks', template: 'Read and follow the shared tasks.' } };

test('JSONC additions preserve unrelated comments, CRLF and trailing commas', () => {
  const text = '{\r\n  // user\r\n  "model": "mine",\r\n  "commands": {\r\n    "personal": {"template":"hi"}, // keep\r\n  },\r\n}\r\n';
  const result = update(text, commands);
  assert.equal(result.problem, null);
  assert.match(result.text, /\/\/ user\r\n  "model": "mine",/);
  assert.match(result.text, /"personal": \{"template":"hi"\}, \/\/ keep\r\n/);
  assert.ok(!/(?<!\r)\n/.test(result.text));
  assert.equal(update(result.text, commands).text, result.text);
});

test('foreign command entries are kept and reported while missing entries are added', () => {
  const text = '{"commands":{"nitm:plan":{"template":"mine"}}}';
  const result = update(text, commands);
  assert.deepEqual(result.kept, ['nitm:plan']);
  assert.ok(result.text.includes('"nitm:plan":{"template":"mine"}'));
  assert.match(result.text, /"nitm:tasks"/);
});

test('malformed config is unchanged and returns manual entries', () => {
  const text = '{"commands": { broken';
  const result = update(text, commands);
  assert.equal(result.text, text);
  assert.match(result.problem, /JSONC/i);
  assert.deepEqual(result.manual, commands);
});

test('taking back exact owned entries preserves unrelated later edits and comments', () => {
  const original = '{\r\n  "commands": {\r\n    "personal": {"template":"before"}, // personal\r\n  },\r\n  "other": true,\r\n}\r\n';
  const installed = update(original, commands).text;
  const edited = installed.replace('"template":"before"', '"template":"after"');
  const result = update(edited, {}, Object.fromEntries(Object.entries(commands).map(([k, v]) => [k, [JSON.stringify(v)]])));
  assert.equal(result.problem, null);
  assert.doesNotMatch(result.text, /nitm:plan|nitm:tasks/);
  assert.ok(result.text.includes('"personal": {"template":"after"}, // personal\r\n'));
  assert.ok(result.text.includes('"other": true'));
});

test('selective undo keeps entries with internal comments and leaves neighbouring comments', () => {
  const { undoEdit } = require('../bin/opencode-commands.js');
  const plan = JSON.stringify(commands['nitm:plan']), tasks = JSON.stringify(commands['nitm:tasks']);
  const changes = { 'nitm:plan': { before: null, after: plan }, 'nitm:tasks': { before: null, after: tasks } };
  for (const separator of [' /* keep key comment */ : ', ': /* keep value comment */ ']) {
    const property = `"nitm:plan"${separator}${plan}`;
    const text = `{"commands":{${property}, /* before tasks */ "nitm:tasks" : ${tasks} /* after tasks */}}`;
    const result = undoEdit(text, changes);
    assert.deepEqual(result.kept, ['nitm:plan']);
    assert.ok(result.text.includes(property));
    assert.ok(result.text.includes('/* before tasks */'));
    assert.ok(result.text.includes('/* after tasks */'));
    assert.doesNotMatch(result.text, /"nitm:tasks"/);
    assert.deepEqual(update(text, commands).kept, ['nitm:plan']);
  }
});

test('renamed bootstrap entry points match each harness', () => {
  const cli = require('../bin/cli.js');
  for (const [harness, command] of Object.entries({ claude: '/nitm:bootstrap', opencode: '/nitm:bootstrap', copilot: '/nitm:bootstrap', cursor: '/nitm-bootstrap', codex: '$nitm-bootstrap' }))
    assert.ok(cli.envHeader('repo', harness).includes(command), harness);
});

test('Codex command skills follow harness and feature selections', () => {
  const cli = require('../bin/cli.js');
  const file = '.codex/skills/nitm-factory/SKILL.md';
  assert.equal(cli.selectionKeeps(file, { only: ['codex'], exclude: [] }), true);
  assert.equal(cli.selectionKeeps(file, { only: ['opencode'], exclude: [] }), false);
  assert.equal(cli.selectionKeeps(file, { only: [], exclude: ['factory'] }), false);
});

test('both layouts contain twenty commands, and seven global names and descriptions match', () => {
  const { entries } = require('../bin/opencode-commands.js');
  const names = ['bootstrap', 'bootstrap-patch', 'bootstrap-upgrade', 'constitution', 'create-skill', 'specify', 'plan', 'tasks', 'assign-tasks', 'implement', 'implement-feature', 'implement-fixes', 'playwright-test', 'review', 'review-pr', 'review-staged', 'commit-push', 'release-notes', 'factory', 'autonomously'];
  const global = entries('global');
  assert.deepEqual(Object.keys(global).sort(), ['autonomously', 'factory', 'implement', 'review-pr', 'review-staged', 'specify', 'tasks'].map((name) => `nitm:${name}`));
  for (const layout of ['repo', 'monorepo']) {
    const project = entries('project', layout);
    assert.deepEqual(Object.keys(project).sort(), names.map((name) => `nitm:${name}`).sort());
    for (const [name, { description, template }] of Object.entries(project)) {
      assert.equal(typeof description, 'string', name);
      assert.match(template, /\$ARGUMENTS/, name);
      if (global[name]) assert.equal(global[name].description, description, `${layout}: ${name}`);
    }
  }
});

test('global portable commands use non-scanned fallback files, not old command files', () => {
  const global = require('../bin/global.js');
  const units = global.packaged();
  for (const name of ['autonomously', 'factory', 'implement', 'review-pr', 'review-staged', 'specify', 'tasks']) {
    assert.ok(units[`nitm/commands/${name}.md`], name);
    assert.ok(!units[`commands/${name}.md`], name);
    assert.match(units[`nitm/commands/${name}.md`].files[''].toString(), /\$ARGUMENTS/);
  }
  assert.ok(units['commands/ponytail.md']);
});

test('project entries retain old full texts and global entries point to fallback files', () => {
  const { entries } = require('../bin/opencode-commands.js');
  const project = entries('project'), global = entries('global');
  assert.equal(Object.keys(project).length, 20);
  assert.match(project['nitm:plan'].template, /\.claude\/prompt-snippets\/plan\.md/);
  assert.equal(Object.keys(global).length, 7);
  assert.match(global['nitm:implement'].template, /\.claude\/prompt-snippets\/implement\.md/);
  assert.match(global['nitm:implement'].template, /~\/\.config\/opencode\/nitm\/commands\/implement\.md/);
  assert.match(global['nitm:implement'].template, /\$ARGUMENTS/);
  assert.ok(global['nitm:implement'].template.length < 300);
});

test('project installation plans entries in the existing JSONC without rewriting unrelated bytes', (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cli = require('../bin/cli.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-command-plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = '{\r\n // keep\r\n "commands": {"nitm:plan":{"template":"mine"},},\r\n "model":"user",\r\n}\r\n';
  fs.writeFileSync(path.join(dir, 'opencode.jsonc'), original);
  const plan = cli.planFiles('repo', dir, { mode: 'install', env: 'opencode', selection: { only: ['opencode'], exclude: [] } });
  const config = plan.find((e) => e.key === 'opencode.jsonc');
  assert.ok(config);
  assert.match(config.write.toString(), /"nitm:plan":\{"template":"mine"\}/);
  assert.match(config.write.toString(), /"nitm:bootstrap"/);
  assert.match(config.write.toString(), /\/\/ keep\r\n/);
  const defaults = plan.find((e) => e.key === '.opencode/opencode.jsonc');
  assert.equal(defaults?.action, 'add');
  assert.match(defaults.write.toString(), /"lsp": true/);
  assert.deepEqual(require('../bin/opencode-commands.js').values(defaults.write.toString()), {});
});

test('renamed Playwright commands retain Playwright relevance in every harness', () => {
  const relevance = require('../bin/relevance.js');
  for (const file of [
    '.claude/commands/nitm/playwright-test.md', '.cursor/commands/nitm-playwright-test.md',
    '.github/prompts/nitm-playwright-test.prompt.md', '.codex/skills/nitm-playwright-test/SKILL.md',
    '.codex/skills/nitm-playwright-test/agents/openai.yaml',
  ]) assert.equal(relevance.topicOf(file), 'playwright', file);
});

test('only exact known earlier entries are updated and edited entries stay', () => {
  const previous = { description: 'Old', template: 'old $ARGUMENTS' };
  const text = `{"commands":{"nitm:plan":${JSON.stringify(previous)},"nitm:tasks":{"template":"edited"}}}`;
  const result = update(text, commands, { 'nitm:plan': [JSON.stringify(previous)], 'nitm:tasks': ['{"template":"old"}'] });
  assert.match(result.text, /"description":"Plan"/);
  assert.match(result.text, /"template":"edited"/);
  assert.deepEqual(result.kept, ['nitm:tasks']);
});

test('removing the last owned entry keeps neighbouring comments and valid JSONC', () => {
  const { parseJsonc } = require('../bin/v7-setup.js');
  const value = JSON.stringify(commands['nitm:plan']);
  const text = `{"commands":{"personal":{}, /* keep, */ "nitm:plan":${value} /* tail */}}`;
  const result = update(text, {}, { 'nitm:plan': [value] });
  assert.ok(result.text.includes('/* keep, */'));
  assert.ok(result.text.includes('/* tail */'));
  assert.doesNotThrow(() => parseJsonc(result.text));
});

test('doctor definitions cover the OpenCode parser and command template data', () => {
  const fs = require('node:fs'), path = require('node:path');
  const text = fs.readFileSync(path.join(__dirname, '../bin/doctor-facts.js'), 'utf8');
  for (const file of ['v7-setup.js', 'opencode-commands.js'])
    assert.ok(text.includes(`'${file}'`), `${file} must contribute to the definitions digest`);
});

test('project planner leaves broken and symlinked configs alone and still plans other files', (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cli = require('../bin/cli.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-command-unsafe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'opencode.json');
  const observe = (warning) => {
    const plan = cli.planFiles('repo', dir, { mode: 'install', env: 'opencode' });
    const entry = plan.find((e) => e.key === 'opencode.json');
    assert.equal(entry.action, 'review');
    assert.match(entry.commandEdit.problem, warning);
    assert.equal(entry.write, undefined);
    assert.equal(Object.keys(entry.commandEdit.incoming).length, 20);
    assert.ok(plan.some((e) => e.key === 'AGENTS.md' && e.action === 'add'));
    const defaults = plan.find((e) => e.key === '.opencode/opencode.jsonc');
    assert.equal(defaults?.action, 'add');
    assert.match(defaults.write.toString(), /"lsp": true/);
    assert.deepEqual(require('../bin/opencode-commands.js').values(defaults.write.toString()), {});
  };
  fs.writeFileSync(config, '{"commands":');
  observe(/JSONC/);
  fs.unlinkSync(config);
  fs.writeFileSync(path.join(dir, 'other.json'), '{}');
  fs.symlinkSync('other.json', config);
  observe(/symbolic link/);
  assert.equal(fs.readFileSync(path.join(dir, 'other.json'), 'utf8'), '{}');
});

test('Codex, Cursor and Copilot selections keep command snippets without OpenCode writes', (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), cli = require('../bin/cli.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-command-selection-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.codex'));
  fs.writeFileSync(path.join(dir, '.codex/my-settings.toml'), '# keep\n');
  for (const [env, wrapper] of Object.entries({ codex: '.codex/skills/nitm-plan/SKILL.md',
    cursor: '.cursor/commands/nitm-plan.md', copilot: '.github/prompts/nitm-plan.prompt.md' })) {
    const plan = cli.planFiles('repo', dir, { mode: 'install', env, selection: { only: [env], exclude: [] } });
    assert.ok(plan.some((e) => e.key === wrapper && e.action === 'add'), env);
    assert.ok(plan.some((e) => e.key === '.claude/prompt-snippets/plan.md' && e.action === 'add'), env);
    assert.ok(!plan.some((e) => e.commandEdit || e.key === '.codex/my-settings.toml'), env);
  }
});

function installer(t) {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const { spawnSync, execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-commands-integration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, 'package'), cwd = path.join(dir, 'project'), home = path.join(dir, 'home');
  for (const place of [pkg, cwd, home]) fs.mkdirSync(place, { mode: 0o700 });
  for (const name of ['bin', 'src', 'package.json'])
    fs.cpSync(path.join(__dirname, '..', name), path.join(pkg, name), { recursive: true });
  const snapshot = path.join(dir, 'integrity.json');
  const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    ...Object.fromEntries(['CONFIG', 'DATA', 'STATE', 'CACHE', 'RUNTIME'].map((key) =>
      [`XDG_${key}_${key === 'RUNTIME' ? 'DIR' : 'HOME'}`, path.join(home, `.${key.toLowerCase()}`)])) };
  execFileSync(process.execPath, [path.join(pkg, 'bin/skill-integrity.js'), 'snapshot', snapshot], { cwd, env });
  fs.copyFileSync(snapshot, path.join(pkg, 'bin/skill-integrity.manifest.json'));
  fs.writeFileSync(path.join(dir, 'opencode'), '#!/bin/sh\nprintf "2.6.7\\n"\n', { mode: 0o755 });
  const run = (args, extra) => {
    const r = spawnSync(process.execPath, [path.join(pkg, 'bin/cli.js'), ...args], {
      cwd, env: { ...env, ...extra }, encoding: 'utf8',
    });
    const out = r.stdout + r.stderr;
    return { status: r.status, out, token: out.match(/Review token: ([a-f0-9]{64})/)?.[1],
      backup: out.match(/Restorable backup: (.*)/)?.[1] };
  };
  return { fs, path, pkg, cwd, dir, home, run };
}

test('fresh installs and patches retain every shipped config key for both layouts', (t) => {
  const { fs, path, cwd, pkg } = installer(t);
  const { parseJsonc } = require('../bin/v7-setup.js');
  const cli = require('../bin/cli.js');
  const read = (type) => fs.readFileSync(path.join(pkg, 'src', type, '.opencode/opencode.jsonc'), 'utf8');
  for (const type of ['repo', 'monorepo']) for (const mode of ['install', 'patch']) {
    const edit = cli.planFiles(type, cwd, { mode, env: 'opencode', selection: { only: ['opencode'], exclude: [] } })
      .find((e) => e.key === '.opencode/opencode.jsonc');
    assert.equal(edit?.action, 'add', `${type} ${mode}`);
    const installed = edit.write.toString();
    const withoutCommands = (text) => parseJsonc(text).pairs.filter(([key]) => key !== 'commands')
      .map(([key, node]) => [key, text.slice(node.start, node.end)]);
    assert.deepEqual(withoutCommands(installed), withoutCommands(read(type)), `${type} ${mode}`);
    if (mode === 'install') assert.equal(installed, read(type), `${type} complete shipped bytes`);
  }
});

test('undo removes the unchanged fresh template and keeps it after an unrelated edit', (t) => {
  const { fs, path, cwd, run } = installer(t);
  const args = ['install', '--only', 'opencode'], config = path.join(cwd, '.opencode/opencode.jsonc');
  const dry = run([...args, '--dry-run']);
  assert.match(dry.out, /\.opencode\/opencode\.jsonc/);
  const installed = run([...args, '--expect', dry.token]);
  assert.equal(installed.status, 0, installed.out);
  const fresh = fs.readFileSync(config, 'utf8');
  assert.match(fresh, /"lsp": true/);
  const undo = ['undo-config', installed.backup];
  assert.equal(run([...undo, '--expect', run(undo).token]).status, 0);
  assert.ok(!fs.existsSync(config));
  fs.writeFileSync(config, fresh.replace('"lsp": true', '"lsp": false'));
  assert.equal(run([...undo, '--expect', run(undo).token]).status, 0);
  const kept = fs.readFileSync(config, 'utf8');
  assert.match(kept, /"lsp": false/);
  assert.match(kept, /\.opencode\/rules\/\*\.md/);
  assert.deepEqual(require('../bin/opencode-commands.js').values(kept), {});
});

for (const scope of ['project', 'global']) for (const protectedBy of ['read-only', 'size limit'])
  test(`${scope} preview leaves a config protected by ${protectedBy} alone`, { skip: protectedBy === 'read-only' && process.platform === 'win32' }, (t) => {
    const { fs, path, home, cwd, run } = installer(t);
    const root = scope === 'global' ? path.join(home, '.config', 'opencode') : cwd;
    fs.mkdirSync(root, { recursive: true });
    const config = path.join(root, 'opencode.jsonc');
    const text = protectedBy === 'read-only' ? '{"model":"mine"}\n' : `{"model":"${'x'.repeat((1 << 20) - 64)}"}\n`;
    fs.writeFileSync(config, text, { mode: protectedBy === 'read-only' ? 0o444 : 0o644 });
    const args = ['install', '--only', 'opencode', ...(scope === 'global' ? ['--mode', 'global'] : [])];
    const preview = run([...args, '--dry-run']);
    assert.equal(preview.status, 0, preview.out);
    assert.match(preview.out, new RegExp(protectedBy, 'i'));
    assert.match(preview.out, /Add these commands manually:.*"nitm:(?:plan|tasks)"/);
    const applied = run([...args, '--expect', preview.token]);
    assert.equal(applied.status, 0, applied.out);
    assert.equal(fs.readFileSync(config, 'utf8'), text);
    assert.ok(fs.existsSync(path.join(cwd, 'AGENTS.md')));
  });

test('project CLI binds config bytes to install review, then undoes exactly or by entry', (t) => {
  const { fs, path, cwd, run } = installer(t);
  const config = path.join(cwd, 'opencode.jsonc');
  const original = '{\r\n // untouched\r\n "commands": {"nitm:plan":{"template":"foreign"},},\r\n "model": "before",\r\n}\r\n';
  const args = ['install', '--only', 'opencode'];
  fs.writeFileSync(config, original);
  const stale = run([...args, '--dry-run']);
  assert.equal(stale.status, 0, stale.out);
  fs.writeFileSync(config, original.replace('before', 'new'));
  const refused = run([...args, '--expect', stale.token]);
  assert.notEqual(refused.status, 0, refused.out);
  assert.match(refused.out, /Review token does not match/);
  assert.ok(!fs.existsSync(path.join(cwd, 'AGENTS.md')));
  fs.writeFileSync(config, original);
  const preview = run([...args, '--dry-run']);
  assert.match(preview.out, /Kept nitm:plan for review/);
  const applied = run([...args, '--expect', preview.token]);
  assert.equal(applied.status, 0, applied.out);
  const after = fs.readFileSync(config, 'utf8');
  assert.match(after, /"model": "before",\r\n/);
  assert.ok(!/(?<!\r)\n/.test(after));
  assert.deepEqual(Object.keys(require('../bin/opencode-commands.js').values(after)).length, 20);
  const identical = run(args);
  assert.equal(identical.status, 0, identical.out);
  assert.match(identical.out, /Copied 0 file/);
  const undo = ['undo-config', applied.backup];
  const exact = run(undo);
  const restored = run([...undo, '--expect', exact.token]);
  assert.equal(restored.status, 0, restored.out);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  // Replay the same reviewed after state, then edit both a user key and one installed command.
  fs.writeFileSync(config, after.replace('"model": "before"', '"model": "after"').replace(/("nitm:tasks": )\{[^\r\n]+\}/, '$1{"template":"mine now"}'));
  const selective = run([...undo, '--dry-run']);
  assert.match(selective.out, /kept nitm:tasks/);
  const selectivelyRestored = run([...undo, '--expect', selective.token]);
  assert.equal(selectivelyRestored.status, 0, selectivelyRestored.out);
  const merged = fs.readFileSync(config, 'utf8');
  assert.match(merged, /"model": "after",\r\n/);
  assert.deepEqual(Object.keys(require('../bin/opencode-commands.js').values(merged)).sort(), ['nitm:plan', 'nitm:tasks']);
});

test('global CLI commits seven entries and their fallback files without rewriting the config', (t) => {
  const { fs, path, home, cwd, run } = installer(t);
  const root = path.join(home, '.config', 'opencode');
  fs.mkdirSync(root, { recursive: true });
  const config = path.join(root, 'opencode.json');
  const original = '{  "model": "operator" }\n';
  fs.writeFileSync(config, original, { mode: 0o600 });
  const args = ['install', '--mode', 'global', '--only', 'opencode'];
  const preview = run([...args, '--dry-run']);
  assert.equal(preview.status, 0, preview.out);
  const applied = run([...args, '--expect', preview.token]);
  assert.equal(applied.status, 0, applied.out);
  const { values, entries } = require('../bin/opencode-commands.js');
  const after = fs.readFileSync(config, 'utf8');
  assert.match(after, /  "model": "operator" \}\n$/);
  assert.deepEqual(Object.keys(values(after)), Object.keys(entries('global')));
  for (const name of Object.keys(entries('global')))
    assert.ok(fs.statSync(path.join(root, 'nitm', 'commands', `${name.slice(5)}.md`)).isFile());
  const projectConfig = fs.readFileSync(path.join(cwd, '.opencode/opencode.jsonc'), 'utf8');
  assert.ok(!Object.hasOwn(values(projectConfig), 'nitm:factory'));
  assert.match(projectConfig, /"lsp": true/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  const undo = ['undo-config', applied.backup];
  const confirm = run(undo);
  assert.equal(confirm.status, 0, confirm.out);
  const result = run([...undo, '--expect', confirm.token]);
  assert.equal(result.status, 0, result.out);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
});

test('an interruption after writing config never takes a later user edit back', (t) => {
  const { fs, path, cwd, dir, home, run } = installer(t);
  const config = path.join(cwd, 'opencode.jsonc'), hook = path.join(dir, 'interrupt.js');
  const original = '{"model":"before"}\n';
  fs.writeFileSync(config, original);
  fs.writeFileSync(hook, `
const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (from,to) => {
  rename(from,to);
  if (to === process.env.CONFIG_TO_INTERRUPT) process.exit(71);
};`);
  const args = ['install', '--only', 'opencode'];
  const interrupted = run(args, { NODE_OPTIONS: `--require=${hook}`, CONFIG_TO_INTERRUPT: config });
  assert.equal(interrupted.status, 71, interrupted.out);
  const dirState = require('../bin/global.js').locations({ home, projectState: cwd }).state;
  fs.unlinkSync(path.join(dirState, 'lock')); // The test process exited; no live installer owns this lock.
  const pending = path.join(dirState, 'pending.json');
  assert.ok(fs.existsSync(pending));
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('"model":"before"', '"model":"edited"'));
  const recovery = run([...args, '--dry-run']);
  assert.notEqual(recovery.status, 0, recovery.out);
  assert.ok(recovery.backup, recovery.out);
  const undo = ['undo-config', recovery.backup];
  const preview = run(undo);
  const rollback = run([...undo, '--expect', preview.token]);
  assert.equal(rollback.status, 0, rollback.out);
  const now = fs.readFileSync(config, 'utf8');
  assert.match(now, /"model":"edited"/);
  assert.deepEqual(require('../bin/opencode-commands.js').values(now), {});
  assert.ok(fs.existsSync(pending), 'undo-config must not clear the rest of the interrupted operation');
});
