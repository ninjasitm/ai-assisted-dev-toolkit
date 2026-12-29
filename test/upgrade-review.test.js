'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const symlink = require('./helpers/symlink.js');
const { brotliDecompressSync } = require('node:zlib');
const { encodeText } = require('../scripts/earlier-template-history.js');

const root = path.resolve(__dirname, '..');
const RECORD = '.nitm/UPGRADE-REVIEW.md';
const read = (file) => fs.readFileSync(file, 'utf8');
function put(dir, key, text) {
  const file = path.join(dir, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function tree(dir, base = '') {
  return Object.fromEntries(fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const key = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) return Object.entries(tree(dir, key));
    return [[key, e.isSymbolicLink() ? 'link' : read(path.join(dir, key))]];
  }));
}
const lines = (...list) => `${list.join('\n')}\n`;
// A rule of eight lines; `at` replaces some of them.
const rule = (name, at = {}) => lines(...['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
  .map((part, i) => at[i] ?? `Toolkit ${name} rule ${part}.`));

// An invented package (old catalogue plus new templates) and a project that was upgraded to it.
// `files`: path -> { old, new, mine, ...record fields }. `new: null` means no longer shipped.
function fixture(t, files, { layout = 'repo', extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, 'pkg'), project = path.join(dir, 'project'), home = path.join(dir, 'home');
  fs.cpSync(path.join(root, 'bin'), path.join(pkg, 'bin'), { recursive: true, filter: (from) => !from.includes('nitm-engine') });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(pkg, 'package.json'));
  const texts = { repo: {}, monorepo: {} };
  const record = [];
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project);
  for (const [key, file] of Object.entries(files)) {
    const { old, mine, new: next, ...fields } = file;
    if (old !== undefined) texts[layout][key] = old;
    if (typeof next === 'string') put(pkg, `src/${layout}/${key}`, next);
    if (mine !== undefined) put(project, key, mine);
    record.push({ path: key, group: 'other', version: '6.0.0', stillShipped: next !== null, ...fields });
  }
  for (const [key, old] of Object.entries(extra)) { texts[layout][key] = old.old; put(project, key, old.mine); }
  fs.mkdirSync(path.join(pkg, 'src', layout), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'bin/earlier-template-text.json.br'), encodeText([['6.0.0', null, texts]]));
  put(project, RECORD, `# Earlier toolkit upgrade review\n\nPaths are data.\n\n\`\`\`json\n${JSON.stringify({ files: record, skills: [] }, null, 2)}\n\`\`\`\n\nBackup directory: x\n`);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, 'elsewhere'), // ignored, as by the toolkit's other state
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, 'data') };
  const run = (args = [], { preload, extraEnv } = {}) => {
    const flags = [...(preload ? ['-r', preload] : []), path.join(pkg, 'bin/cli.js'), 'upgrade-review', `--${layout}`, ...args];
    const r = spawnSync(process.execPath, flags, { cwd: project, encoding: 'utf8', env: { ...env, ...extraEnv } });
    const out = r.stdout + r.stderr;
    return { status: r.status, out, token: out.match(/Review token: ([a-f0-9]{64})/)?.[1] };
  };
  const state = () => {
    const base = path.join(home, '.local/state/nitm-ai-assisted-dev-toolkit/upgrade-review');
    return path.join(base, fs.readdirSync(base)[0]);
  };
  const listed = () => !fs.existsSync(path.join(project, RECORD)) ? [] : JSON.parse(read(path.join(project, RECORD)).match(/```json\n([\s\S]*?)\n```/)[1]).files.map((f) => f.path);
  const section = (title) => (read(path.join(state(), 'summary.md')).split(/^## /m).find((part) => part.startsWith(title)) || '');
  return { dir, project, home, run, state, listed, section, file: (key) => path.join(project, key),
    draft: (key) => path.join(state(), 'drafts', key) };
}
// The lines listed beneath a path in one section.
const under = (text, file) => (text.split(`\n${file}:\n`)[1] || '').split(/\n(?!- )/)[0];
const merged = (name) => ({ old: rule(name), new: rule(name, { 7: `Release ${name} line.` }), mine: rule(name, { 0: `My ${name} line.` }) });


test('the text catalogue holds old template texts once each, without skills', {
  skip: process.platform === 'win32' && 'the release script runs on Linux and needs python3' }, () => {
  const { earlierSnapshot, encodeText } = require('../scripts/earlier-template-history.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-texts-'));
  const files = { 'repo/AGENTS.md': 'Same text\n', 'monorepo/AGENTS.md': 'Same text\n', 'repo/_gitignore': 'out/\n',
    'repo/.agents/skills/a/SKILL.md': 'skill\n' };
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, 'package/src', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  execFileSync('tar', ['-cf', 'a.tar', 'package'], { cwd: dir });
  const catalogue = JSON.parse(brotliDecompressSync(encodeText([earlierSnapshot(path.join(dir, 'a.tar'), '5.0.0')])));
  const repo = catalogue.versions['5.0.0'].repo;
  assert.deepEqual(Object.keys(repo).sort(), ['.gitignore', 'AGENTS.md']);
  assert.equal(catalogue.blobs[repo['AGENTS.md']], 'Same text\n');
  assert.equal(catalogue.versions['5.0.0'].monorepo['AGENTS.md'], repo['AGENTS.md']);
  assert.equal(Object.keys(catalogue.blobs).length, 2);
});

