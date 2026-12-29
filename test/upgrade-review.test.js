'use strict';

require('./helpers/tmp-clean.js');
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
  const listed = () => JSON.parse(read(path.join(project, RECORD)).match(/```json\n([\s\S]*?)\n```/)[1]).files.map((f) => f.path);
  const section = (title) => (read(path.join(state(), 'summary.md')).split(/^## /m).find((part) => part.startsWith(title)) || '');
  return { dir, project, home, run, state, listed, section, file: (key) => path.join(project, key),
    draft: (key) => path.join(state(), 'drafts', key) };
}
const merged = (name) => ({ old: rule(name), new: rule(name, { 7: `Release ${name} line.` }), mine: rule(name, { 0: `My ${name} line.` }) });


test('the text catalogue holds old template texts once each, without skills', () => {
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
  assert.match(f.section('No change'), /CLAUDE\.md/);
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
  assert.match(f.section('New-release lines not taken'), /Release d\..*AGENTS\.md/);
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
  const both = /\.claude\/rules\/testing\.md, \.github\/instructions\/testing\.instructions\.md/;
  for (const [title, line] of [['Your lines the drafts drop', 'Keep my secret safeguard.'],
    ['Deleted toolkit lines that return', 'Toolkit s rule c.'], ['New-release lines not taken', 'Never push without approval.']]) {
    const found = f.section(title).split('\n').filter((l) => l.includes(line));
    assert.equal(found.length, 1, `${title}: ${f.section(title)}`);
    assert.match(found[0], both);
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
    'C:\\g\\x.md': { new: 'x\n' },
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
  const [backup] = fs.readdirSync(f.file('.nitm/backups'));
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
  for (let crash = 1; crash <= 4; crash++) {
    const f = fixture(t, files);
    const preload = path.join(f.dir, 'crash.js');
    // One clock for both runs, so the second wants the first one's backup folder.
    fs.writeFileSync(preload, `const fs = require('fs'); const rename = fs.renameSync; let n = 0;
Date.prototype.toISOString = () => '2030-01-02T03:04:05.000Z';
fs.renameSync = (...args) => { rename(...args); if (++n === Number(process.env.CRASH)) process.exit(9); };`);
    const { token } = f.run();
    assert.equal(f.run(['--expect', token], { preload, extraEnv: { CRASH: String(crash) } }).status, 9);
    const first = tree(f.file('.nitm/backups'));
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
  fs.unlinkSync(f.file(RECORD));
  const none = f.run();
  assert.equal(none.status, 0, none.out);
  assert.match(none.out, /nothing to review/i);
});

test('the summary opens with the decision, losses first, files grouped by folder', (t) => {
  const f = fixture(t, { 'AGENTS.md': merged('a'), '.claude/rules/one.md': merged('o'), '.claude/rules/two.md': merged('t'),
    'CLAUDE.md': { old: rule('c'), new: rule('c'), mine: rule('c', { 2: 'My own.' }) } });
  f.run();
  let summary = read(path.join(f.state(), 'summary.md'));
  assert.match(summary.split('## ')[0], /3 files change and 1 stays as it is\. None of your lines are dropped\./);
  assert.match(f.section('Merged'), /^- \.claude\/rules\/: one\.md, two\.md$/m);
  assert.match(summary, /Old toolkit lines removed: \d+ \(/);
  fs.writeFileSync(f.draft('AGENTS.md'), rule('a'));
  f.run();
  summary = read(path.join(f.state(), 'summary.md'));
  assert.match(summary.split('## ')[0], /1 of your lines is dropped, listed directly below\./);
  assert.deepEqual(summary.match(/^## [^(\n]+/gm).map((h) => h.slice(3).trim()).slice(0, 3), ['Your lines the drafts drop', 'Deleted toolkit lines that return', 'New-release lines not taken']);
  assert.ok(summary.indexOf('## New-release') < summary.indexOf('## Merged'));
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
  assert.equal(f.run(['--expect', token]).status, 0);
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.readdirSync(f.file('.nitm/backups')).length, 2);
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
