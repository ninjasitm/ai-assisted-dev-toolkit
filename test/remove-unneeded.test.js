'use strict';

// Removing toolkit files a project doesn't need. Every project here is a throwaway one.

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const symlink = require('./helpers/symlink.js');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync: runChild } = require('node:child_process');
const spawnSync = (file, args, options) => {
  const result = runChild(file, args, { timeout: 90000, ...options });
  if (result.error?.code === 'ETIMEDOUT') throw result.error;
  return result;
};
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const cli = require('../bin/cli.js');
const { setupFacts } = require('../bin/doctor-facts.js');
const { remove } = require('../bin/remove-unneeded.js');
const { setupFactsLink } = require('../bin/setup-facts-link.js');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const posixOnly = { skip: process.platform === 'win32' && 'requires POSIX paths or signals' };
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

function quiet(fn) {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
}
function temp(t, name = 'remove-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 120_000 });
const at = (root, key) => path.join(root, ...key.split('/'));
const has = (root, key) => fs.existsSync(at(root, key));
function write(root, key, text) {
  fs.mkdirSync(path.dirname(at(root, key)), { recursive: true });
  fs.writeFileSync(at(root, key), text);
}
// Every harness installed, a package.json with no Prisma, Playwright or UI, and a GitHub origin.
function project(t, { flags = {}, origin = 'https://github.com/o/r.git' } = {}) {
  const root = temp(t);
  quiet(() => cli.cmdInstall(root, flags));
  write(root, 'package.json', '{"name":"throwaway"}\n');
  git(root, 'init', '-q');
  if (origin) git(root, 'remote', 'add', 'origin', origin);
  return root;
}
const unneeded = (root) => setupFacts(root).notRelevant;
const topic = (root, id) => unneeded(root).find((u) => u.id === id);
const pick = (root, ...ids) => unneeded(root).filter((u) => !ids.length || ids.includes(u.id)).map(({ id, digest }) => ({ id, digest }));
function everyFile(dir, base = dir, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) everyFile(full, base, out);
    else out[path.relative(base, full).split(path.sep).join('/')] = entry.isSymbolicLink() ? 'link' : sha(fs.readFileSync(full));
  }
  return out;
}
const PRISMA_RULE = '.claude/rules-snippets/prisma-migrations.md';

test('every unedited file of a topic goes, and nothing else changes', (t) => {
  const root = project(t);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'x');
  const listed = unneeded(root);
  assert.deepEqual(listed.map((u) => u.id), ['mcp', 'playwright', 'prisma', 'tracker:bitbucket', 'tracker:gitlab', 'tracker:jira', 'tracker:linear', 'ui']);
  for (const u of listed) {
    assert.match(u.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual([u.kept, u.untracked, u.unsure], [[], [], false], u.id);
    for (const file of u.files) assert.ok(has(root, file), file);
  }
  const before = everyFile(root);
  const index = fs.readFileSync(at(root, '.git/index'));
  const result = remove(root, pick(root));
  assert.deepEqual([result.changed, result.failed], [false, []]);
  const gone = new Set(listed.flatMap((u) => u.files));
  assert.deepEqual(everyFile(root), Object.fromEntries(Object.entries(before).filter(([file]) => !gone.has(file))));
  for (const dir of ['design-system', 'acli', 'glab-cli', 'bkt-cli', 'linear-cli']) assert.ok(!has(root, `.agents/skills/${dir}`), dir);
  assert.ok(has(root, '.agents/skills/gh-cli/SKILL.md'));
  assert.deepEqual(fs.readFileSync(at(root, '.git/index')), index);
  assert.deepEqual(unneeded(root), []);
  // Nothing was retired: patch leaves them out, and adds them again when the project needs them.
  quiet(() => cli.cmdPatch(root, {}));
  assert.ok(!has(root, PRISMA_RULE) && !has(root, '.mcp.json'));
  write(root, 'prisma/schema.prisma', 'datasource db {}\n');
  assert.ok(setupFacts(root).files.missing.includes(PRISMA_RULE));
  quiet(() => cli.cmdPatch(root, {}));
  assert.ok(has(root, PRISMA_RULE));
});

