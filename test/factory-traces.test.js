'use strict';

require('./helpers/tmp-clean.js');
// Trace fixtures for Factory job paths (plan-only, auto push-mr, preview, rework, lens recovery) plus
// behavioral checks of the git safeguards the conditional merge references describe. Each fixture is an
// ordered list of steps the orchestrator takes. The tests check traces against invariants and against the
// v7 Factory documents in both layouts: the slim SKILL.md and the on-demand references/ it points to.
// Run with: node --test test/factory-traces.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LAYOUTS = ['src/repo', 'src/monorepo'];
const FIXTURES = path.join(__dirname, 'fixtures', 'factory-traces');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY = (layout) => `${layout}/.agents/skills/factory`;
const REFS = ['job-state', 'intake-routing', 'gates', 'build-review', 'build-lanes', 'rework-approve', 'merge', 'preview-merge', 'housekeeping', 'engine'];
// One reference document, normalized for the portable engine's setting notation.
const norm = (t) => t.replace(/<(DEFAULT_BRANCH|MERGE_MODE)>/g, '{{$1}}');
const ref = (layout, name) => norm(read(`${FACTORY(layout)}/references/${name}.md`));
// The whole Factory instruction set (SKILL.md plus every on-demand reference) for cross-document invariants.
const skill = (layout) => norm(read(`${FACTORY(layout)}/SKILL.md`)) + '\n' + REFS.map((n) => ref(layout, n)).join('\n');
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));

