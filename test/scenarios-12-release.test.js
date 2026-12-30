'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// Appendix 12: release events. CI calls no model; it checks the signed result of the local evals.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const yaml = require('yaml');
const { verify, checkProof, sign, contentTree, triggers } = require('../scripts/v7-promote');
const { issuer, suiteReport, comparisonReport, mergedPull, cells, scriptedCells, reportFixtures } = require('./helpers/eval-proof.js');

const root = path.join(__dirname, '..');
const workflows = path.join(root, '.github/workflows');
const load = name => yaml.parse(fs.readFileSync(path.join(workflows, name), 'utf8'));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const repo = 'test/repo';
const name = 'nitm-ai-assisted-dev-toolkit';
const version = '7.0.0';
const proofFile = `release/qualification/${version}.evals.json`;
const recordFile = `release/qualification/${version}.json`;

const runner = [path.join(root, 'evals/live'), path.resolve(root, '../v7-evals/evals/live'),
  path.resolve(root, '../ai-assisted-dev-toolkit-worktrees/v7-evals/evals/live')]
  .find(dir => fs.existsSync(path.join(dir, 'report.js')));
test('the release fixtures match current runner output', { skip: !runner && 'runner has not been merged into this checkout' }, t => {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-eval-report-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const out = path.join(top, 'rendered');
  require('./helpers/generate-eval-report-fixtures').generate(runner, top, out);
  for (const name of ['paid.md', 'scripted.md'])
    assert.deepEqual(fs.readFileSync(path.join(out, name)), fs.readFileSync(path.join(reportFixtures, name)), name);
});

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}
function sealJson(dir, manifest, name, value) {
  const bytes = JSON.stringify(value), file = `private/${name}.json`;
  write(path.join(dir, file), bytes);
  Object.assign(manifest.files.find(x => x.path === file), { bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) });
}
function priorAttempt(f, prior, mode, verdict) {
  const dir = path.join(f.evidence, 'runs', prior);
  fs.cpSync(path.join(f.evidence, 'runs', 'paid-20260101000000000-000000'), dir, { recursive: true });
  const manifestFile = path.join(dir, 'evidence.json'), manifest = JSON.parse(fs.readFileSync(manifestFile));
  manifest.run = prior;
  const json = name => JSON.parse(fs.readFileSync(path.join(dir, `private/${name}.json`)));
  sealJson(dir, manifest, 'identity', { ...json('identity'), run: prior, mode, audit: null });
  const sidecar = json('trace.sidecar');
  sealJson(dir, manifest, 'trace.sidecar', { ...sidecar, run: prior, cell: { ...sidecar.cell, id: prior } });
  const score = json('score');
  if (verdict === 'NOT_RUN') sealJson(dir, manifest, 'score', { ...score, verdict, stop: 'matcher_gap' });
  const attempt = json('attempt');
  attempt.identity.inputs = '1'.repeat(64);
  attempt.digest = sha256(JSON.stringify([...Object.values(attempt.identity), 'anthropic', 'opus']));
  sealJson(dir, manifest, 'attempt', attempt);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  return { dir, manifestFile, inputs: attempt.identity.inputs };
}
function replacementHistory(f, report, prior) {
  const dir = path.join(f.evidence, 'runs', 'paid-20260101000000000-000000');
  const manifestFile = path.join(dir, 'evidence.json'), old = fs.readFileSync(manifestFile);
  const manifest = JSON.parse(old), file = path.join(dir, 'private/attempt.json');
  const attempt = JSON.parse(fs.readFileSync(file));
  attempt.replaces = prior;
  fs.writeFileSync(file, JSON.stringify(attempt));
  const bytes = fs.readFileSync(file), entry = manifest.files.find(x => x.path === 'private/attempt.json');
  entry.bytes = bytes.length; entry.sha256 = sha256(bytes);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  return report.replace(sha256(old), sha256(fs.readFileSync(manifestFile)));
}
function commit(dir, message) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
  return git(dir, 'rev-parse', 'HEAD');
}

// E is the evaluated commit: content, issuer and policy, no proof yet.
const qualified = { qualified: true, codeSha256: 'a'.repeat(64), reviewSha256: 'b'.repeat(64) };
const noAssumptions = { count: 0, pairs: [] };
const qualifier = `exports.qualification = ({root, state, pairs, suiteVerified}) => {
  if (root !== require('path').resolve(__dirname, '../../..')) throw Error('wrong root');
  if (!suiteVerified || pairs.length !== 24 || !require('fs').existsSync(require('path').join(state, 'runs', pairs[0].v6.run)))
    throw Error('wrong qualification inputs');
  return ${JSON.stringify(qualified)};
};`;

function evaluated(t, required, requiredScripted, source = qualifier) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-scenario-12-'));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const dir = path.join(top, 'repo');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  write(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
  write(path.join(dir, 'content.txt'), 'content\n');
  const { scratch, key } = issuer(dir, required, requiredScripted);
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  if (source !== false) write(path.join(dir, 'evals/live/baseline/qualify.js'), source);
  write(path.join(dir, 'evals/live/baseline/extract.js'), `exports.extract = ({state, run}) => {
    const file = require('path').join(state, 'runs', run, 'test-observation.json');
    return require('fs').existsSync(file) ? JSON.parse(require('fs').readFileSync(file)) : {strict: 'PASS'};
  };`);
  write(path.join(dir, 'evals/live/baseline/score.js'), 'exports.pair = (cell, v6, v7) => ({ cell, v6, v7 });');
  write(path.join(dir, 'evals/live/baseline/verdict.js'), `exports.summarize = pairs => ({
    paid: true, verdict: pairs.every(({v7}) => v7.strict === 'PASS') ? 'PASS' : 'FAIL',
    assumptions: pairs.filter(({v6, v7}) => v6.strict === 'NOT_RUN' && v7.strict === 'PASS')
      .map(({cell}) => ({cell, reason: 'v6 observation incomplete: strict NOT_RUN'}))
  });`);
  const e = commit(dir, 'content');
  const tree = contentTree(dir, e, version);
  const reports = path.join(top, 'reports');
  fs.mkdirSync(reports);
  const report = path.join(reports, 'suite.md');
  const scripted = path.join(reports, 'scripted.md');
  const evidence = path.join(top, 'state');
  fs.cpSync(path.join(reportFixtures, 'state'), evidence, { recursive: true });
  const comparison = path.join(reports, 'comparison.json');
  fs.writeFileSync(comparison, JSON.stringify({ ...comparisonReport(e, version, evidence), ...qualified, assumptions: noAssumptions }));
  const fixture = (over = {}) => suiteReport({ commit: e, tree, version, evidence, ...over });
  const signExisting = (over = {}) => sign({ cwd: dir, report, scripted, comparison, commit: e, key, evidence, ...over });
  const signIt = (over = {}, overScripted = {}, options = {}) => {
    fs.writeFileSync(report, fixture(over));
    fs.writeFileSync(scripted, fixture({ kind: 'scripted', ...overScripted }));
    return signExisting(options);
  };
  return { top, dir, key, e, evidence, reports, report, scripted, comparison, fixture, signIt, signExisting };
}