test('only this release’s templates vouch for a file, never the project’s manifest', (t) => {
  const root = project(t);
  const manifest = JSON.parse(fs.readFileSync(at(root, '.nitm/manifest.json'), 'utf8'));
  for (const file of ['.mcp.json', PRISMA_RULE]) {
    write(root, file, '{"mcpServers":{"mine":{}}}\n');
    manifest.files[file] = sha('{"mcpServers":{"mine":{}}}\n');
  }
  write(root, '.nitm/manifest.json', JSON.stringify(manifest));
  assert.equal(topic(root, 'prisma'), undefined);
  assert.deepEqual([topic(root, 'mcp').files, topic(root, 'mcp').kept], [['.cursor/mcp.json', '.vscode/mcp.json'], ['.mcp.json']]);
  remove(root, pick(root));
  assert.ok(has(root, '.mcp.json') && has(root, PRISMA_RULE));
});

test('an edited, linked or added file keeps its whole unit', (t) => {
  const changes = {
    edited: (root) => fs.appendFileSync(at(root, PRISMA_RULE), 'mine\n'),
    symlinked: (root) => { fs.unlinkSync(at(root, PRISMA_RULE)); return symlink(t, at(root, 'AGENTS.md'), at(root, PRISMA_RULE)); },
    'hard-linked': (root) => fs.linkSync(at(root, PRISMA_RULE), at(root, 'other-name.md')),
    added: (root) => write(root, '.cursor/rules/prisma-migrations.local.mdc', 'mine\n'),
    'added in an app': (root) => write(root, 'apps/web/.claude/rules/prisma-migrations.md', 'see the root rules\n'),
    retired: (root) => write(root, '.nitm/retired.json', JSON.stringify({ retired: [{ path: PRISMA_RULE, reason: 'ours now', date: '2026-01-01' }] })),
  };
  for (const [name, change] of Object.entries(changes)) {
    const root = project(t);
    if (change(root) === false) return;
    const before = everyFile(root);
    assert.equal(topic(root, 'prisma'), undefined, name);
    const digest = '0'.repeat(64);
    assert.equal(remove(root, [{ id: 'prisma', digest }]).changed, true, name);
    assert.deepEqual(everyFile(root), before, name);
  }
});

test('a kept unit is named beside the units that can go', (t) => {
  const root = project(t);
  fs.appendFileSync(at(root, '.claude/rules/ui-accessibility.md'), 'mine\n');
  write(root, '.agents/skills/acli/notes.md', 'mine\n');
  fs.appendFileSync(at(root, '.mcp.json'), '\n');
  const ui = topic(root, 'ui');
  assert.deepEqual(ui.kept, ['.claude/rules/ui-accessibility.md']);
  assert.ok(ui.files.includes('.claude/rules/component-structure.md') && ui.files.includes('.agents/skills/design-system/SKILL.md'));
  assert.ok(!ui.files.some((f) => f.includes('ui-accessibility')));
  assert.equal(topic(root, 'tracker:jira'), undefined);
  assert.deepEqual(topic(root, 'mcp').files, ['.cursor/mcp.json', '.vscode/mcp.json']);
  assert.deepEqual(topic(root, 'mcp').kept, ['.mcp.json']);
  remove(root, pick(root));
  for (const file of ['.claude/rules/ui-accessibility.md', '.claude/rules-snippets/ui-accessibility.md', '.agents/skills/acli/SKILL.md', '.agents/skills/acli/notes.md', '.mcp.json']) assert.ok(has(root, file), file);
});

test('monorepo app copies belong to the unit', (t) => {
  const root = project(t, { flags: { monorepo: true } });
  const copy = 'apps/web/.claude/rules-snippets/prisma-migrations.md';
  write(root, copy, fs.readFileSync(at(root, PRISMA_RULE)));
  assert.ok(topic(root, 'prisma').files.includes(copy));
  fs.appendFileSync(at(root, copy), 'mine\n');
  assert.equal(topic(root, 'prisma'), undefined);
});

