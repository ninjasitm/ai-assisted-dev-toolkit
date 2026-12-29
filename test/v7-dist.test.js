'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { build, verify, checkPackage, checkRuntimeAssets, runtimeFiles, targets, filename } = require('../scripts/v7-dist');

test('runtime integrity requires the Analytics module as a regular packaged file', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-runtime-list-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  for (const name of runtimeFiles) if (name !== 'analytics.mjs') fs.writeFileSync(path.join(directory, name), '');
  assert.throws(() => checkRuntimeAssets(directory), /runtime inventory/);
  fs.mkdirSync(path.join(directory, 'analytics.mjs'));
  assert.throws(() => checkRuntimeAssets(directory), /regular/);
  fs.rmdirSync(path.join(directory, 'analytics.mjs'));
  fs.writeFileSync(path.join(directory, 'analytics.mjs'), '');
  checkRuntimeAssets(directory);
});

test('release workflow freezes the tested revision and blocks unqualified promotion', () => {
  const yaml = require('yaml');
  const workflow = yaml.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish.yml'), 'utf8'));
  const buildJob = workflow.jobs.build;
  assert.deepEqual(buildJob.strategy.matrix.copy, ['candidate', 'independent']);
  assert.match(buildJob.if, /head_repository\.full_name == github\.repository/);
  assert.match(buildJob.if, /workflow_run\.event == 'push'/);
  const buildSteps = buildJob.steps.map(step => step.run || '').join('\n');
  assert.match(buildSteps, /git rev-parse origin\/main/);
  assert.match(buildSteps, /refs\/tags\/\$version\^\{commit\}/);
  assert.match(buildSteps, /actions\/workflows\/test\.yml\/runs/);
  assert.match(buildSteps, /sha256sum bin\/nitm-engine\/manifest\.json/);
  assert.doesNotMatch(buildSteps, /npm pkg set|git (?:commit|tag|push)\b/);
  const verification = workflow.jobs.verify.steps.map(step => step.run || '').join('\n');
  assert.match(verification, /cmp "\$candidate\/manifest\.json" "\$independent\/manifest\.json"/);
  assert.match(verification, /authenticated P3 release qualification is not implemented/);
  assert.equal(workflow.jobs.publish.if, '${{ false }}');
  assert.equal(workflow.jobs.verify.permissions?.['id-token'], undefined);
  assert.match(workflow.jobs.publish.steps.map(step => step.run || '').join('\n'), /npm publish "\$\{packages\[0\]\}"/);
});

test('builds reproducible six-platform bundles and requires an external digest', { timeout: 180000 }, t => {
  const go = spawnSync('go', ['version']);
  if (go.error && go.error.code === 'ENOENT') {
    if (process.env.CI) throw new Error('CI requires Go on PATH for release bundle tests');
    return t.skip('Go is not installed or not on PATH');
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-dist-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  fs.mkdirSync(path.join(source, 'cmd', 'nitm'), { recursive: true });
  fs.mkdirSync(path.join(source, 'internal', 'engine'), { recursive: true });
  fs.writeFileSync(path.join(source, 'go.mod'), 'module github.com/ninjasitm/ai-assisted-dev-toolkit\n\ngo 1.20\n');
  fs.writeFileSync(path.join(source, 'internal', 'engine', 'version.go'), 'package engine\nvar toolkitVersion string\nfunc Version() string { return toolkitVersion }\n');
  fs.writeFileSync(path.join(source, 'cmd', 'nitm', 'main.go'), `package main
import "fmt"
import "github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
func main() { fmt.Print(engine.Version()) }
`);
  const version = '7.0.0-rc.1+fixture';
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version }));
  const goVersion = execFileSync('go', ['env', 'GOVERSION'], { encoding: 'utf8', env: { ...process.env, GOTOOLCHAIN: 'local' } }).trim();
  const first = path.join(root, 'first');
  const second = path.join(root, 'nitm-engine');
  const options = { source, goVersion, revision: 'a'.repeat(40) };
  const trusted = build({ ...options, output: first });
  assert.equal(build({ ...options, output: second }), trusted);
  fs.writeFileSync(path.join(root, 'nitm-engine.sha256'), `${trusted}\n`);
  fs.cpSync(path.join(__dirname, '../bin/runtime-v7'), path.join(root, 'runtime-v7'), { recursive: true });
  assert.equal(checkPackage(root, trusted).sourceRevision, options.revision);
  assert.throws(() => checkPackage(root, undefined), /pin/);
  assert.throws(() => checkPackage(root, '0'.repeat(64)), /pin/);
  fs.writeFileSync(path.join(second, 'extra'), 'unexpected');
  assert.throws(() => checkPackage(root, trusted), /inventory/);
  const manifest = verify({ directory: first, manifestSha256: trusted });
  assert.deepEqual(manifest.artifacts.map(a => a.target), targets);
  assert.throws(() => verify({ directory: first, manifestSha256: '0'.repeat(64) }), /digest mismatch/);
  assert.throws(() => build({ ...options, output: first }), /EEXIST/);
  const native = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`;
  if (targets.includes(native)) {
    assert.equal(execFileSync(path.join(first, filename(native)), [], { encoding: 'utf8', env: { PATH: '' } }), version);
  }
  // The native executable can still be locked immediately after it exits.
  fs.appendFileSync(path.join(first, filename(targets.find(target => target !== native))), 'tampered');
  assert.throws(() => verify({ directory: first, manifestSha256: trusted }), /integrity mismatch/);
  fs.writeFileSync(path.join(first, 'manifest.json'), '{}');
  assert.throws(() => verify({ directory: first, manifestSha256: trusted }), /digest mismatch/);
});
