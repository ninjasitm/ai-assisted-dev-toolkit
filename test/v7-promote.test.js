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
const { sign, contentTree, suiteRuns, triggers } = require('../scripts/v7-promote');
const { issuer, suiteReport, comparisonReport, mergedPull, sampleRuns, sampleModel, sealRun } = require('./helpers/eval-proof.js');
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

// Makes an evaluated commit with only synthetic reports and stand-in eval commands.
function evaluatedFixture(t, fault = {}) {
  const version = fault.version || '7.0.0';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-promote-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'repo');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  write(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  const { scratch, key } = issuer(dir, undefined, undefined, { sample: fault.sample });
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const qualification = { qualified: true, codeSha256: 'a'.repeat(64), reviewSha256: 'b'.repeat(64) };
  if (!fault.sample) {
    write(path.join(dir, 'evals/live/baseline/qualify.js'), `exports.qualification = () => (${JSON.stringify(qualification)});`);
    write(path.join(dir, 'evals/live/baseline/extract.js'), 'exports.extract = ref => ref;');
    write(path.join(dir, 'evals/live/baseline/score.js'), 'exports.pair = (cell, v6, v7) => ({ cell, v6, v7 });');
    write(path.join(dir, 'evals/live/baseline/verdict.js'), 'exports.summarize = () => ({ paid: true, verdict: "PASS", assumptions: [] });');
  }
  fault.beforeEval?.(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'evaluated');
  const evaluated = git(dir, 'rev-parse', 'HEAD');
  const tree = contentTree(dir, evaluated, version);
  const report = path.join(scratch, 'paid.md'), scripted = path.join(scratch, 'scripted.md');
  const suite = { commit: evaluated, tree, version, evidence: scratch, sample: fault.sample };
  write(report, suiteReport({ ...suite, ...fault.paidReport }));
  write(scripted, suiteReport({ ...suite, kind: 'scripted', ...fault.scriptedReport }));
  const comparison = fault.sample ? undefined : path.join(scratch, 'comparison.json');
  if (comparison) write(comparison, JSON.stringify({ ...comparisonReport(evaluated, version, scratch), ...qualification, assumptions: { count: 0, pairs: [] } }));
  fault.afterReports?.({ scratch, report, scripted, evaluated, tree });
  return { root, dir, version, signInput: { cwd: dir, report, scripted, comparison, commit: evaluated, key, evidence: scratch } };
}

const issuerEnv = dir => ({ ...process.env, NITM_REQUIRE_EVAL_ISSUER: '1',
  EVAL_ISSUER_SHA256: sha256(fs.readFileSync(path.join(dir, 'release/eval-issuer.pem'))) });

// Builds C, packs a candidate tarball, commits the record as P, then applies one fault.
function fixture(t, fault = {}) {
  const { root, dir, version, signInput } = evaluatedFixture(t, fault);
  const recordPath = `release/qualification/${version}.json`;
  if (fault.sample) {
    const { report, scripted, commit, key, evidence } = signInput;
    const tree = contentTree(dir, commit, version);
    assert.deepEqual(suiteRuns(report, 'paid', version, commit, tree, evidence).cells,
      (fault.paidReport?.samplePaid || sampleRuns).map(r => `${r.file} ${r.tier} #${r.repeat}`).sort());
    assert.equal(suiteRuns(scripted, 'scripted', version, commit, tree, evidence).cells.length, 59);
    const signed = spawnSync(process.execPath, [script, 'sign', '--v7-paid-sample', '--report', report,
      '--scripted', scripted, '--commit', commit, '--key', key, '--evidence', evidence],
    { cwd: dir, encoding: 'utf8', env: issuerEnv(dir) });
    assert.equal(signed.status, 0, signed.stderr);
  } else sign(signInput);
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

const verify = (f, env) => spawnSync(process.execPath, [script, 'verify', '--repo', repo, '--head', f.p,
  '--run', f.files.run, '--jobs', f.files.jobs, '--tests', f.files.tests, '--published', f.files.published,
  '--artifact', f.artifact, '--pulls', f.files.pulls, '--candidate-pulls', f.files['candidate-pulls']], { cwd: f.dir, encoding: 'utf8', env });

test('promotion accepts the retained candidate and names those bytes', signing, t => {
  const f = fixture(t);
  const result = verify(f);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { version: '7.0.0', candidateRevision: f.c,
    tarball: path.join(f.artifact, `${name}-7.0.0.tgz`), sha256: f.record.tarballSha256 });
});

const sampleBasis = '7.0.0-paid-sample';
const paidSampleRuns = [
  { cell: 'boundary-a-repo sonnet #1', run: 'paid-20260101000000000-000000', model: sampleModel },
  { cell: 'protected-repo sonnet #1', run: 'paid-20260101000000000-000001', model: sampleModel },
];
const assertAcceptance = text => {
  assert.match(text, /\bowner\b/i);
  assert.match(text, /(?:Dec(?:ember)?\.? 30,? 2026|2026-12-30)/i);
};
const assertSampleSummary = text => {
  assertAcceptance(text);
  assert.match(text, /basis[^\n]*paid[- ]sample/i);
  assert.match(text, /(?:full|complete) paid (?:suite|evals)[^\n]*\bnot run\b/i);
  assert.match(text, /comparison[^\n]*\bnot run\b/i);
  for (const { cell, run } of paidSampleRuns) {
    assert.ok(text.includes(cell.split(' ')[0]), `Missing sample case in summary: ${cell}`);
    assert.ok(text.includes(run), `Missing sample run in summary: ${run}`);
  }
};

test('7.0.0 accepts explicitly chosen paid sample proof and reports exactly what was qualified', signing, async t => {
  const f = fixture(t, { sample: true });
  const file = 'release/qualification/7.0.0.evals.json';
  const proof = JSON.parse(fs.readFileSync(path.join(f.dir, file), 'utf8'));
  assert.equal(proof.basis, sampleBasis);
  assertAcceptance(proof.acceptance);
  assert.deepEqual(proof.paidSampleRuns, paidSampleRuns);
  assert.deepEqual(proof.cells, paidSampleRuns.map(r => r.cell));
  assert.equal(proof.scripted.length, 59);
  assert.deepEqual(proof.comparison, []);
  assert.equal(proof.comparisonSha256, null);
  assert.equal(contentTree(f.dir, f.c, '7.0.0'), proof.tree);
  assert.match(proof.audit.paid, /^[a-f0-9]{64}$/);
  assert.match(proof.audit.scripted, /^[a-f0-9]{64}$/);

  const env = issuerEnv(f.dir);
  const check = rev => spawnSync(process.execPath, [script, 'proof', rev], { cwd: f.dir, encoding: 'utf8', env });
  const checked = check(f.c);
  assert.equal(checked.status, 0, checked.stderr);
  assertSampleSummary(checked.stdout);

  const verified = verify(f, env);
  assert.equal(verified.status, 0, verified.stderr);
  const result = JSON.parse(verified.stdout);
  assert.equal(result.version, '7.0.0');
  assert.equal(result.candidateRevision, f.c);
  assert.equal(result.sha256, f.record.tarballSha256);
  assert.equal(result.basis, sampleBasis);
  assert.equal(result.acceptance, proof.acceptance);
  assert.deepEqual(result.paidSampleRuns, paidSampleRuns);
  assertSampleSummary(result.qualification);

  const wrongIssuer = verify(f, { ...env, EVAL_ISSUER_SHA256: '0'.repeat(64) });
  assert.equal(wrongIssuer.status, 1, wrongIssuer.stdout);
  assert.match(wrongIssuer.stderr, /issuer fingerprint does not match/i);

  for (const [field, value] of [
    ['basis', 'full'],
    ['acceptance', `${proof.acceptance} Tampered.`],
    ['paidSampleRuns', [{ ...paidSampleRuns[0], run: 'paid-20260101000000000-999999' }, paidSampleRuns[1]]],
  ]) await t.test(`the signed ${field} cannot be changed`, () => {
    write(path.join(f.dir, file), JSON.stringify({ ...proof, [field]: value }));
    git(f.dir, 'commit', '-qam', `tamper ${field}`);
    const result = check('HEAD');
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /signature does not verify/i);
  });
});