test('prepare drafts the merges outside the project and prints a token', (t) => {
  const f = fixture(t, {
    'AGENTS.md': merged('agents'),
    'CLAUDE.md': { old: rule('claude'), new: rule('claude'), mine: rule('claude', { 2: 'My own.' }) },
    'docs/gone.md': { old: 'x\n', new: null, mine: 'mine\n' },
  });
  const before = tree(f.project);
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  assert.ok(r.token, r.out);
  assert.deepEqual(tree(f.project), before);
  assert.equal(read(f.draft('AGENTS.md')), rule('agents', { 0: 'My agents line.', 7: 'Release agents line.' }));
  assert.match(f.section('Merged'), /AGENTS\.md/);
  assert.match(f.section('No change'), /^No change[^\n]*\(1\)\n/);
  assert.doesNotMatch(f.section('No change'), /CLAUDE\.md/);
  assert.match(f.section('Kept, not reviewed'), /docs\/gone\.md/);
  assert.match(read(path.join(f.state(), 'diffs/AGENTS.md.diff')), /\+Release agents line\./);
  assert.ok(r.out.includes(read(path.join(f.state(), 'summary.md')).trim().split('\n')[0]));
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.state()).mode & 0o077, 0);
});

test('conflicts give no token until their drafts are resolved; reruns keep the edits', (t) => {
  const f = fixture(t, { 'AGENTS.md': { old: rule('x'), new: rule('x', { 3: 'Release d.' }), mine: rule('x', { 3: 'My d.' }) },
    'CLAUDE.md': merged('claude') });
  let r = f.run();
  assert.equal(r.status, 1, r.out);
  assert.equal(r.token, undefined);
  assert.match(r.out, /conflict[^]*AGENTS\.md/i);
  fs.writeFileSync(f.draft('AGENTS.md'), rule('x', { 3: 'My d.' }));
  fs.appendFileSync(f.draft('CLAUDE.md'), 'Edited.\n');
  r = f.run();
  assert.equal(r.status, 0, r.out);
  assert.match(read(f.draft('CLAUDE.md')), /Edited\./);
  assert.equal(under(f.section('New release wording left out'), 'AGENTS.md').trim(), '- Release d.');
  fs.writeFileSync(f.file('CLAUDE.md'), rule('claude', { 0: 'Changed since.' }));
  r = f.run();
  assert.doesNotMatch(read(f.draft('CLAUDE.md')), /Edited\./);
});

test('every loss is listed once, with its files', (t) => {
  const file = () => ({ old: rule('s'), new: rule('s', { 5: 'Never push without approval.' }),
    mine: rule('s', { 1: 'Keep my secret safeguard.', 2: '' }) });
  const f = fixture(t, { '.claude/rules/testing.md': file(), '.github/instructions/testing.instructions.md': file() });
  f.run();
  for (const key of ['.claude/rules/testing.md', '.github/instructions/testing.instructions.md'])
    fs.writeFileSync(f.draft(key), rule('s'));
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  for (const [title, line] of [['Lines you wrote or filled in that the drafts drop', 'Keep my secret safeguard.'],
    ['Deleted toolkit lines that return', 'Toolkit s rule c.'], ['New release wording left out', 'Never push without approval.']]) {
    for (const key of ['.claude/rules/testing.md', '.github/instructions/testing.instructions.md'])
      assert.ok(under(f.section(title), key).includes(`- ${line}`), `${title}: ${f.section(title)}`);
    assert.equal(f.section(title).split('testing.instructions.md:').length, 2, 'the path once');
  }
});

test('placeholder values are inserted only when there is exactly one, from a telling line', (t) => {
  const f = fixture(t, {
    'AGENTS.md': {
      old: lines('Package manager: {{PM}}', 'Port: {{PORT}}', '- {{ITEM}}', '| Manager | {{TABLE}} |', 'mid', '| Manager | {{TABLE}} |', 'Framework: {{FW}}', 'end'),
      mine: lines('Package manager: pnpm', 'Port: 3000', '- a list entry', '| Manager | yarn |', 'mid', '| Manager | npm |', 'Framework: Nuxt', 'end'),
      new: lines('Package manager: {{PM}}', 'Port: {{PORT}}', '- {{ITEM}}', '| Manager | {{TABLE}} |', 'mid', '| Manager | {{TABLE}} |', 'Framework: {{FW}}', 'end', 'Install with {{PM}} on {{PORT}} using {{ITEM}} and {{TABLE}}.'),
    },
    'CLAUDE.md': { old: 'Dev port {{PORT}} here\n', new: 'Dev port {{PORT}} here\n', mine: 'Dev port 4000 here\n' },
  });
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  const draft = read(f.draft('AGENTS.md'));
  assert.match(draft, /^Install with pnpm on \{\{PORT\}\} using \{\{ITEM\}\} and \{\{TABLE\}\}\.$/m);
  assert.match(draft, /\| Manager \| yarn \|\nmid\n\| Manager \| npm \|/);
  assert.match(f.section('Values inserted'), /PM = pnpm \(from AGENTS\.md:1\)/);
  assert.match(f.section('Placeholders left unfilled'), /\{\{PORT\}\} in AGENTS\.md/);
  assert.doesNotMatch(r.out, /blank/i);
});

test('a mostly rewritten conflicting file is proposed as keep yours', (t) => {
  const f = fixture(t, { 'AGENTS.md': { old: rule('o'), new: rule('n'), mine: lines('All', 'my', 'own') } });
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  assert.match(f.section('Keep yours'), /AGENTS\.md/);
  assert.match(f.section('Keep yours'), /AGENTS\.md: your version stays; 8 new-release lines not taken; diff: diffs\/AGENTS\.md\.diff/);
  assert.doesNotMatch(read(path.join(f.state(), 'summary.md')), /Toolkit n rule/);
  assert.match(read(path.join(f.state(), 'diffs/AGENTS.md.diff')), /\+Toolkit n rule a\./);
  assert.equal(f.run(['--expect', f.run().token]).status, 0);
  assert.equal(read(f.file('AGENTS.md')), lines('All', 'my', 'own'));
  assert.deepEqual(f.listed(), []);
});