test('selection and the harness record never narrow the plan', (t) => {
  const root = project(t);
  write(root, '.nitm/toolkit.json', '{"exclude":["cursor"],"only":[]}');
  const manifest = JSON.parse(fs.readFileSync(at(root, '.nitm/manifest.json'), 'utf8'));
  write(root, '.nitm/manifest.json', JSON.stringify({ ...manifest, harnesses: ['claude'] }));
  assert.ok(topic(root, 'prisma').files.includes('.cursor/rules/prisma-migrations.mdc'));
  fs.appendFileSync(at(root, '.cursor/rules/prisma-migrations.mdc'), 'mine\n');
  assert.equal(topic(root, 'prisma'), undefined);
});

test('one changed topic stops the whole request, and a change at the last moment is caught', (t) => {
  const root = project(t);
  const asked = pick(root, 'prisma', 'playwright');
  fs.appendFileSync(at(root, PRISMA_RULE), 'mine\n');
  const before = everyFile(root);
  const result = remove(root, asked);
  assert.deepEqual([result.changed, result.removed, result.failed], [true, [], []]);
  assert.deepEqual(everyFile(root), before);
});

test('a failure halfway is reported by name', { skip: process.platform === 'win32' ? 'requires POSIX directory mode bits' : process.getuid?.() === 0 && 'root ignores directory mode bits' }, (t) => {
  const root = project(t);
  const asked = pick(root, 'prisma');
  const dir = at(root, '.cursor/rules');
  fs.chmodSync(dir, 0o555);
  let result;
  try { result = remove(root, asked); } finally { fs.chmodSync(dir, 0o755); }
  assert.deepEqual(result.failed, ['.cursor/rules/prisma-migrations.mdc']);
  assert.ok(result.removed.includes(PRISMA_RULE) && !has(root, PRISMA_RULE));
  assert.ok(has(root, '.cursor/rules/prisma-migrations.mdc'));
  assert.deepEqual(topic(root, 'prisma').files, ['.cursor/rules/prisma-migrations.mdc']);
});

test('global installs are never touched', (t) => {
  const root = project(t);
  const home = temp(t, 'remove-home-');
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  delete process.env.XDG_CONFIG_HOME;
  const text = fs.readFileSync(at(root, '.agents/skills/design-system/SKILL.md'));
  for (const file of ['.config/opencode/skills/design-system/SKILL.md', '.agents/skills/design-system/SKILL.md', '.claude/rules-snippets/prisma-migrations.md']) write(home, file, text);
  const before = everyFile(home);
  remove(root, pick(root));
  assert.deepEqual(everyFile(home), before);
  // A home folder is where global files live, even when it is a repository.
  git(home, 'init', '-q');
  write(home, PRISMA_RULE, fs.readFileSync(at(project(t), PRISMA_RULE)));
  assert.deepEqual(unneeded(home), []);
});

test('the origin host’s guide is never offered, and is relevant', (t) => {
  for (const [origin, mine] of [['git@github.com:o/r.git', 'gh-cli'], ['https://gitlab.example.org/o/r', 'glab-cli']]) {
    const root = project(t, { origin });
    write(root, '.nitm/retired.json', '{"trackers":["jira"]}');
    const ids = unneeded(root).map((u) => u.id);
    assert.ok(!unneeded(root).some((u) => u.files.includes(`.agents/skills/${mine}/SKILL.md`)), mine);
    assert.ok(ids.includes('tracker:linear') && !ids.includes('tracker:jira'));
    fs.rmSync(at(root, `.agents/skills/${mine}`), { recursive: true });
    assert.ok(setupFacts(root).files.missing.includes(`.agents/skills/${mine}/SKILL.md`));
    quiet(() => cli.cmdPatch(root, {}));
    assert.ok(has(root, `.agents/skills/${mine}/SKILL.md`));
  }
  // An origin this reader can't work out names no host, so no host's guide is offered.
  const root = project(t);
  write(root, '.nitm/retired.json', '{"trackers":["jira"]}');
  fs.appendFileSync(at(root, '.git/config'), '[url "https://github.com/"]\n\tinsteadOf = gh:\n');
  assert.ok(!unneeded(root).some((u) => ['tracker:github', 'tracker:gitlab', 'tracker:bitbucket'].includes(u.id)));
});

