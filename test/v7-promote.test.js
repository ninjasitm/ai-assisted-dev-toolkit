'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const symlink = require('./helpers/symlink.js');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const yaml = require('yaml');
const { sign, contentTree, triggers } = require('../scripts/v7-promote');
const { issuer, suiteReport, comparisonReport, mergedPull } = require('./helpers/eval-proof.js');
const signing = { skip: process.platform !== 'linux' && 'The release signer needs the Linux bubblewrap sandbox' };

const script = path.join(__dirname, '../scripts/v7-promote.js');
const workflow = yaml.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish.yml'), 'utf8'));
const step = workflow.jobs.promote.steps.find(s => s.id === 'verify').run;
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const recordPath = 'release/qualification/7.0.0.json';
const repo = 'test/repo';
const name = 'nitm-ai-assisted-dev-toolkit';

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

// Builds C, packs a candidate tarball, commits the record as P, then applies one fault.
function fixture(t, fault = {}) {
  const version = fault.version || '7.0.0';
  const recordPath = `release/qualification/${version}.json`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-promote-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  write(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  const { scratch, key } = issuer(dir);
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const qualification = { qualified: true, codeSha256: 'a'.repeat(64), reviewSha256: 'b'.repeat(64) };
  write(path.join(dir, 'evals/live/baseline/qualify.js'), `exports.qualification = () => (${JSON.stringify(qualification)});`);
  write(path.join(dir, 'evals/live/baseline/extract.js'), 'exports.extract = ref => ref;');
  write(path.join(dir, 'evals/live/baseline/score.js'), 'exports.pair = (cell, v6, v7) => ({ cell, v6, v7 });');
  write(path.join(dir, 'evals/live/baseline/verdict.js'), 'exports.summarize = () => ({ paid: true, verdict: "PASS", assumptions: [] });');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'evaluated');
  const evaluated = git(dir, 'rev-parse', 'HEAD');
  const tree = contentTree(dir, evaluated, version);
  const report = path.join(scratch, 'paid.md'), scripted = path.join(scratch, 'scripted.md'), comparison = path.join(scratch, 'comparison.json');
  const suite = { commit: evaluated, tree, version, evidence: scratch };
  write(report, suiteReport(suite));
  write(scripted, suiteReport({ ...suite, kind: 'scripted' }));
  write(comparison, JSON.stringify({ ...comparisonReport(evaluated, version, scratch), ...qualification, assumptions: { count: 0, pairs: [] } }));
  sign({ cwd: dir, report, scripted, comparison, commit: evaluated, key, evidence: scratch });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'eval proof');
  const c = git(dir, 'rev-parse', 'HEAD');

  const packed = {
    'package/package.json': JSON.stringify({ name, version, ...fault.packedPackage }),
    'package/bin/nitm-engine/manifest.json': JSON.stringify({ sourceRevision: fault.sourceRevision || c }),
  };
  for (const [file, data] of Object.entries(packed)) write(path.join(root, 'contents', file), data);
  const artifact = path.join(root, 'candidate');
  fs.mkdirSync(artifact);
  const tarball = path.join(artifact, `${name}-${version}.tgz`);
  execFileSync('tar', ['-czf', tarball, '-C', path.join(root, 'contents'), ...Object.keys(packed)]);

  const verdict = () => ({ verdict: 'PASS', evidenceSha256: 'e'.repeat(64), reviewedBy: 'Reviewer' });
  const record = {
    schema: 1, version, candidateRevision: c, candidateRunId: 42,
    tarballSha256: sha256(fs.readFileSync(tarball)),
    targets: { 'linux-amd64': { harness: 'opencode', harnessVersion: '2.6.7', executableSha256: 'f'.repeat(64),
      verdicts: Object.fromEntries(triggers.map(trigger => [trigger, verdict()])) } },
  };
  fault.record?.(record);
  write(path.join(dir, recordPath), fault.text ? fault.text(record) : JSON.stringify(record, null, 2));
  if (fault.extraFile) write(path.join(dir, 'extra.txt'), 'x');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'qualification');
  const p = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'update-ref', 'refs/remotes/origin/main', p);

  const facts = {
    run: { id: 42, repository: { full_name: repo }, head_repository: { full_name: repo }, path: '.github/workflows/publish.yml',
      head_sha: c, head_branch: 'main', event: 'workflow_run', status: 'completed' },
    jobs: { jobs: [{ name: 'verify', run_id: 42, conclusion: 'success' }] },
    tests: { workflow_runs: [{ head_sha: p, head_branch: 'main', event: 'push', conclusion: 'success',
      path: '.github/workflows/test.yml', repository: { full_name: repo } }] },
    published: { name, versions: { '6.0.0': {} }, time: { '6.0.0': 'then' } },
    pulls: [mergedPull(p, repo)],
    'candidate-pulls': [mergedPull(c, repo)],
  };
  fault.after?.({ dir, c, p, facts, artifact, tarball });
  const files = {};
  for (const [key, value] of Object.entries(facts)) {
    files[key] = path.join(root, `${key}.json`);
    fs.writeFileSync(files[key], JSON.stringify(value));
  }
  return { root, dir, c, p, facts, files, artifact, record };
}