test('files that cannot be merged safely are left by hand, with the reason', (t) => {
  const g = path.join(os.tmpdir(), 'global.md');
  const f = fixture(t, {
    'AGENTS.md': { ...merged('m'), mine: 'one\r\ntwo\n' },
    'CLAUDE.md': { ...merged('b'), mine: Buffer.from([0xff, 0xfe, 0x0a]) },
    'a.json': { old: '{\n"a": 1,\n"b": 1,\n"c": 1,\n"d": 1\n}\n', new: '{\n"a": 1,\n"b": 1,\n"c": 1,\n"d": 2\n}\n', mine: '{\n"a": 2,,\n"b": 1,\n"c": 1,\n"d": 1\n}\n' },
    'docs/hard.md': merged('h'),
    'docs/old.md': { ...merged('v'), version: '1.2.3' },
    'docs\\win.md': { new: 'x\n' },
    // Windows can't hold a template file of this name, so there it can only be listed.
    'C:\\g\\x.md': process.platform === 'win32' ? {} : { new: 'x\n' },
    '../out.md': { new: 'x\n' },
    [g]: {},
  });
  fs.linkSync(f.file('docs/hard.md'), path.join(f.dir, 'second'));
  const before = tree(f.project);
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  const hand = f.section('By hand');
  for (const key of ['AGENTS.md: mixed line endings', 'CLAUDE.md: not UTF-8', 'a.json: merged JSON does not parse', 'docs/hard.md: link',
    'docs/old.md: unknown version', 'docs\\win.md', 'C:\\g\\x.md', '../out.md', g]) assert.ok(hand.includes(key), `${key}\n${hand}`);
  assert.equal(f.run(['--expect', r.token]).status, 0);
  assert.deepEqual(tree(f.project), before);
});

test('a symbolic link is never followed', (t) => {
  const f = fixture(t, { 'docs/a.md': merged('l') });
  const outside = path.join(f.dir, 'outside');
  fs.renameSync(f.file('docs'), outside);
  if (!symlink(t, outside, f.file('docs'), 'dir')) return;
  const before = tree(outside);
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  assert.match(f.section('By hand'), /docs\/a\.md: link/);
  f.run(['--expect', r.token]);
  assert.deepEqual(tree(outside), before);
});

test('CRLF files stay CRLF, in a monorepo too', (t) => {
  const crlf = (text) => text.replace(/\n/g, '\r\n');
  const f = fixture(t, { 'apps/AGENTS.md': { ...merged('w'), mine: crlf(merged('w').mine) } }, { layout: 'monorepo' });
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  fs.writeFileSync(f.draft('apps/AGENTS.md'), read(f.draft('apps/AGENTS.md')) + 'lf line\n');
  const again = f.run();
  assert.equal(f.run(['--expect', again.token]).status, 0);
  assert.equal(read(f.file('apps/AGENTS.md')), crlf(rule('w', { 0: 'My w line.', 7: 'Release w line.' }) + 'lf line\n'));
});

test('without git nothing happens', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('g') });
  const before = tree(f.project);
  const r = f.run([], { extraEnv: { PATH: f.dir } });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /needs git/i);
  assert.deepEqual(tree(f.project), before);
});

test('apply writes, backs up, keeps the mode and clears the entries', (t) => {
  const f = fixture(t, {
    'AGENTS.md': merged('a'),
    'CLAUDE.md': { old: rule('c'), new: rule('c'), mine: rule('c', { 2: 'My own.' }) },
    'docs/gone.md': { old: 'x\n', new: null, mine: 'mine\n' },
    'docs/held.md': merged('held'),
    'docs/kept.md': merged('kept'),
  });
  fs.chmodSync(f.file('AGENTS.md'), 0o755);
  const before = tree(f.project);
  const { token } = f.run();
  const r = f.run(['--expect', token, '--skip-path', 'docs/held.md', '--keep', 'docs/kept.md']);
  assert.equal(r.status, 0, r.out);
  assert.equal(read(f.file('AGENTS.md')), rule('a', { 0: 'My a line.', 7: 'Release a line.' }));
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.file('AGENTS.md')).mode & 0o777, 0o755);
  for (const key of ['CLAUDE.md', 'docs/gone.md', 'docs/held.md', 'docs/kept.md']) assert.equal(read(f.file(key)), before[key], key);
  assert.deepEqual(f.listed(), ['docs/gone.md', 'docs/held.md']);
  assert.match(read(f.file(RECORD)), /Backup directory: x/);
  assert.equal(read(f.file('.nitm/backups/.gitignore')), '*\n');
  execFileSync('git', ['init', '-q', f.project]);
  execFileSync('git', ['-C', f.project, 'add', '-A']);
  assert.doesNotMatch(execFileSync('git', ['-C', f.project, 'ls-files'], { encoding: 'utf8' }), /\.nitm\/backups/);
  const [backup] = fs.readdirSync(f.file('.nitm/backups')).filter((name) => name !== '.gitignore');
  assert.match(backup, /^upgrade-review-/);
  assert.equal(read(f.file(`.nitm/backups/${backup}/AGENTS.md`)), before['AGENTS.md']);
  assert.equal(f.run(['--expect', token, '--skip-path', 'docs/held.md', '--keep', 'docs/kept.md']).status, 0);
});

