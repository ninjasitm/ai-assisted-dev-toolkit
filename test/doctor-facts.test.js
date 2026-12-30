'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const symlink = require('./helpers/symlink.js');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const cli = require('../bin/cli.js');
const { setupFacts, inspect, originUrl } = require('../bin/doctor-facts.js');
const { createReader } = require('../bin/doctor-reader.js');

const git = (...args) => childProcess.execFileSync('git', args, { stdio: 'pipe' });
function quiet(fn) {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
}
function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-facts-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function project(t, flags = {}) {
  const root = temp(t);
  quiet(() => cli.cmdInstall(root, flags));
  return root;
}
function snapshot(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? snapshot(full, base) : [`${path.relative(base, full)}:${fs.lstatSync(full).mtimeMs}`];
  }).sort();
}
const tracker = (root) => inspect(root).facts.trackers;

test('facts: a normal project, with nothing printed, written or started', (t) => {
  const root = project(t, { only: ['claude', 'factory', 'opencode'] });
  fs.unlinkSync(path.join(root, 'AGENTS.md'));
  git('init', '-q', root);
  git('-C', root, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  const before = snapshot(root);
  const real = {};
  for (const name of ['exec', 'execFile', 'execFileSync', 'execSync', 'spawn', 'spawnSync', 'fork']) {
    real[name] = childProcess[name];
    childProcess[name] = () => assert.fail(`started a process with ${name}`);
  }
  const log = console.log;
  console.log = () => assert.fail('printed');
  let facts;
  try {
    // Modules that took child_process functions at load time must take the stubs.
    for (const key of Object.keys(require.cache)) if (key.includes(`${path.sep}bin${path.sep}`)) delete require.cache[key];
    facts = require('../bin/doctor-facts.js').setupFacts(root, { opencode: '2.6.7' });
  } finally {
    console.log = log;
    Object.assign(childProcess, real);
  }
  assert.deepEqual(snapshot(root), before);
  assert.equal(facts.root, root);
  assert.match(facts.definitions, /^[0-9a-f]{64}$/);
  assert.deepEqual(facts.selection, { state: 'ok', harnesses: ['claude', 'opencode'], exclude: [], only: ['claude', 'factory', 'opencode'] });
  assert.deepEqual(facts.files.missing, ['AGENTS.md']);
  assert.deepEqual(facts.files.unchecked, []);
  assert.deepEqual(facts.factory, { requested: true, engine: 'missing' });
  assert.deepEqual(facts.hooks, { requested: false, opencode: '2.6.7' });
  assert.deepEqual(tracker(root), ['github']);
  assert.ok(facts.skills.some((s) => s.name === 'factory' && s.scope === 'project' && /^[0-9a-f]{64}$/.test(s.sha256)));
  assert.ok(facts.commands.some((c) => c.name === 'nitm:implement' && c.harness === 'claude'));
  assert.ok(facts.inputs.files.some((f) => f.path === 'AGENTS.md' && f.sha256 === null));
  assert.ok(facts.inputs.files.some((f) => f.path === '.git/config' && f.sha256));
  assert.ok(['apps', 'packages'].every((dir) => facts.inputs.dirs.includes(dir)));
  assert.equal(facts.global, null);
});

test('facts: linked and oversized files are unchecked, never passed', (t) => {
  const root = project(t);
  const outside = temp(t);
  fs.writeFileSync(path.join(outside, 'package.json'), '{"dependencies":{"react":"1"}}');
  fs.rmSync(path.join(root, 'package.json'), { force: true });
  if (!symlink(t, path.join(outside, 'package.json'), path.join(root, 'package.json'))) return;
  fs.unlinkSync(path.join(root, 'AGENTS.md'));
  if (!symlink(t, path.join(outside, 'package.json'), path.join(root, 'AGENTS.md'))) return;
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), Buffer.alloc((1 << 20) + 1));
  const facts = setupFacts(root);
  for (const file of ['AGENTS.md', 'CLAUDE.md', 'package.json']) {
    assert.ok(facts.files.unchecked.includes(file), file);
    assert.ok(!facts.inputs.files.some((f) => f.path === file), file);
    assert.ok(!facts.files.missing.includes(file), file);
  }
  // With an unreadable manifest, "no UI" is not concluded.
  assert.ok(!facts.notRelevant.includes('ui'));
});

