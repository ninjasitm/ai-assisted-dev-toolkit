require('./helpers/tmp-clean.js');
// Runs the local merge as references/merge.md documents it, on temporary repositories. Every git command
// comes out of the document, so a changed flag is what runs here. The decisions between the commands
// (what stops, what is restored) are coded below, and each one's sentence is pinned in RULES.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const symlink = require('./helpers/symlink.js');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BRANCH = 'factory/001-job';
const FEATURE = 'docs/features/job';
const RULES = [
  /the branch tip must equal `reviewedSha`/,
  /Stop if any ignored file is, contains, or sits under a destination \(ignoring case on a case-folding filesystem\), if a destination is a directory or symlink on disk or has a symlink above it/,
  /Stop unless every entry is ` M` or `\?\?` and a regular file \(nothing staged, deleted, retyped, linked or nested\)/,
  /to `factory\/jobs\/<id>\/main-copies\/`, same path\. Create each copy exclusively; if a backup already exists, stop and ask the user/,
  /only if it still equals its copy: delete a `\?\?` file/,
  /\*\*run step 2 again\*\*, then `git merge/,
  /`git branch --show-current` is `<DEFAULT_BRANCH>`, `git rev-parse HEAD` is `mergeParent`, `git rev-parse -q --verify MERGE_HEAD` is `mergeJobTip` and step 2 still passes/,
  /exactly `mergeParent` and `mergeJobTip` as parents, no tracked file is changed, no Git operation is pending, and step 2's test passes/,
  /its destination is absent or holds what `mergeParent` has there, and neither it nor any folder above it is a symlink\. If any fails, copy none/,
];

function environment(globalConfig) {
  return { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
}

function documented(layout) {
  const text = fs.readFileSync(path.join(ROOT, layout, '.agents/skills/factory/references/merge.md'), 'utf8');
  const local = text.split(/^## Local merge$/m)[1].split(/^## /m)[0];
  const steps = {};
  for (const block of local.split(/^(?=\d\. )/m).slice(1)) steps[block[0]] = block;
  const command = (step, pattern) => {
    const found = [...steps[step].matchAll(/`(git [^`\n]+)`/g)].map((m) => m[1]).filter((c) => pattern.test(c));
    assert.equal(found.length, 1, `${layout} step ${step}: expected one command like ${pattern}, got ${JSON.stringify(found)}`);
    return found[0];
  };
  return {
    text: local,
    mergeTree: command(2, /merge-tree/), diffTree: command(2, /diff-tree/), ignored: command(2, /ls-files/), lsTree: command(2, /ls-tree/),
    status: command(3, / status /), checkout: command(3, / checkout /),
    merge: command(5, /merge --no-ff/), abort: command(5, /merge --abort/), branch: command(5, /--show-current/),
    head: command(5, /rev-parse HEAD/), mergeHead: command(5, /MERGE_HEAD/),
    parents: command(6, /rev-list/), undone: command(6, /diff-tree/), rollback: command(6, /reset --keep/),
    removeWorktree: command(7, /worktree remove/), deleteBranch: command(7, /branch -d/),
  };
}

const write = (dir, rel, body) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
};
const readFile = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const zList = (out) => out.split('\0').filter(Boolean);
const lines = (out) => out.split('\n').filter(Boolean);