test('anything changed since the review writes nothing', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a'), 'CLAUDE.md': merged('c') });
  const { token } = f.run();
  const refused = (args, why) => {
    const before = tree(f.project);
    const r = f.run(args);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, why);
    assert.deepEqual(tree(f.project), before);
  };
  refused(['--expect', 'f'.repeat(64)], /token/i);
  refused(['--expect', token, '--keep', 'docs/no.md'], /not on the list/);
  refused(['--expect', token, '--skip-path', 'AGENTS.md', '--keep', 'AGENTS.md'], /both/);
  const draft = read(f.draft('CLAUDE.md'));
  fs.appendFileSync(f.draft('CLAUDE.md'), 'x\n');
  refused(['--expect', token], /draft.*CLAUDE\.md/i);
  fs.writeFileSync(f.draft('CLAUDE.md'), draft);
  fs.appendFileSync(f.file('CLAUDE.md'), 'x\n');
  refused(['--expect', token], /CLAUDE\.md changed/);
});

test('a crash after any write resumes, and backups are never overwritten', (t) => {
  const files = { 'AGENTS.md': merged('a'), 'CLAUDE.md': merged('c') };
  for (let crash = 1; crash <= 5; crash++) {
    const f = fixture(t, files);
    const preload = path.join(f.dir, 'crash.js');
    // One clock for both runs, so the second wants the first one's backup folder.
    fs.writeFileSync(preload, `const fs = require('fs'); const rename = fs.renameSync; let n = 0;
Date.prototype.toISOString = () => '2030-01-02T03:04:05.000Z';
fs.renameSync = (...args) => { rename(...args); if (++n === Number(process.env.CRASH)) process.exit(9); };`);
    const { token } = f.run();
    assert.equal(f.run(['--expect', token], { preload, extraEnv: { CRASH: String(crash) } }).status, 9);
    const first = fs.existsSync(f.file('.nitm/backups')) ? tree(f.file('.nitm/backups')) : {};
    const r = f.run(['--expect', token], { preload });
    assert.equal(r.status, 0, `${crash}: ${r.out}`);
    for (const [key, file] of Object.entries(files))
      assert.equal(read(f.file(key)).split('\n')[7], file.new.split('\n')[7]);
    assert.deepEqual(f.listed(), []);
    const after = tree(f.file('.nitm/backups'));
    for (const [key, text] of Object.entries(first)) assert.equal(after[key], text, key);
  }
});

test('the shape of a real upgrade: 20 unchanged, 19 merged, 32 conflicts, a short summary', (t) => {
  const files = {};
  const harness = ['.claude/rules', '.cursor/rules', '.github/instructions', '.opencode/rules'];
  const key = (i) => `${harness[i % 4]}/topic-${Math.floor(i / 4)}.md`;
  for (let i = 0; i < 71; i++) {
    const name = `t${Math.floor(i / 4)}`;
    files[key(i)] = i < 20 ? { old: rule(name), new: rule(name), mine: rule(name, { 0: 'My line.' }) }
      : i < 39 ? merged(name)
        : { old: rule(name), new: rule(name, { 3: `Release ${name} d.` }), mine: rule(name, { 3: `My ${name} d.` }) };
  }
  const f = fixture(t, files);
  const r = f.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /32 drafts/);
  assert.match(f.section('No change'), /^No change[^\n]*\(20\)\n/);
  assert.match(f.section('Merged'), /^Merged \(19\)/);
  for (let i = 39; i < 71; i++) fs.writeFileSync(f.draft(key(i)), files[key(i)].mine);
  const done = f.run();
  assert.equal(done.status, 0, done.out);
  const summary = read(path.join(f.state(), 'summary.md'));
  assert.ok(summary.split(/\s+/).filter(Boolean).length <= 600, String(summary.split(/\s+/).length));
  for (let i = 39; i < 71; i++) assert.ok(summary.includes(`Release t${Math.floor(i / 4)} d.`));
});

test('nothing to decide is said, and a missing record is nothing to do', (t) => {
  const f = fixture(t, { 'CLAUDE.md': { old: rule('c'), new: rule('c'), mine: rule('c', { 2: 'My own.' }) } });
  const r = f.run();
  assert.match(r.out, /No decision is needed/);
  assert.equal(f.run(['--expect', r.token]).status, 0);
  assert.deepEqual(f.listed(), []);
  fs.rmSync(f.file(RECORD), { force: true });
  const none = f.run();
  assert.equal(none.status, 0, none.out);
  assert.match(none.out, /nothing to review/i);
});