const other = (root, file) => {
  const text = fs.readFileSync(at(root, file));
  fs.appendFileSync(at(root, file), 'staged, then undone\n');
  git(root, 'add', '--', file);
  fs.writeFileSync(at(root, file), text);
};

test('what Git can’t restore is named', (t) => {
  const root = project(t);
  assert.deepEqual(topic(root, 'prisma').untracked, topic(root, 'prisma').files);
  git(root, 'add', '-A');
  for (const version of ['2', '4']) {
    git(root, 'update-index', '--index-version', version);
    assert.deepEqual([topic(root, 'prisma').untracked, topic(root, 'prisma').unsure], [[], false], version);
  }
  other(root, PRISMA_RULE);
  assert.deepEqual(topic(root, 'prisma').untracked, [PRISMA_RULE]);
});

test('a split index is read, and an index that can’t be read says so', (t) => {
  const root = project(t);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'x');
  git(root, 'config', 'splitIndex.maxPercentChange', '100');
  for (const version of ['2', '4']) {
    git(root, 'update-index', '--index-version', version);
    git(root, 'update-index', '--split-index');
    assert.deepEqual([topic(root, 'prisma').untracked, topic(root, 'prisma').unsure], [[], false], version);
  }
  // Entries replaced, deleted and added on top of the shared index.
  other(root, PRISMA_RULE);
  git(root, 'rm', '-q', '--cached', '.cursor/rules/prisma-migrations.mdc');
  write(root, 'new.txt', 'x\n');
  git(root, 'add', 'new.txt');
  assert.ok(fs.readdirSync(at(root, '.git')).some((name) => name.startsWith('sharedindex.')));
  assert.deepEqual([topic(root, 'prisma').untracked, topic(root, 'prisma').unsure], [['.claude/rules-snippets/prisma-migrations.md', '.cursor/rules/prisma-migrations.mdc'].sort(), false]);
  // Damaged, cut short, or with a required part nobody here knows: no guess either way.
  git(root, 'update-index', '--no-split-index');
  const index = fs.readFileSync(at(root, '.git/index'));
  const body = index.subarray(0, index.length - 20);
  const extended = Buffer.concat([body, Buffer.from('zzzz\0\0\0\0', 'latin1')]);
  const broken = [index.subarray(0, 200), Buffer.concat([body, Buffer.alloc(20, 1)]),
    Buffer.concat([extended, crypto.createHash('sha1').update(extended).digest()]), Buffer.from('nonsense')];
  for (const [n, bytes] of broken.entries()) {
    fs.writeFileSync(at(root, '.git/index'), bytes);
    assert.deepEqual([topic(root, 'prisma').untracked, topic(root, 'prisma').unsure], [[], true], String(n));
  }
});

test('unstaging after the preview withdraws the authorisation', (t) => {
  const root = project(t);
  git(root, 'add', '-A');
  const asked = pick(root, 'prisma');
  git(root, 'rm', '-q', '--cached', PRISMA_RULE);
  assert.equal(remove(root, asked).changed, true);
  assert.ok(has(root, PRISMA_RULE));
});

test('a nested repository, submodule or worktree anywhere above a file keeps it', (t) => {
  for (const make of [
    (root) => git(at(root, '.claude'), 'init', '-q'),
    (root) => write(root, '.claude/.git', 'gitdir: ../elsewhere\n'),
    (root) => git(at(root, '.claude/rules-snippets'), 'init', '-q'),
  ]) {
    const root = project(t);
    make(root);
    const mine = () => Object.fromEntries(Object.entries(everyFile(at(root, '.claude'))));
    const before = mine();
    remove(root, pick(root));
    assert.ok(has(root, PRISMA_RULE) && has(root, '.claude/rules/prisma-migrations.md'));
    for (const file of Object.keys(before).filter((f) => f.startsWith('rules-snippets/'))) assert.ok(has(root, `.claude/${file}`), file);
    assert.equal(topic(root, 'prisma'), undefined);
  }
});