function proven(t, required, requiredScripted) {
  const f = evaluated(t, required, requiredScripted);
  f.signIt();
  f.c = commit(f.dir, 'proof');
  return f;
}

const check = f => checkProof({ cwd: f.dir });
const editProof = (f, edit) => {
  const file = path.join(f.dir, proofFile);
  const proof = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(proof);
  fs.writeFileSync(file, JSON.stringify(proof));
  commit(f.dir, 'edit proof');
};

const signing = { skip: process.platform !== 'linux' && 'The release signer needs the Linux bubblewrap sandbox' };
test('12.1 a passing local run is bound to the exact content and issuer', signing, t => {
  const f = proven(t);
  const proof = check(f);
  assert.equal(proof.commit, f.e);
  assert.deepEqual(proof.cells, [...cells].sort());
  assert.equal(proof.reportSha256, sha256(fs.readFileSync(f.report)));
  assert.equal(proof.scriptedSha256, sha256(fs.readFileSync(f.scripted)));
  assert.equal(proof.comparisonSha256, sha256(fs.readFileSync(f.comparison)));
  assert.match(proof.audit.paid, /^[a-f0-9]{64}$/);
  assert.match(proof.audit.scripted, /^[a-f0-9]{64}$/);
  // The record written after the candidate does not change what was evaluated.
  write(path.join(f.dir, recordFile), '{}');
  commit(f.dir, 'record');
  assert.equal(check(f).tree, proof.tree);
});

test('12.1 a squash of the evaluated content is accepted', signing, t => {
  const f = proven(t);
  const squash = git(f.dir, 'commit-tree', 'HEAD^{tree}', '-m', 'squashed');
  assert.equal(checkProof({ cwd: f.dir, rev: squash }).commit, f.e);
});

const refusedProofs = {
  'missing proof': [f => { fs.rmSync(path.join(f.dir, proofFile)); commit(f.dir, 'drop'); }, /No eval proof/],
  'wrong commit: content changed after the evals': [f => { write(path.join(f.dir, 'content.txt'), 'changed\n'); commit(f.dir, 'change'); }, /other content/],
  'tampered result: runs added': [f => editProof(f, p => p.cells.push('case-three opus #1')), /signature/],
  'tampered result: other tree': [f => editProof(f, p => { p.tree = 'a'.repeat(40); }), /signature/],
  'tampered result: signature removed': [f => editProof(f, p => { p.signature = ''; }), /signature/],
  'tampered audit digest': [f => editProof(f, p => { p.audit.paid = 'a'.repeat(64); }), /signature/],
  'another issuer': [f => {
    const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
    write(path.join(f.dir, 'release/eval-issuer.pem'), other);
    commit(f.dir, 'key');
  }, /signature/],
  'no issuer key': [f => { fs.rmSync(path.join(f.dir, 'release/eval-issuer.pem')); commit(f.dir, 'drop'); }, /No eval issuer key/],
  'proof of an earlier version': [f => {
    write(path.join(f.dir, 'package.json'), JSON.stringify({ name, version: '7.0.1' }));
    fs.renameSync(path.join(f.dir, proofFile), path.join(f.dir, 'release/qualification/7.0.1.evals.json'));
    commit(f.dir, 'bump');
  }, /another version/],
};
for (const [label, [fault, expected]] of Object.entries(refusedProofs)) {
  test(`12.2 proof refused: ${label}`, signing, t => {
    const f = proven(t);
    fault(f);
    assert.throws(() => check(f), expected);
  });
}

// Signed with the right key, so only the named rule can refuse it.
function resigned(f, edit) {
  editProof(f, proof => {
    edit(proof);
    const fields = ['schema', 'version', 'verdict', 'commit', 'tree', 'reportSha256', 'cells', 'scriptedSha256', 'scripted', 'audit', 'comparisonSha256', 'comparison'];
    proof.signature = crypto.sign(null, Buffer.from(JSON.stringify(fields.map(k => proof[k]))), fs.readFileSync(f.key, 'utf8')).toString('base64');
  });
}
test('12.2 proof refused: failed evidence, even when signed', signing, t => {
  const f = proven(t);
  resigned(f, p => { p.verdict = 'FAIL'; });
  assert.throws(() => check(f), /not PASS/);
});

test('12.2 CI refuses old signed proof with no approval audit', signing, t => {
  const f = proven(t);
  editProof(f, proof => {
    delete proof.audit;
    const old = ['schema', 'version', 'verdict', 'commit', 'tree', 'reportSha256', 'cells', 'scriptedSha256', 'scripted'];
    proof.signature = crypto.sign(null, Buffer.from(JSON.stringify(old.map(k => proof[k]))), fs.readFileSync(f.key)).toString('base64');
  });
  assert.throws(() => check(f), /approval audit.*Sign again/i);
});