test('the summary opens with the decision, losses first, files grouped by folder', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a'), '.claude/rules/one.md': merged('o'), '.claude/rules/two.md': merged('t'),
    'CLAUDE.md': { old: rule('c'), new: rule('c'), mine: rule('c', { 2: 'My own.' }) } });
  f.run();
  let summary = read(path.join(f.state(), 'summary.md'));
  assert.match(summary.split('## ')[0], /3 files change and 1 stays as it is\. No lines you wrote are dropped\./);
  assert.match(f.section('Merged'), /^- \.claude\/rules\/: one\.md, two\.md$/m);
  assert.match(summary, /Old toolkit lines removed: \d+ \(/);
  fs.writeFileSync(f.draft('AGENTS.md'), rule('a'));
  f.run();
  summary = read(path.join(f.state(), 'summary.md'));
  assert.match(summary.split('## ')[0], /1 line you wrote or filled in is dropped, listed directly below\./);
  assert.deepEqual(summary.match(/^## [^(\n]+/gm).map((h) => h.slice(3).trim()).slice(0, 3), ['Lines you wrote or filled in that the drafts drop', 'Deleted toolkit lines that return', 'New release wording left out: your version of that passage stays']);
  assert.ok(summary.indexOf('## New release wording') < summary.indexOf('## Merged'));
});

test('a value that would break the markdown around it is never inserted', (t) => {
  const settings = ['KEY', 'PIPE', 'LINK', 'TEXT', 'OK'].map((name) => `${name} setting: {{${name}}}`);
  const mine = ['KEY setting: `org/repo` (remote)', 'PIPE setting: a | b', 'LINK setting: not a url', 'TEXT setting: x] y', 'OK setting: fine'];
  const targets = ['Key `{{KEY}}`.', '| use | {{PIPE}} |', '[docs]({{LINK}})', '[{{TEXT}}](docs.md)', 'Use `{{OK}}`, [{{OK}}]({{OK}}) | {{OK}}.'];
  const f = fixture(t, { 'AGENTS.md': { old: lines(...settings), mine: lines(...mine), new: lines(...settings, ...targets) } });
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  const draft = read(f.draft('AGENTS.md'));
  for (const line of targets.slice(0, 4)) assert.ok(draft.includes(line), `${line}\n${draft}`);
  assert.ok(draft.includes('Use `fine`, [fine](fine) | fine.'), draft);
});

test('the private folder goes after a complete apply and stays after an incomplete one', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a'), 'CLAUDE.md': merged('c') });
  const { token } = f.run();
  const state = f.state();
  assert.ok(state.startsWith(path.join(f.home, '.local', 'state')), state);
  assert.equal(f.run(['--expect', token, '--skip-path', 'CLAUDE.md']).status, 0);
  assert.ok(fs.existsSync(path.join(state, 'drafts/CLAUDE.md')));
  assert.equal(f.run(['--expect', f.run().token]).status, 0);
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.readdirSync(f.file('.nitm/backups')).filter((name) => name !== '.gitignore').length, 2);
  const again = f.run(['--expect', token]);
  assert.equal(again.status, 0, again.out);
  assert.match(again.out, /nothing to apply/i);
  assert.equal(fs.existsSync(state), false);
});

test('a long inserted value is shortened in the summary, not in the draft', (t) => {
  const long = `A service that ${'does another thing and '.repeat(8)}ends here.`;
  const f = fixture(t, { 'AGENTS.md': { old: 'About: {{ABOUT}}\n', mine: `About: ${long}\n`, new: 'About: {{ABOUT}}\nAgain: {{ABOUT}}\n' } });
  f.run();
  assert.ok(read(f.draft('AGENTS.md')).includes(`Again: ${long}`));
  assert.match(f.section('Values inserted'), /ABOUT = A service that .{20,50}… \(from AGENTS\.md:1\)/);
});

test('--dry-run with --expect writes nothing', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  const { token } = f.run();
  const before = tree(f.project);
  const r = f.run(['--dry-run', '--expect', token]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /--dry-run/);
  assert.deepEqual(tree(f.project), before);
});

test('a changed record entry writes nothing', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a'), 'CLAUDE.md': merged('c') });
  const { token } = f.run();
  fs.writeFileSync(f.file(RECORD), read(f.file(RECORD)).replace('"version": "6.0.0"', '"version": "1.0.0"'));
  const before = tree(f.project);
  const r = f.run(['--expect', token]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /AGENTS\.md/);
  assert.deepEqual(tree(f.project), before);
});

test('the choices of the first apply hold for its token, also after an interruption', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a'), 'CLAUDE.md': merged('c'), 'docs/d.md': merged('d') });
  const preload = path.join(f.dir, 'crash.js');
  fs.writeFileSync(preload, `const fs = require('fs'); const rename = fs.renameSync; let n = 0;
fs.renameSync = (...args) => { rename(...args); if (++n === 2) process.exit(9); };`);
  const { token } = f.run();
  const choices = ['--expect', token, '--skip-path', 'CLAUDE.md', '--keep', 'docs/d.md'];
  assert.equal(f.run(choices, { preload }).status, 9);
  const before = tree(f.project);
  for (const other of [['--expect', token], ['--expect', token, '--skip-path', 'CLAUDE.md'], ['--expect', token, '--keep', 'docs/d.md']]) {
    const r = f.run(other);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /--skip-path CLAUDE\.md --keep docs\/d\.md/);
    assert.deepEqual(tree(f.project), before);
  }
  const r = f.run(choices);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(f.listed(), ['CLAUDE.md']);
  assert.equal(f.run(['--expect', token]).status, 1);
  assert.equal(read(f.file('CLAUDE.md')), merged('c').mine);
  const again = f.run();
  assert.equal(f.run(['--expect', again.token]).status, 0);
});

test('a line the user filled in, and any nonblank line, is listed when it disappears', (t) => {
  const f = fixture(t, {
    'docs/ports.md': { old: 'Listens on {{PORT}} only\n', new: 'Listens on {{PORT}} only\n', mine: 'Listens on 1234 only\n' },
    'AGENTS.md': { old: lines('Title', 'Port: {{PORT}}', 'a', 'b', 'c', 'end'), mine: lines('Title', 'Port: 1234', 'a', 'b', 'c', 'end'),
      new: lines('Title', 'a', 'b', 'c', 'end') },
    'CLAUDE.md': { old: rule('p'), new: rule('p', { 7: 'Release p line.' }), mine: rule('p', { 0: '```' }) },
  });
  f.run();
  fs.writeFileSync(f.draft('CLAUDE.md'), rule('p'));
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  assert.equal(under(f.section('Toolkit lines you had filled in'), 'AGENTS.md'), '- Port: 1234');
  assert.equal(under(f.section('Lines you wrote or filled in that the drafts drop'), 'CLAUDE.md'), '- ```');
  assert.doesNotMatch(r.out, /No lines you wrote are dropped/);
});