test('facts: an unreadable selection empties every list', (t) => {
  const root = project(t);
  for (const [file, text] of [['.nitm/toolkit.json', '{'], ['.nitm/retired.json', '[]']]) {
    const full = path.join(root, file);
    const saved = fs.existsSync(full) ? fs.readFileSync(full) : null;
    fs.writeFileSync(full, text);
    const facts = setupFacts(root);
    assert.equal(facts.selection.state, 'unreadable', file);
    assert.deepEqual([...Object.values(facts.files).flat(), ...facts.skills, ...facts.commands, ...facts.notRelevant, ...facts.selection.harnesses], []);
    assert.throws(() => quiet(() => cli.cmdDoctor(root, {})), /nitm/);
    if (saved) fs.writeFileSync(full, saved); else fs.unlinkSync(full);
  }
});

test('facts: malformed toolkit configuration is not treated as an empty choice', (t) => {
  const root = project(t);
  const file = path.join(root, '.nitm', 'toolkit.json');
  for (const value of [[], 'codex', null, { mode: 'other' }, { setupPluginHosts: 'opencode' },
    { setupPluginHosts: ['opencode', 42] }, { exclude: null }]) {
    fs.writeFileSync(file, JSON.stringify(value));
    assert.equal(setupFacts(root).selection.state, 'unreadable', JSON.stringify(value));
  }
});

test('facts: edited shipped skills and prompts keep per-job tokens, not project values', (t) => {
  const root = project(t, { env: 'claude' });
  const skill = '.agents/skills/writing-plans/SKILL.md';
  const prompt = '.claude/prompt-snippets/implement-feature.md';
  const edit = (rel, from, to) => {
    const file = path.join(root, rel);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes(from));
    fs.writeFileSync(file, text.replace(from, to));
  };
  edit(skill, 'Run in a dedicated worktree. Save to ', 'After the review, save the plan to ');
  edit(prompt, 'git commit -m "feat({{SCOPE}}): {{DESCRIPTION}}"',
    'git commit -m "feat({{SCOPE}}): {{DESCRIPTION}}" # one message per {{ISSUE_KEY}}');
  fs.appendFileSync(path.join(root, skill), '\nProject port: {{DEV_PORT}}\n');
  fs.appendFileSync(path.join(root, prompt), '\nProject branch: {{DEFAULT_BRANCH}}\n');
  fs.appendFileSync(path.join(root, 'AGENTS.md'), '\nProject feature: {{FEATURE_NAME}}\n');

  const tokens = setupFacts(root).files.placeholders;
  const inFile = (rel) => tokens.filter(({ path }) => path === rel).map(({ name }) => name);
  assert.deepEqual({ skill: inFile(skill), prompt: inFile(prompt) },
    { skill: ['DEV_PORT'], prompt: ['DEFAULT_BRANCH'] });
  assert.ok(inFile('AGENTS.md').includes('FEATURE_NAME'));
});

test('facts: placeholderDocs refuses non-file and unsafe paths', (t) => {
  const root = project(t);
  const file = path.join(root, '.nitm', 'toolkit.json');
  fs.mkdirSync(path.join(root, 'examples.md'));
  const invalid = ['AGENTS.md', [42], [''], ['*.md'], ['docs/?.md'], ['docs/[a-z].md'],
    ['/AGENTS.md'], ['C:/AGENTS.md'], ['../AGENTS.md'], ['docs/../AGENTS.md'],
    ['docs\\guide.md'], ['..\\guide.md'], ['examples.md']];
  const accepted = invalid.filter((placeholderDocs) => {
    fs.writeFileSync(file, JSON.stringify({ placeholderDocs }));
    return setupFacts(root).selection.state !== 'unreadable';
  });
  assert.deepEqual(accepted, []);
});