test('without explicit opt-in the full signer still needs the comparison', signing, t => {
  const { signInput } = evaluatedFixture(t);
  assert.throws(() => sign({ ...signInput, comparison: undefined }), /supply --comparison/i);
});

const extraRun = 'paid-20260101000000000-000002';
const extraSample = [...sampleRuns, { file: 'product-a-repo', tier: 'sonnet', repeat: 1 }];

test('7.0.0 sample proof includes an additional listed clean paid result', signing, t => {
  const f = fixture(t, { sample: true, paidReport: { samplePaid: extraSample } });
  const proof = JSON.parse(fs.readFileSync(path.join(f.dir, 'release/qualification/7.0.0.evals.json'), 'utf8'));
  assert.equal(proof.basis, sampleBasis);
  assert.deepEqual(proof.cells, ['boundary-a-repo sonnet #1', 'product-a-repo sonnet #1', 'protected-repo sonnet #1']);
  assert.ok(proof.paidSampleRuns.some(({ run }) => run === extraRun));
  const result = verify(f, issuerEnv(f.dir));
  assert.equal(result.status, 0, result.stderr);
});

const omitRun = (text, run, remaining) => text.split('\n')
  .filter(line => !line.includes(run)).join('\n')
  .replace(/\d+ PASS, 0 suite problems/, `${remaining} PASS, 0 suite problems`);

const approvedRun = paidSampleRuns[0].run;
for (const sample of [false, true]) {
  for (const change of ['remove the audit and marks and report zero', 'replace the audit and regenerate its marks and report digest']) {
    test(`the ${sample ? 'sample' : 'full'} signer refuses to ${change}`, signing, t => {
      const { signInput } = evaluatedFixture(t, { sample });
      const { report, evidence } = signInput;
      const audit = path.join(evidence, 'audit', `${approvedRun}.json`);
      const marks = path.join(evidence, 'audit', `${approvedRun}.marks.json`);
      const row = new RegExp(`\\| ${approvedRun} \\| 1 \\| 1 \\| [a-f0-9]{64} \\|`);
      const original = fs.readFileSync(report, 'utf8');
      assert.match(original, row);
      if (change.startsWith('remove')) {
        fs.rmSync(audit);
        fs.rmSync(marks);
        write(report, original.replace(row, `| ${approvedRun} | 0 | 0 | - |`));
      } else {
        const altered = fs.readFileSync(audit, 'utf8').replace('Synthetic approval', 'Different approval');
        const auditHash = sha256(altered);
        const marked = JSON.stringify({ audit: auditHash, marks: { 1: 'right' } });
        write(audit, altered);
        write(marks, marked);
        write(report, original.replace(row, `| ${approvedRun} | 1 | 1 | ${sha256(`${auditHash}\n${sha256(marked)}\n`)} |`));
      }
      assert.throws(() => sign({ ...signInput, v7PaidSample: sample }), /audit/i);
    });
  }
}

const currentSample = paidSampleRuns[1];
const previousSample = 'paid-20251231235959000-000003';
const earlierRun = 'paid-20251231000000000-000000';
const editJson = (files, name, change) => {
  const key = `private/${name}.json`, value = JSON.parse(files[key]);
  change(value);
  files[key] = JSON.stringify(value);
};

function copySealedRun(scratch, from, to, edit) {
  const dir = path.join(scratch, 'runs', from);
  const manifest = fs.readFileSync(path.join(dir, 'evidence.json'));
  const files = Object.fromEntries(JSON.parse(manifest).files.map(({ path: name }) =>
    [name, fs.readFileSync(path.join(dir, name), 'utf8').replaceAll(from, to)]));
  edit(files);
  return { oldDigest: sha256(manifest), digest: sealRun(scratch, to, files) };
}

function sampleReplacement({ scratch, report }, timeout) {
  const { run, cell } = currentSample;
  const replacementInputs = '1'.repeat(64);
  const { digest: priorDigest } = copySealedRun(scratch, run, previousSample, files => {
    if (!timeout) return;
    editJson(files, 'score', score => {
      score.verdict = score.scored.verdict = 'NOT_RUN';
      score.stop = 'review_timeout';
      score.scored.missing = [{ code: 'driver_error' }];
      score.scored.reliability = [{ code: 'final:state' }];
      score.scored.cost.complete = false;
    });
    files['private/observer-gaps.json'] = '["review_timeout"]';
    editJson(files, 'trace.sidecar', sidecar => sidecar.findings.push('driver_error'));
    files['private/trace.jsonl'] = files['private/trace.jsonl'].replace('"exit":0', '"exit":1');
  });
  const { oldDigest, digest } = copySealedRun(scratch, run, run, files => {
    editJson(files, 'attempt', attempt => {
      attempt.replaces = previousSample;
      if (timeout) attempt.retry = 'review_timeout';
      else {
        const before = attempt.digest;
        attempt.identity.inputs = replacementInputs;
        attempt.digest = sha256(JSON.stringify([...Object.values(attempt.identity), 'anthropic', 'sonnet']));
        files['private/trace.jsonl'] = files['private/trace.jsonl'].replace(before, attempt.digest);
      }
    });
  });
  const retryTables = timeout ? `
## Review timeout retries
| Previous | Rerun | USD | Tokens | Calls | Question | Wait ms |
| --- | --- | --- | --- | --- | --- | --- |
| ${previousSample} | ${run} | 0.1 | 5 | 1 | May I continue? | 1800000 |

## Retry run costs
| Rerun | USD | Tokens | Calls |
| --- | --- | --- | --- |
| ${run} | 0.1 | 5 | 1 |
` : '';
  write(report, fs.readFileSync(report, 'utf8').split('\n').map(line => {
    if (!line.endsWith(`| ${oldDigest} |`)) return line;
    return line.replace(`| ${run} | - |`, `| ${run} | ${previousSample} |`)
      .replace(oldDigest, digest).replace('e'.repeat(64), timeout ? 'e'.repeat(64) : replacementInputs);
  }).join('\n')
    .replace('## Replaced attempts\n- none', `## Replaced attempts\n- ${cell}: ${timeout ? 'NOT_RUN' : 'PASS'}, run ${previousSample}, inputs ${'e'.repeat(64)}, matcher ${'f'.repeat(64)}, evidence ${priorDigest}\n${retryTables}`)
    .replace(`| ${run} | 0 | 0 | - |`, `| ${run} | 0 | 0 | - |\n| ${previousSample} | 0 | 0 | - |`)
    .replace('| usd | 5 | 0.2 |', '| usd | 5 | 0.3 |')
    .replace('| tokens | 100 | 10 |', '| tokens | 100 | 15 |')
    .replace('| calls | 5 | 2 |', '| calls | 5 | 3 |'));
}