test('a global folder that links into the project is left alone', (t) => {
  const root = project(t);
  const home = temp(t, 'remove-home-');
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.XDG_CONFIG_HOME;
  if (!symlink(t, at(root, '.claude'), at(home, '.claude'), 'dir')) return;
  write(home, '.agents/keep', '');
  if (!symlink(t, at(root, '.agents/skills'), at(home, '.agents/skills'), 'dir')) return;
  const before = [everyFile(at(root, '.claude')), everyFile(at(root, '.agents'))];
  remove(root, pick(root));
  assert.deepEqual([everyFile(at(root, '.claude')), everyFile(at(root, '.agents'))], before);
});

// A folder mounted from outside, which needs a user namespace to make.
const canMount = process.platform === 'linux' && spawnSync('unshare', ['-rm', 'true']).status === 0;
test('nothing is removed through a mount, even one on the same device', { skip: !canMount && 'needs Linux user namespaces (unshare -rm)' }, (t) => {
  for (const mounted of ['.claude', '.claude/rules-snippets', PRISMA_RULE]) {
    const root = project(t);
    const outside = path.join(temp(t), 'external');
    fs.cpSync(at(root, mounted), outside, { recursive: true });
    const snapshot = () => (fs.statSync(outside).isFile() ? fs.readFileSync(outside, 'utf8') : everyFile(outside));
    const before = snapshot();
    const script = `const u = require(${JSON.stringify(path.join(__dirname, '..', 'bin', 'remove-unneeded.js'))});
      const topics = u.current(process.argv[1]).topics.map(({ id, digest }) => ({ id, digest }));
      process.stdout.write(JSON.stringify(u.remove(process.argv[1], topics)));`;
    const run = spawnSync('unshare', ['-rm', 'sh', '-c', 'mount --bind "$1" "$2" && exec "$3" -e "$4" "$5"', 'sh',
      outside, at(root, mounted), process.execPath, script, root], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(snapshot(), before, mounted);
    assert.ok(!JSON.parse(run.stdout).removed.some((file) => file === mounted || file.startsWith(`${mounted}/`)), mounted);
  }
});

// Runs `act` once, just before (or after) the file is moved or deleted.
function atTheLastMoment(t, target, act, after = false) {
  const real = { renameSync: fs.renameSync, unlinkSync: fs.unlinkSync };
  let done = false;
  for (const name of Object.keys(real)) {
    fs[name] = (from, ...rest) => {
      if (done || from !== target) return real[name](from, ...rest);
      done = true;
      if (!after) act(real);
      const result = real[name](from, ...rest);
      if (after) act(real);
      return result;
    };
  }
  t.after(() => Object.assign(fs, real));
  return () => Object.assign(fs, real);
}
const holding = (root) => (has(root, '.nitm') ? fs.readdirSync(at(root, '.nitm')).filter((n) => n.startsWith('removing-')) : []);

test('a file replaced at the last moment is put back', (t) => {
  for (const [name, replace] of Object.entries({
    'saved over': (file) => fs.writeFileSync(file, 'my work\n'),
    'moved over': (file) => { fs.writeFileSync(`${file}.tmp`, 'my work\n'); fs.renameSync(`${file}.tmp`, file); },
  })) {
    const root = project(t);
    const asked = pick(root, 'prisma');
    const target = at(root, PRISMA_RULE);
    const restore = atTheLastMoment(t, target, () => replace(target));
    const result = remove(root, asked);
    restore();
    assert.equal(fs.existsSync(target) && fs.readFileSync(target, 'utf8'), 'my work\n', name);
    assert.deepEqual([result.failed, result.held], [[PRISMA_RULE], []], name);
    assert.deepEqual(holding(root), [], name);
  }
});

test('a write through an open handle, just after the check, keeps the file', (t) => {
  const root = project(t);
  const asked = pick(root, 'prisma');
  const real = fs.readFileSync;
  let done = false;
  fs.readFileSync = (file, ...rest) => {
    const bytes = real(file, ...rest);
    if (!done && typeof file === 'string' && file.includes('removing-') && file.endsWith(path.join('rules-snippets', 'prisma-migrations.md'))) {
      done = true;
      fs.appendFileSync(file, 'my work\n');
    }
    return bytes;
  };
  t.after(() => { fs.readFileSync = real; });
  const result = remove(root, asked);
  fs.readFileSync = real;
  assert.ok(done);
  assert.match(fs.readFileSync(at(root, PRISMA_RULE), 'utf8'), /my work\n$/);
  assert.deepEqual([result.failed, result.held], [[PRISMA_RULE], []]);
});

test('a holding folder swapped for a link receives nothing', (t) => {
  const root = project(t);
  const outside = temp(t);
  const asked = pick(root, 'prisma');
  const before = fs.readFileSync(at(root, PRISMA_RULE), 'utf8');
  const real = fs.mkdirSync;
  let refused = false;
  fs.mkdirSync = (dir, options) => {
    const folder = typeof dir === 'string' && /^(.*removing-[^\\/]+)[\\/]/.exec(dir)?.[1];
    if (folder && !fs.lstatSync(folder).isSymbolicLink()) {
      fs.rmdirSync(folder);
      refused = !symlink(t, outside, folder, 'dir');
    }
    return real(dir, options);
  };
  t.after(() => { fs.mkdirSync = real; });
  const result = remove(root, asked);
  fs.mkdirSync = real;
  if (refused) return;
  assert.equal(fs.readFileSync(at(root, PRISMA_RULE), 'utf8'), before);
  assert.ok(result.failed.includes(PRISMA_RULE));
  assert.ok(!JSON.stringify(everyFile(outside)).includes('.md'));
});

test('what can’t be put back stays where it is said to be', (t) => {
  const root = project(t);
  const asked = pick(root, 'prisma');
  const target = at(root, PRISMA_RULE);
  let restore = atTheLastMoment(t, target, () => fs.writeFileSync(target, 'first\n'));
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (from === target) fs.writeFileSync(target, 'second\n');
  };
  const result = remove(root, asked);
  fs.renameSync = rename;
  restore();
  assert.equal(fs.readFileSync(target, 'utf8'), 'second\n');
  assert.equal(result.held.length, 1);
  assert.match(result.held[0], /^\.nitm\/removing-[^/]+\/\.claude\/rules-snippets\/prisma-migrations\.md$/);
  assert.equal(fs.readFileSync(at(root, result.held[0]), 'utf8'), 'first\n');
});