test('a failed write leaves a draft as it was, and unchanged drafts are not rewritten', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  assert.equal(f.run().status, 0);
  const whole = read(f.draft('AGENTS.md'));
  const preload = path.join(f.dir, 'full.js');
  fs.writeFileSync(preload, `const fs = require('fs'); const path = require('path'); const write = fs.writeFileSync;
fs.writeFileSync = (file, data, options) => {
  if (!String(file).includes(path.sep + 'drafts' + path.sep)) return write(file, data, options);
  write(file, data.slice(0, data.length >> 1), options);
  throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
};`);
  assert.equal(f.run([], { preload }).status, 0);
  assert.equal(read(f.draft('AGENTS.md')), whole);
  fs.writeFileSync(f.file('AGENTS.md'), rule('a', { 1: 'Another line of mine.' }));
  const r = f.run([], { preload });
  assert.equal(r.status, 1, r.out);
  assert.equal(r.token, undefined);
  assert.equal(read(f.draft('AGENTS.md')), whole);
  assert.deepEqual(fs.readdirSync(path.dirname(f.draft('AGENTS.md'))), ['AGENTS.md']);
  assert.equal(f.run().status, 0);
  assert.equal(read(f.draft('AGENTS.md')), rule('a', { 1: 'Another line of mine.', 7: 'Release a line.' }));
});

test('an ambiguous match inserts nothing anywhere', (t) => {
  const f = fixture(t, {
    'AGENTS.md': { old: lines('Name: {{NAME}}', 'end'), mine: lines('Name: {{NAME}}', 'Name: example', 'end'),
      new: lines('Name: {{NAME}}', 'end', 'Use {{NAME}}') },
    // Elsewhere the name is clear, but the project also shows another one.
    'CLAUDE.md': { old: 'Name: {{NAME}}\n', mine: 'Name: other\n', new: 'Name: {{NAME}}\n' },
  });
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  assert.match(read(f.draft('AGENTS.md')), /^Use \{\{NAME\}\}$/m);
});

test('a damaged archive is named, with what to do', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  const archive = path.join(f.dir, 'pkg/bin/earlier-template-text.json.br');
  fs.writeFileSync(archive, fs.readFileSync(archive).subarray(0, 20));
  const before = tree(f.project);
  const r = f.run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /earlier-template-text\.json\.br[^]*reinstall/i);
  assert.deepEqual(tree(f.project), before);
});

test('lines the agent wrote into a draft are listed', (t) => {
  const f = fixture(t, { 'AGENTS.md': { old: rule('a'), new: rule('a', { 7: 'Use {{FRAMEWORK}} here.' }), mine: rule('a', { 0: 'My a line.' }) } });
  f.run();
  fs.writeFileSync(f.draft('AGENTS.md'), rule('a', { 0: 'My a line.', 7: 'Use Nuxt here.' }));
  const r = f.run();
  assert.equal(under(f.section('Lines your agent wrote'), 'AGENTS.md'), '- Use Nuxt here.');
  assert.doesNotMatch(f.section('Lines your agent wrote'), /My a line|Toolkit/);
  assert.equal(f.run(['--expect', r.token]).status, 0);
});

test('a held file keeps its resolved draft when values elsewhere have changed', (t) => {
  const f = fixture(t, {
    'AGENTS.md': { old: 'Manager: {{PM}}\n', mine: 'Manager: pnpm\n', new: 'Manager: {{PM}}\n' },
    'docs/held.md': { old: rule('h'), new: rule('h', { 3: 'Release d with {{PM}}.' }), mine: rule('h', { 3: 'My d.' }) },
  });
  f.run();
  const resolved = rule('h', { 3: 'My d, kept with pnpm.' });
  fs.writeFileSync(f.draft('docs/held.md'), resolved);
  assert.equal(f.run(['--expect', f.run().token, '--skip-path', 'docs/held.md']).status, 0);
  fs.writeFileSync(f.file('AGENTS.md'), 'Manager: yarn\n');
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  assert.equal(read(f.draft('docs/held.md')), resolved);
});

test('a conflict resolved to the user\'s side is not "no change"', (t) => {
  const f = fixture(t, { 'AGENTS.md': { old: rule('x'), new: rule('x', { 3: 'Release d.' }), mine: rule('x', { 3: 'My d.' }) } });
  f.run();
  fs.writeFileSync(f.draft('AGENTS.md'), rule('x', { 3: 'My d.' }));
  const r = f.run();
  assert.doesNotMatch(r.out, /No decision is needed/);
  assert.equal(f.section('No change'), '');
  assert.match(f.section('Your version stays'), /AGENTS\.md/);
  assert.match(f.section('New release wording left out'), /Release d\./);
  assert.equal(f.run(['--expect', r.token]).status, 0);
  assert.equal(read(f.file('AGENTS.md')), rule('x', { 3: 'My d.' }));
});