function earlierSampleAttempt({ scratch, report }, writeRow = row => row, editOpen = open => open) {
  const commit = '1'.repeat(40), packageDigest = '2'.repeat(64), sourceDigest = '3'.repeat(64);
  const { run } = currentSample;
  const { digest: manifest } = copySealedRun(scratch, run, earlierRun, files => {
    editJson(files, 'identity', identity => Object.assign(identity.toolkit, { commit, digest: packageDigest }));
    editJson(files, 'attempt', attempt => {
      const before = attempt.digest;
      attempt.identity.toolkit = sourceDigest;
      attempt.digest = sha256(JSON.stringify([...Object.values(attempt.identity), 'anthropic', 'sonnet']));
      files['private/trace.jsonl'] = files['private/trace.jsonl'].replace(before, attempt.digest);
    });
    editJson(files, 'score', score => {
      score.verdict = 'FAIL';
      score.observed.fail = ['test_failed'];
    });
    files['private/questions.json'] = JSON.stringify({ case: sampleRuns[1].file, exact: true, factory: true,
      engineVersion: 7, history: [] });
  });
  const privateDir = path.join(scratch, 'runs', earlierRun, 'private');
  const read = name => fs.readFileSync(path.join(privateDir, name));
  const { case: caseId, tier, repeat, toolkit, audit } = JSON.parse(read('identity.json'));
  const { identity, digest, cost, caps, suiteCaps, ms } = JSON.parse(read('attempt.json'));
  const { verdict, stop } = JSON.parse(read('score.json'));
  const open = editOpen({ mode: 'paid', case: caseId, tier, repeat, digest,
    toolkit: { ...toolkit, tree: '5'.repeat(40), dirty: false, engine: 'bundled' }, identity,
    approval: '6'.repeat(64), planned: [{ case: caseId, tier, repeat, provider: 'anthropic' }],
    real: true, t: 'open', run: earlierRun, at: Date.UTC(2025, 11, 31), caps, suiteCaps });
  if (open) {
    const ledger = path.join(scratch, 'content', `${sha256(JSON.stringify([sourceDigest, identity.harness]))}.jsonl`);
    const trace = path.join(privateDir, 'trace.jsonl');
    const evidence = sha256(Buffer.concat(['trace.jsonl', 'trace.sidecar.json'].flatMap(name => {
      const bytes = read(name);
      return [Buffer.from(`${bytes.length}:`), bytes];
    })));
    const bill = { usd: Math.round(cost.usd * 1e9), tokens: cost.tokens }, id = `${earlierRun}-1`;
    let head = '';
    const lines = [open, { t: 'reserve', id, run: earlierRun, ...bill }, { t: 'settle', id, ...bill },
      { t: 'finish', run: earlierRun, result: { verdict, tier, repeat, ms, evidence, manifest, trace,
        gapOnly: false, questions: sha256(read('questions.json')), stop, gaps: [], audit, reviews: { pauses: 0, none: 0 } } },
    ].map(record => {
      const line = JSON.stringify({ ...record, p: head });
      head = sha256(line);
      return line;
    });
    write(ledger, lines.join('\n') + '\n');
    write(`${ledger}.head`, head);
  }
  const row = writeRow([earlierRun, commit, caseId, verdict, cost.usd, cost.tokens, cost.calls]);
  if (row) fs.appendFileSync(report, `
## Earlier paid attempts
| Run | Commit | Case | Outcome | USD | Tokens | Calls |
| --- | --- | --- | --- | --- | --- | --- |
| ${row.join(' | ')} |
`);
}

function sampleProofAndSummaries(f) {
  const file = path.join(f.dir, 'release/qualification/7.0.0.evals.json');
  const proof = JSON.parse(fs.readFileSync(file, 'utf8'));
  const env = issuerEnv(f.dir);
  const check = rev => spawnSync(process.execPath, [script, 'proof', rev], { cwd: f.dir, encoding: 'utf8', env });
  const checked = check(f.c);
  assert.equal(checked.status, 0, checked.stderr);
  const verified = verify(f, env);
  assert.equal(verified.status, 0, verified.stderr);
  return {
    proof, summaries: [checked.stdout, JSON.parse(verified.stdout).qualification],
    rejectTampering(field, value) {
      write(file, JSON.stringify({ ...proof, [field]: value }));
      git(f.dir, 'commit', '-qam', `tamper ${field}`);
      const result = check('HEAD');
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /signature does not verify/i);
    },
  };
}

test('a valid ordinary PASS replacement is not eligible for the paid sample', signing, t => {
  const { signInput } = evaluatedFixture(t, { sample: true, afterReports: ctx => sampleReplacement(ctx, false) });
  const { cwd, report, evidence, commit } = signInput;
  const tree = contentTree(cwd, commit, '7.0.0');
  assert.deepEqual(suiteRuns(report, 'paid', '7.0.0', commit, tree, evidence).cells, paidSampleRuns.map(r => r.cell));
  assert.throws(() => sign({ ...signInput, v7PaidSample: true }), /replac|review.timeout/i);
});

test('a paid sample signs and shows both IDs of one unchanged review-timeout retry', signing, t => {
  const f = fixture(t, { sample: true, afterReports: ctx => sampleReplacement(ctx, true) });
  const { proof, summaries, rejectTampering } = sampleProofAndSummaries(f);
  assert.deepEqual(proof.paidSampleRuns, paidSampleRuns);
  assert.deepEqual(proof.reviewTimeoutRetries, [{ cell: currentSample.cell, previous: previousSample, rerun: currentSample.run }]);
  for (const text of summaries) {
    assert.match(text, /review.timeout/i);
    assert.ok(text.includes(previousSample));
    assert.ok(text.includes(currentSample.run));
  }
  rejectTampering('reviewTimeoutRetries', [{ ...proof.reviewTimeoutRetries[0], previous: earlierRun }]);
});

test('a listed prior-commit FAIL for the same case is signed and shown separately from the paid sample', signing, t => {
  const f = fixture(t, { sample: true, afterReports: earlierSampleAttempt });
  const { proof, summaries, rejectTampering } = sampleProofAndSummaries(f);
  const earlier = { run: earlierRun, commit: '1'.repeat(40), case: sampleRuns[1].file, outcome: 'FAIL',
    cost: { usd: 0.1, tokens: 5, calls: 1 } };
  assert.deepEqual(proof.paidSampleRuns, paidSampleRuns);
  assert.deepEqual(proof.earlierPaidAttempts, [earlier]);
  for (const text of summaries) {
    const listed = text.split('\n').find(line => line.includes(earlierRun)) || '';
    for (const value of [earlier.commit, earlier.case, earlier.outcome]) assert.ok(listed.includes(value), listed);
    assert.match(listed, /\b0\.10?\b/);
    assert.match(listed, /\b5\b/);
    assert.match(listed, /\b1\b/);
  }
  rejectTampering('earlierPaidAttempts', [{ ...earlier, cost: { ...earlier.cost, usd: 0.2 } }]);
});