// base: files on main. job: files committed on the job branch in its worktree (rename: [from, to] pairs).
function repository(t, layout, { base = {}, job = {}, rename = [], config = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-merge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'repo');
  fs.mkdirSync(dir);
  const configFile = path.join(tmp, 'gitconfig');
  fs.writeFileSync(configFile, '');
  const env = environment(configFile);
  const run = (cwd, args) => spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  const git = (cwd, ...args) => {
    const r = run(cwd, args);
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git(dir, 'init', '-q', '-b', 'main');
  for (const [key, value] of Object.entries(config)) git(dir, 'config', key, value);
  write(dir, '.gitignore', '.worktrees/\nfactory/jobs/\n*.local\n*.tmp\nignored/\n');
  for (const [rel, body] of Object.entries(base)) write(dir, rel, body);
  git(dir, 'add', '-A', '-f');
  git(dir, 'commit', '-qm', 'base');
  const worktree = path.join(dir, '.worktrees', '001-job');
  git(dir, 'worktree', 'add', '-q', worktree, '-b', BRANCH);
  for (const [from, to] of rename) git(worktree, 'mv', from, to);
  for (const [rel, body] of Object.entries(job)) write(worktree, rel, body);
  git(worktree, 'add', '-A', '-f');
  git(worktree, 'commit', '-qm', 'job');

  const doc = documented(layout);
  const values = { '<DEFAULT_BRANCH>': 'main', '<reviewedSha>': git(worktree, 'rev-parse', 'HEAD'), '<path>': worktree };
  // Run one documented command. `<P>` and `T` stand for what merge.md says they stand for.
  const exec = (command, extra = {}) => {
    const vars = { ...values, ...extra };
    const args = command.match(/"[^"]*"|\S+/g).slice(1).flatMap((token) => {
      if (token === '<P>') return vars['<P>'];
      let out = token.replace(/^"|"$/g, '');
      if (out === 'T') out = vars.T;
      for (const [name, value] of Object.entries(vars)) if (typeof value === 'string') out = out.split(name).join(value);
      out = out.split('<id>').join('001-job');
      assert.doesNotMatch(out, /<\w+>/, `${command}: unfilled placeholder`);
      return [out];
    });
    return run(dir, args);
  };
  const ok = (command, extra) => {
    const r = exec(command, extra);
    assert.equal(r.status, 0, `${command}: ${r.stderr}`);
    return r.stdout;
  };
  return {
    dir, worktree, doc, git, run, exec, ok,
    get sha() { return values['<reviewedSha>']; },
    setSha: (sha) => { values['<reviewedSha>'] = sha; },
    head: () => git(dir, 'rev-parse', 'HEAD'),
  };
}

const lstat = (dir, rel) => { try { return fs.lstatSync(path.join(dir, rel)); } catch { return null; } };
const linkedAbove = (dir, rel) => rel.split('/').slice(0, -1).some((_, i, parts) => lstat(dir, parts.slice(0, i + 1).join('/'))?.isSymbolicLink());

// Step 2's test over a list of destinations. Returns what stops it.
function blocked(repo, destinations, fold) {
  const key = (p) => (fold ? p.toLowerCase() : p);
  const wanted = destinations.map(key);
  const hits = zList(repo.ok(repo.doc.ignored)).filter((file) => {
    const f = key(file);
    return wanted.some((d) => d === f || d.startsWith(`${f}/`) || f.startsWith(`${d}/`));
  });
  const odd = destinations.filter((d) => {
    const at = lstat(repo.dir, d);
    return linkedAbove(repo.dir, d) || (at && (at.isDirectory() || at.isSymbolicLink()));
  });
  return [...new Set([...hits, ...odd])];
}

// `fold` is whether the checkout treats names differing only in case as one.
function collisions(repo, { P = [FEATURE], fold = false } = {}) {
  const tree = repo.exec(repo.doc.mergeTree).stdout.split('\n')[0];
  assert.match(tree, /^[0-9a-f]{40,}$/, 'merge-tree wrote no tree: the check cannot complete');
  return blocked(repo, [...zList(repo.ok(repo.doc.diffTree, { T: tree })), ...zList(repo.ok(repo.doc.lsTree, { '<P>': P }))], fold);
}