test('left-out wording: headings are listed like any other line, list dashes dropped', (t) => {
  const f = fixture(t, { 'AGENTS.md': { old: rule('t'), mine: rule('t', { 7: 'My end.' }),
    new: rule('t', { 7: '## Encrypt all backups\n## Harness Notes\n- Run the tests first.' }) } });
  f.run();
  fs.writeFileSync(f.draft('AGENTS.md'), rule('t', { 7: 'My end.' }));
  f.run();
  assert.equal(under(f.section('New release wording left out: your version of that passage stays (3)'), 'AGENTS.md').trim(),
    '- ## Encrypt all backups\n- ## Harness Notes\n- Run the tests first.');
});

test('the list goes once nothing is left on it, with a copy in the backups; kept files are explained', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a'), 'docs/gone.md': { old: 'x\n', new: null, mine: 'mine\n' } });
  const { token } = f.run();
  assert.match(f.section('Kept, not reviewed'), /Approving keeps these[^\n]*old command file[^\n]*new one/);
  const record = read(f.file(RECORD));
  assert.equal(f.run(['--expect', token, '--keep', 'docs/gone.md']).status, 0);
  assert.equal(fs.existsSync(f.file(RECORD)), false);
  const [backup] = fs.readdirSync(f.file('.nitm/backups')).filter((name) => name !== '.gitignore');
  assert.equal(read(f.file(`.nitm/backups/${backup}/.nitm/UPGRADE-REVIEW.md`)), record);
});

test('listed skills keep the list after the last file', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  fs.writeFileSync(f.file(RECORD), read(f.file(RECORD)).replace('"skills": []', '"skills": [{ "path": ".agents/skills/a/SKILL.md" }]'));
  const { token } = f.run();
  assert.equal(f.run(['--expect', token]).status, 0);
  assert.deepEqual(f.listed(), []);
  assert.match(read(f.file(RECORD)), /SKILL\.md/);
});

test('filled-in toolkit lines and lines you wrote are counted and listed apart', (t) => {
  const old = lines('Port: {{PORT}}', 'Manager: {{PM}}', 'a', 'b', 'c', 'Host: {{HOST}}', 'd', 'e', 'f', 'Team: {{TEAM}}', 'end');
  const next = lines('a', 'b', 'c', 'd', 'e', 'f', 'Manager is {{PM}}.', 'end');
  const elsewhere = lines('Also port {{PORT}}', 'Also manager {{PM}}');
  const f = fixture(t, { 'docs/more.md': { old: elsewhere, new: elsewhere, mine: lines('Also port 1234', 'Also manager pnpm') },
    'AGENTS.md': { old, new: next,
    mine: lines('Port: 1234', 'Manager: pnpm', 'a', 'b', 'c', 'Dev host: box', 'd', 'e', 'f', 'Team: blue and never deploy on a Friday', 'end') } });
  f.run();
  fs.writeFileSync(f.draft('AGENTS.md'), next.replace('{{PM}}', 'pnpm'));
  const r = f.run();
  assert.equal(r.status, 0, r.out);
  const summary = read(path.join(f.state(), 'summary.md'));
  assert.match(summary.split('## ')[0], /2 lines you wrote or filled in are dropped, listed directly below\. 2 toolkit lines you had filled in are removed or reworded by the release\./);
  // Edited wording, or more than a value added: the user's own.
  assert.equal(under(f.section('Lines you wrote or filled in that the drafts drop'), 'AGENTS.md'), '- Dev host: box\n- Team: blue and never deploy on a Friday');
  const filled = f.section('Toolkit lines you had filled in, removed or reworded by the release (2)');
  const [gone, still] = filled.split('Their value still appears in the file:');
  assert.match(gone, /value no longer appears[^\n]*\nAGENTS\.md:\n- Port: 1234$/m);
  assert.equal(under(still, 'AGENTS.md').trim(), '- Manager: pnpm');
  assert.ok(summary.indexOf('## Lines you wrote or filled in') < summary.indexOf('## Toolkit lines you had filled'));
});

test('a new review ends the old token, also when nothing changed', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a'), 'CLAUDE.md': merged('c') });
  const first = f.run().token;
  assert.equal(f.run(['--expect', first, '--skip-path', 'AGENTS.md', '--skip-path', 'CLAUDE.md']).status, 0);
  const second = f.run().token;
  assert.notEqual(second, first);
  const before = tree(f.project);
  const r = f.run(['--expect', first]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /token[^\n]*earlier/i);
  assert.deepEqual(tree(f.project), before);
});

test('every extra copy of a line in a draft is listed', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  f.run();
  fs.appendFileSync(f.draft('AGENTS.md'), 'Toolkit a rule b.\n');
  f.run();
  assert.equal(under(f.section('Lines your agent wrote (1)'), 'AGENTS.md').trim(), '- Toolkit a rule b.');
});

test('a new release is merged even where the file already equals the last draft', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  f.run();
  fs.copyFileSync(f.draft('AGENTS.md'), f.file('AGENTS.md'));
  put(path.join(f.dir, 'pkg'), 'src/repo/AGENTS.md', rule('a', { 3: 'Newer release line.', 7: 'Release a line.' }));
  assert.equal(f.run().status, 0);
  assert.match(read(f.draft('AGENTS.md')), /Newer release line\./);
});

test('a value seen in one place only is not taken for a filled-in toolkit line', (t) => {
  const f = fixture(t, { 'AGENTS.md': { old: lines('Run: {{CMD}}', 'a', 'b'), new: lines('a', 'b'),
    mine: lines('Run: tests before deployment', 'a', 'b') } });
  const r = f.run();
  assert.equal(under(f.section('Lines you wrote or filled in that the drafts drop'), 'AGENTS.md').trim(), '- Run: tests before deployment', r.out);
  assert.equal(f.section('Toolkit lines you had filled in'), '');
});