const verify = f => spawnSync(process.execPath, [script, 'verify', '--repo', repo, '--head', f.p,
  '--run', f.files.run, '--jobs', f.files.jobs, '--tests', f.files.tests, '--published', f.files.published,
  '--artifact', f.artifact, '--pulls', f.files.pulls, '--candidate-pulls', f.files['candidate-pulls']], { cwd: f.dir, encoding: 'utf8' });

test('promotion accepts the retained candidate and names those bytes', signing, t => {
  const f = fixture(t);
  const result = verify(f);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { version: '7.0.0', candidateRevision: f.c,
    tarball: path.join(f.artifact, `${name}-7.0.0.tgz`), sha256: f.record.tarballSha256 });
});

test('a prerelease candidate is promoted like a release', signing, t => {
  const f = fixture(t, { version: '7.0.0-rc.1' });
  const result = verify(f);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).version, '7.0.0-rc.1');
});

test('a tag already on the promotion commit is accepted', signing, t => {
  const f = fixture(t, { after: ({ dir }) => git(dir, 'tag', '-a', '7.0.0', '-m', 'release') });
  assert.equal(verify(f).status, 0);
});

const target = r => r.targets['linux-amd64'];
const commitAfter = (dir, file) => {
  write(path.join(dir, file), 'x');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'later');
};