// Step 3. Returns { copies } or { stopped }. `afterCopy` stands for something writing while it runs.
function setAside(repo, P = [FEATURE], afterCopy = () => {}) {
  const listed = zList(repo.ok(repo.doc.status, { '<P>': P })).map((entry) => [entry.slice(0, 2), entry.slice(3)]);
  if (listed.some(([xy, rel]) => (xy !== ' M' && xy !== '??') || !lstat(repo.dir, rel)?.isFile())) return { stopped: 'unusual' };
  const copies = {};
  for (const [, rel] of listed) {
    copies[rel] = readFile(repo.dir, rel);
    const backup = path.join(repo.dir, 'factory/jobs/001-job/main-copies', rel);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    const exclusive = /Create each copy exclusively; if a backup already exists, stop and ask/.test(repo.doc.text);
    try { fs.writeFileSync(backup, copies[rel], { flag: exclusive ? 'wx' : 'w' }); } catch (e) {
      if (e.code === 'EEXIST') return { stopped: 'backup exists' };
      throw e;
    }
    assert.equal(readFile(repo.dir, `factory/jobs/001-job/main-copies/${rel}`), copies[rel]);
  }
  afterCopy();
  for (const [xy, rel] of listed) {
    if (!lstat(repo.dir, rel)?.isFile() || readFile(repo.dir, rel) !== copies[rel]) return { stopped: 'changed', copies };
    if (xy === '??') fs.unlinkSync(path.join(repo.dir, rel));
    else repo.ok(repo.doc.checkout, { '<file>': rel });
  }
  return { copies };
}

// "Restoring copies": all of them or none. Returns the paths that stopped it.
function restore(repo, copies, mergeParent) {
  const bad = Object.keys(copies).filter((rel) => {
    if (linkedAbove(repo.dir, rel) || lstat(repo.dir, rel)?.isSymbolicLink()) return true;
    if (!lstat(repo.dir, rel)) return false;
    const before = repo.run(repo.dir, ['show', `${mergeParent}:${rel}`]);
    return !lstat(repo.dir, rel).isFile() || before.status !== 0 || readFile(repo.dir, rel) !== before.stdout;
  });
  if (!bad.length) for (const [rel, body] of Object.entries(copies)) write(repo.dir, rel, body);
  return bad;
}

// Steps 1 to 5. `beforeMerge` and `afterFail` stand for something else touching the checkout.
function merge(repo, { P, fold = false, beforeMerge = () => {}, afterFail = () => {} } = {}) {
  if (repo.git(repo.dir, 'rev-parse', BRANCH) !== repo.sha) return { stopped: 'tip moved' };
  let hit = collisions(repo, { P, fold });
  if (hit.length) return { stopped: 'collision', hit };
  const aside = setAside(repo, P);
  if (aside.stopped) return aside;
  const { copies } = aside;
  const parent = repo.head();
  beforeMerge();
  hit = collisions(repo, { P, fold });
  if (hit.length) return { stopped: 'collision', hit, left: restore(repo, copies, parent) };
  const result = repo.exec(repo.doc.merge);
  if (result.status === 0) return { merged: true, parent, copies };
  afterFail();
  const pending = repo.exec(repo.doc.mergeHead);
  if (pending.status !== 0) return { failed: true, started: false, parent, copies, left: restore(repo, copies, parent) };
  const ours = repo.ok(repo.doc.branch).trim() === 'main' && repo.ok(repo.doc.head).trim() === parent &&
    pending.stdout.trim() === repo.sha && !collisions(repo, { P, fold }).length;
  if (!ours) return { failed: true, started: true, aborted: false, parent, copies };
  repo.ok(repo.doc.abort);
  return { failed: true, started: true, aborted: true, parent, copies, left: restore(repo, copies, parent) };
}

// A later session finds the merge in progress. Only what the document allows there is done.
function resumeMerge(repo, done) {
  if (/`git merge --abort` only right after your own failed merge, in the same uninterrupted step/.test(repo.doc.text.replace(/\s+/g, ' '))) return { aborted: false };
  const ours = repo.ok(repo.doc.branch).trim() === 'main' && repo.ok(repo.doc.head).trim() === done.parent &&
    repo.ok(repo.doc.mergeHead).trim() === repo.sha && !collisions(repo).length;
  if (ours) repo.ok(repo.doc.abort);
  return { aborted: ours };
}