test('doctor accepts 100 exact placeholderDocs paths and refuses 101', (t) => {
  const root = project(t);
  const file = path.join(root, '.nitm', 'toolkit.json');
  const placeholderDocs = Array.from({ length: 100 }, (_, i) => `docs/guide-${i}.md`);
  fs.writeFileSync(file, JSON.stringify({ placeholderDocs }));
  assert.deepEqual(inspect(root).saved.placeholderDocs, placeholderDocs);
  placeholderDocs.push('docs/one-too-many.md');
  fs.writeFileSync(file, JSON.stringify({ placeholderDocs }));
  assert.throws(() => inspect(root), /placeholderDocs/);
});

test('facts: only a plain Git config names the tracker', () => {
  const origin = '[remote "origin"]\n\turl = git@github.com:o/r.git\n';
  assert.equal(originUrl(`[core]\n\tbare = false\n${origin}`), 'git@github.com:o/r.git');
  for (const extra of ['[include]\n\tpath = x\n', '[includeIf "gitdir:/x"]\n\tpath = x\n', '[url "https://github.com/"]\n\tinsteadOf = gh:\n',
    '[extensions]\n\tworktreeConfig = true\n', '[remote "origin"]\n\turl = https://gitlab.com/o/r\n', '[alias]\n\tx = a \\\n']) {
    assert.equal(originUrl(origin + extra), null, extra);
  }
});

test('facts: a linked worktree is trusted only when both directions agree', (t) => {
  const base = temp(t);
  const main = path.join(base, 'main');
  const tree = path.join(base, 'tree');
  git('init', '-q', main);
  git('-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x');
  git('-C', main, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  git('-C', main, 'worktree', 'add', '-q', tree);
  quiet(() => cli.cmdInstall(tree, {}));
  assert.deepEqual(tracker(tree), ['github']);
  if (process.platform === 'win32') {
    const backlink = path.join(main, '.git', 'worktrees', 'tree', 'gitdir');
    const marker = path.join(base, 'TREE', '.git');
    if (fs.existsSync(marker)) {
      fs.writeFileSync(backlink, `${marker.replaceAll('\\', '/')}\r\n`);
      assert.deepEqual(tracker(tree), ['github'], 'another spelling of the same backlink');
    }
  }
  // Another folder that points at the same admin folder is not that worktree.
  const copy = path.join(base, 'copy');
  quiet(() => { fs.mkdirSync(copy); cli.cmdInstall(copy, {}); });
  fs.copyFileSync(path.join(tree, '.git'), path.join(copy, '.git'));
  assert.equal(tracker(copy), null);
  // A submodule-like or network pointer reads nothing outside.
  for (const pointer of [`gitdir: ${path.join(main, '.git')}\n`, 'gitdir: //server/share/.git/worktrees/x\n']) {
    // Git's marker can be hidden on Windows; opening a hidden file with 'w' fails there.
    fs.unlinkSync(path.join(copy, '.git'));
    fs.writeFileSync(path.join(copy, '.git'), pointer);
    assert.equal(tracker(copy), null, pointer);
  }
});

test('facts: a workspace declaration that cannot be read leaves UI undecided', (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: *shared\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  const facts = setupFacts(root);
  assert.ok(!facts.notRelevant.includes('ui'));
  assert.ok(facts.files.unchecked.includes('pnpm-workspace.yaml'));
});

test('facts: a depth-limited recursive workspace is unchecked, not a false no-UI claim', (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['modules/**'] }));
  const deep = path.join(root, 'modules/a/b/c/d/e/f');
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'package.json'), '{"dependencies":{"react":"1"}}');
  const facts = setupFacts(root);
  assert.ok(facts.files.unchecked.includes('package.json'));
  assert.ok(!facts.notRelevant.includes('ui'));
});