test('a removal cut off halfway leaves the file findable, and the next run says where', posixOnly, (t) => {
  const root = project(t);
  const script = `const fs = require('fs'); const u = require(${JSON.stringify(path.join(__dirname, '..', 'bin', 'remove-unneeded.js'))});
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => { rename(from, to); if (from.endsWith('prisma-migrations.md') && from.includes('rules-snippets')) process.kill(process.pid, 'SIGKILL'); };
    const root = process.argv[1];
    u.remove(root, u.current(root).topics.filter((t) => t.id === 'prisma').map(({ id, digest }) => ({ id, digest })));`;
  const interrupted = spawnSync(process.execPath, ['-e', script, root]);
  assert.ifError(interrupted.error);
  if (process.platform === 'win32') assert.notEqual(interrupted.status, 0);
  else assert.equal(interrupted.signal, 'SIGKILL');
  assert.ok(!has(root, PRISMA_RULE));
  const [folder] = holding(root);
  const at_ = `.nitm/${folder}/${PRISMA_RULE}`;
  assert.ok(has(root, at_));
  assert.deepEqual(setupFacts(root).files.left, [at_]);
  assert.ok(run(root, '--dry-run').stdout.includes(at_));
  assert.ok(spawnSync(process.execPath, [CLI, 'doctor'], { cwd: root, encoding: 'utf8' }).stdout.includes(at_));
  assert.ok(has(root, at_));
});

test('a linked folder is never followed', (t) => {
  const root = project(t);
  const outside = temp(t);
  fs.cpSync(at(root, '.cursor'), path.join(outside, '.cursor'), { recursive: true });
  fs.rmSync(at(root, '.cursor'), { recursive: true });
  if (!symlink(t, path.join(outside, '.cursor'), at(root, '.cursor'), 'dir')) return;
  const before = everyFile(outside);
  remove(root, pick(root));
  assert.deepEqual(everyFile(outside), before);
  assert.equal(topic(root, 'prisma'), undefined);
});

const run = (cwd, ...args) => spawnSync(process.execPath, [CLI, 'remove-unneeded', ...args], { cwd, encoding: 'utf8', input: 'y\n' });

