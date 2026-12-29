'use strict';

require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compare, hash } = require('../scripts/v7-benchmark');
const fixtures = require('./fixtures/v7/routes.json');

function capture(revision) {
  return { revision, fixtureRevision: fixtures.revision, harness: 'test-harness', model: 'test-model', tokenizer: 'test-tokenizer', settings: 'test-settings',
    runs: fixtures.routes.flatMap(route => ['1', '2'].map(repeat => ({ route: route.id, repeat, taskHash: hash(route.task),
      injections: [{ kind: 'workflow', tokens: 100, evidence: 'trace:1' }, { kind: 'delegated-workflow', tokens: 10, evidence: 'trace:2' }],
      elapsedMs: 100, operatorPrompts: 1, behavior: { artifacts: [], gates: ['plan'], findings: [], effects: [], refusals: [], evidence: ['verification'] }, trace: 'trace:run' }))) };
}

test('frozen baseline is the exact v6 source', () => {
  // Shallow CI checkouts need not contain the v6 commit.
  for (const [file, expected] of Object.entries({
    'factory-SKILL.md': 'e30b8f842e97fcffb1a936743a7273e00a0b2cc8e9d232c04228f1a64e82d379',
    'fit-review.md': '8572df90e32f9f8f3aa0c3e8878ef4d2b7218d004a597c6832d81d7e20d5d8e4'
  })) {
    const actual = fs.readFileSync(path.join(__dirname, 'fixtures/v7/baseline', file), 'utf8');
    assert.equal(hash(actual.replace(/\r\n/g, '\n')), expected);
  }
});

test('matched repeated traces include delegated context and report regressions', () => {
  const a = capture(fixtures.baseline), b = capture('candidate');
  for (const run of b.runs) { run.injections[0].tokens = 10; run.injections[1].tokens = 10; }
  let report = compare(a, b);
  assert.equal(report.tokenTargetMet, true);
  assert.equal(report.behaviorEquivalent, true);
  assert.equal(report.v7Tokens, 240);
  b.runs[0].behavior.gates = [];
  b.runs[0].operatorPrompts = 2;
  b.runs[0].elapsedMs = 200; b.runs[1].elapsedMs = 200;
  report = compare(a, b);
  assert.equal(report.behaviorEquivalent, false);
  assert.equal(report.promptsNotIncreased, false);
  assert.deepEqual(report.routes[0].v6OperatorPrompts, [1, 1]);
  assert.deepEqual(report.routes[0].v7OperatorPrompts, [2, 1]);
  assert.equal(report.timingTargetMet, false);
});

test('rejects missing, mismatched, or invalid measurements', () => {
  const a = capture(fixtures.baseline), b = capture('candidate');
  assert.throws(() => compare(a, a), /candidate is the v6 baseline/);
  b.runs.pop(); assert.throws(() => compare(a, b), /unmatched/);
  b.runs = capture('candidate').runs; b.tokenizer = 'other'; assert.throws(() => compare(a, b), /tokenizer/);
  b.tokenizer = a.tokenizer; b.runs[0].injections[0].tokens = -1; assert.throws(() => compare(a, b), /invalid injection/);
  b.runs[0].injections[0].tokens = 1; b.runs[0].taskHash = 'incorrect'; assert.throws(() => compare(a, b), /task payload/);
});