test('facts: malformed workspace and dependency declarations are not guessed', (t) => {
  const root = project(t);
  for (const data of [
    { workspaces: 'modules/*' },
    { workspaces: { packages: 'modules/*' } },
    { workspaces: [42] },
    { workspaces: null },
    { dependencies: 'react' },
    { dependencies: { react: 42 } },
    { devDependencies: ['react'] },
    { scripts: 'playwright' },
    [],
  ]) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(data));
    const facts = setupFacts(root);
    assert.ok(facts.files.unchecked.includes('package.json'), JSON.stringify(data));
    assert.ok(!facts.notRelevant.includes('ui'), JSON.stringify(data));
  }
});

test('doctor: links to retired tracker and UI-accessibility files that are gone are reported', (t) => {
  const root = project(t);
  const skill = '.agents/skills/gh-cli';
  const rule = '.claude/rules-snippets/ui-accessibility.md';
  fs.appendFileSync(path.join(root, 'AGENTS.md'), `\nSee [gh](${skill}/SKILL.md), \`${skill}/\` and @.claude/rules-snippets/documentation.md\n`);
  const retire = () => fs.writeFileSync(path.join(root, '.nitm', 'retired.json'), JSON.stringify({ retired:
    [skill, rule, '.claude/rules-snippets/documentation.md'].map((p) => ({ path: p, reason: 'no', date: '2026-01-01' })) }));
  retire();
  // Still on disk: nothing dangles.
  assert.deepEqual(inspect(root).dangling, []);
  for (const p of [skill, rule, '.claude/rules-snippets/documentation.md']) fs.rmSync(path.join(root, p), { recursive: true });
  assert.deepEqual(setupFacts(root).files.dangling, inspect(root).dangling, 'the app and doctor report the same links');
  const before = snapshot(root);
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  let result;
  try { result = cli.cmdDoctor(root, {}); } finally { console.log = log; }
  const found = result.dangling.map((d) => `${d.path} -> ${d.target}`);
  assert.ok(found.includes(`AGENTS.md -> ${skill}/SKILL.md`), found.join('\n'));
  assert.ok(found.includes(`AGENTS.md -> ${skill}`));
  assert.ok(found.includes(`.claude/rules/ui-accessibility.md -> ${rule}`));
  assert.ok(found.includes(`.cursor/rules/ui-accessibility.mdc -> ${rule}`));
  assert.ok(!found.some((f) => f.includes('documentation.md')), 'only tracker and UI-accessibility targets');
  assert.match(lines.join('\n'), /link\(s\) to retired files lead nowhere/);
  assert.deepEqual(snapshot(root), before);
});

// ---- setup check review: fingerprints, harness choice, bounds ----

const recordedInputs = (root) => JSON.stringify(setupFacts(root).inputs);

test('facts: everything a result depends on is fingerprinted, absence included', (t) => {
  const root = project(t);
  const facts = setupFacts(root);
  for (const file of ['schema.prisma', 'prisma/schema.prisma', 'playwright.config.ts', 'go.mod', 'pnpm-workspace.yaml', '.git/config']) {
    assert.ok(facts.inputs.files.some((f) => f.path === file && f.sha256 === null), file);
  }
  const before = recordedInputs(root);
  fs.writeFileSync(path.join(root, 'schema.prisma'), 'model A { id Int @id }\n');
  assert.notEqual(recordedInputs(root), before);
});