test('cli: a preview, then only its token removes; nothing is asked without a terminal', (t) => {
  const root = project(t);
  const before = everyFile(root);
  const preview = run(root, 'prisma', '--dry-run');
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.ok(preview.stdout.includes(PRISMA_RULE));
  const token = /Review token: ([0-9a-f]{64})/.exec(preview.stdout)[1];
  for (const args of [['prisma'], ['prisma', '--expect', '0'.repeat(64)], ['--expect', token], ['nothing-like-this', '--dry-run'], ['prisma', '--force'], ['prisma', '--dry-run', '--expect', token]]) {
    const refused = run(root, ...args);
    assert.equal(refused.status, 1, args.join(' ') + refused.stdout);
    assert.deepEqual(everyFile(root), before, args.join(' '));
  }
  const applied = run(root, 'prisma', '--expect', token);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.ok(!has(root, PRISMA_RULE) && has(root, '.mcp.json'));
  assert.match(run(root, 'prisma', '--dry-run').stdout, /Nothing to remove/);
});

test('cli: the preview marks what Git can’t restore and lists the edited files that stay', (t) => {
  const root = project(t);
  write(root, '.mcp.json', '{"mcpServers":{"mine":{}}}\n');
  const { stdout } = run(root, 'mcp', '--dry-run');
  assert.match(stdout, /- \.cursor\/mcp\.json \[Not in Git\]\n\s+- \.vscode\/mcp\.json \[Not in Git\]\n/);
  assert.match(stdout, /Edited files stay:\n\s+- \.mcp\.json\n/);
  assert.match(stdout, /Git can’t restore these files\./);
  git(root, 'add', '--', '.cursor/mcp.json');
  const mixed = run(root, 'mcp', '--dry-run').stdout;
  assert.doesNotMatch(mixed, /\.cursor\/mcp\.json \[/);
  assert.match(mixed, /Git can’t restore 1 of these files\./);
});

test('two identical checkouts never share a review digest', (t) => {
  const [one, two] = [project(t), project(t)];
  assert.deepEqual(topic(one, 'prisma').files, topic(two, 'prisma').files);
  assert.notEqual(topic(one, 'prisma').digest, topic(two, 'prisma').digest);
  assert.equal(remove(two, pick(one, 'prisma')).changed, true);
  assert.ok(has(two, PRISMA_RULE));
});

test('the pipe removes and answers with fresh facts', async (t) => {
  const root = project(t);
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const lines = [];
  let text = '';
  child.stdin.on('data', (chunk) => {
    text += chunk;
    let end;
    while ((end = text.indexOf('\n')) >= 0) { lines.push(JSON.parse(text.slice(0, end))); text = text.slice(end + 1); child.stdin.emit('line'); }
  });
  const link = setupFactsLink(child, { root, definitions: 'a'.repeat(64), onLine() {}, onError() {} });
  t.after(() => link.close());
  const wait = async (n) => { while (lines.length < n) await once(child.stdin, 'line'); return lines[n - 1]; };
  link.hello();
  assert.deepEqual((await wait(1)).ops, ['setup.facts', 'setup.remove', 'setup.mark']);
  let n = 0;
  const ask = (topics) => {
    n += 1;
    child.stdout.write(`${JSON.stringify({ v: 1, type: 'request', id: String(n).repeat(32), op: 'setup.remove', topics })}\n`);
    return wait(n + 1);
  };
  const asked = pick(root, 'prisma');
  for (const bad of [undefined, [], [{ id: '../x', digest: asked[0].digest }], [{ id: 'prisma', digest: 'x' }], [asked[0], asked[0]]]) {
    assert.equal((await ask(bad)).ok, false, JSON.stringify(bad));
  }
  assert.ok(has(root, PRISMA_RULE));
  const done = await ask(asked);
  assert.equal(done.ok, true);
  assert.deepEqual(done.removal, { changed: false, failed: [], held: [] });
  assert.ok(!done.facts.notRelevant.some((u) => u.id === 'prisma') && !has(root, PRISMA_RULE));
  assert.deepEqual((await ask(asked)).removal, { changed: true, failed: [], held: [] });
});