const faults = {
  // Record schema and trigger set
  'extra field': [{ record: r => { r.note = 'x'; } }, /Record must have exactly/],
  'missing field': [{ record: r => { delete r.candidateRunId; } }, /Record must have exactly/],
  'wrong schema': [{ record: r => { r.schema = 2; } }, /schema must be 1/],
  'run id as string': [{ record: r => { r.candidateRunId = '42'; } }, /positive integer/],
  'short revision': [{ record: r => { r.candidateRevision = 'abc'; } }, /40-character/],
  'bad tarball digest form': [{ record: r => { r.tarballSha256 = 'ABC'; } }, /64 hex/],
  'duplicate key': [{ text: r => JSON.stringify(r).replace('"verdict":"PASS"', '"verdict":"FAIL","verdict":"PASS"') }, /Duplicate key/],
  'no target': [{ record: r => { r.targets = {}; } }, /at least one/],
  'unsupported target': [{ record: r => { r.targets['darwin-arm64'] = target(r); } }, /Unsupported target/],
  'unsupported harness build': [{ record: r => { target(r).harnessVersion = '2.6.8'; } }, /Unsupported harness/],
  'bad executable digest': [{ record: r => { target(r).executableSha256 = ''; } }, /executableSha256/],
  'missing trigger': [{ record: r => { delete target(r).verdicts['shell.env']; } }, /verdicts must have exactly/],
  'extra trigger': [{ record: r => { target(r).verdicts['other'] = target(r).verdicts['shell.env']; } }, /verdicts must have exactly/],
  'failed verdict': [{ record: r => { target(r).verdicts['context.usage'].verdict = 'FAIL'; } }, /is not PASS/],
  'no evidence digest': [{ record: r => { target(r).verdicts['shell.env'].evidenceSha256 = 'x'; } }, /evidence digest/],
  'no reviewer': [{ record: r => { target(r).verdicts['shell.env'].reviewedBy = ' '; } }, /reviewer/],
  'record for another version': [{ record: r => { r.version = '7.0.1'; } }, /does not match package.json/],
  // Candidate run
  'different run': [{ after: ({ facts }) => { facts.run.id = 43; } }, /different run/],
  'other repository': [{ after: ({ facts }) => { facts.run.repository.full_name = 'other/repo'; } }, /another repository/],
  'fork head': [{ after: ({ facts }) => { facts.run.head_repository.full_name = 'other/repo'; } }, /another repository/],
  'other workflow': [{ after: ({ facts }) => { facts.run.path = '.github/workflows/test.yml'; } }, /not publish.yml/],
  'run for other commit': [{ after: ({ facts, p }) => { facts.run.head_sha = p; } }, /different commit/],
  'run off main': [{ after: ({ facts }) => { facts.run.head_branch = 'dev'; } }, /not on main/],
  'disallowed event': [{ after: ({ facts }) => { facts.run.event = 'pull_request'; } }, /event is not allowed/],
  'run unfinished': [{ after: ({ facts }) => { facts.run.status = 'in_progress'; } }, /not completed/],
  'verify failed': [{ after: ({ facts }) => { facts.jobs.jobs[0].conclusion = 'failure'; } }, /verify job/],
  'verify skipped': [{ after: ({ facts }) => { facts.jobs.jobs = []; } }, /verify job/],
  // Tarball and package
  'tarball altered': [{ after: ({ tarball }) => fs.appendFileSync(tarball, 'x') }, /digest does not match/],
  'artifact expired': [{ after: ({ artifact }) => fs.rmSync(artifact, { recursive: true }) }, /expired.*Build a new candidate/],
  'two tarballs': [{ after: ({ artifact, tarball }) => fs.copyFileSync(tarball, path.join(artifact, 'b.tgz')) }, /missing or expired/],
  'engine from other commit': [{ sourceRevision: 'a'.repeat(40) }, /different commit/],
  'packaged version differs': [{ packedPackage: { version: '7.0.1' } }, /name or version/],
  'packaged name differs': [{ packedPackage: { name: 'other' } }, /name or version/],
  // History
  'candidate not an ancestor': [{ after: ({ dir, c, facts }) => {
    const other = git(dir, 'commit-tree', `${c}^{tree}`, '-m', 'unrelated');
    const record = JSON.parse(fs.readFileSync(path.join(dir, recordPath)));
    record.candidateRevision = facts.run.head_sha = other;
    write(path.join(dir, recordPath), JSON.stringify(record));
    git(dir, 'commit', '-qam', 'record');
    const head = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/main', head);
    facts.tests.workflow_runs[0].head_sha = head;
  }, rehead: true }, /not an ancestor/],
  'other change with the record': [{ extraFile: true }, /may be added after the candidate/],
  'promotion not current main': [{ after: ({ dir, c }) => git(dir, 'update-ref', 'refs/remotes/origin/main', c) }, /current origin\/main/],
  'checkout moved': [{ after: ({ dir }) => commitAfter(dir, 'later.txt') }, /current origin\/main/],
  'Test not passed': [{ after: ({ facts }) => { facts.tests.workflow_runs = []; } }, /Test has not passed/],
  'Test failed': [{ after: ({ facts }) => { facts.tests.workflow_runs[0].conclusion = 'failure'; } }, /Test has not passed/],
  // Registry and tags
  'already published': [{ after: ({ facts }) => { facts.published.versions['7.0.0'] = {}; } }, /already published/],
  'unpublished before': [{ after: ({ facts }) => { facts.published.time['7.0.0'] = 'then'; } }, /already published/],
  'registry error body': [{ after: ({ facts }) => { facts.published = { error: 'Not found' }; } }, /separately approved first publication/],
  'tag on another commit': [{ after: ({ dir, c }) => git(dir, 'tag', '7.0.0', c) }, /points to another commit/],
};