test('facts: root workspace listings and trusted linked-worktree config are fingerprinted', (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, 'package.json'), '{"workspaces":["*"]}');
  const facts = setupFacts(root);
  assert.ok(!facts.files.unchecked.includes('package.json'));
  assert.ok(facts.inputs.dirs.includes('.'));

  const base = temp(t);
  const main = path.join(base, 'main');
  const tree = path.join(base, 'tree');
  git('init', '-q', main);
  git('-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x');
  git('-C', main, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  git('-C', main, 'worktree', 'add', '-q', tree);
  quiet(() => cli.cmdInstall(tree, {}));
  fs.rmSync(path.join(tree, '.agents', 'skills', 'glab-cli'), { recursive: true });
  const linked = setupFacts(tree);
  assert.ok(!linked.files.unchecked.includes('.git'));
  const config = fs.readFileSync(path.join(main, '.git', 'config'));
  assert.deepEqual(linked.inputs.gitCommon, { sha256: require('node:crypto').createHash('sha256').update(config).digest('hex') });
  // The shared config was read: GitHub is the tracker, so another tracker's guide can go.
  assert.ok(linked.notRelevant.some((u) => u.id === 'tracker:jira'));
  assert.ok(!linked.files.missing.some((f) => f.includes('glab-cli')));
  assert.deepEqual(linked.files.undecided.filter((f) => f.includes('glab-cli')), []);
  const copy = path.join(base, 'copy');
  fs.mkdirSync(copy);
  fs.copyFileSync(path.join(tree, '.git'), path.join(copy, '.git'));
  const untrusted = setupFacts(copy);
  assert.ok(untrusted.files.unchecked.includes('.git'));
  assert.equal(untrusted.inputs.gitCommon, undefined);
  fs.writeFileSync(path.join(main, '.git', 'config'), Buffer.alloc((256 << 10) + 1));
  const oversized = setupFacts(tree);
  assert.ok(oversized.files.unchecked.includes('.git'));
  assert.equal(oversized.inputs.gitCommon, undefined);
  fs.unlinkSync(path.join(main, '.git', 'config'));
  const outside = path.join(base, 'external-config');
  fs.writeFileSync(outside, config);
  if (!symlink(t, outside, path.join(main, '.git', 'config'))) return;
  const linkedConfig = setupFacts(tree);
  assert.ok(linkedConfig.files.unchecked.includes('.git'));
  assert.equal(linkedConfig.inputs.gitCommon, undefined);
  fs.unlinkSync(path.join(main, '.git', 'config'));
  const missing = setupFacts(tree);
  assert.deepEqual(missing.inputs.gitCommon, { sha256: null });
});

const harnessesOf = (root) => JSON.parse(fs.readFileSync(path.join(root, '.nitm', 'manifest.json'), 'utf8')).harnesses;

test('damaged harness records are unchecked and never select a harness', (t) => {
  const root = project(t, { env: 'codex' });
  const file = path.join(root, '.nitm', 'manifest.json');
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const damaged of ['notclaude', ['codex', 42], ['codex', 'codex'], ['unknown'], null, {}]) {
    fs.writeFileSync(file, JSON.stringify({ ...original, harnesses: damaged }));
    const facts = setupFacts(root);
    assert.deepEqual(facts.selection.harnesses, [], JSON.stringify(damaged));
    assert.ok(facts.files.unchecked.includes('.nitm/manifest.json'));
    const lines = [];
    const log = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try { cli.cmdDoctor(root, {}); } finally { console.log = log; }
    assert.match(lines.join('\n'), /harness.*record.*damaged|damaged.*harness/i);
  }
});