// Step 6, after failing tests.
function rollback(repo, done) {
  const at = { '<mergeParent>': done.parent };
  const parents = repo.ok(repo.doc.parents).trim().split(' ').slice(1);
  const clean = repo.git(repo.dir, 'status', '--porcelain', '--untracked-files=no') === '';
  if (repo.ok(repo.doc.branch).trim() !== 'main' || parents.length !== 2 || parents[0] !== done.parent || parents[1] !== repo.sha || !clean) return { reset: false };
  const hit = blocked(repo, zList(repo.ok(repo.doc.undone, at)), false);
  if (hit.length) return { reset: false, hit };
  repo.ok(repo.doc.rollback, at);
  return { reset: true, left: restore(repo, done.copies, done.parent) };
}

// The main checkout as the factory leaves it before a merge: an older tracked plan the user's copy has
// moved on from, and an untracked spec.
const docsJob = { [`${FEATURE}/plan.md`]: 'plan on branch\n', [`${FEATURE}/spec.md`]: 'spec on branch\n', 'calc.py': 'sub\n' };
const docsBase = { [`${FEATURE}/plan.md`]: 'plan on main\n', 'calc.py': 'add\n' };
function withUserDocs(t, layout, options = {}) {
  const repo = repository(t, layout, { ...options, base: { ...docsBase, ...options.base }, job: { ...docsJob, ...options.job } });
  write(repo.dir, `${FEATURE}/plan.md`, 'plan edited, not committed\n');
  write(repo.dir, `${FEATURE}/spec.md`, 'spec, untracked\n');
  return repo;
}
function assertUserDocs(repo) {
  assert.equal(readFile(repo.dir, `${FEATURE}/plan.md`), 'plan edited, not committed\n');
  assert.equal(readFile(repo.dir, `${FEATURE}/spec.md`), 'spec, untracked\n');
}