for (const [label, [fault, expected]] of Object.entries(faults)) {
  test(`promotion refuses: ${label}`, signing, t => {
    const f = fixture(t, fault);
    if (fault.rehead) f.p = git(f.dir, 'rev-parse', 'HEAD');
    const result = verify(f);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
  });
}

test('a symlinked record is refused', signing, t => {
  const f = fixture(t);
  fs.rmSync(path.join(f.dir, recordPath));
  if (!symlink(t, '../../package.json', path.join(f.dir, recordPath))) return;
  git(f.dir, 'commit', '-qam', 'link');
  f.p = git(f.dir, 'rev-parse', 'HEAD');
  git(f.dir, 'update-ref', 'refs/remotes/origin/main', f.p);
  f.facts.tests.workflow_runs[0].head_sha = f.p;
  fs.writeFileSync(f.files.tests, JSON.stringify(f.facts.tests));
  assert.match(verify(f).stderr, /No regular record file/);
});

test('run-id validates the whole record before the workflow uses it', signing, t => {
  const f = fixture(t);
  const file = path.join(f.dir, recordPath);
  const run = () => spawnSync(process.execPath, [script, 'run-id', file], { encoding: 'utf8' });
  assert.equal(run().stdout, '42\n');
  fs.writeFileSync(file, JSON.stringify({ ...f.record, candidateRunId: '42; echo no' }));
  assert.equal(run().status, 1);
});

for (const good of [true, false]) {
  test(`workflow verification step ${good ? 'keeps exactly the retained bytes' : 'stops on refusal'}`,
    { skip: process.platform !== 'linux' && 'the release workflow step runs in Linux bash' }, t => {
    const f = fixture(t);
    const temp = path.join(f.root, 'temp');
    fs.mkdirSync(path.join(temp, 'facts'), { recursive: true });
    for (const file of Object.values(f.files)) fs.copyFileSync(file, path.join(temp, 'facts', path.basename(file)));
    fs.cpSync(f.artifact, path.join(temp, 'candidate'), { recursive: true });
    if (!good) fs.rmSync(path.join(temp, 'candidate'), { recursive: true });
    // The script is added untracked so the fixture history stays record-only.
    write(path.join(f.dir, 'scripts/v7-promote.js'), fs.readFileSync(script));
    const output = path.join(f.root, 'output');
    const result = spawnSync('bash', ['-c', step], { cwd: f.dir, encoding: 'utf8', env: { ...process.env,
      RUNNER_TEMP: temp, GITHUB_REPOSITORY: repo, GITHUB_SHA: f.p, GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: path.join(f.root, 'summary') } });
    if (good) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(output, 'utf8'), `sha256=${f.record.tarballSha256}\n`);
      assert.equal(sha256(fs.readFileSync(path.join(temp, 'promoted', `${name}-7.0.0.tgz`))), f.record.tarballSha256);
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Build a new candidate/);
      assert.ok(!fs.existsSync(path.join(temp, 'promoted')));
    }
  });
}

test('the trigger list covers the current plugin and matches the release instructions', () => {
  assert.deepEqual(triggers, ['gate.refused', 'reminder.added', 'answer.delivered', 'session.completed', 'session.failed',
    'decision.required', 'shell.env', 'skill.invoked', 'context.usage']);
  const readme = fs.readFileSync(path.join(__dirname, '../release/qualification/README.md'), 'utf8');
  assert.deepEqual([...readme.matchAll(/"([a-z]+\.[a-z]+)": \{ "verdict"/g)].map((m) => m[1]), triggers);
  assert.match(readme, /all nine live results/);
});