test('install refuses a damaged harness record before overwriting project files', (t) => {
  const root = project(t, { env: 'codex' });
  const file = path.join(root, '.nitm', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.harnesses = 'notclaude';
  fs.writeFileSync(file, JSON.stringify(manifest));
  const owned = path.join(root, 'AGENTS.md');
  fs.writeFileSync(owned, 'keep my changes\n');
  assert.throws(() => quiet(() => cli.cmdInstall(root, { env: 'codex', force: true })), /harness record is damaged/i);
  assert.equal(fs.readFileSync(owned, 'utf8'), 'keep my changes\n');
});

test('damaged manifest file maps are unchecked', (t) => {
  const root = project(t, { env: 'codex' });
  const file = path.join(root, '.nitm', 'manifest.json');
  for (const files of [[], { 'AGENTS.md': 42 }, null]) {
    fs.writeFileSync(file, JSON.stringify({ harnesses: ['codex'], files }));
    assert.ok(setupFacts(root).files.unchecked.includes('.nitm/manifest.json'), JSON.stringify(files));
  }
});

test('duplicate manifest keys are damaged in facts, doctor and install preflight', (t) => {
  const root = project(t, { env: 'codex' });
  const file = path.join(root, '.nitm', 'manifest.json');
  fs.writeFileSync(file, '{"files":{},"harnesses":["codex"],"harnesses":["claude"]}');
  const facts = setupFacts(root);
  assert.deepEqual(facts.selection.harnesses, []);
  assert.ok(facts.files.unchecked.includes('.nitm/manifest.json'));
  const output = [];
  const log = console.log;
  console.log = (...args) => output.push(args.join(' '));
  try { cli.cmdDoctor(root, {}); } finally { console.log = log; }
  assert.match(output.join('\n'), /harness record is damaged/i);
  const owned = path.join(root, 'AGENTS.md');
  fs.writeFileSync(owned, 'keep\n');
  assert.throws(() => quiet(() => cli.cmdInstall(root, { force: true })), /manifest|JSON/i);
  assert.equal(fs.readFileSync(owned, 'utf8'), 'keep\n');
});

test('recorded antigravity is preserved without claiming its discovery rules', (t) => {
  const root = project(t, { env: 'codex' });
  const file = path.join(root, '.nitm', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.harnesses = ['antigravity'];
  fs.writeFileSync(file, JSON.stringify(manifest));
  const facts = setupFacts(root);
  assert.deepEqual(facts.selection.harnesses, ['antigravity']);
  assert.ok(!facts.files.unchecked.includes('.nitm/manifest.json'));
  assert.ok(!facts.files.missing.some((name) => name.startsWith('.claude/') || name.startsWith('.opencode/')));
});

test('an explicit antigravity selection is recorded without assuming discovery', (t) => {
  const root = project(t, { only: ['antigravity'] });
  assert.deepEqual(setupFacts(root).selection.harnesses, ['antigravity']);
});

test('doctor and the app read the recorded harness choice; an explicit --env wins for that run', (t) => {
  const root = project(t, { env: 'codex' });
  assert.deepEqual(harnessesOf(root), ['codex']);
  assert.deepEqual(setupFacts(root).selection.harnesses, ['codex']);
  assert.deepEqual(setupFacts(root).files.missing, []);
  assert.deepEqual(quiet(() => cli.cmdDoctor(root, {})).missingFiles, []);
  const asClaude = quiet(() => cli.cmdDoctor(root, { env: 'claude' })).missingFiles;
  assert.ok(asClaude.length > 0);
  assert.deepEqual(harnessesOf(root), ['codex'], 'doctor writes nothing');
  quiet(() => cli.cmdPatch(root, { env: 'claude' }));
  assert.deepEqual(harnessesOf(root), ['claude', 'codex']);
  quiet(() => cli.cmdInstall(root, { env: 'cursor', force: true }));
  assert.deepEqual(harnessesOf(root), ['claude', 'codex', 'cursor']);
  assert.deepEqual(setupFacts(root).files.missing, []);
  quiet(() => cli.cmdPatch(root, {}));
  assert.deepEqual(harnessesOf(root), ['claude', 'codex', 'copilot', 'cursor', 'opencode']);
});

test('facts: without a recorded choice, nothing harness-specific is reported missing', (t) => {
  const root = project(t, { env: 'codex' });
  const manifest = path.join(root, '.nitm', 'manifest.json');
  const { harnesses, ...old } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify(old));
  const facts = setupFacts(root);
  assert.deepEqual(facts.selection.harnesses, []);
  assert.deepEqual(facts.files.missing, []);
  assert.deepEqual(facts.commands, []);
  fs.unlinkSync(path.join(root, 'AGENTS.md'));
  assert.deepEqual(setupFacts(root).files.missing, ['AGENTS.md']);
  const lines = [];
  const log = console.log;
  console.log = (line) => lines.push(line);
  try { cli.cmdDoctor(root, {}); } finally { console.log = log; }
  assert.match(lines.join('\n'), /harness scope: not recorded/);
  assert.match(lines.join('\n'), /harness-specific file\(s\) were not checked/);
});

test('facts: a global install records its harness choice too', (t) => {
  const home = temp(t);
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.XDG_CONFIG_HOME;
  const root = project(t, { env: 'opencode' });
  fs.writeFileSync(path.join(root, '.nitm', 'toolkit.json'), '{"exclude":[],"only":[],"mode":"global"}');
  assert.deepEqual(setupFacts(root).selection.harnesses, ['opencode']);
  // A linked parent of the global state is refused before anything below it is read.
  const outside = temp(t);
  fs.writeFileSync(path.join(outside, 'state.json'), 'not json');
  fs.mkdirSync(path.join(home, '.local', 'state'), { recursive: true });
  if (!symlink(t, outside, path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit'), 'junction')) return;
  assert.throws(() => setupFacts(root), /Global state cannot be read safely/);
  fs.unlinkSync(path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit'));
  const state = path.join(home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit');
  fs.mkdirSync(state, { mode: 0o700 });
  fs.writeFileSync(path.join(state, 'state.json'), Buffer.alloc((1 << 20) + 1, ' '), { mode: 0o600 });
  assert.throws(() => setupFacts(root), /Global state cannot be read safely/);
});

test('facts: reads are right-sized and capped in total; over the cap is not checked', (t) => {
  const root = temp(t);
  fs.writeFileSync(path.join(root, 'small'), 'abc');
  assert.ok(createReader(root).read('small').buf.buffer.byteLength <= 1 << 16);
  quiet(() => cli.cmdInstall(root, {}));
  const names = Array.from({ length: 40 }, (_, i) => `packages/p${String(i).padStart(2, '0')}`);
  for (const name of names) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'package.json'), `{"d":"${'x'.repeat(1000000)}"}`);
  }
  const facts = setupFacts(root);
  assert.ok(facts.files.unchecked.includes('packages/p39/package.json'));
  assert.ok(facts.files.unchecked.includes('AGENTS.md'));
  assert.ok(!facts.files.missing.includes('AGENTS.md'));
  assert.ok(!facts.notRelevant.includes('ui'));
});

test('facts: repeated recursive workspace patterns finish and are bounded', (t) => {
  const root = temp(t);
  fs.mkdirSync(path.join(root, 'a/b/c/d/e/f/g'), { recursive: true });
  const stars = '**/'.repeat(60);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: [`${stars}x`, `!${stars}y`, `${'*a'.repeat(40)}b`,
    ...Array.from({ length: 2000 }, (_, i) => `a/b${i}/**`)] }));
  const run = childProcess.spawnSync(process.execPath, ['-e',
    `const f = require(${JSON.stringify(require.resolve('../bin/doctor-facts.js'))}).setupFacts(${JSON.stringify(root)});
     process.stdout.write(JSON.stringify([f.files.unchecked, f.notRelevant]));`], { encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 0, run.error ? run.error.code : run.stderr);
  const [unchecked, notRelevant] = JSON.parse(run.stdout);
  assert.ok(unchecked.includes('package.json'));
  assert.ok(!notRelevant.includes('ui'));
});