const folds = (() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-merge-case-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a'), '');
    return fs.existsSync(path.join(tmp, 'A'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})();

for (const layout of ['src/repo', 'src/monorepo']) {
  const it = (name, fn, options = {}) => test(`${layout}: ${name}`, options, fn);

  it('the decisions this file codes are still the documented ones', () => {
    const local = documented(layout).text.replace(/\s+/g, ' ');
    for (const rule of RULES) assert.match(local, rule);
  });

  it('normal merge: documents are set aside and kept, the branch lands, the worktree and branch go', (t) => {
    const repo = withUserDocs(t, layout);
    const unprepared = repo.exec(repo.doc.merge);
    assert.notEqual(unprepared.status, 0, 'without the set-aside Git refuses to merge over the copies');
    const done = merge(repo);
    assert.equal(done.merged, true);
    assert.equal(readFile(repo.dir, `${FEATURE}/spec.md`), 'spec on branch\n');
    assert.equal(readFile(repo.dir, 'calc.py'), 'sub\n');
    assert.equal(readFile(repo.dir, `factory/jobs/001-job/main-copies/${FEATURE}/plan.md`), 'plan edited, not committed\n');
    assert.equal(readFile(repo.dir, `factory/jobs/001-job/main-copies/${FEATURE}/spec.md`), 'spec, untracked\n');
    assert.equal(repo.git(repo.dir, 'log', '-1', '--format=%s'), 'Merge factory/001-job');
    repo.ok(repo.doc.removeWorktree);
    repo.ok(repo.doc.deleteBranch);
    assert.equal(repo.git(repo.dir, 'branch', '--list', BRANCH), '');
  });

  it('a staged document stops the set-aside and nothing changes', (t) => {
    const repo = withUserDocs(t, layout);
    repo.git(repo.dir, 'add', `${FEATURE}/plan.md`);
    const before = repo.git(repo.dir, 'status', '--porcelain', '--untracked-files=all');
    assert.equal(merge(repo).stopped, 'unusual');
    assert.equal(repo.git(repo.dir, 'status', '--porcelain', '--untracked-files=all'), before);
    assertUserDocs(repo);
  });

  it('plan-only paths with glob characters touch only themselves', (t) => {
    const own = 'docs/features/job[1]/plan.md';
    const sibling = 'docs/features/job1/plan.md';
    const repo = repository(t, layout, { job: { [own]: 'branch\n' } });
    write(repo.dir, own, 'mine\n');
    write(repo.dir, sibling, 'someone else\n');
    assert.deepEqual(Object.keys(setAside(repo, [own]).copies), [own]);
    assert.equal(readFile(repo.dir, sibling), 'someone else\n');
  });

  it('an untracked file in the way: the merge is refused, the file kept and the documents put back', (t) => {
    const repo = withUserDocs(t, layout, { job: { 'new.txt': 'branch\n' } });
    write(repo.dir, 'new.txt', 'mine\n');
    const before = repo.head();
    const done = merge(repo);
    assert.equal(done.failed, true);
    assert.equal(done.started, false, 'Git refused before starting, so there is nothing to abort');
    assert.equal(repo.head(), before);
    assert.equal(readFile(repo.dir, 'new.txt'), 'mine\n');
    assert.deepEqual(done.left, []);
    assertUserDocs(repo);
  });

  for (const [name, ignored, incoming] of [
    ['is a changed path', 'settings.local', 'settings.local'],
    ['contains a changed path', 'cache.local', 'cache.local/data.txt'],
    ['sits under a changed path', 'ignored/thing/keep', 'ignored/thing'],
  ]) {
    it(`an ignored file that ${name} stops the merge before anything moves`, (t) => {
      const repo = withUserDocs(t, layout, { job: { [incoming]: 'branch\n' } });
      write(repo.dir, ignored, 'secret\n');
      const before = repo.head();
      const done = merge(repo);
      assert.ok(done.hit.includes(ignored), `${done.hit}`);
      assert.equal(repo.head(), before);
      assert.equal(readFile(repo.dir, ignored), 'secret\n');
      assertUserDocs(repo);
    });
  }

  for (const [name, ignored, incoming] of [
    ['a file', 'config.local', 'Config.local'],
    ['a file in place of a folder', 'CACHE.local', 'cache.local/data.txt'],
  ]) {
    it(`case-only names (${name}): the documented commands report enough to refuse them when folding`, (t) => {
      const repo = repository(t, layout, { job: { [incoming]: 'branch\n' } });
      write(repo.dir, ignored, 'secret\n');
      assert.deepEqual(collisions(repo, { fold: true }), [ignored]);
    });
  }

  it('case-only names on a case-folding checkout: refused, bytes kept', (t) => {
    const repo = repository(t, layout, { job: { 'Config.local': 'branch\n' } });
    write(repo.dir, 'config.local', 'secret\n');
    assert.equal(merge(repo, { fold: true }).stopped, 'collision');
    assert.equal(readFile(repo.dir, 'config.local'), 'secret\n');
  }, { skip: folds ? false : 'this filesystem is case-sensitive: the two names are different files' });

  it('case-only names on a case-sensitive checkout: both files survive the merge', (t) => {
    const repo = repository(t, layout, { job: { 'Config.local': 'branch\n' } });
    write(repo.dir, 'config.local', 'secret\n');
    assert.equal(merge(repo).merged, true);
    assert.equal(readFile(repo.dir, 'config.local'), 'secret\n');
    assert.equal(readFile(repo.dir, 'Config.local'), 'branch\n');
  }, { skip: folds ? 'this filesystem folds case: the two names are one file' : false });

  // The job adds lib/b.local after main renamed lib/ to src/, so it lands at src/b.local.
  for (const mode of ['true', 'conflict']) {
    it(`directory rename (merge.directoryRenames=${mode}): an ignored file at the new location stops the merge`, (t) => {
      const repo = repository(t, layout, { base: { 'lib/a.txt': 'one\ntwo\nthree\n' }, job: { 'lib/b.local': 'branch\n' }, config: { 'merge.directoryRenames': mode } });
      fs.renameSync(path.join(repo.dir, 'lib'), path.join(repo.dir, 'src'));
      repo.git(repo.dir, 'add', '-A');
      repo.git(repo.dir, 'commit', '-qm', 'rename');
      write(repo.dir, 'src/b.local', 'secret\n');
      assert.deepEqual(merge(repo).hit, ['src/b.local']);
      assert.equal(readFile(repo.dir, 'src/b.local'), 'secret\n');
    });
  }

  it('the job renamed a tracked folder: both names are set aside and the merge lands', (t) => {
    const renamed = 'docs/features/KEY-1-job';
    const repo = repository(t, layout, { base: docsBase, rename: [[FEATURE, renamed]] });
    write(repo.dir, `${FEATURE}/plan.md`, 'edited\n');
    write(repo.dir, `${renamed}/plan.md`, 'untracked copy\n');
    const done = merge(repo, { P: [renamed, FEATURE] });
    assert.equal(done.merged, true);
    assert.equal(exists(repo.dir, `${FEATURE}/plan.md`), false);
    assert.equal(readFile(repo.dir, `${renamed}/plan.md`), 'plan on main\n');
    assert.deepEqual(done.copies, { [`${FEATURE}/plan.md`]: 'edited\n', [`${renamed}/plan.md`]: 'untracked copy\n' });
  });

  it('a conflict is aborted and the checkout and documents are as before', (t) => {
    const repo = withUserDocs(t, layout);
    write(repo.dir, 'calc.py', 'mul\n');
    repo.git(repo.dir, 'commit', '-qm', 'other', '--', 'calc.py');
    const before = repo.head();
    const done = merge(repo);
    assert.equal(done.failed, true);
    assert.equal(done.aborted, true);
    assert.equal(repo.head(), before);
    assert.equal(readFile(repo.dir, 'calc.py'), 'mul\n');
    assert.deepEqual(done.left, []);
    assertUserDocs(repo);
  });

  it('failing tests: the rollback returns to the parent and restores the documents', (t) => {
    const repo = withUserDocs(t, layout);
    const before = repo.head();
    const done = merge(repo);
    assert.deepEqual(rollback(repo, done), { reset: true, left: [] });
    assert.equal(repo.head(), before);
    assertUserDocs(repo);
  });

  it('failing tests with a commit on top: nothing is reset', (t) => {
    const repo = withUserDocs(t, layout);
    const done = merge(repo);
    write(repo.dir, 'later.txt', 'later\n');
    repo.git(repo.dir, 'add', 'later.txt');
    repo.git(repo.dir, 'commit', '-qm', 'later');
    const tip = repo.head();
    assert.deepEqual(rollback(repo, done), { reset: false });
    assert.equal(repo.head(), tip);
  });

  it('rollback keeps an uncommitted edit that reset --keep would lose', (t) => {
    const repo = withUserDocs(t, layout);
    const done = merge(repo);
    write(repo.dir, 'calc.py', 'edited by the test run\n');
    assert.deepEqual(rollback(repo, done), { reset: false });
    const refused = repo.exec(repo.doc.rollback, { '<mergeParent>': done.parent });
    assert.notEqual(refused.status, 0, '--keep itself refuses to discard the edit');
    assert.equal(readFile(repo.dir, 'calc.py'), 'edited by the test run\n');
  });

  // Each of these lost or could lose a user's file: the procedure has to stop and touch nothing.
  const tracked = { base: { [`${FEATURE}/a`]: 'tracked\n' } };
  const unchanged = (repo) => [repo.head(), repo.git(repo.dir, 'status', '--porcelain', '--untracked-files=all', '--ignored')];

  it('an unchanged tracked file replaced by a folder holding an ignored file stops the merge', (t) => {
    const repo = repository(t, layout, { base: tracked.base, job: { 'calc.py': 'sub\n' } });
    fs.rmSync(path.join(repo.dir, FEATURE, 'a'));
    write(repo.dir, `${FEATURE}/a/local.tmp`, 'only copy\n');
    const before = unchanged(repo);
    const done = merge(repo);
    assert.equal(done.stopped, 'collision');
    assert.ok(done.hit.includes(`${FEATURE}/a/local.tmp`));
    assert.deepEqual(unchanged(repo), before);
    assert.equal(readFile(repo.dir, `${FEATURE}/a/local.tmp`), 'only copy\n');
  });

  it('a tracked file replaced by a folder of untracked files stops the merge', (t) => {
    const repo = repository(t, layout, { base: tracked.base, job: { 'calc.py': 'sub\n' } });
    fs.rmSync(path.join(repo.dir, FEATURE, 'a'));
    write(repo.dir, `${FEATURE}/a/notes.md`, 'mine\n');
    const before = unchanged(repo);
    assert.equal(merge(repo).stopped, 'collision');
    assert.deepEqual(unchanged(repo), before);
  });

  it('a symlinked folder in the way stops the merge and nothing is written through it', (t) => {
    const repo = repository(t, layout, { base: tracked.base, job: { 'calc.py': 'sub\n' } });
    const outside = path.join(repo.dir, '..', 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'a'), 'theirs\n');
    fs.rmSync(path.join(repo.dir, FEATURE), { recursive: true });
    if (!symlink(t, outside, path.join(repo.dir, FEATURE), 'dir')) return;
    assert.equal(merge(repo).stopped, 'collision');
    assert.equal(fs.readFileSync(path.join(outside, 'a'), 'utf8'), 'theirs\n');
  });

  it('a deleted document is not put back over the deletion: it stops', (t) => {
    const repo = repository(t, layout, { base: tracked.base, job: { 'calc.py': 'sub\n' } });
    fs.rmSync(path.join(repo.dir, FEATURE, 'a'));
    assert.equal(merge(repo).stopped, 'unusual');
    assert.equal(exists(repo.dir, `${FEATURE}/a`), false);
  });

  it('files that arrive or change after the backup survive the set-aside', (t) => {
    const repo = withUserDocs(t, layout);
    const done = setAside(repo, [FEATURE], () => {
      write(repo.dir, `${FEATURE}/late.md`, 'arrived later\n');
      write(repo.dir, `${FEATURE}/spec.md`, 'changed later\n');
    });
    assert.equal(done.stopped, 'changed');
    assert.equal(readFile(repo.dir, `${FEATURE}/late.md`), 'arrived later\n');
    assert.equal(readFile(repo.dir, `${FEATURE}/spec.md`), 'changed later\n');
  });

  it('an ignored file that arrives after the first check is caught before the merge', (t) => {
    const repo = withUserDocs(t, layout, { job: { 'settings.local': 'branch\n' } });
    const before = repo.head();
    const done = merge(repo, { beforeMerge: () => write(repo.dir, 'settings.local', 'secret\n') });
    assert.equal(done.stopped, 'collision');
    assert.deepEqual(done.left, []);
    assert.equal(repo.head(), before);
    assert.equal(readFile(repo.dir, 'settings.local'), 'secret\n');
    assertUserDocs(repo);
  });

  it('a merge that is no longer ours is not aborted', (t) => {
    const repo = withUserDocs(t, layout);
    write(repo.dir, 'calc.py', 'mul\n');
    repo.git(repo.dir, 'commit', '-qm', 'other', '--', 'calc.py');
    const done = merge(repo, { afterFail: () => fs.writeFileSync(path.join(repo.dir, '.git/MERGE_HEAD'), `${repo.head()}\n`) });
    assert.equal(done.aborted, false);
    assert.equal(exists(repo.dir, '.git/MERGE_HEAD'), true);
  });

  it('rollback does not overwrite an ignored file that appeared at a path it would restore', (t) => {
    const repo = repository(t, layout, { base: { 'old.local': 'tracked\n' }, job: { 'calc.py': 'sub\n' } });
    repo.git(repo.worktree, 'rm', '-q', 'old.local');
    repo.git(repo.worktree, 'commit', '-qm', 'delete');
    repo.setSha(repo.git(repo.worktree, 'rev-parse', 'HEAD'));
    const done = merge(repo);
    assert.equal(done.merged, true);
    write(repo.dir, 'old.local', 'secret\n');
    assert.deepEqual(rollback(repo, done), { reset: false, hit: ['old.local'] });
    assert.equal(readFile(repo.dir, 'old.local'), 'secret\n');
  });

  it('a retry after an interrupted set-aside never overwrites the first backup', (t) => {
    const repo = withUserDocs(t, layout);
    const backup = `factory/jobs/001-job/main-copies/${FEATURE}/spec.md`;
    assert.ok(setAside(repo).copies);
    write(repo.dir, `${FEATURE}/spec.md`, 'written after the interruption\n');
    assert.equal(merge(repo).stopped, 'backup exists');
    assert.equal(readFile(repo.dir, backup), 'spec, untracked\n');
    assert.equal(readFile(repo.dir, `${FEATURE}/spec.md`), 'written after the interruption\n');
  });

  it('a conflict the user resolved by hand is not aborted when the job resumes', (t) => {
    const repo = withUserDocs(t, layout);
    write(repo.dir, 'calc.py', 'mul\n');
    repo.git(repo.dir, 'commit', '-qm', 'other', '--', 'calc.py');
    const parent = repo.head();
    setAside(repo);
    assert.notEqual(repo.exec(repo.doc.merge).status, 0);
    write(repo.dir, 'calc.py', 'resolved by hand\n');
    repo.git(repo.dir, 'add', 'calc.py');
    assert.deepEqual(resumeMerge(repo, { parent }), { aborted: false });
    assert.equal(readFile(repo.dir, 'calc.py'), 'resolved by hand\n');
    assert.equal(exists(repo.dir, '.git/MERGE_HEAD'), true);
  });

  it('restore leaves a differing file alone', (t) => {
    const repo = withUserDocs(t, layout);
    const { copies } = setAside(repo);
    write(repo.dir, `${FEATURE}/spec.md`, 'written since\n');
    assert.deepEqual(restore(repo, copies, repo.head()), [`${FEATURE}/spec.md`]);
    assert.equal(readFile(repo.dir, `${FEATURE}/plan.md`), 'plan on main\n', 'one bad destination copies nothing');
    assert.equal(readFile(repo.dir, `${FEATURE}/spec.md`), 'written since\n');
  });

  it('restore never writes through a symlink', (t) => {
    const repo = withUserDocs(t, layout);
    const { copies } = setAside(repo);
    const outside = path.join(repo.dir, '..', 'outside');
    fs.mkdirSync(outside);
    fs.rmSync(path.join(repo.dir, FEATURE), { recursive: true, force: true });
    if (!symlink(t, outside, path.join(repo.dir, FEATURE), 'dir')) return;
    assert.equal(restore(repo, copies, repo.head()).length, 2);
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  it('base moved without conflict: both changes land, and a rollback keeps the newer base', (t) => {
    const repo = withUserDocs(t, layout);
    write(repo.dir, 'other.txt', 'newer\n');
    repo.git(repo.dir, 'add', 'other.txt');
    repo.git(repo.dir, 'commit', '-qm', 'base moved');
    const moved = repo.head();
    const done = merge(repo);
    assert.equal(done.merged, true);
    assert.equal(readFile(repo.dir, 'other.txt'), 'newer\n');
    assert.equal(readFile(repo.dir, 'calc.py'), 'sub\n');
    assert.equal(rollback(repo, done).reset, true);
    assert.equal(repo.head(), moved);
    assertUserDocs(repo);
  });

  it('job branch moved after review: it stops, and the merge command takes the reviewed commit only', (t) => {
    const repo = repository(t, layout, { job: { 'calc.py': 'reviewed\n' } });
    write(repo.worktree, 'calc.py', 'unreviewed\n');
    repo.git(repo.worktree, 'commit', '-qam', 'after review');
    assert.equal(merge(repo).stopped, 'tip moved');
    repo.ok(repo.doc.merge);
    assert.equal(readFile(repo.dir, 'calc.py'), 'reviewed\n');
  });
}