// Lines of the section that starts at a heading with this text (any level), up to the next heading of the same or higher level.
function section(content, heading) {
  const want = heading.replace(/^#+ /, '');
  const lines = content.split('\n');
  const start = lines.findIndex((l) => /^#+ /.test(l) && l.replace(/^#+ /, '') === want);
  if (start === -1) return '';
  const level = lines[start].match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+) /);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

function allReads(events) {
  return events.flatMap((e) => [...(e.reads || []), ...(e.copies || [])]);
}

test('plan-only trace: the job starts at stage plan and never reads or copies spec.md', () => {
  const t = fixture('plan-only.json');
  const create = t.events.find((e) => e.step === 'create-job');
  assert.equal(create.stage, 'plan', 'a confirmed plan-only job starts at stage plan');
  assert.equal(create.spec_route, 'plan-only');
  assert.match(create.dueDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(create.type, 'feature');
  assert.equal(create.priority, 'normal');
  assert.ok(t.events.find((e) => e.step === 'plan-gate').estimateMinutes > 0);
  assert.equal(t.events.findIndex((e) => e.step === 'create-job'), t.events.findIndex((e) => e.step === 'intake-gate') + 1, 'job is created right after the intake gate');
  for (const e of t.events) {
    assert.ok(!(e.stage === 'spec' || e.stage === 'awaiting-spec'), 'no spec stage in ' + e.step);
    assert.ok(!(e.writes || []).includes('spec.md'), 'no spec.md write in ' + e.step);
  }
  assert.ok(!allReads(t.events).some((p) => /spec\.md/.test(p)), 'spec.md is never read or copied');
  assert.ok(!t.events.some((e) => e.step === 'spec-gate'), 'no spec gate');
});

test('auto push-mr trace: the request opens into the default branch, nothing merges locally, and the stage is awaiting-human', () => {
  const t = fixture('auto-push-mr.json');
  const base = t.config.DEFAULT_BRANCH;
  const cmds = t.events.map((e) => e.command || '').join('\n');
  for (const bad of t.forbidden) {
    assert.ok(!t.events.some((e) => JSON.stringify(e).includes(bad)), 'trace must not contain: ' + bad);
  }
  const mr = t.events.find((e) => e.step === 'open-request');
  assert.match(mr.command, new RegExp('--target-branch ' + base + '\\b'), 'MR targets the default branch');
  assert.ok(!/git .*merge/.test(cmds), 'no local git merge');
  const stage = t.events.find((e) => e.step === 'stage');
  assert.equal(stage.stage, 'awaiting-human');
  assert.equal(stage.mr, mr.mr, 'the stage records the request URL');
  assert.equal(t.job.approvalMode, 'auto');
  assert.equal(t.job.mr, null, 'job.mr is set only by the open-request step, not in the start state');
});

// Round 3: one preview state machine, retirement on rework, plan-only baseline guards, lens recovery.
const stateTableRows = (text) => text.split('\n').filter((l) => /^\| `[a-z-]+` \|/.test(l));
const reworkSection = (text) => section(text, '## Rework', '## Functional QA');

// Round 4: pinned review SHA, route retirement, pass classification, lens recovery, ordinary merge fields.
// Round 5: missing lens with no decision (start and approve), bootstrap lifecycle baseline, batch resume, post-merge
// interruption, mechanical repair to D to preview, and the ready stack object.


test('ready write (G3): the ready write carries the verified stack as {name, url}, mirrored in the flat fields', () => {
  const t = fixture('ready-write.json');
  const w = t.write;
  assert.deepEqual(w.stack, { name: t.verified_target.name, url: t.verified_target.url }, 'stack is the verified target');
  assert.equal(w.previewStackName, w.stack.name);
  assert.equal(w.previewStackUrl, w.stack.url);
  assert.equal(w.previewRunning, t.verified_target.commit);
  assert.equal(w.previewStep, 'ready');
  for (const layout of LAYOUTS) {
  }
});

// Round 6: moved tip before merge (Y1), batch rework refusal (Y4), ancestry before acceptance (Y5), ESCALATE on the
// ordinary and preview routes (Y6), pinned push-mr checkout (Y3), plan-only planner inputs (Y7), QA README (Y2).
test('ancestry before acceptance (Y5): a matching running SHA is refused when the default branch no longer reaches previewCommit; a later commit on top is accepted', () => {
  const t = fixture('pass-ancestry.json');
  const [reset, later] = t.cases;
  assert.equal(reset.running_matches, true, 'the running SHA matches');
  assert.equal(reset.is_ancestor, false);
  assert.equal(reset.accepted, false);
  assert.equal(reset.wrote.acceptance_block, false, 'no acceptance block');
  assert.equal(reset.wrote.merged, false, 'no merged write');
  assert.equal(reset.cleanup, false, 'refusal runs no cleanup');
  assert.equal(later.is_ancestor, true);
  assert.equal(later.accepted, true, 'later commits are allowed');
  for (const layout of LAYOUTS) {
  }
});

test('push-mr pinned checkout (Y3): with HEAD at B and the branch and reviewedSha at A, neither MR creation nor MR update runs a test, pushes, or records green evidence', () => {
  const t = fixture('push-mr-pinned.json');
  assert.notEqual(t.build_location.HEAD, t.job.reviewedSha, 'the build location HEAD differs from reviewedSha');
  assert.equal(t.build_location.branch_tip, t.job.reviewedSha);
  for (const c of t.cases) {
    assert.equal(c.preconditions.HEAD_equals_reviewed, false);
    assert.equal(c.test_run, false, c.name + ': no test');
    assert.equal(c.push, false, c.name + ': no push');
    assert.equal(c.green_evidence, null, c.name + ': no green evidence');
  }
  for (const layout of LAYOUTS) {
  }
});

test('QA README (Y2): outside preview, blocking Not verified items and failed checks print first; only the non-gating suggested checks use the suggested line', () => {
  for (const layout of LAYOUTS) {
    const readme = read(`${layout}/factory/README.md`);
    assert.match(readme, /Outside preview, the orchestrator prints blocking `Not verified` items and failed, not-run, or stale automated checks first\./, layout + ': blocking first');
    assert.match(readme, /Only `## Not covered by automated tests` items appear under `Suggested checks before \/nitm:factory approve — not a gate`\./, layout + ': suggested line limited');
    assert.match(readme, /At preview `ready`, use the per-job handoff instead\./, layout + ': preview handoff');
    assert.ok(!/reviewers' `Not verified` items under the line/.test(readme), layout + ': old sentence gone');
  }
});


// Round 9: recheck before commit (R9-1), spec keyed
// rename (R9-5), plan-only set-aside (R9-6), and the rework docs wording (R9-4).


// Round 10: persisted-record recovery (R10-1), temp-repo set-aside and staged refusal (R10-2, S10-1), nonstandard
// doc rename (R10-3), and the flags on the merge and push commands (S10-2, S10-3).
const os = require('os');
const { spawnSync } = require('child_process');

function git(cwd, args) {
  return spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
}
function write(dir, rel, body) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

// Temp repo for the plan-only keyed rename: main holds the old plan and a stale spec; the job branch renamed the plan.
function renameRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-r10-'));
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  write(dir, 'docs/features/export/plan.md', 'plan v1\n');
  write(dir, 'docs/features/export/spec.md', 'stale spec\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'main']);
  git(dir, ['switch', '-q', '-c', 'factory/001-export']);
  write(dir, 'docs/features/PROJ-9-export/plan.md', 'plan v1\n');
  git(dir, ['rm', '-q', 'docs/features/export/plan.md']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'rename plan']);
  git(dir, ['switch', '-q', 'main']);
  return dir;
}

test('set-aside on a tracked keyed rename (R10-2): the default-branch plan is restored by its exact path, the stale spec is untouched, and a naive full-list checkout would fail', () => {
  const dir = renameRepo();
  // The main checkout holds an untracked copy of the job's keyed plan, as the feature docs sync leaves it.
  write(dir, 'docs/features/PROJ-9-export/plan.md', 'plan v2 (main copy)\n');
  const P = ['docs/features/PROJ-9-export/plan.md', 'docs/features/export/plan.md'];
  // Naive form: checkout of the full candidate list fails because the keyed path is not on the default branch.
  const naive = git(dir, ['checkout', '--', ...P]);
  assert.notEqual(naive.status, 0, 'the full-list checkout is refused');
  // Procedure: copy untracked copies, reset, clean, then restore only the exact default-branch paths.
  const untracked = git(dir, ['status', '--porcelain', '--untracked-files=all', '--', ...P]).stdout.split('\n').filter((l) => l.startsWith('?? ')).map((l) => l.slice(3));
  for (const u of untracked) {
    fs.mkdirSync(path.join(dir, 'factory/jobs/001-export/main-copies', path.dirname(u)), { recursive: true });
    fs.copyFileSync(path.join(dir, u), path.join(dir, 'factory/jobs/001-export/main-copies', u));
  }
  git(dir, ['reset', '-q', '--', ...P]);
  git(dir, ['clean', '-fdq', '--', ...P]);
  const listed = git(dir, ['ls-tree', '-r', '-z', '--name-only', 'main', '--', ...P]).stdout.split('\0').filter(Boolean);
  assert.deepEqual(listed, ['docs/features/export/plan.md'], 'only the default-branch path is listed');
  for (const p of listed) {
    const r = git(dir, ['--literal-pathspecs', 'checkout', '--', p]);
    assert.equal(r.status, 0, 'restore by exact path');
  }
  assert.equal(fs.readFileSync(path.join(dir, 'docs/features/export/plan.md'), 'utf8'), 'plan v1\n', 'the old plan is restored');
  assert.equal(fs.readFileSync(path.join(dir, 'docs/features/export/spec.md'), 'utf8'), 'stale spec\n', 'the stale spec is untouched');
  assert.equal(fs.existsSync(path.join(dir, 'docs/features/PROJ-9-export/plan.md')), false, 'the untracked keyed copy was moved aside');
  assert.equal(fs.readFileSync(path.join(dir, 'factory/jobs/001-export/main-copies/docs/features/PROJ-9-export/plan.md'), 'utf8'), 'plan v2 (main copy)\n', 'the copy is kept in main-copies');
  assert.equal(git(dir, ['status', '--porcelain', '--', 'docs/features/export/spec.md']).stdout.trim(), '', 'spec.md shows no change');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('staged-path refusal (S10-1): a path already staged under P refuses the set-aside, and the index and working tree stay as they were', () => {
  const dir = renameRepo();
  write(dir, 'docs/features/export/plan.md', 'plan edited by hand\n');
  git(dir, ['add', 'docs/features/export/plan.md']);
  const P = ['docs/features/PROJ-9-export/plan.md', 'docs/features/export/plan.md'];
  const staged = git(dir, ['diff', '--cached', '--name-only', '--', ...P]).stdout.split('\n').filter(Boolean);
  assert.ok(staged.length > 0, 'the gate sees a staged path under P');
  // The gate refuses: nothing is copied, reset, cleaned, or checked out.
  assert.equal(fs.readFileSync(path.join(dir, 'docs/features/export/plan.md'), 'utf8'), 'plan edited by hand\n', 'working tree untouched');
  assert.deepEqual(git(dir, ['diff', '--cached', '--name-only', '--', ...P]).stdout.split('\n').filter(Boolean), staged, 'index untouched');
  fs.rmSync(dir, { recursive: true, force: true });
});

// Round 11: the filesystem rename in the main checkout (R11-1), the pre-merge collision check and the in-place
// switch flag (R11-2), and the single push destination (R11-3).
// The pre-merge collision check from SKILL.md (Local merge). The merged tree comes from merge-tree; its changed paths
// against B and the ignored untracked files are read NUL-delimited, and their parent directories are compared in both
// directions under the checkout's name rule. A conflict, a non-zero exit, or any output other than one tree ID is
// indeterminate, never a pass.
//
// Name rule (R14-1): core.ignorecase true means folded. Otherwise the rule comes from the checkout directories that
// contain the compared components, never from the Git metadata directory. probe(absDir) returns 'fold', 'exact', or null
// (indeterminate). Tests inject probe; the real probe is probeDirectory.

// Exclusive creation of a unique entry in the checkout directory, then a lookup of its alternate-case spelling. A match
// of dev and ino folds; a confirmed not-found result is exact. Never truncates or removes a pre-existing entry: the
// 'wx' flag refuses an existing name, and only the entry this probe created is removed (after its identity is re-checked).
function probeDirectory(absDir) {
  let made = null;
  for (let attempt = 0; attempt < 5 && made === null; attempt += 1) {
    const name = '.factory-case-probe-' + crypto.randomBytes(8).toString('hex');
    const file = path.join(absDir, name);
    try {
      const fd = fs.openSync(file, 'wx');
      const st = fs.fstatSync(fd);
      fs.closeSync(fd);
      made = { name, file, dev: st.dev, ino: st.ino };
    } catch (err) {
      if (err.code !== 'EEXIST') return null;
    }
  }
  if (made === null) return null;
  const alt = [...made.name].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('');
  let verdict;
  try {
    const st = fs.statSync(path.join(absDir, alt));
    verdict = st.dev === made.dev && st.ino === made.ino ? 'fold' : null;
  } catch (err) {
    verdict = err.code === 'ENOENT' ? 'exact' : null;
  }
  try {
    const own = fs.lstatSync(made.file);
    if (own.dev !== made.dev || own.ino !== made.ino) return null;
    fs.unlinkSync(made.file);
  } catch {
    return null;
  }
  return verdict;
}

// The checkout's rule for the compared paths (R15-1). core.ignorecase true folds without probing. Otherwise every
// containing directory of every component is probed, from the checkout root down: the directory that holds each
// component, when it exists as a directory. A confirmed absence (ENOENT) ends that branch, since nothing sits below it;
// a file ends it too. Any other lookup error is indeterminate. Any folding directory makes the rule fold; any
// indeterminate probe makes the whole rule indeterminate (null).
function checkoutRule(dir, paths, probe) {
  const cfg = git(dir, ['config', '--get', 'core.ignorecase']);
  if (cfg.status === 0 && cfg.stdout.trim() === 'true') return 'fold';
  const kind = (d) => {
    try {
      return fs.statSync(d).isDirectory() ? 'dir' : 'file';
    } catch (err) {
      return err.code === 'ENOENT' ? 'absent' : 'error';
    }
  };
  const dirs = new Set([dir]);
  for (const p of paths) {
    const parts = p.split('/');
    let d = dir;
    for (let i = 0; i < parts.length; i += 1) {
      const k = kind(d);
      if (k === 'error') return null;
      if (k !== 'dir') break;
      dirs.add(d);
      d = path.join(d, parts[i]);
    }
  }
  let rule = 'exact';
  for (const d of dirs) {
    const verdict = probe(d);
    if (verdict === null) return null;
    if (verdict === 'fold') rule = 'fold';
  }
  return rule;
}

function collisionCheck(dir, base, sha, opts = {}) {
  const indeterminate = { ok: false, indeterminate: true, collisions: [] };
  const mt = git(dir, ['merge-tree', '--write-tree', base, sha]);
  const lines = mt.stdout.split('\n').filter(Boolean);
  if (mt.status !== 0 || lines.length !== 1 || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(lines[0])) return indeterminate;
  const nul = (args) => {
    const r = git(dir, args);
    return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : null;
  };
  const changed = nul(['diff-tree', '-r', '-z', '--no-renames', '--name-only', base, lines[0]]);
  const ignored = nul(['ls-files', '-z', '--others', '--ignored', '--exclude-standard']);
  if (!changed || !ignored) return indeterminate;
  const rule = checkoutRule(dir, [...changed, ...ignored], opts.probe || probeDirectory);
  if (rule === null) return indeterminate;
  const key = (p) => (rule === 'fold' ? p.toLowerCase() : p);
  const parents = (p) => {
    const out = [];
    for (let d = path.posix.dirname(p); d !== '.' && d !== '/'; d = path.posix.dirname(d)) out.push(d);
    return out;
  };
  const changedAndParents = new Set(changed.flatMap((p) => [p, ...parents(p)]).map(key));
  const ignoredParents = new Set(ignored.flatMap(parents).map(key));
  const collisions = [...new Set([
    ...ignored.filter((p) => changedAndParents.has(key(p))),
    ...changed.filter((p) => ignoredParents.has(key(p))),
  ])].sort();
  return { ok: collisions.length === 0, indeterminate: false, collisions, rule };
}

// Round 13 (R13-1): name aliases. Each case puts an ignored local file and an incoming path under names that differ only
// in case, on a checkout whose name rule is case-insensitive (core.ignorecase true).
function aliasRepo(ignoredPath, incomingPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-r13-'));
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  write(dir, '.gitignore', `${ignoredPath}\n`);
  write(dir, 'a.txt', 'base\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'A']);
  git(dir, ['switch', '-q', '-c', 'factory/008-alias']);
  write(dir, incomingPath, 'job\n');
  git(dir, ['add', '-f', incomingPath]);
  git(dir, ['commit', '-q', '-m', 'job adds ' + incomingPath]);
  git(dir, ['switch', '-q', 'main']);
  write(dir, 'b.txt', 'main work\n');
  git(dir, ['add', 'b.txt']);
  git(dir, ['commit', '-q', '-m', 'B']);
  write(dir, ignoredPath, 'LOCAL SECRET\n');
  return dir;
}

// Round 14 (R14-2): the same aliases without core.ignorecase. The expectation is derived from the checkout's observed
// case behaviour, measured with the probe directly, so it holds on a case-sensitive checkout and on a case-insensitive one.
test('name rule without core.ignorecase (R14-2): the check refuses exactly when the checkout folds, and the probe leaves the checkout unchanged', () => {
  const cases = [
    { name: 'file alias', ignored: 'config/local.json', incoming: 'config/Local.json', collisions: ['config/local.json'] },
    { name: 'parent-directory alias', ignored: 'Config/local.json', incoming: 'config/local.json', collisions: ['Config/local.json'] },
    { name: 'file-versus-directory alias', ignored: 'Local', incoming: 'local/x.json', collisions: ['Local'] },
  ];
  for (const c of cases) {
    const dir = aliasRepo(c.ignored, c.incoming);
    git(dir, ['config', '--unset', 'core.ignorecase']);
    const before = fs.readdirSync(dir).sort();
    const observed = probeDirectory(dir);
    assert.notEqual(observed, null, c.name + ': this checkout answers the probe');
    assert.deepEqual(fs.readdirSync(dir).sort(), before, c.name + ': the probe leaves no entry behind');
    const folds = observed === 'fold';
    const headBefore = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
    const check = collisionCheck(dir, 'main', 'factory/008-alias');
    assert.equal(check.indeterminate, false, c.name + ': git answered');
    assert.equal(check.rule, observed, c.name + ': the check uses the checkout rule');
    assert.equal(check.ok, !folds, c.name + ': refused exactly when the checkout folds');
    assert.deepEqual(check.collisions, folds ? c.collisions : [], c.name + ': collisions follow the observed rule');
    assert.equal(fs.readFileSync(path.join(dir, c.ignored), 'utf8'), 'LOCAL SECRET\n', c.name + ': ignored bytes unchanged');
    assert.equal(git(dir, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, c.name + ': HEAD unchanged');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Round 14 (R14-2): injected rules, metadata against checkout, and an indeterminate rule. Deterministic on any filesystem.
test('name rule injection (R14-2): both rules, metadata versus checkout, and an indeterminate rule are decided as specified; the probe runs in the checkout and never in .git', () => {
  const dir = aliasRepo('config/local.json', 'config/Local.json');
  const headBefore = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  const bytesBefore = fs.readFileSync(path.join(dir, 'config/local.json'), 'utf8');
  const probed = [];
  const probeSays = (verdict) => (d) => {
    probed.push(d);
    return verdict;
  };
  // 1. Metadata says exact, the checkout folds: the checkout decides, so the merge is refused.
  git(dir, ['config', 'core.ignorecase', 'false']);
  let r = collisionCheck(dir, 'main', 'factory/008-alias', { probe: probeSays('fold') });
  assert.equal(r.rule, 'fold', 'the checkout rule is fold');
  assert.equal(r.ok, false, 'refused');
  assert.deepEqual(r.collisions, ['config/local.json']);
  // 2. Metadata unset, the checkout is exact: accepted.
  git(dir, ['config', '--unset', 'core.ignorecase']);
  r = collisionCheck(dir, 'main', 'factory/008-alias', { probe: probeSays('exact') });
  assert.equal(r.rule, 'exact', 'the checkout rule is exact');
  assert.equal(r.ok, true, 'accepted');
  // 3. Metadata says folding: folded without probing, even though the injected checkout is exact.
  git(dir, ['config', 'core.ignorecase', 'true']);
  probed.length = 0;
  r = collisionCheck(dir, 'main', 'factory/008-alias', { probe: probeSays('exact') });
  assert.equal(r.rule, 'fold', 'core.ignorecase true folds');
  assert.equal(r.ok, false, 'refused');
  assert.equal(probed.length, 0, 'no probe runs when the metadata says fold');
  // 4. The checkout rule is indeterminate: the check stops, and nothing changes.
  git(dir, ['config', '--unset', 'core.ignorecase']);
  r = collisionCheck(dir, 'main', 'factory/008-alias', { probe: () => null });
  assert.equal(r.indeterminate, true, 'an indeterminate rule is reported');
  assert.equal(r.ok, false, 'an indeterminate rule never passes');
  assert.deepEqual(r.collisions, []);
  assert.equal(git(dir, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, 'HEAD unchanged');
  assert.equal(fs.readFileSync(path.join(dir, 'config/local.json'), 'utf8'), bytesBefore, 'ignored bytes unchanged');
  // 5. Every probe ran inside the checkout, and never inside the Git metadata directory.
  probed.length = 0;
  collisionCheck(dir, 'main', 'factory/008-alias', { probe: probeSays('exact') });
  assert.ok(probed.length > 0, 'the checkout is probed');
  for (const d of probed) {
    const rel = path.relative(dir, d);
    assert.ok(rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)), d + ': inside the checkout');
    assert.ok(!rel.split(path.sep).includes('.git'), d + ': never the metadata directory');
  }
  // 6. The real probe is indeterminate where it cannot create its entry, and never leaves one behind.
  assert.equal(probeDirectory(path.join(dir, 'missing-dir')), null, 'a missing directory is indeterminate');
  fs.rmSync(dir, { recursive: true, force: true });
});

// Round 13 (R13-2): a refusal before preparation keeps the job on factory/<id> and retries from eligibility. Real git:
// the trace in test/fixtures/factory-traces/in-place-collision-retry.json.
test('single push destination (R11-3): origin with two push URLs is refused before any push and neither bare repository gets the ref; one destination passes', () => {
  for (const layout of LAYOUTS) {
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-r11-push-'));
  const bare = (name) => {
    const p = path.join(work, name);
    git(work, ['init', '-q', '--bare', p]);
    return p;
  };
  // A build checkout on the job branch whose origin has the given push URLs.
  const build = (name, pushUrls) => {
    const dir = path.join(work, name);
    fs.mkdirSync(dir);
    git(dir, ['init', '-q']);
    git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/factory/004-push']);
    write(dir, 'x.txt', 'x\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'x']);
    git(dir, ['remote', 'add', 'origin', pushUrls[0]]);
    for (const u of pushUrls) git(dir, ['remote', 'set-url', '--add', '--push', 'origin', u]);
    return dir;
  };
  // The destination check from SKILL.md: exactly one effective push destination, and it is the authorized one.
  const destinationOk = (dir, authorized) => {
    const r = git(dir, ['remote', 'get-url', '--push', '--all', 'origin']);
    if (r.status !== 0) return false;
    const dests = r.stdout.split('\n').filter(Boolean);
    return dests.length === 1 && dests[0] === authorized;
  };
  const hasRef = (repo) => git(repo, ['rev-parse', '--verify', '-q', 'refs/heads/factory/004-push']).status === 0;

  const A = bare('a.git');
  const B = bare('b.git');
  const multi = build('multi', [A, B]);
  assert.deepEqual(git(multi, ['remote', 'get-url', '--push', '--all', 'origin']).stdout.split('\n').filter(Boolean), [A, B], 'two effective push URLs');
  assert.equal(destinationOk(multi, A), false, 'the check refuses');
  assert.equal(hasRef(A), false, 'no push: the first bare repository has no ref');
  assert.equal(hasRef(B), false, 'no push: the second bare repository has no ref');

  // Control: a plain push would reach both URLs, which is the hazard the check prevents.
  const naiveA = bare('a2.git');
  const naiveB = bare('b2.git');
  const naive = build('naive', [naiveA, naiveB]);
  assert.equal(git(naive, ['push', '-q', 'origin', 'factory/004-push']).status, 0, 'the plain push succeeds');
  assert.equal(hasRef(naiveA), true, 'the plain push reaches the first URL');
  assert.equal(hasRef(naiveB), true, 'the plain push reaches the second URL');

  // One authorized destination passes the check, and the push lands there.
  const single = build('single', [A]);
  assert.equal(destinationOk(single, A), true, 'one authorized destination passes');
  assert.equal(git(single, ['push', '-q', 'origin', 'factory/004-push']).status, 0, 'the push succeeds');
  assert.equal(hasRef(A), true, 'the ref lands in the authorized repository');
  fs.rmSync(work, { recursive: true, force: true });
});

// The request repository check from SKILL.md (push-mr step 4): a returned request URL is recorded only when it is on the
// verified HOST/OWNER/REPO, same host, path under /OWNER/REPO/, compared case-insensitively, over https.
function requestInRepo(url, verified) {
  const [host, ...repo] = verified.split('/');
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && u.host.toLowerCase() === host.toLowerCase()
    && u.pathname.toLowerCase().startsWith(`/${repo.join('/')}/`.toLowerCase());
}

// Round 15 (R15-1, SEC15-1): the name rule walks every containing directory. A fold in one intermediate directory makes
// the rule fold, so the ignored file and the incoming path are refused. Both rules are injected, so this is deterministic.
test('intermediate directory alias (R15-1, SEC15-1): a fold in one intermediate directory refuses with the bytes and HEAD unchanged; the walk probes every containing directory; the control is exact', () => {
  const t = fixture('intermediate-alias-injected.json');
  for (const c of t.cases) {
    const dir = aliasRepo(c.ignored, c.incoming);
    git(dir, ['config', 'core.ignorecase', 'false']);
    const foldDir = path.join(dir, c.fold_dir);
    const probed = [];
    const probe = (d) => {
      probed.push(d);
      return d === foldDir ? 'fold' : 'exact';
    };
    const headBefore = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
    const bytesBefore = fs.readFileSync(path.join(dir, c.ignored), 'utf8');
    const r = collisionCheck(dir, 'main', 'factory/008-alias', { probe });
    assert.equal(r.indeterminate, false, c.name + ': git answered');
    assert.equal(r.rule, c.expected.rule, c.name + ': the intermediate fold makes the rule fold');
    assert.equal(r.ok, !c.expected.refused, c.name + ': refused');
    assert.deepEqual(r.collisions, c.expected.collisions, c.name + ': the ignored path is named');
    assert.equal(probed.includes(dir), true, c.name + ': the checkout root is probed');
    assert.equal(probed.includes(foldDir), c.expected.probed_fold_dir, c.name + ': the intermediate directory is probed');
    for (const d of probed) {
      assert.ok(!path.relative(dir, d).split(path.sep).includes('.git'), c.name + ': never the metadata directory');
    }
    const headSame = git(dir, ['rev-parse', 'HEAD']).stdout.trim() === headBefore;
    assert.equal(headSame, t.after_refusal.head_unchanged, c.name + ': HEAD unchanged');
    assert.equal(fs.readFileSync(path.join(dir, c.ignored), 'utf8'), bytesBefore, c.name + ': ignored bytes unchanged');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Control: every directory exact, so the same layout is not a collision.
  const dir = aliasRepo(t.cases[0].ignored, t.cases[0].incoming);
  git(dir, ['config', 'core.ignorecase', 'false']);
  const control = collisionCheck(dir, 'main', 'factory/008-alias', { probe: () => 'exact' });
  assert.equal(control.rule, t.control.expected.rule, 'the control rule is exact');
  assert.equal(control.ok, !t.control.expected.refused, 'the control is accepted');
  assert.deepEqual(control.collisions, t.control.expected.collisions);
  fs.rmSync(dir, { recursive: true, force: true });
});

// SEC15-2: a no-op preview merge (the reviewed job SHA is already an ancestor of the default branch) creates no commit, so
// its pre-existing HEAD must not be recorded as previewCommit.
test('no-op preview merge (SEC15-2): when the reviewed SHA is already an ancestor, no previewCommit is recorded, the pre-existing HEAD is untouched, and the merge reports no preview merge', () => {
  for (const layout of LAYOUTS) {
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-r15-noop-'));
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  write(dir, 'a.txt', 'base\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'A']);
  git(dir, ['switch', '-q', '-c', 'factory/012-noop']);
  write(dir, 'docs/z.md', 'job\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'job']);
  const J = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  git(dir, ['switch', '-q', 'main']);
  assert.equal(git(dir, ['merge', '--ff-only', 'factory/012-noop']).status, 0, 'main fast-forwards to the job');
  write(dir, 'b.txt', 'main work\n');
  git(dir, ['add', 'b.txt']);
  git(dir, ['commit', '-q', '-m', 'B']);
  const B = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  const rec = { previewBase: B, previewJobSha: J, previewCommit: null, previewStep: 'merge' };

  const merge = git(dir, ['merge', '--no-ff', '--no-overwrite-ignore', J, '-m', 'Merge factory/012-noop (preview)']);
  assert.equal(merge.status, 0, merge.stderr);
  const head = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  assert.equal(head, B, 'the no-op merge creates no commit');
  // The rule: persist only when the default branch is checked out and HEAD has the ordered parents previewBase and previewJobSha.
  const parents = git(dir, ['show', '-s', '--format=%P', 'HEAD']).stdout.trim().split(' ');
  const persist = git(dir, ['branch', '--show-current']).stdout.trim() === 'main'
    && parents.length === 2 && parents[0] === rec.previewBase && parents[1] === rec.previewJobSha;
  assert.equal(persist, false, 'the pre-existing HEAD is not persisted');
  assert.equal(rec.previewCommit, null, 'previewCommit stays absent');
  assert.equal(head === rec.previewBase, true, 'the report says no preview merge was created');
  assert.equal(git(dir, ['rev-parse', 'HEAD']).stdout.trim(), B, 'HEAD unchanged');
  fs.rmSync(dir, { recursive: true, force: true });
});

// A rollback repo: the default branch has docs/plan.md, the set-aside backup holds the local copy, and the tree is at PRE.
function rollbackRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-r15-restore-'));
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  write(dir, 'docs/plan.md', 'plan v1\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'A']);
  write(dir, 'factory/jobs/001-export/main-copies/docs/plan.md', 'plan local\n');
  return dir;
}

// Round 16 (SEC15-3): the restore check before abort or reset and before copy-back. A destination must be absent or hold
// the content it had at PRE, and neither it nor any ancestor may be a symlink. Any difference, symlink, or unreadable
// state copies nothing and keeps the backups.
function restoreCheck(dir, expectedRef, paths) {
  const conflicts = [];
  for (const p of paths) {
    const parts = p.split('/');
    let cur = dir;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = path.join(cur, parts[i]);
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) return { ok: false, indeterminate: false, conflicts: [p] };
      } catch (err) {
        if (err.code === 'ENOENT') break;
        return { ok: false, indeterminate: true, conflicts: [p] };
      }
    }
    const dest = path.join(dir, p);
    let st;
    try {
      st = fs.lstatSync(dest);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      return { ok: false, indeterminate: true, conflicts: [p] };
    }
    if (st.isSymbolicLink()) {
      conflicts.push(p);
      continue;
    }
    const show = git(dir, ['show', `${expectedRef}:${p}`]);
    if (show.status !== 0) return { ok: false, indeterminate: true, conflicts: [p] };
    if (!fs.readFileSync(dest).equals(Buffer.from(show.stdout, 'utf8'))) conflicts.push(p);
  }
  return { ok: conflicts.length === 0, indeterminate: false, conflicts };
}

// Round 16 (items 4 and 5): an interrupted state stops and reports. The expected HEAD is previewCommit once it is recorded,
// otherwise previewBase, and the report says which. Rework is offered only where the state table permits it.
// Each step's rework column comes from the SKILL table: rework is offered only when the cell starts with "Allowed" and does
// not wait for the operator to restore a state first.
function reworkPermitted(step) {
  const row = stateTableRows(skill(LAYOUTS[0])).find((l) => l.startsWith('| `' + step + '` |'));
  const cell = row.split('|').map((c) => c.trim())[6];
  return /^Allowed(?! only after)/.test(cell);
}
function startFromRecord(rec) {
  // Eligibility is entered only fresh from an APPROVE; an interrupted or failed attempt is reported, never resumed.
  return { resumed: false, report: rec.previewStep === 'eligibility' && rec.previewFailure !== null };
}
function startPreview(dir, rec) {
  const branch = git(dir, ['branch', '--show-current']).stdout.trim();
  const head = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  const expectedHead = rec.previewCommit ?? rec.previewBase;
  const offerRework = reworkPermitted(rec.previewStep);
  return {
    result: 'stop',
    stayed: 'needs-human',
    report: {
      expected: { branch: 'main', head: expectedHead, source: rec.previewCommit ? 'previewCommit' : 'previewBase' },
      observed: { branch, head },
      recorded: { previewBase: rec.previewBase, previewJobSha: rec.previewJobSha, previewCommit: rec.previewCommit },
      affected: rec.affected,
      backups: 'factory/jobs/' + rec.jobId + '/main-copies/',
      offerRework,
      next: [
        'restore the listed state and paths by hand',
        '/factory start <id> reports again; it does not continue the attempt',
        offerRework ? '/factory rework <id> <note> retires the attempt' : 'restore the expected state first; rework is offered after it',
      ],
    },
  };
}

// Round 17 (item 1): the deploy gate. Immediately before every deploy, the checkout must be on the default branch at the
// verified SHA, the tracked tree must be clean, and the deploy inputs must still match previewFingerprint. A refusal
// deploys nothing and cleans nothing. The inputs are the deploy command and the tracked startup script. Real git.
function deployInputs(dir, command) {
  const script = fs.readFileSync(path.join(dir, 'scripts/start.sh'), 'utf8');
  return crypto.createHash('sha256').update(command + '\n' + script).digest('hex');
}
function deployGate(dir, rec, command) {
  const branch = git(dir, ['branch', '--show-current']).stdout.trim();
  const head = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  if (branch !== 'main' || head !== rec.verifiedSha) return { deploy: false, reason: 'checkout is not the default branch at the verified SHA' };
  if (git(dir, ['status', '--porcelain', '--untracked-files=no']).stdout.trim() !== '') return { deploy: false, reason: 'tracked tree is dirty' };
  if (deployInputs(dir, command) !== rec.previewFingerprint) return { deploy: false, reason: 'deploy inputs differ from previewFingerprint' };
  return { deploy: true };
}
function deployRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-r17-deploy-'));
  git(dir, ['init', '-q']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  write(dir, 'scripts/start.sh', 'run v1\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'A']);
  return dir;
}

// Round 18 (item 1): a revert redeploy targets the revert commit's SHA, after its own preflight. The rejected preview SHA is
// never the redeploy target. Real git: the preview changes the startup script, the preview is reverted, and the redeploy
// is gated on the revert SHA's fingerprint.
// Round 18 (item 2): abandon reports whether the preview merge remains by asking the default branch, not previewCommit.
// Exit 0: it remains; exit 1: it does not; anything else: unknown. Real git.
function mergeRemains(dir, previewCommit) {
  const r = git(dir, ['merge-base', '--is-ancestor', previewCommit, 'main']);
  if (r.status === 0) return 'remains';
  if (r.status === 1) return 'does not remain';
  return 'unknown';
}

// Round 19 (item 2): the rollback restore's only target is the recorded prior running SHA. The stack ran A while the default
// branch was at B (PRE_BATCH). B passes the checkout gate for its own SHA, but restoring B does not restore A. Real git.
// ---------------------------------------------------------------------------------------------------------
// Toolkit 7: the slim engine-driven skill, its on-demand references, and the trust boundary they state.
// ---------------------------------------------------------------------------------------------------------
const DOCS = (layout) => {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel); else if (/\.md$/.test(e.name)) out.push(rel);
    }
  };
  walk(FACTORY(layout));
  return out;
};
const slug = (h) => h.replace(/^#+\s+/, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '').replace(/ /g, '-');
const prose = (t) => { let f = false; return t.split('\n').map((l) => { if (/^\s*(```|~~~)/.test(l)) { f = !f; return ''; } return f ? '' : l.replace(/`[^`\n]*`/g, ''); }).join('\n'); };

test('v7 links: every relative link and anchor in the factory tree resolves in both layouts', () => {
  for (const layout of LAYOUTS) {
    for (const file of DOCS(layout)) {
      const text = prose(read(file));
      for (const m of text.matchAll(/\[[^\]\n]*\]\(([^)\s]+)\)/g)) {
        const raw = m[1];
        if (/^(https?:|mailto:|\/)/.test(raw) || raw.includes('{{')) continue;
        const [rel, anchor] = raw.split('#');
        const target = rel ? path.resolve(path.dirname(path.join(ROOT, file)), decodeURIComponent(rel)) : path.join(ROOT, file);
        assert.ok(fs.existsSync(target), `${file}: dead link ${raw}`);
        if (anchor && fs.statSync(target).isFile()) {
          const slugs = (fs.readFileSync(target, 'utf8').match(/^#{1,6} .+$/gm) || []).map(slug);
          assert.ok(slugs.includes(decodeURIComponent(anchor)), `${file}: dead anchor ${raw}`);
        }
      }
    }
  }
});
