'use strict';
require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { requiredRuns, checkEvalTests, checkIssuer, evalEnvironment, withEvalTmp } = require('../scripts/v7-promote');
const dir = path.join(__dirname, 'fixtures/v7/eval-inventory');
const release = JSON.parse(fs.readFileSync(path.join(dir, 'release.json')));
const coverage = JSON.parse(fs.readFileSync(path.join(dir, 'coverage.json')));
const gitFor = inventory => (...args) => args[1].endsWith('release.json') ? JSON.stringify(inventory) : JSON.stringify(coverage);
test('release inventory below the approved minimum is rejected', () => {
  const small = structuredClone(release);
  small.cases[0].paid.pop();
  assert.throws(() => requiredRuns(gitFor(small), 'HEAD'), /minimum/i);
  const shortComparison = structuredClone(release);
  delete shortComparison.cases[0].paid[0].comparison;
  assert.throws(() => requiredRuns(gitFor(shortComparison), 'HEAD'), /minimum/i);
  const shortScripted = structuredClone(release);
  const name = shortScripted.cases[0].files.pop();
  shortScripted.cases[0].paid = shortScripted.cases[0].paid.filter(run => run.file !== name);
  const adjusted = structuredClone(coverage);
  for (const row of adjusted) if (row.cases?.includes(name)) row.cases = row.cases.filter(file => file !== name);
  const git = (...args) => JSON.stringify(args[1].endsWith('release.json') ? shortScripted : adjusted);
  assert.throws(() => requiredRuns(git, 'HEAD'), /minimum/i);
});
test('eval test skips and todos are rejected by name', () => {
  assert.throws(() => checkEvalTests('ok 1 - skipped example # SKIP reason\n# tests 1\n# skipped 1\n# todo 0\n'), /skipped example/i);
  assert.throws(() => checkEvalTests('not ok 1 - pending example # TODO later\n# tests 1\n# skipped 0\n# todo 1\n'), /pending example/i);
});
test('CI refuses missing or changed issuer fingerprint', () => {
  assert.throws(() => checkIssuer('key', ''), /EVAL_ISSUER_SHA256/);
  assert.throws(() => checkIssuer('key', 'a'.repeat(64)), /fingerprint/i);
});

test('eval environment selects an available Go toolchain and the current checkout', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-go-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const go = path.join(root, 'go with spaces'), bin = path.join(go, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'go.exe' : 'go'), '', { mode: 0o755 });
  assert.equal(evalEnvironment(root, { NITM_GO: go }).NITM_SOURCE_ROOT, root);
  assert.equal(evalEnvironment(root, { NITM_GO: go }).NITM_TOOLKIT, root);
  assert.equal(evalEnvironment(root, { NITM_GO: go }).NITM_SIGNER_ROOT, root);
  assert.equal(evalEnvironment(root, { PATH: bin }).NITM_GO, go);
  assert.throws(() => evalEnvironment(root, { PATH: '' }), /Go toolchain.*NITM_GO/i);
  assert.throws(() => evalEnvironment(root, { NITM_GO: root }), /Go toolchain.*NITM_GO/i);
});

test('eval tests use a short private temporary directory, cleaned on failure', {
  skip: process.platform === 'win32' && 'The release signer needs short Linux sandbox socket paths',
}, () => {
  let dir;
  assert.throws(() => withEvalTmp(tmp => {
    dir = tmp;
    assert.ok(Buffer.byteLength(tmp) <= 24);
    assert.equal(fs.statSync(tmp).mode & 0o777, 0o700);
    throw Error('fixture failure');
  }), /fixture failure/);
  assert.equal(fs.existsSync(dir), false);
});