test('the list as it was is in the backups, also after a crash at any point', (t) => {
  for (let crash = 1; crash <= 5; crash++) {
    const f = fixture(t, { 'AGENTS.md': merged('a'), 'CLAUDE.md': merged('c') });
    const preload = path.join(f.dir, 'crash.js');
    fs.writeFileSync(preload, `const fs = require('fs'); const rename = fs.renameSync; let n = 0;
fs.renameSync = (...args) => { rename(...args); if (++n === ${crash}) process.exit(9); };`);
    const { token } = f.run();
    const record = read(f.file(RECORD));
    assert.equal(f.run(['--expect', token], { preload }).status, 9);
    assert.equal(f.run(['--expect', token]).status, 0);
    assert.equal(fs.existsSync(f.file(RECORD)), false);
    const copies = Object.entries(tree(f.file('.nitm/backups'))).filter(([key]) => key.endsWith('UPGRADE-REVIEW.md'));
    assert.ok(copies.some(([, text]) => text === record), `${crash}: ${copies.map(([key]) => key)}`);
  }
});

test('a line the new release still has, lost from the draft, is listed first', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  f.run();
  fs.writeFileSync(f.draft('AGENTS.md'), rule('a', { 0: 'My a line.', 1: '', 7: 'Release a line.' }));
  f.run();
  const summary = read(path.join(f.state(), 'summary.md'));
  assert.match(summary.split('## ')[0], /1 line the new release still has is lost from the drafts, listed first\./);
  assert.match(summary.match(/^## .*/m)[0], /^## Lines the new release still has, but the draft lost \(1\)$/);
  assert.equal(under(f.section('Lines the new release still has'), 'AGENTS.md').trim(), '- Toolkit a rule b.');
  assert.equal(summary.split('Toolkit a rule b.').length, 2);
  // The release's own change, and the old line the user had replaced; not the lost line.
  assert.match(summary, /Old toolkit lines removed: 2 /);
});

test('nothing that goes or arrives is left out of the summary', () => {
  const { summarize } = require('../bin/upgrade-review.js');
  let seed = 7;
  const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const pool = ['## Head', '- item', 'text', '```', 'Port: {{PORT}}', 'Port: 1', 'more', ''];
  const some = () => Array.from({ length: random(9) }, () => pool[random(pool.length)]);
  const shown = (line) => line.trim().replace(/^-\s+/, '');
  for (let run = 0; run < 3000; run++) {
    const template = some(), release = some(), mine = some(), draft = some();
    const fill = random(2) ? (line) => line.replace('{{PORT}}', '1') : (line) => line;
    const text = { template, mine, draft, old: template.map(fill), neu: release.map(fill) };
    const summary = summarize({ to: '7.0.0', layout: 'repo' }, [{ path: 'AGENTS.md', kind: 'merged', inserted: [],
      ...Object.fromEntries(Object.entries(text).map(([key, list]) => [key, list.join('\n')])) }],
    random(2) ? new Map([['PORT\u00001', new Set(['a', 'b'])]]) : new Map());
    const count = (list, line) => list.filter((other) => other.trim() && shown(other) === line).length;
    const listed = (titles, line) => summary.split(/^## /m).filter((part) => titles.test(part))
      .flatMap((part) => part.split('\n')).filter((row) => row === `- ${line}`).length;
    const at = `${run}: ${JSON.stringify(text)}\n${summary}`;
    let counted = 0;
    for (const line of new Set([...template, ...release, ...mine, ...draft].filter((l) => l.trim()).map((l) => shown(fill(l))).concat('Port: {{PORT}}'))) {
      const [t, o, n, m, d] = ['template', 'old', 'neu', 'mine', 'draft'].map((key) => count(text[key], line));
      const lost = listed(/^(Lines the new release|Lines you wrote|Toolkit lines you had|New release wording)/, line);
      const added = listed(/^(Deleted toolkit lines|Lines your agent)/, line);
      assert.ok(added >= d - Math.max(m, n), `added ${line} ${at}`);
      const gone = Math.max(0, m - d, n - d);
      // Only the old release's own text may be counted instead of listed.
      assert.ok(lost >= Math.min(m - d, m - t) && lost >= n - Math.max(o, t, d), `lost ${line} ${at}`);
      assert.ok(gone - lost <= Math.max(o, t), `counted ${line} ${at}`);
      counted += Math.max(0, gone - lost);
    }
    assert.equal(Number(summary.match(/Old toolkit lines removed: (\d+)/)[1]), counted, at);
  }
});

test('an empty list is removed only as an interrupted apply of this token would have left it', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  const { token } = f.run();
  const notes = read(f.file(RECORD)).replace(/"files": \[[\s\S]*?\n {2}\]/, '"files": []') + 'My own notes.\n';
  fs.writeFileSync(f.file(RECORD), notes);
  const r = f.run(['--expect', token]);
  assert.equal(r.status, 1, r.out);
  assert.equal(read(f.file(RECORD)), notes);
});

test('a new prepare keeps what an apply interrupted after its last entry needs', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a') });
  const preload = path.join(f.dir, 'crash.js');
  // Renames: the choices, the file, the list.
  fs.writeFileSync(preload, `const fs = require('fs'); const rename = fs.renameSync; let n = 0;
fs.renameSync = (...args) => { rename(...args); if (++n === 3) process.exit(9); };`);
  const { token } = f.run();
  assert.equal(f.run(['--expect', token], { preload }).status, 9);
  assert.equal(f.run().status, 0);
  assert.equal(f.run(['--expect', token]).status, 0);
  assert.equal(fs.existsSync(f.file(RECORD)), false);
});
