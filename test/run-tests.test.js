'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runFiles, summary, fileTimeout } = require('../scripts/run-tests.js');

test('slow full-template suites and evals get the larger file budget, others the usual one', () => {
  for (const slow of ['cli-workflow-global', 'cli-workflow-project', 'cli-workflow-switch',
    'earlier-upgrade', 'patch-skip-review', 'setup-statistics', 'v7-guided-steps', 'v7-setup-plugin', 'evals-adversarial']) {
    assert.equal(fileTimeout(`test/${slow}.test.js`), 1200000, slow);
  }
  assert.equal(fileTimeout('test/relevance.test.js'), 300000);
});

test('runs later files after failures, bounds hangs and reports their first errors', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-runner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name, text) => {
    const result = path.join(dir, name);
    fs.writeFileSync(result, text);
    return result;
  };
  const bad = file('a.test.js', "require('node:test')('bad',()=>{throw Error('deliberate failure\\nsecond line')});");
  const hang = file('b.test.js', `
    const test = require('node:test');
    test('completed first test', () => {});
    test('stuck second test', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));
  `);
  const good = file('c.test.js', "require('node:test')('good',()=>{});");
  const before = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('nitm-test-file-'));
  let output = '';
  const failures = await runFiles([bad, hang, good], { concurrency: 1, timeoutMs: 3000, write: s => { output += s; } });
  assert.equal(failures.length, 2);
  assert.equal(failures[0].file, bad);
  assert.match(failures[0].error, /deliberate failure/);
  assert.equal(failures[1].file, hang);
  assert.match(failures[1].error, /Timed out/);
  const goodOutput = output.split(`--- ${good} ---\n`)[1];
  assert.match(goodOutput, /^ok \d+ - good\r?$/m);
  assert.equal(goodOutput.match(/\bTAP version \d+\b/g)?.length, 1);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('nitm-test-file-')), before);
  assert.match(summary(failures, 3), /1\/3 files passed/);
  assert.match(summary(failures, 3), /b\.test\.js.*Timed out.*running.*stuck second test/i);
});

test('npm test selection excludes evals and writes failing files to the job summary', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-runner-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'test', 'helpers'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'test', 'helpers', 'tmp-clean.js'), '');
  fs.writeFileSync(path.join(dir, 'test', 'a.test.js'), "require('node:test')('bad',()=>{throw Error('first failure')});");
  fs.writeFileSync(path.join(dir, 'test', 'b.test.js'),
    "require('node:test')('good',()=>require('node:assert').equal(process.env.GITHUB_STEP_SUMMARY,undefined));");
  fs.writeFileSync(path.join(dir, 'test', 'evals-excluded.test.js'), "throw Error('eval should not run');");
  const report = path.join(dir, 'summary.md');
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'run-tests.js')],
    { cwd: dir, env: { ...process.env, GITHUB_STEP_SUMMARY: report }, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /--- test\/b\.test\.js ---/);
  assert.doesNotMatch(result.stdout, /eval should not run/);
  const text = fs.readFileSync(report, 'utf8');
  assert.match(text, /1\/2 files passed/);
  assert.match(text, /test\/a\.test\.js.*first failure/);
});