for (const [harness, file, name] of [
  ['claude', '.claude/commands/nitm/plan.md', 'nitm:plan'],
  ['cursor', '.cursor/commands/nitm-plan.md', 'nitm-plan'],
  ['copilot', '.github/prompts/nitm-plan.prompt.md', 'nitm:plan'],
  ['codex', '.codex/skills/nitm-plan/SKILL.md', '$nitm-plan'],
  ['opencode', '.opencode/opencode.jsonc', 'nitm:plan'],
]) test(`facts: ${harness} reports renamed commands`, (t) => {
  const root = temp(t), full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, harness === 'opencode' ? '{ // comment\n "commands": { "nitm:plan": {"template":"x"}, },\n}' : 'user command\n');
  const facts = setupFacts(root, { env: harness });
  assert.ok(facts.commands.some((c) => c.harness === harness && c.name === name && c.path === file), JSON.stringify(facts.commands));
});

test('facts: unreadable OpenCode commands are unknown, not missing', (t) => {
  const root = temp(t), file = '.opencode/opencode.jsonc';
  fs.mkdirSync(path.join(root, '.opencode'));
  fs.writeFileSync(path.join(root, file), '{broken');
  const facts = setupFacts(root, { env: 'opencode' });
  assert.ok(facts.files.unchecked.includes(file));
  assert.ok(!facts.files.missing.includes(file));
  assert.ok(!facts.commands.some((c) => c.harness === 'opencode' && c.name === 'nitm:plan'));
});