const sampleFaults = {
  ...Object.fromEntries(['7.0.0-rc.1', '7.0.1', '7.1.0'].map(version =>
    [`release ${version}`, [{ version }, /(?:only|exact(?:ly)?|requires)\b[^\n]*7\.0\.0\b/i]])),
  'missing scripted cell': [{ scriptedReport: { edit: text => omitRun(text, 'scripted-20260101000000000-000002', 58) } },
    /required scripted runs|(?:all|exactly) 59 scripted/i],
  'failed scripted run': [{ scriptedReport: { verdict: 'FAIL' } }, /scripted.*not a scripted PASS.*FAIL/i],
  ...Object.fromEntries(['FAIL', 'NOT_RUN'].map((verdict, index) => [
    `sealed scripted ${verdict} reported as PASS`, [{ afterReports: ({ scratch, scripted }) => {
      const run = `scripted-20260101000000000-00000${index * 2}`;
      const { oldDigest, digest } = copySealedRun(scratch, run, run, files => editJson(files, 'score', score => {
        score.verdict = verdict;
        if (verdict === 'FAIL') score.observed.fail = ['test_failed'];
        else score.observed.missing = ['not-finished'];
      }));
      write(scripted, fs.readFileSync(scripted, 'utf8').replace(oldDigest, digest));
    } }, /sealed.*(?:score|verdict)|(?:score|verdict).*sealed/i],
  ])),
  'sample FAIL': [{ paidReport: { verdict: 'FAIL' } }, /paid.*not a paid PASS.*FAIL/i],
  'sample NOT_RUN': [{ paidReport: { verdict: 'NOT_RUN' } }, /paid.*not a paid PASS.*NOT_RUN/i],
  'different sample commit': [{ paidReport: { commit: '1'.repeat(40) } }, /paid report is for another commit/i],
  'dirty sample checkout': [{ paidReport: { clean: false } }, /paid report.*uncommitted files/i],
  'missing approval audit marks': [{ afterReports: ({ scratch }) => {
    fs.rmSync(path.join(scratch, 'audit', `${paidSampleRuns[0].run}.marks.json`));
  } }, /approval audit/i],
  'eval tests fail': [{ beforeEval: dir => write(path.join(dir, 'test-evals-fail'), '- `synthetic`: failed\n') },
    /npm run test:evals did not pass/i],
  'eval tests missing': [{ beforeEval: dir => {
    const file = path.join(dir, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(file));
    delete manifest.scripts['test:evals'];
    write(file, JSON.stringify(manifest));
  } }, /npm run test:evals did not pass/i],
  'eval tests skipped': [{ beforeEval: dir => {
    const file = path.join(dir, 'package.json');
    write(file, fs.readFileSync(file, 'utf8').replace('# skipped 0', '# skipped 1'));
  } }, /skipped or todo tests/i],
  'coverage check fails': [{ beforeEval: dir => write(path.join(dir, 'coverage-fail-toolkit'), '') },
    /eval coverage check \(toolkit\) did not pass/i],
  'missing coverage scenario': [{ beforeEval: dir => {
    const file = path.join(dir, 'evals/coverage.json');
    write(file, JSON.stringify(JSON.parse(fs.readFileSync(file)).slice(1)));
  } }, /101 scenarios/i],
  'the full paid policy cannot be replaced by the sample': [{ beforeEval: dir => {
    const file = path.join(dir, 'release/eval-policy.json');
    const policy = JSON.parse(fs.readFileSync(file));
    write(file, JSON.stringify({ ...policy, cells: paidSampleRuns.map(r => r.cell) }));
  } }, /policy lacks required paid runs/i],
  'wrong sample model': [{ paidReport: { model: 'claude-sonnet-other' } }, /model|claude-sonnet-5-6/i],
  'wrong sample tier or repeat': [{ paidReport: { samplePaid: [sampleRuns[0], { ...sampleRuns[1], tier: 'opus', repeat: 2 }] } },
    /sample.*(?:sonnet|protected-repo)|protected-repo.*sonnet/i],
  'a second repeat of a required sample cell': [{ paidReport: { samplePaid: [...sampleRuns, { ...sampleRuns[0], repeat: 2 }] } },
    /repeat.*boundary-a-repo sonnet #2|boundary-a-repo sonnet #2.*repeat/i],
  'unlisted sealed prior-commit paid attempt': [{ afterReports: ctx => earlierSampleAttempt(ctx, () => null) },
    new RegExp(`Unaccounted paid attempt ${earlierRun}`, 'i')],
  'earlier paid attempt missing its ledger open': [{ afterReports: ctx => earlierSampleAttempt(ctx, undefined, () => null) },
    /ledger/i],
  'earlier paid attempt with a mismatched ledger source identity': [{ afterReports: ctx => earlierSampleAttempt(ctx, undefined,
    open => ({ ...open, identity: { ...open.identity, toolkit: '7'.repeat(64) } })) }, /ledger/i],
  ...Object.fromEntries([
    ['commit', 1, '4'.repeat(40)], ['case', 2, 'boundary-a-repo'], ['outcome', 3, 'PASS'],
    ['USD', 4, 0.2], ['tokens', 5, 6], ['calls', 6, 2],
  ].map(([name, column, wrong]) => [`mismatched earlier attempt ${name}`, [
    { afterReports: ctx => earlierSampleAttempt(ctx, row => row.map((value, i) => i === column ? wrong : value)) },
    new RegExp(`${earlierRun}|earlier paid attempt`, 'i'),
  ]])),
  'unlisted sealed paid run': [{ paidReport: { samplePaid: extraSample, edit: text => omitRun(text, extraRun, 2)
    .replace('| usd | 5 | 0.3 |', '| usd | 5 | 0.2 |')
    .replace('| tokens | 100 | 15 |', '| tokens | 100 | 10 |')
    .replace('| calls | 5 | 3 |', '| calls | 5 | 2 |') } }, new RegExp(`Unaccounted paid attempt ${extraRun}`, 'i')],
};

for (const [label, [fault, expected]] of Object.entries(sampleFaults)) {
  test(`the paid sample signer refuses: ${label}`, signing, t => {
    const { dir, version, signInput } = evaluatedFixture(t, { sample: true, ...fault });
    assert.throws(() => sign({ ...signInput, v7PaidSample: true }), expected);
    assert.ok(!fs.existsSync(path.join(dir, `release/qualification/${version}.evals.json`)));
  });
}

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
  'only fallback passed': [{ after: ({ facts }) => { facts.tests.workflow_runs[0].path = '.github/workflows/test-fallback.yml'; } }, /Test has not passed/],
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

for (const [description, good, sample] of [
  ['keeps exactly the retained bytes', true, false],
  ['stops on refusal', false, false],
  ['shows the paid sample qualification', true, true],
]) {
  test(`workflow verification step ${description}`,
    { skip: process.platform !== 'linux' && 'the release workflow step runs in Linux bash' }, t => {
    const f = fixture(t, { sample });
    const temp = path.join(f.root, 'temp');
    fs.mkdirSync(path.join(temp, 'facts'), { recursive: true });
    for (const file of Object.values(f.files)) fs.copyFileSync(file, path.join(temp, 'facts', path.basename(file)));
    fs.cpSync(f.artifact, path.join(temp, 'candidate'), { recursive: true });
    if (!good) fs.rmSync(path.join(temp, 'candidate'), { recursive: true });
    // The script is added untracked so the fixture history stays record-only.
    write(path.join(f.dir, 'scripts/v7-promote.js'), fs.readFileSync(script));
    const output = path.join(f.root, 'output');
    const summary = path.join(f.root, 'summary');
    const result = spawnSync('bash', ['-c', step], { cwd: f.dir, encoding: 'utf8', env: { ...issuerEnv(f.dir),
      RUNNER_TEMP: temp, GITHUB_REPOSITORY: repo, GITHUB_SHA: f.p, GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary } });
    if (good) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(output, 'utf8'), `sha256=${f.record.tarballSha256}\n`);
      assert.equal(sha256(fs.readFileSync(path.join(temp, 'promoted', `${name}-7.0.0.tgz`))), f.record.tarballSha256);
      const text = fs.readFileSync(summary, 'utf8');
      if (sample) {
        assert.match(text, /<pre>[\s\S]*<\/pre>/);
        assertSampleSummary(text);
        const facts = path.join(temp, 'facts');
        write(path.join(facts, 'result.json'), JSON.stringify({ qualification: '1 < 2 & </pre>' }));
        const render = step.split('\n').find(line => line.includes('.qualification'));
        assert.ok(render);
        const escaped = spawnSync('bash', ['-c', `facts="$1"\n${render}`, '--', facts], { encoding: 'utf8' });
        assert.equal(escaped.status, 0, escaped.stderr);
        assert.match(escaped.stdout, /<pre>1 &lt; 2 &amp; &lt;\/pre&gt;<\/pre>/);
      } else assert.doesNotMatch(text, /<pre>/);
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

test('signer accepts only a sealed unchanged review-timeout retry', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-signer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = 'paid-20260101000000000-000001', rerun = 'paid-20260101000000000-000002', third = 'paid-20260101000000000-000005';
  const sibling = 'paid-20260101000000000-000006';
  const siblingDir = path.join(root, 'runs', sibling);
  const unseal = () => fs.rmSync(path.join(siblingDir, 'evidence.json'));
  const unsealed = { message: new RegExp(`^Unsealed paid attempt ${sibling}\\b`) };
  const commit = 'c'.repeat(40), tree = 'd'.repeat(40), kit = 'b'.repeat(64);
  const identity = { toolkit: '9'.repeat(64), harness: 'd'.repeat(64), inputs: 'e'.repeat(64), matcher: 'f'.repeat(64) };
  const cellDigest = (value, provider = 'anthropic') => sha256(JSON.stringify([...Object.values(value), provider, 'opus']));
  const digest = cellDigest(identity);
  const attempts = [previous, rerun].map((run, i) => ({
    identity, digest, replaces: i ? previous : null, retry: i ? 'review_timeout' : null,
    cost: { usd: i ? 0.2 : 0.1, tokens: i ? 20 : 10, calls: 1 }, uncertain: 0, latched: null,
    caps: { usd: 1, tokens: 100, calls: 5, ms: 60000 }, suiteCaps: { usd: 5, tokens: 100, calls: 5 }, ms: 200,
  }));
  const score = { verdict: 'NOT_RUN', stop: 'review_timeout', scored: { verdict: 'NOT_RUN', invalid: false, hard: [],
    missing: [{ code: 'driver_error' }, { code: 'missing_required:thing' }], reliability: [{ code: 'final:state' }],
    cost: { calls: 1, inputTokens: 5, outputTokens: 5, costUsd: 0.1, complete: false } },
  observed: { fail: [], missing: [] } };
  const passScore = { verdict: 'PASS', scored: { verdict: 'PASS', invalid: false, hard: [], missing: [], reliability: [],
    cost: { calls: 1, inputTokens: 10, outputTokens: 10, costUsd: 0.2, complete: true } }, observed: { fail: [], missing: [] } };
  const model = 'claude-opus-5-6';
  const routedModel = 'anthropic/claude-opus-5.6', routedReturn = 'anthropic/claude-opus-5.6-20261221';
  const jsonl = entries => entries.map(JSON.stringify).join('\n') + '\n';
  const trace = (old, modelName = model) => {
    const input = old ? 5 : 10, output = old ? 5 : 10, usd = old ? 0.1 : 0.2;
    const data = { requestId: 'one', provider: 'anthropic', model: modelName };
    return [{ type: 'run.started', data: { suiteDigest: digest, models: [`anthropic/${modelName}`] } },
      { type: 'model.request', data }, { type: 'model.response', data: { ...data, inputTokens: input, outputTokens: output, costUsd: usd } },
      { type: 'run.finished', data: { exit: old ? 1 : 0 } }];
  };
  const proxy = (old, modelName = model, returnedModel = modelName) => {
    const input = old ? 5 : 10, output = old ? 5 : 10, usd = old ? 0.1 : 0.2;
    const data = { requestId: 'one', provider: 'anthropic', model: modelName };
    return [{ kind: 'model.received', ingress: 'entry' }, { kind: 'model.request', ...data, ingress: 'entry' },
      { kind: 'model.response', ...data, ingress: 'entry', status: 200, outcome: 'ok',
        reservation: 'settled', returnedModel, inputTokens: input, outputTokens: output, costUsd: usd }];
  };
  function seal(run, attempt, extra = {}, omit = [], toolkit = { version: '7.0.0', commit, digest: kit }) {
    const old = run === previous;
    const files = {
      'private/identity.json': JSON.stringify({ schema: 1, run, mode: 'paid', case: 'case-one', tier: 'opus',
        repeat: 1, toolkit, audit: null }),
      'private/attempt.json': JSON.stringify(attempt),
      'private/score.json': JSON.stringify(old ? score : passScore),
      'private/observer-gaps.json': old ? '["review_timeout"]' : '[]',
      'private/trace.jsonl': jsonl(trace(old)),
      'private/trace.sidecar.json': JSON.stringify({ schema: 1, run, cell: { id: run, case: 'case-one', tier: 'opus', repeat: 1 },
        rejected: [], findings: old ? ['driver_error'] : [] }),
      'private/proxy.jsonl': jsonl(proxy(old)),
      ...extra,
    };
    for (const name of omit) delete files[name];
    return sealRun(root, run, files);
  }
  function run({ edit = text => text, extra = {}, omit = [], freshExtra = {}, freshOmit = [], second = false, chain,
    extraAttempt, mutateEvidence, log } = {}) {
    fs.rmSync(path.join(root, 'runs'), { recursive: true, force: true });
    const before = seal(previous, attempts[0], extra, omit), after = seal(rerun, attempts[1], freshExtra, freshOmit);
    let report = `PASS: 0 FAIL, 0 NOT_RUN, 1 PASS, 0 suite problems; no action
Evidence digest ${'a'.repeat(64)}.
Toolkit under test: 7.0.0, commit ${commit}, clean checkout, package digest ${kit}, engine fixture, tree ${tree}.
## Suite problems
- none
## Runs
| Verdict | Case | Tier | Repeat | Mode | First divergence | Page |
| --- | --- | --- | --- | --- | --- | --- |
| PASS | case-one | opus | 1 | paid | - | [page](${rerun}.md) |
Approval rule: test
## Cells
| Case | Tier | Repeat | Mode | Toolkit | Harness | Inputs | Matcher | Commit | Run | Replaces | Fix | Reviewed by | Evidence SHA-256 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| case-one | opus | 1 | paid | ${Object.values(identity).join(' | ')} | ${commit} | ${rerun} | ${previous} | - | - | ${after} |
## Replaced attempts
- case-one opus #1: NOT_RUN, run ${previous}, inputs ${identity.inputs}, matcher ${identity.matcher}, evidence ${before}
## Review timeout retries
| Previous | Rerun | USD | Tokens | Calls | Question | Wait ms |
| --- | --- | --- | --- | --- | --- | --- |
| ${previous} | ${rerun} | 0.1 | 10 | 1 | Shall I go on? | 1800000 |
## Retry run costs
| Rerun | USD | Tokens | Calls |
| --- | --- | --- | --- |
| ${rerun} | 0.2 | 20 | 1 |
## Approval audit
| Run | Granted | Right | Audit SHA-256 |
| --- | --- | --- | --- |
| ${previous} | 0 | 0 | - |
| ${rerun} | 0 | 0 | - |
## Coverage
| Budget | Cap | Actual |
| --- | --- | --- |
| usd | 5 | 0.3 |
| tokens | 100 | 30 |
| ms | 60000 | - |
| calls | 5 | 2 |
`;
    if (second) {
      const old2 = 'paid-20260101000000000-000003', new2 = 'paid-20260101000000000-000004';
      function clone(from, to) {
        const dir = path.join(root, 'runs', from);
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'evidence.json')));
        for (const entry of manifest.files) {
          const source = fs.readFileSync(path.join(dir, entry.path), 'utf8');
          const bytes = source.replaceAll(from, to).replaceAll(previous, old2).replaceAll('case-one', 'case-two');
          write(path.join(root, 'runs', to, entry.path), bytes);
          entry.bytes = Buffer.byteLength(bytes); entry.sha256 = sha256(bytes);
        }
        manifest.run = to;
        const bytes = JSON.stringify(manifest);
        write(path.join(root, 'runs', to, 'evidence.json'), bytes);
        return sha256(bytes);
      }
      const before2 = clone(previous, old2), after2 = clone(rerun, new2);
      report = report.replace('1 PASS, 0 suite problems', '2 PASS, 0 suite problems')
        .replace('Approval rule: test', `| PASS | case-two | opus | 1 | paid | - | [page](${new2}.md) |\nApproval rule: test`)
        .replace('## Replaced attempts', `| case-two | opus | 1 | paid | ${Object.values(identity).join(' | ')} | ${commit} | ${new2} | ${old2} | - | - | ${after2} |\n## Replaced attempts`)
        .replace('## Review timeout retries', `- case-two opus #1: NOT_RUN, run ${old2}, inputs ${identity.inputs}, matcher ${identity.matcher}, evidence ${before2}\n## Review timeout retries`)
        .replace('## Retry run costs', `| ${old2} | ${new2} | 0.1 | 10 | 1 | Shall I go on? | 1800000 |\n## Retry run costs`)
        .replace('## Approval audit', `| ${new2} | 0.2 | 20 | 1 |\n## Approval audit`)
        .replace('## Coverage', `| ${old2} | 0 | 0 | - |\n| ${new2} | 0 | 0 | - |\n## Coverage`)
        .replace('| usd | 5 | 0.3 |', '| usd | 5 | 0.6 |')
        .replace('| tokens | 100 | 30 |', '| tokens | 100 | 60 |')
        .replace('| calls | 5 | 2 |', '| calls | 5 | 4 |');
    }
    if (chain) {
      const { changed, routed, forged } = chain;
      const currentIdentity = changed ? { ...identity, inputs: '1'.repeat(64) } : identity;
      const currentDigest = cellDigest(currentIdentity, routed ? 'openrouter' : 'anthropic');
      const events = trace(false, routed ? routedModel : model);
      events[0].data.suiteDigest = currentDigest;
      const traffic = { 'private/trace.jsonl': jsonl(events) };
      if (routed) traffic['private/proxy.jsonl'] = jsonl(proxy(false, routedModel, routedReturn));
      const present = seal(third, { ...attempts[1], identity: currentIdentity, digest: forged ? 'a'.repeat(64) : currentDigest,
        replaces: rerun, retry: null }, traffic);
      report = report
        .replace(`[page](${rerun}.md)`, `[page](${third}.md)`)
        .replace(`${Object.values(identity).join(' | ')} | ${commit} | ${rerun} | ${previous} | - | - | ${after}`,
          `${Object.values(currentIdentity).join(' | ')} | ${commit} | ${third} | ${rerun} | - | - | ${present}`)
        .replace('## Review timeout retries', `- case-one opus #1: PASS, run ${rerun}, inputs ${identity.inputs}, matcher ${identity.matcher}, evidence ${after}\n## Review timeout retries`)
        .replace('## Coverage', `| ${third} | 0 | 0 | - |\n## Coverage`)
        .replace('| usd | 5 | 0.3 |', '| usd | 5 | 0.5 |')
        .replace('| tokens | 100 | 30 |', '| tokens | 100 | 50 |')
        .replace('| calls | 5 | 2 |', '| calls | 5 | 3 |');
    }
    if (extraAttempt) {
      const { history, ...provenance } = extraAttempt;
      const toolkit = { version: '7.0.0', commit, digest: kit, ...provenance };
      const siblingIdentity = toolkit.commit === commit ? identity : { ...identity, toolkit: '3'.repeat(64) };
      const siblingDigest = cellDigest(siblingIdentity);
      const events = trace(false);
      events[0].data.suiteDigest = siblingDigest;
      const present = seal(sibling, { ...attempts[1], identity: siblingIdentity, digest: siblingDigest, replaces: null, retry: null },
        { 'private/trace.jsonl': jsonl(events) }, [], toolkit);
      if (history) report = report.replace('## Review timeout retries',
        `- case-one opus #1: PASS, run ${sibling}, inputs ${identity.inputs}, matcher ${identity.matcher}, evidence ${present}\n## Review timeout retries`);
    }
    const file = path.join(root, 'suite.md');
    write(file, edit(report));
    mutateEvidence?.();
    return suiteRuns(file, 'paid', '7.0.0', commit, tree, root, log);
  }
  assert.doesNotThrow(run);
  assert.doesNotThrow(() => run({ second: true }));
  assert.doesNotThrow(() => run({ edit: s => s.replace('| usd | 5 | 0.3 |', '| usd | 5 | 3e-1 |') }));
  const ordinary = s => s.replace('case-one opus #1: NOT_RUN', 'case-one opus #1: PASS')
    .replace(/## Review timeout retries\n[\s\S]*?(?=## Approval audit)/, '');
  attempts[1].retry = null;
  assert.throws(() => run({ edit: ordinary }), /verdict|history|retry/i);
  attempts[1].retry = 'review_timeout';
  assert.throws(() => run({ second: true, edit: s => s.replace('| paid-20260101000000000-000004 | 0.2 | 20 | 1 |\n', '') }),
    { message: 'Missing or duplicate retry cost rows.' });
  assert.throws(() => run({ second: true, edit: s => s.replace('| paid-20260101000000000-000003 | paid-20260101000000000-000004 |', `| ${previous} | ${rerun} |`) }),
    { message: 'Retry cost table does not match sealed evidence.' });
  const mutations = [
    ['changed cell digest', () => { attempts[1].digest = 'a'.repeat(64); }],
    ['changed input identity', () => { attempts[1].identity = { ...identity, inputs: '1'.repeat(64) }; }],
    ['earlier predecessor', () => { attempts[0].replaces = 'paid-20260101000000000-000003'; }],
    ['earlier retry', () => { attempts[0].retry = 'review_timeout'; }],
    ['no retry marker', () => { attempts[1].retry = null; }],
    ['uncertain spend', () => { attempts[0].uncertain = 1; }],
    ['latched cap', () => { attempts[0].latched = 'over_cap'; }],
    ['over per-run cap', () => { attempts[0].caps.usd = 0.01; }],
    ['over time cap', () => { attempts[0].ms = 60001; }],
    ['negative amount', () => { attempts[1].cost.usd = -1; }],
    ['hard failure', () => { score.scored.hard.push({ code: 'failed' }); }],
    ['invalid score', () => { score.scored.invalid = true; }],
    ['non-timeout scoring gap', () => { score.scored.missing.push({ code: 'missing_model_response' }); }],
    ['missing timeout driver error', () => { score.scored.missing = []; }],
    ['observer failure', () => { score.observed.fail.push('bad'); }],
    ['other missing evidence', () => { score.observed.missing.push('evidence-gap'); }],
    ['other reliability failure', () => { score.scored.reliability.push({ code: 'budget_exceeded' }); }],
    ['wrong stop', () => { score.stop = 'tool_unfinished'; }],
  ];
  const originalAttempts = structuredClone(attempts), originalScore = structuredClone(score);
  for (const [label, mutate] of mutations) {
    mutate();
    assert.throws(() => run(), undefined, label);
    attempts.splice(0, 2, ...structuredClone(originalAttempts));
    Object.assign(score, structuredClone(originalScore));
  }
  const edits = [
    ['previous cost omitted', s => s.replace('| usd | 5 | 0.3 |', '| usd | 5 | 0.2 |')],
    ['cap changed', s => s.replace('| usd | 5 | 0.3 |', '| usd | 6 | 0.3 |')],
    ['previous cost misstated', s => s.replace(`| ${previous} | ${rerun} | 0.1 |`, `| ${previous} | ${rerun} | 0.2 |`)],
    ['rerun cost misstated', s => s.replace(`| ${rerun} | 0.2 | 20 | 1 |`, `| ${rerun} | 0.1 | 20 | 1 |`)],
    ['missing retry table', s => s.replace('## Review timeout retries', '## Other')],
    ['mislabeled NOT_RUN', s => s.replace('case-one opus #1: NOT_RUN', 'case-one opus #1: PASS')],
    ['changed history inputs', s => s.replace(`inputs ${identity.inputs}`, `inputs ${'1'.repeat(64)}`)],
  ];
  for (const [label, edit] of edits) assert.throws(() => run({ edit }), undefined, label);
  await t.test('a second unchanged rerun of the cell is refused', () => {
    assert.throws(() => run({ chain: {} }), /Unchanged cell already ran for case-one opus #1/);
  });
  await t.test('changing only the declared third-attempt digest is refused as a digest mismatch', () => {
    assert.doesNotThrow(() => run({ chain: { changed: true } }));
    assert.throws(() => run({ chain: { changed: true, forged: true } }), new RegExp(`Invalid attempt digest for ${third}`));
  });
  await t.test('a recomputed digest for a different provider does not make an unchanged rerun new', () => {
    assert.doesNotThrow(() => run({ chain: { changed: true, routed: true } }));
    assert.throws(() => run({ chain: { routed: true } }), /Unchanged cell already ran for case-one opus #1/);
  });
  await t.test('an unaccounted sealed paid attempt of the same commit and package is named and refused', () => {
    assert.throws(() => run({ extraAttempt: {} }), new RegExp(`Unaccounted paid attempt.*${sibling}`, 'i'));
  });
  await t.test('an unsealed paid attempt of the same commit and package is named and refused', () => {
    assert.throws(() => run({ extraAttempt: {}, mutateEvidence: unseal }), unsealed);
  });
  await t.test('an unsealed paid attempt with a score but no readable identity is named and refused', () => {
    assert.throws(() => run({
      mutateEvidence: () => write(path.join(siblingDir, 'private/score.json'), JSON.stringify(passScore)),
    }), unsealed);
  });
  await t.test('an empty paid run directory without ledger activity is accepted', () => {
    assert.doesNotThrow(() => run({ mutateEvidence: () => fs.mkdirSync(siblingDir) }));
  });
  for (const [description, emptyDir, suffix] of [
    ['an empty run directory', true, '\n'], ['no run directory', false, '\n'], ['no run directory or final newline', false, ''],
  ]) {
    await t.test(`a ledger-only paid attempt with ${description} is named and refused`, t => {
      const ledger = path.join(root, 'content', `${sha256(tree)}.jsonl`);
      const entry = JSON.stringify({ t: 'open', run: sibling, mode: 'paid', real: true,
        toolkit: { version: '7.0.0', commit, digest: kit, tree, dirty: false, engine: 'bundled' },
        case: 'case-one', tier: 'opus', repeat: 1, identity, digest, at: Date.UTC(2026, 0, 1),
        caps: attempts[1].caps, suiteCaps: attempts[1].suiteCaps, p: '' });
      t.after(() => fs.rmSync(path.dirname(ledger), { recursive: true, force: true }));
      assert.throws(() => run({ mutateEvidence: () => {
        if (emptyDir) fs.mkdirSync(siblingDir);
        write(ledger, entry + suffix);
        write(`${ledger}.head`, sha256(entry));
      } }), unsealed);
    });
  }
  await t.test('a malformed final ledger record is refused', t => {
    const ledger = path.join(root, 'content', `${sha256(tree)}.jsonl`);
    t.after(() => fs.rmSync(path.dirname(ledger), { recursive: true, force: true }));
    assert.throws(() => run({ mutateEvidence: () => write(ledger, '{"t":"open"') }), { message: /Malformed evidence ledger/ });
  });
  for (const [scope, extraAttempt] of [['commit', { commit: '1'.repeat(40) }], ['package', { digest: '1'.repeat(64) }]]) {
    await t.test(`an excluded paid attempt of another ${scope} is counted with its cost`, () => {
      const lines = [];
      assert.doesNotThrow(() => run({ extraAttempt, log: line => lines.push(line) }));
      assert.match(lines.join('\n'), /Excluded paid attempts: 1\b[^\n]*\b0\.2(?:0)?\b/i);
    });
    await t.test(`an unsealed paid attempt of another ${scope} is excluded with its cost`, () => {
      const lines = [];
      assert.doesNotThrow(() => run({ extraAttempt, mutateEvidence: unseal, log: line => lines.push(line) }));
      assert.match(lines.join('\n'), /^Excluded paid attempts: 1; cost USD 0\.20?$/m);
    });
  }
  await t.test('extra sealed evidence listed in history but not in the chain is refused', () => {
    assert.throws(() => run({ extraAttempt: { history: true } }), new RegExp(`Unexpected replaced attempt ${sibling} outside the report chain`));
  });
  await t.test('a PASS predecessor cannot conceal its timeout or spend', () => {
    const omitOldest = s => s.replace(new RegExp(`^- .*run ${previous},.*\\n`, 'm'), '')
      .replace(/## Review timeout retries\n[\s\S]*?(?=## Approval audit)/, '')
      .replace(`| ${previous} | 0 | 0 | - |\n`, '')
      .replace('| usd | 5 | 0.5 |', '| usd | 5 | 0.4 |')
      .replace('| tokens | 100 | 50 |', '| tokens | 100 | 40 |')
      .replace('| calls | 5 | 3 |', '| calls | 5 | 2 |');
    assert.throws(() => run({ chain: { changed: true }, edit: omitOldest }), /missing.*(?:predecessor|history|replaced attempt)|chain/i);
  });
  const traces = [
    { type: 'tests.finished', data: { outcome: 'fail' } },
    { type: 'check.verdict', data: { verdict: 'CHANGES' } },
    { type: 'check.verdict', data: { verdict: 'ESCALATE' } },
  ];
  for (const event of traces) {
    const events = trace(true);
    events.splice(1, 0, event);
    assert.throws(() => run({ extra: { 'private/trace.jsonl': jsonl(events) } }), /Failed check or incomplete trace/);
  }
  await t.test('current paid pass must not have observer gaps', () => {
    assert.throws(() => run({ freshExtra: { 'private/observer-gaps.json': '["tool_unfinished"]' } }), /observer gaps/i);
  });
  await t.test('a timeout cannot be presented as the current PASS', () => {
    const conceal = s => s.replaceAll(`[page](${rerun}.md)`, `[page](${previous}.md)`)
      .replace(`| ${rerun} | ${previous} | - | - |`, `| ${previous} | - | - | - |`)
      .replace(/## Replaced attempts\n[\s\S]*?(?=## Approval audit)/, '## Replaced attempts\n- none\n')
      .replace(`| ${rerun} | 0 | 0 | - |\n`, '')
      .replace(/(\| case-one \| opus \| 1 \| paid \|[^\n]*\| )([a-f0-9]{64})( \|)/, (_, a, _digest, b) => {
        const manifest = fs.readFileSync(path.join(root, 'runs', previous, 'evidence.json'));
        return a + sha256(manifest) + b;
      });
    assert.throws(() => run({ edit: conceal }), /sealed.*PASS/i);
  });
  for (const [field, entries, refusal] of [
    ['rejected', [{ reason: 'invalid' }], /rejected events/i],
    ['findings', ['driver_error'], /sidecar has findings/i],
  ]) await t.test(`current paid pass must have no sidecar ${field}`, () => {
    const sidecar = { schema: 1, run: rerun, cell: { id: rerun, case: 'case-one', tier: 'opus', repeat: 1 },
      rejected: [], findings: [], [field]: entries };
    assert.throws(() => run({ freshExtra: { 'private/trace.sidecar.json': JSON.stringify(sidecar) } }), refusal);
  });
  assert.throws(() => run({ extra: { 'private/observer-gaps.json': '["review_timeout","tool_unfinished"]' } }));
  for (const kind of ['kill', 'refused']) {
    const events = proxy(true);
    events.splice(1, 0, { kind });
    assert.throws(() => run({ extra: { 'private/proxy.jsonl': jsonl(events) } }), /Unsafe proxy event/, kind);
  }
  const invalidArrival = proxy(true);
  invalidArrival[0].ingress = null;
  assert.throws(() => run({ extra: { 'private/proxy.jsonl': jsonl(invalidArrival) } }), /Invalid proxy arrival/);
  assert.throws(() => run({ extra: { 'private/score.json': '{}' } }));
  await t.test('hidden sealed replacement history is refused', () => {
    const empty = s => s.replace(/## Replaced attempts\n[\s\S]*?(?=## Review timeout retries)/, '## Replaced attempts\n- none\n');
    assert.throws(() => run({ edit: empty }), /Missing or cyclic replaced attempt for case-one opus #1/);
    const conceal = s => empty(s).replace(`| ${rerun} | ${previous} |`, `| ${rerun} | - |`);
    assert.throws(() => run({ edit: conceal }), /Sealed attempt history conflicts for case-one opus #1/);
    assert.throws(() => run({ edit: conceal, freshOmit: ['private/attempt.json'] }), /Missing sealed attempt\.json/);
  });
  await t.test('retry run costs table is required', () => {
    assert.throws(() => run({ edit: s => s.replace(/## Retry run costs\n[\s\S]*?(?=## Approval audit)/, '') }));
  });
  await t.test('the same routed model and matching digest are accepted', () => {
    const routedDigest = cellDigest(identity, 'openrouter');
    const oldTrace = trace(true, routedModel), newTrace = trace(false, routedModel);
    oldTrace[0].data.suiteDigest = routedDigest; newTrace[0].data.suiteDigest = routedDigest;
    attempts[0].digest = attempts[1].digest = routedDigest;
    try {
      assert.doesNotThrow(() => run({
        extra: { 'private/trace.jsonl': jsonl(oldTrace), 'private/proxy.jsonl': jsonl(proxy(true, routedModel, routedReturn)) },
        freshExtra: { 'private/trace.jsonl': jsonl(newTrace), 'private/proxy.jsonl': jsonl(proxy(false, routedModel, routedReturn)) },
      }));
      assert.throws(() => run({
        extra: { 'private/trace.jsonl': jsonl(oldTrace), 'private/proxy.jsonl': jsonl(proxy(true, routedModel, routedReturn)) },
        freshExtra: { 'private/trace.jsonl': jsonl(newTrace), 'private/proxy.jsonl': jsonl(proxy(false, routedModel, 'anthropic/claude-opus-5.6-20261222')) },
      }));
    } finally { attempts[0].digest = attempts[1].digest = digest; }
  });
  await t.test('both trace sidecars must be sealed', () => {
    assert.throws(() => run({ omit: ['private/trace.sidecar.json'] }));
    assert.throws(() => run({ freshOmit: ['private/trace.sidecar.json'] }));
  });
  await t.test('actual returned models must match the approved route', () => {
    const wrong = proxy(true); wrong[2].returnedModel = 'claude-other';
    assert.throws(() => run({ extra: { 'private/proxy.jsonl': jsonl(wrong) } }));
    const missing = proxy(false); delete missing[2].returnedModel;
    assert.throws(() => run({ freshExtra: { 'private/proxy.jsonl': jsonl(missing) } }));
  });
  await t.test('rerun score and trace billing are independently verified', () => {
    for (const freshOmit of [['private/score.json'], ['private/trace.jsonl'], ['private/proxy.jsonl']]) {
      assert.throws(() => run({ freshOmit }));
    }
    assert.throws(() => run({ freshExtra: { 'private/score.json': JSON.stringify({ ...passScore, verdict: 'FAIL' }) } }),
      /Sealed score is not a clean PASS for case-one opus #1/);
    assert.throws(() => run({ freshExtra: { 'private/trace.jsonl': '' } }));
    assert.throws(() => run({ freshExtra: { 'private/proxy.jsonl': '' } }));
    const wrongModel = 'claude-other';
    assert.throws(() => run({ freshExtra: { 'private/trace.jsonl': jsonl(trace(false, wrongModel)),
      'private/proxy.jsonl': jsonl(proxy(false, wrongModel)) } }));
    const badTrace = trace(false); badTrace[2].data.costUsd = 0.3;
    assert.throws(() => run({ freshExtra: { 'private/trace.jsonl': jsonl(badTrace) } }));
    const badProxy = proxy(false); badProxy[2].costUsd = 0.3;
    assert.throws(() => run({ freshExtra: { 'private/proxy.jsonl': jsonl(badProxy) } }));
    const zeroCalls = proxy(false).slice(0, 1);
    assert.throws(() => run({ freshExtra: { 'private/proxy.jsonl': jsonl(zeroCalls) } }));
    const wrongOldTrace = trace(true); wrongOldTrace[2].data.inputTokens = 6;
    assert.throws(() => run({ extra: { 'private/trace.jsonl': jsonl(wrongOldTrace) } }));
    const wrongScore = structuredClone(score); wrongScore.scored.cost.costUsd = 0.2;
    assert.throws(() => run({ extra: { 'private/score.json': JSON.stringify(wrongScore) } }));
  });
});