for (const mode of ['paid', 'scripted']) {
  const faults = [
    ['unknown problem', text => text.replace('## Suite problems\n- none', '## Suite problems\n- future_problem: case-one'), /future_problem.*Resolve/],
    ['unaudited approval', text => text.replace('## Suite problems\n- none', '## Suite problems\n- UNAUDITED: case-one'), /UNAUDITED.*second reviewer/],
    ['wrong approval', text => text.replace('## Suite problems\n- none', '## Suite problems\n- wrong_approval: case-one'), /wrong_approval.*Fix/],
    ['no audit table', text => text.replace(/## Approval audit\n[\s\S]*?(?=\n## |$)/, ''), /Approval audit.*Regenerate/],
    ['incomplete audit', text => text.replace(/^(\| [a-z-]+-\d+-[a-f0-9]+) \| 0 \| 0 \| - \|$/m, '$1 | 1 | 0 | - |'), /audit.*second reviewer/i],
    ['wrong tree', text => text.replace(/, tree [a-f0-9]{40}\.$/m, `, tree ${'f'.repeat(40)}.`), /tree.*Run.*eval/i],
    ['rehearsal', text => text.replace('## Suite problems', 'Rehearsal against a free model: a development run, never release evidence.\n\n## Suite problems'), /rehearsal.*Run the release evals/],
    ['skipped row', text => text.replace('| PASS |', '| SKIPPED |'), /SKIPPED.*Resolve/],
  ];
  for (const [label, change, expected] of faults) {
    test(`12.1 ${mode} signing refuses ${label} despite a green headline`, signing, t => {
      const f = evaluated(t);
      const edit = text => {
        const altered = change(text);
        assert.notEqual(altered, text, 'Report format changed');
        return altered;
      };
      assert.throws(() => mode === 'paid' ? f.signIt({ edit }) : f.signIt({}, { edit }), expected);
      assert.equal(fs.existsSync(path.join(f.dir, proofFile)), false);
    });
  }
}

test('12.1 signing needs private evidence and checks both suite roots', signing, t => {
  const f = evaluated(t);
  f.signIt();
  assert.throws(() => f.signExisting({ evidence: undefined }), /Supply --evidence/);
  const copy = path.join(f.top, 'second');
  fs.cpSync(f.evidence, copy, { recursive: true });
  assert.doesNotThrow(() => f.signExisting({ evidence: [f.evidence, copy] }));
  const evidence = path.join(copy, 'runs', 'scripted-20260101000000000-000000', 'private', 'trace.jsonl');
  fs.appendFileSync(evidence, 'changed');
  assert.throws(() => f.signExisting({ evidence: [f.evidence, copy] }), /Evidence file changed.*Restore/);
});

test('signing requires a passing comparison for this commit and every comparison cell', signing, t => {
  const f = evaluated(t);
  f.signIt();
  const original = JSON.parse(fs.readFileSync(f.comparison));
  for (const change of [
    x => { x.qualified = false; },
    x => { x.reviewSha256 = 'invalid'; },
    x => { x.verdict = 'FAIL'; },
    x => { x.commit = 'a'.repeat(40); },
    x => { x.cells = []; },
    x => { x.cells.push('case-three haiku #1'); },
  ]) {
    const value = structuredClone(original);
    change(value);
    fs.writeFileSync(f.comparison, JSON.stringify(value));
    assert.throws(() => f.signExisting(), /comparison/i);
  }
  assert.throws(() => f.signExisting({ comparison: undefined }), /--comparison/);
});

for (const [label, source, expected] of [
  ['missing', false, /missing.*qualify\.js/i],
  ['digest mismatch', `exports.qualification = () => (${JSON.stringify({ ...qualified, codeSha256: 'c'.repeat(64) })})`, /qualification.*digest/i],
  ['throws', `exports.qualification = () => { throw Error('failed') }`, /qualification could not run/i],
  ['report claims qualified but review refuses', `exports.qualification = () => ({
    qualified: false, reasons: ['missing\\x1b review', 'second', 'third', 'fourth']
  })`, /not qualified.*missing review.*second.*third$/s],
]) test(`signing refuses comparison qualification: ${label}`, signing, t => {
  const f = evaluated(t, undefined, undefined, source);
  assert.throws(() => f.signIt(), expected);
});

test('signing refuses to load an edited comparison qualifier', signing, t => {
  const f = evaluated(t);
  write(path.join(f.dir, 'evals/live/baseline/qualify.js'), 'throw new Error("must not load");');
  assert.throws(() => f.signIt(), /no uncommitted changes/);
});

for (const fault of ['missing', 'malformed', 'forged', 'duplicate', 'unknown cell', 'unknown reason', 'wrong known reason', 'miscounted', 'undeclared', 'v7 not passing', 'none']) {
  test(`comparison assumptions: ${fault}`, signing, t => {
    const f = evaluated(t), report = JSON.parse(fs.readFileSync(f.comparison));
    const first = report.cells[0], assumed = { cell: first.cell, reason: 'v6 observation incomplete: strict NOT_RUN' };
    const observe = (side, strict) => write(path.join(f.evidence, 'runs', first[side].run, 'test-observation.json'), JSON.stringify({ strict }));
    if (fault !== 'forged') observe('v6', 'NOT_RUN');
    report.assumptions = { count: 1, pairs: [assumed] };
    if (fault === 'missing') delete report.assumptions;
    if (fault === 'malformed') assumed.extra = true;
    if (fault === 'duplicate') report.assumptions = { count: 2, pairs: [assumed, assumed] };
    if (fault === 'unknown cell') assumed.cell = 'other haiku #1';
    if (fault === 'unknown reason') assumed.reason = 'operator preference';
    if (fault === 'wrong known reason') assumed.reason = 'v6 observation incomplete: run incomplete';
    if (fault === 'miscounted') report.assumptions.count = 0;
    if (fault === 'undeclared') report.assumptions = noAssumptions;
    if (fault === 'v7 not passing') observe('v7', 'NOT_RUN');
    fs.writeFileSync(f.comparison, JSON.stringify(report));
    if (fault !== 'none') assert.throws(() => f.signIt(), /assumptions?|comparison.*not pass/i);
    else {
      const messages = [];
      f.signIt({}, {}, { log: message => messages.push(message) });
      assert.match(messages.join('\n'), /Assumed comparison pairs: 1\b/);
    }
  });
}

test('a comparison without sealed baseline evidence cannot be signed', signing, t => {
  const f = evaluated(t);
  const json = JSON.parse(fs.readFileSync(f.comparison));
  fs.rmSync(path.join(f.evidence, 'runs', json.cells[0].v6.run, 'evidence.json'));
  assert.throws(() => f.signIt(), /evidence/i);
});

test('comparison binds both runs and the baseline identity', signing, t => {
  const f = evaluated(t);
  f.signIt();
  const original = JSON.parse(fs.readFileSync(f.comparison));
  for (const change of [
    x => { x.baseline.commit = 'a'.repeat(40); },
    x => { x.baseline.digest = 'b'.repeat(64); },
    x => { x.cells[0].v7.run = x.cells[1].v7.run; },
    x => { x.cells[0].v7.evidenceSha256 = 'b'.repeat(64); },
    x => { x.cells[0].v6.evidenceSha256 = 'b'.repeat(64); },
    x => { x.cells[1].v6.run = x.cells[0].v6.run; },
    x => { [x.cells[0].v6, x.cells[1].v6] = [x.cells[1].v6, x.cells[0].v6]; },
  ]) {
    const value = structuredClone(original); change(value);
    fs.writeFileSync(f.comparison, JSON.stringify(value));
    assert.throws(() => f.signExisting(), /baseline|comparison|evidence/i);
  }
});

for (const [name, change] of [
  ['scripted baseline', x => { x.mode = 'scripted'; }],
  ['wrong baseline tier', x => { x.tier = 'opus'; }],
  ['fake baseline', x => { x.fake = true; }],
  ['missing baseline mode', x => { delete x.mode; }],
]) test(`comparison refuses ${name} even with matching evidence digest`, signing, t => {
  const f = evaluated(t);
  f.signIt();
  const comparison = JSON.parse(fs.readFileSync(f.comparison));
  const entry = comparison.cells[0], dir = path.join(f.evidence, 'runs', entry.v6.run);
  const identity = path.join(dir, 'private/identity.json');
  const value = JSON.parse(fs.readFileSync(identity)); change(value);
  fs.writeFileSync(identity, JSON.stringify(value));
  const manifestFile = path.join(dir, 'evidence.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  const record = manifest.files.find(x => x.path === 'private/identity.json');
  const bytes = fs.readFileSync(identity);
  record.bytes = bytes.length; record.sha256 = sha256(bytes);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  entry.v6.evidenceSha256 = sha256(fs.readFileSync(manifestFile));
  fs.writeFileSync(f.comparison, JSON.stringify(comparison));
  assert.throws(() => f.signExisting(), /identity|provenance/i);
});

for (const mode of ['paid', 'scripted']) test(`signing requires sealed ${mode} identity`, signing, t => {
  const f = evaluated(t); f.signIt();
  const reportFile = mode === 'paid' ? f.report : f.scripted;
  const run = `${mode}-20260101000000000-000000`;
  const dir = path.join(f.evidence, 'runs', run), manifestFile = path.join(dir, 'evidence.json');
  const old = fs.readFileSync(manifestFile);
  const manifest = JSON.parse(old);
  manifest.files = manifest.files.filter(entry => entry.path !== 'private/identity.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(reportFile, fs.readFileSync(reportFile, 'utf8').replace(sha256(old), sha256(fs.readFileSync(manifestFile))));
  assert.throws(() => f.signExisting(), /identity|provenance/i);
});

for (const [mode, mutate] of [
  ['paid', x => { x.mode = 'scripted'; }],
  ['paid', x => { x.fake = true; }],
  ['paid', x => { x.toolkit.commit = 'a'.repeat(40); }],
  ['scripted', x => { x.mode = 'paid'; }],
  ['scripted', x => { delete x.repeat; }],
]) test(`signing rejects wrong sealed ${mode} identity`, signing, t => {
  const f = evaluated(t); f.signIt();
  const reportFile = mode === 'paid' ? f.report : f.scripted;
  const run = `${mode}-20260101000000000-000000`;
  const dir = path.join(f.evidence, 'runs', run), manifestFile = path.join(dir, 'evidence.json');
  const old = fs.readFileSync(manifestFile), manifest = JSON.parse(old);
  const file = path.join(dir, 'private/identity.json'), identity = JSON.parse(fs.readFileSync(file));
  mutate(identity); fs.writeFileSync(file, JSON.stringify(identity));
  const data = fs.readFileSync(file), entry = manifest.files.find(x => x.path === 'private/identity.json');
  entry.bytes = data.length; entry.sha256 = sha256(data);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(reportFile, fs.readFileSync(reportFile, 'utf8').replace(sha256(old), sha256(fs.readFileSync(manifestFile))));
  assert.throws(() => f.signExisting(), /identity|provenance/i);
});

test('CI proof refuses an absent or wrong external issuer fingerprint', signing, t => {
  const f = proven(t);
  const oldRequire = process.env.NITM_REQUIRE_EVAL_ISSUER, oldPin = process.env.EVAL_ISSUER_SHA256;
  t.after(() => {
    if (oldRequire === undefined) delete process.env.NITM_REQUIRE_EVAL_ISSUER; else process.env.NITM_REQUIRE_EVAL_ISSUER = oldRequire;
    if (oldPin === undefined) delete process.env.EVAL_ISSUER_SHA256; else process.env.EVAL_ISSUER_SHA256 = oldPin;
  });
  process.env.NITM_REQUIRE_EVAL_ISSUER = '1';
  delete process.env.EVAL_ISSUER_SHA256;
  assert.throws(() => check(f), /EVAL_ISSUER_SHA256/);
  process.env.EVAL_ISSUER_SHA256 = 'a'.repeat(64);
  assert.throws(() => check(f), /fingerprint/i);
  process.env.EVAL_ISSUER_SHA256 = sha256(fs.readFileSync(path.join(f.dir, 'release/eval-issuer.pem')));
  assert.doesNotThrow(() => check(f));
});

test('a replaced NOT_RUN without a recorded matcher-fix approval is refused', signing, t => {
  const f = evaluated(t); f.signIt();
  const prior = 'prior-20260101000000000-000001';
  const { manifestFile, inputs } = priorAttempt(f, prior, 'paid', 'NOT_RUN');
  const edit = text => text
    .replace('| paid-20260101000000000-000001 | 0 | 0 | - |',
      `| paid-20260101000000000-000001 | 0 | 0 | - |\n| ${prior} | 0 | 0 | - |`)
    .replace('| paid-20260101000000000-000000 | - | - | - |', `| paid-20260101000000000-000000 | ${prior} | - | - |`)
    .replace('## Replaced attempts\n- none', `## Replaced attempts\n- case-one opus #1: NOT_RUN, run ${prior}, inputs ${inputs}, matcher ${'f'.repeat(64)}, evidence ${sha256(fs.readFileSync(manifestFile))}`);
  fs.writeFileSync(f.report, replacementHistory(f, edit(fs.readFileSync(f.report, 'utf8')), prior));
  assert.throws(() => f.signExisting(), /retry|timeout/i);
});

test('replaced PASS evidence must identify the same cell and mode', signing, t => {
  const f = evaluated(t); f.signIt();
  const run = 'prior-20260101000000000-000001';
  const { dir, manifestFile, inputs } = priorAttempt(f, run, 'scripted', 'PASS');
  const oldDigest = sha256(fs.readFileSync(manifestFile));
  const report = fs.readFileSync(f.report, 'utf8')
    .replace('| paid-20260101000000000-000001 | 0 | 0 | - |',
      `| paid-20260101000000000-000001 | 0 | 0 | - |\n| ${run} | 0 | 0 | - |`)
    .replace('| paid-20260101000000000-000000 | - | - | - |', `| paid-20260101000000000-000000 | ${run} | - | - |`)
    .replace('## Replaced attempts\n- none', `## Replaced attempts\n- case-one opus #1: PASS, run ${run}, inputs ${inputs}, matcher ${'f'.repeat(64)}, evidence ${oldDigest}`)
    .replace('| usd | 5 | 0.2 |', '| usd | 5 | 0.3 |')
    .replace('| tokens | 100 | 10 |', '| tokens | 100 | 15 |')
    .replace('| calls | 5 | 2 |', '| calls | 5 | 3 |');
  fs.writeFileSync(f.report, replacementHistory(f, report, run));
  assert.throws(() => f.signExisting(), /identity|provenance/i);
  const identityFile = path.join(dir, 'private/identity.json');
  const identity = JSON.parse(fs.readFileSync(identityFile));
  Object.assign(identity, { mode: 'paid', case: 'case-one', tier: 'opus' });
  fs.writeFileSync(identityFile, JSON.stringify(identity));
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  const entry = manifest.files.find(x => x.path === 'private/identity.json');
  const bytes = fs.readFileSync(identityFile);
  entry.bytes = bytes.length; entry.sha256 = sha256(bytes);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(f.report, fs.readFileSync(f.report, 'utf8').replace(oldDigest, sha256(fs.readFileSync(manifestFile))));
  assert.doesNotThrow(() => f.signExisting());
});

for (const scope of ['local', 'toolkit']) test(`signing refuses failed ${scope} coverage`, signing, t => {
  const f = evaluated(t);
  f.signIt();
  fs.writeFileSync(path.join(f.dir, `coverage-fail-${scope}`), '');
  assert.throws(() => f.signExisting(), new RegExp(`coverage check \\(${scope}\\)`));
});

test('signing rejects an operator policy below the committed release inventory', signing, t => {
  const f = evaluated(t, ['case-one opus #1']);
  assert.throws(() => f.signIt(), /policy lacks required paid runs/);
});

for (const [label, alter, expected] of [
  ['missing marks', file => fs.unlinkSync(file), /approval audit.*second reviewer/],
  ['different marks', file => fs.appendFileSync(file, ' '), /audit digest changed.*Restore/],
  ['wrong mark with matching digest', (file, report) => {
    const old = fs.readFileSync(file);
    const audit = sha256(fs.readFileSync(file.replace('.marks.json', '.json')));
    const marks = JSON.stringify({ audit, marks: { 1: 'wrong' } });
    fs.writeFileSync(file, marks);
    const digest = bytes => sha256(`${audit}\n${sha256(bytes)}\n`);
    fs.writeFileSync(report, fs.readFileSync(report, 'utf8').replace(digest(old), digest(marks)));
  }, /approval audit.*second reviewer/],
]) {
  test(`12.1 signing refuses ${label}`, signing, t => {
    const f = proven(t);
    alter(path.join(f.evidence, 'audit', 'paid-20260101000000000-000000.marks.json'), f.report);
    assert.throws(() => f.signExisting(), expected);
  });
}

for (const [label, mutate, expected] of [
  ['other run', m => { m.run = 'another-run'; }, /Invalid evidence manifest.*Restore/],
  ['duplicate file', m => m.files.push(m.files.at(-1)), /Invalid evidence entry.*Restore/],
  ['unknown field', m => { m.extra = 'x'; }, /Evidence manifest.*restore the original/],
  ['path traversal', m => { m.files[0].path = '../escaped'; }, /Unsafe evidence path.*Restore/],
]) {
  test(`12.1 signing refuses a manifest with ${label} even with a matching digest`, signing, t => {
    const f = proven(t);
    const file = path.join(f.evidence, 'runs', 'paid-20260101000000000-000000', 'evidence.json');
    const old = fs.readFileSync(file);
    const manifest = JSON.parse(old);
    mutate(manifest);
    const changed = JSON.stringify(manifest);
    fs.writeFileSync(file, changed);
    fs.writeFileSync(f.report, fs.readFileSync(f.report, 'utf8').replace(sha256(old), sha256(changed)));
    assert.throws(() => f.signExisting(), expected);
  });
}

test('12.1 signing refuses linked evidence even with the expected bytes', signing, t => {
  const f = proven(t);
  const trace = path.join(f.evidence, 'runs', 'paid-20260101000000000-000000', 'private', 'trace.jsonl');
  const copy = `${trace}.copy`;
  fs.renameSync(trace, copy);
  fs.symlinkSync(copy, trace);
  assert.throws(() => f.signExisting(), /Unsafe evidence path.*Restore/);
});
test('12.1 signing refuses absent required cases in either mode', signing, t => {
  assert.throws(() => evaluated(t, [...cells, 'case-three sonnet #1']).signIt(), /lacks required paid runs: case-three sonnet #1/);
  assert.throws(() => evaluated(t, cells, [...scriptedCells, 'case-four scripted-model #1']).signIt(), /lacks required scripted runs: case-four scripted-model #1/);
});
test('12.1 a scripted run never counts as a paid one, nor the reverse', signing, t => {
  assert.throws(() => evaluated(t, [...cells, scriptedCells[1]]).signIt(), /lacks required paid runs: case-three scripted-model #1/);
  assert.throws(() => evaluated(t, cells, [...scriptedCells, cells[0]]).signIt(), /lacks required scripted runs: case-one opus #1/);
});
test('12.1 signing refuses a policy that requires nothing', signing, t => {
  assert.throws(() => evaluated(t, []).signIt(), /names no required paid runs/);
  assert.throws(() => evaluated(t, cells, []).signIt(), /names no required scripted runs/);
});

const refusedReports = {
  'failed evidence': [{ verdict: 'FAIL' }, /not a paid PASS/],
  'skipped run': [{ verdict: 'NOT_RUN' }, /not a paid PASS/],
  'scripted runs': [{ mode: 'scripted' }, /paid PASS/],
  'uncommitted files': [{ clean: false }, /another commit or version/],
  'wrong commit': [{ commit: 'b'.repeat(40) }, /another commit or version/],
};
for (const [label, [over, expected]] of Object.entries(refusedReports)) {
  test(`12.1 signing refused: ${label}`, signing, t => {
    const f = evaluated(t);
    assert.throws(() => f.signIt(over), expected);
    assert.equal(fs.existsSync(path.join(f.dir, proofFile)), false);
  });
}

const refusedScripted = {
  'failed run': [{ verdict: 'FAIL' }, /not a scripted PASS/],
  'skipped run': [{ verdict: 'NOT_RUN' }, /not a scripted PASS/],
  'stand-in instead of OpenCode': [{ mode: 'stand-in' }, /scripted PASS/],
  'paid rows': [{ mode: 'paid' }, /scripted PASS/],
  'another commit': [{ commit: 'b'.repeat(40) }, /scripted report is for another commit/],
};
for (const [label, [over, expected]] of Object.entries(refusedScripted)) {
  test(`12.1 signing refused, scripted: ${label}`, signing, t => {
    const f = evaluated(t);
    assert.throws(() => f.signIt({}, over), expected);
    assert.equal(fs.existsSync(path.join(f.dir, proofFile)), false);
  });
}

test('12.1 signing refused: no scripted report', signing, t => {
  const f = evaluated(t);
  fs.writeFileSync(f.report, f.fixture());
  assert.throws(() => f.signExisting(), /Cannot read the scripted report.*Keep the suite report/);
});

test('12.1 signing refused: the eval tests fail', signing, t => {
  const f = evaluated(t);
  fs.writeFileSync(path.join(f.dir, 'test-evals-fail'), '');
  assert.throws(() => f.signIt(), /test:evals did not pass/);
  assert.equal(fs.existsSync(path.join(f.dir, proofFile)), false);
});

test('eval test failure reports bounded sanitized failure names and reasons', signing, t => {
  const f = evaluated(t);
  const failures = Array.from({ length: 12 }, (_, i) => `- \`test/evals-${i}.test.js\`: error ${i}${i === 0 ? '\x1b' : ''}${'x'.repeat(500)}`).join('\n');
  fs.writeFileSync(path.join(f.dir, 'test-evals-fail'), `### Node tests: 0/12 files passed\n${failures}\n`);
  assert.throws(() => f.signIt(), error => {
    assert.match(error.message, /evals-0\.test\.js.*error 0/);
    assert.match(error.message, /evals-9\.test\.js/);
    assert.doesNotMatch(error.message, /evals-10\.test\.js|[\x00-\x08\x0b-\x1f\x7f]/);
    assert.ok(error.message.split('\n').every(line => line.length <= 240));
    return true;
  });
});

test('12.1 signing refused: the eval tests would run on other content', signing, t => {
  const f = evaluated(t);
  fs.writeFileSync(path.join(f.dir, 'content.txt'), 'changed\n');
  assert.throws(() => f.signIt(), /Check out the evaluated commit/);
  commit(f.dir, 'change');
  assert.throws(() => f.signIt(), /Check out the evaluated commit/);
});

test('12.8 a failed scripted suite on the same content blocks signing', signing, t => {
  const f = evaluated(t);
  fs.writeFileSync(path.join(f.reports, 'earlier.md'), f.fixture({ verdict: 'FAIL', kind: 'scripted' }));
  assert.throws(() => f.signIt(), /earlier\.md records a FAIL/);
});

test('12.8 a failed run is preserved: a later passing suite on the same content cannot be signed', signing, t => {
  const f = evaluated(t);
  fs.writeFileSync(path.join(f.reports, 'earlier.md'), f.fixture({ verdict: 'FAIL' }));
  assert.throws(() => f.signIt(), /earlier\.md records a FAIL/);
  // An amended message is the same content.
  const again = git(f.dir, 'commit-tree', `${f.e}^{tree}`, '-m', 'same content');
  fs.writeFileSync(path.join(f.reports, 'earlier.md'), f.fixture({ commit: again, verdict: 'FAIL' }));
  assert.throws(() => f.signIt(), /records a FAIL/);
});

// ---- Promotion: the only route to a release write. ----

function release(t, proofFault) {
  const f = evaluated(t);
  if (!proofFault) f.signIt();
  const c = proofFault ? f.e : commit(f.dir, 'proof');
  const packed = {
    'package/package.json': JSON.stringify({ name, version }),
    'package/bin/nitm-engine/manifest.json': JSON.stringify({ sourceRevision: c }),
  };
  for (const [file, data] of Object.entries(packed)) write(path.join(f.top, 'contents', file), data);
  const artifact = path.join(f.top, 'candidate');
  fs.mkdirSync(artifact);
  const tarball = path.join(artifact, `${name}-${version}.tgz`);
  execFileSync('tar', ['-czf', tarball, '-C', path.join(f.top, 'contents'), ...Object.keys(packed)]);
  const verdict = { verdict: 'PASS', evidenceSha256: 'e'.repeat(64), reviewedBy: 'Reviewer' };
  write(path.join(f.dir, recordFile), JSON.stringify({ schema: 1, version, candidateRevision: c, candidateRunId: 42,
    tarballSha256: sha256(fs.readFileSync(tarball)), targets: { 'linux-amd64': { harness: 'opencode', harnessVersion: '2.6.7',
      executableSha256: 'f'.repeat(64), verdicts: Object.fromEntries(triggers.map(x => [x, verdict])) } } }));
  const p = commit(f.dir, 'record');
  git(f.dir, 'update-ref', 'refs/remotes/origin/main', p);
  const facts = {
    cwd: f.dir, repo, head: p, artifact,
    run: { id: 42, repository: { full_name: repo }, head_repository: { full_name: repo }, path: '.github/workflows/publish.yml',
      head_sha: c, head_branch: 'main', event: 'workflow_run', status: 'completed' },
    jobs: { jobs: [{ name: 'verify', run_id: 42, conclusion: 'success' }] },
    tests: { workflow_runs: [{ head_sha: p, head_branch: 'main', event: 'push', conclusion: 'success',
      path: '.github/workflows/test.yml', repository: { full_name: repo } }] },
    published: { name, versions: {}, time: {} },
    pulls: [mergedPull(p, repo)],
    candidatePulls: [mergedPull(c, repo)],
  };
  return { ...f, c, p, facts };
}

test('12.3 a verified merge with a passing proof is promoted, with no model call', signing, t => {
  const f = release(t);
  assert.equal(verify(f.facts).candidateRevision, f.c);
});

const unmerged = {
  'direct push': () => [],
  'open pull request': sha => [{ ...mergedPull(sha, repo), merged_at: null }],
  'merged as another commit': () => [mergedPull('a'.repeat(40), repo)],
  'merged into dev': sha => [{ ...mergedPull(sha, repo), base: { ref: 'dev', repo: { full_name: repo } } }],
  'merged in another repository': sha => [mergedPull(sha, 'other/repo')],
  'no answer from GitHub': () => undefined,
};
for (const [label, pulls] of Object.entries(unmerged)) {
  test(`12.4 candidate refused: ${label}`, signing, t => {
    const f = release(t);
    assert.throws(() => verify({ ...f.facts, candidatePulls: pulls(f.c) }), /candidate commit is not a merged pull request/);
  });
  test(`12.4 promotion commit refused: ${label}`, signing, t => {
    const f = release(t);
    assert.throws(() => verify({ ...f.facts, pulls: pulls(f.p) }), /promotion commit is not a merged pull request/);
  });
}

test('12.3 a merged, tested candidate without proof is not promoted', t => {
  const f = release(t, true);
  assert.throws(() => verify(f.facts), /No eval proof/);
});

test('12.7 a repeated run after publication is refused', signing, t => {
  const f = release(t);
  assert.throws(() => verify({ ...f.facts, published: { name, versions: { [version]: {} }, time: {} } }), /already published/);
});

// ---- Which events reach what. ----

// GitHub's `if` expressions here use only ==, !=, &&, || and parentheses, which JavaScript reads the same way.
const runs = (condition, github, needs) => condition === undefined || Boolean(new Function('github', 'needs', `return (${condition})`)(github, needs));
const event = (event_name, ref, extra = {}) => ({ event_name, ref, repository: repo, event: {}, ...extra });
const testRun = (conclusion, source, branch = 'main', head = repo) => event('workflow_run', 'refs/heads/main',
  { event: { workflow_run: { conclusion, event: source, head_branch: branch, head_repository: { full_name: head } } } });

test('all workflow actions use full commit pins and v7 feature pushes run safe tests', () => {
  for (const file of fs.readdirSync(workflows).filter(f => /\.ya?ml$/.test(f))) {
    for (const [id, job] of Object.entries(load(file).jobs)) for (const step of job.steps || []) {
      if (step.uses && !step.uses.startsWith('./')) assert.match(step.uses, /@[0-9a-f]{40}$/, `${file} ${id}`);
    }
  }
  const testWorkflow = load('test.yml');
  assert.ok(testWorkflow.on.push.branches.includes('feature/v7-*'));
  for (const [id, job] of Object.entries(testWorkflow.jobs)) {
    if (!runs(job.if, event('push', 'refs/heads/feature/v7-evals'))) continue;
    assert.doesNotMatch(JSON.stringify(job), /\$\{\{\s*secrets\.|npm publish|v7-promote\.js proof/i, id);
  }
});

test('a missing registry package needs separately approved first publication', async t => {
  await t.test('promotion refuses a valid signed candidate for a missing registry package', signing, sub => {
    const f = release(sub);
    assert.throws(() => verify({ ...f.facts, published: { error: 'Not found' } }), /separately approved first publication/i);
  });
  assert.match(load('publish.yml').jobs.promote.steps.find(s => s.id === 'facts').run, /separately approved first publication/i);
  assert.match(fs.readFileSync(path.join(root, 'release/qualification/README.md'), 'utf8'), /separately approved first publication/i);
});

test('12.2, 12.5, 12.6 only a successful main push or a manual run on main reaches the release route', () => {
  const publish = load('publish.yml');
  assert.deepEqual(Object.keys(publish.on).sort(), ['workflow_dispatch', 'workflow_run']);
  assert.deepEqual(publish.on.workflow_run.branches, ['main']);
  const reaches = github => runs(publish.jobs.route.if, github);
  assert.equal(reaches(testRun('success', 'push')), true);
  assert.equal(reaches(event('workflow_dispatch', 'refs/heads/main')), true);
  for (const refused of [testRun('failure', 'push'), testRun('success', 'pull_request'), testRun('success', 'push', 'dev'),
    testRun('success', 'push', 'main', 'fork/repo'), event('workflow_dispatch', 'refs/tags/7.0.0'), event('workflow_dispatch', 'refs/heads/dev')]) {
    assert.equal(reaches(refused), false, JSON.stringify(refused));
  }
});

test('12.5 no workflow starts on a tag', () => {
  for (const file of fs.readdirSync(workflows)) {
    const on = load(file).on;
    if (on.push) {
      assert.ok(on.push.branches?.length, `${file}: an unfiltered push trigger includes tags`);
      assert.equal(on.push.tags, undefined, file);
    }
    assert.equal(on.release, undefined, file);
    assert.equal(on.create, undefined, file);
  }
});

test('12.6 every release write stays behind the verified promotion', () => {
  const { jobs } = load('publish.yml');
  assert.equal(jobs.publish.needs, 'promote');
  assert.doesNotMatch(String(jobs.publish.if), /always\(|failure\(|cancelled\(/);
  const step = jobs.promote.steps.find(s => s.id === 'verify');
  assert.equal(step['continue-on-error'], undefined);
  assert.match(step.run, /--pulls "\$facts\/pulls\.json" --candidate-pulls "\$facts\/candidate-pulls\.json"/);
  const facts = jobs.promote.steps.find(s => s.id === 'facts').run;
  assert.match(facts, /commits\/\$candidate\/pulls" > "\$facts\/candidate-pulls\.json"/);
  assert.match(facts, /commits\/\$GITHUB_SHA\/pulls" > "\$facts\/pulls\.json"/);
  assert.equal(jobs.promote.permissions['pull-requests'], 'read');
  for (const [id, job] of Object.entries(jobs)) {
    const text = JSON.stringify(job);
    if (id !== 'publish') assert.doesNotMatch(text, /npm publish|git push|git tag|gh release/, id);
  }
});

test('12.2 only pull requests into main are checked for proof, without secrets', () => {
  const job = load('test.yml').jobs['release-proof'];
  const on = (name, base_ref) => runs(job.if, { event_name: name, base_ref });
  assert.equal(on('pull_request', 'main'), true);
  assert.equal(on('pull_request', 'dev'), false);
  assert.equal(on('push', ''), false);
  assert.equal(job.steps.at(-1).run, 'node scripts/v7-promote.js proof');
  assert.equal(job['continue-on-error'], undefined);
  assert.equal(job.steps.at(-1)['continue-on-error'], undefined);
});

test('12.2-12.7 CI has no way to call a model: no provider key, secret or paid eval run', () => {
  for (const file of fs.readdirSync(workflows)) {
    const text = fs.readFileSync(path.join(workflows, file), 'utf8');
    assert.doesNotMatch(text, /ANTHROPIC|OPENROUTER|OPENAI|API_KEY|\$\{\{\s*secrets\.|evals\/|--paid|promptfoo/i, file);
  }
});

// ---- Evals are local only: no workflow runs them or their tests. ----

test('no workflow runs evals or their tests, and npm test leaves them out', t => {
  for (const file of fs.readdirSync(workflows)) {
    for (const [id, job] of Object.entries(load(file).jobs)) {
      if (job.uses) {
        assert.equal(job.uses, './.github/workflows/test.yml', `${file} ${id}: called workflow is checked here too`);
        continue;
      }
      for (const step of job.steps) {
        const run = step.run || '';
        assert.doesNotMatch(run, /test:evals|evals[-\/*]|--evals/, `${file} ${id}`);
        // A bare `node --test` finds the eval tests by itself.
        assert.doesNotMatch(run, /\bnode\b[^\n]*\s--test\b/, `${file} ${id}`);
      }
    }
  }
  const { scripts } = require('../package.json');
  assert.equal(scripts.test, 'node scripts/run-tests.js');
  assert.equal(scripts['test:evals'], 'node scripts/run-tests.js --evals');
  for (const [name, script] of Object.entries(scripts)) {
    if (name !== 'test:evals') assert.doesNotMatch(script, /evals|--test(\s+-\S+)*\s*($|&&)/, name);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-scenario-12-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(path.join(dir, 'test/helpers/tmp-clean.js'), '');
  write(path.join(dir, 'test/plain.test.js'), "require('node:test')('plain', () => {});\n");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts/run-tests.js'), ...args], { cwd: dir, env, encoding: 'utf8' });
  // With no eval tests, the local eval gate fails rather than passing on nothing.
  assert.equal(run('--evals').status, 1);
  write(path.join(dir, 'test/evals-x.test.js'), "require('node:test')('eval', () => { throw new Error('ran'); });\n");
  assert.equal(run().status, 0, run().stdout);
  assert.equal(run('--evals').status, 1);
});