test('facts list only installed commands, not missing templates', (t) => {
  const root = temp(t);
  for (const env of ['claude', 'cursor', 'copilot', 'codex', 'opencode']) {
    const facts = setupFacts(root, { env });
    assert.deepEqual(facts.commands, [], env);
  }
});

test('facts: a kept customized old command is still inventoried', (t) => {
  const root = temp(t), file = '.claude/commands/plan.md';
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), 'my old command\n');
  const facts = setupFacts(root, { env: 'claude' });
  assert.ok(facts.commands.some((c) => c.harness === 'claude' && c.name === 'plan' && c.path === file));
});

test('facts: global OpenCode configuration entries are inventoried', (t) => {
  const root = temp(t), home = path.join(root, 'home'), project = path.join(root, 'project');
  fs.mkdirSync(path.join(home, '.config/opencode'), { recursive: true });
  fs.mkdirSync(path.join(project, '.nitm'), { recursive: true });
  fs.writeFileSync(path.join(project, '.nitm/toolkit.json'), '{"mode":"global","only":["opencode"]}');
  fs.writeFileSync(path.join(home, '.config/opencode/opencode.jsonc'), '{"commands":{"nitm:factory":{"template":"my text"}}}');
  const script = 'console.log(JSON.stringify(require(process.argv[1]).setupFacts(process.argv[2], {env:"opencode"})))';
  const run = childProcess.spawnSync(process.execPath, ['-e', script, path.join(__dirname, '../bin/doctor-facts.js'), project], {
    encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') },
  });
  assert.equal(run.status, 0, run.stderr);
  const facts = JSON.parse(run.stdout);
  assert.ok(facts.commands.some((c) => c.harness === 'opencode' && c.name === 'nitm:factory' && c.path === 'opencode.jsonc' && c.scope === 'global'), JSON.stringify(facts.commands));
  assert.deepEqual(facts.global.configs.map(({ path }) => path), ['opencode.json', 'opencode.jsonc']);
  assert.equal(facts.global.configs[0].sha256, null);
  assert.ok(facts.global.units.some((u) => u.key === 'commands/nitm:factory' && u.state === 'review'));
  assert.match(facts.global.configs[1].sha256, /^[a-f0-9]{64}$/);
});

test('facts: unreadable global OpenCode configuration is reported unknown', (t) => {
  const root = temp(t), home = path.join(root, 'home'), project = path.join(root, 'project');
  fs.mkdirSync(path.join(home, '.config/opencode'), { recursive: true });
  fs.mkdirSync(path.join(project, '.nitm'), { recursive: true });
  fs.writeFileSync(path.join(project, '.nitm/toolkit.json'), '{"mode":"global","only":["opencode"]}');
  fs.writeFileSync(path.join(home, '.config/opencode/opencode.jsonc'), '{bad');
  const script = 'console.log(JSON.stringify(require(process.argv[1]).setupFacts(process.argv[2], {env:"opencode"})))';
  const run = childProcess.spawnSync(process.execPath, ['-e', script, path.join(__dirname, '../bin/doctor-facts.js'), project], {
    encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') },
  });
  assert.equal(run.status, 0, run.stderr);
  const facts = JSON.parse(run.stdout);
  assert.ok(facts.global.units.some((unit) => unit.key === 'opencode.jsonc' && unit.state === 'review'));
  assert.ok(!facts.commands.some((c) => c.scope === 'global' && c.name === 'nitm:factory'));
});
