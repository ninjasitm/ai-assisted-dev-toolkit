'use strict';

require('./helpers/tmp-clean.js');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { parse } = require('yaml');
// Trimmed GET responses from GitHub; the started sample needs only one executed job.
const samples = require('./data/ci-fallback-runs.json');

const workflows = join(__dirname, '../.github/workflows');
const workflow = name => parse(readFileSync(join(workflows, name), 'utf8'));

test('Test keeps its push and PR triggers and jobs while accepting a boolean Blacksmith opt-in', () => {
  const primary = workflow('test.yml');
  assert.equal(primary.name, 'Test');
  assert.deepEqual([...primary.on.push.branches].sort(), ['dev', 'feature/v7-*', 'main', 'v4.x']);
  assert.ok(Object.hasOwn(primary.on, 'pull_request'));
  assert.equal(primary.on.workflow_call?.inputs?.blacksmith?.type, 'boolean');
  assert.deepEqual(Object.keys(primary.jobs).sort(), [
    'exercise-containers', 'native-engine', 'package-engines', 'packed-install', 'release-proof', 'test',
  ]);
  assert.equal(primary.jobs['release-proof']['runs-on'], 'ubuntu-latest');
});

test('only a dev push can fall back, after a successful watcher requests it', () => {
  const primary = workflow('test.yml');
  const fallback = workflow('test-fallback.yml');
  assert.deepEqual(Object.keys(fallback.on), ['push']);
  assert.deepEqual(fallback.on.push, { branches: ['dev'] });
  assert.deepEqual(fallback.concurrency, { group: 'fallback-watch-${{ github.ref }}', 'cancel-in-progress': true });

  const { watch, fallback: call } = fallback.jobs;
  assert.equal(watch['runs-on'], 'blacksmith-2vcpu-ubuntu-2404');
  assert.match(watch.if, /github\.event\.repository\.fork/);
  assert.equal(watch.permissions.actions, 'write');
  const otherJobs = Object.values(fallback.jobs).filter(job => job !== watch);
  for (const scope of [primary, ...Object.values(primary.jobs), fallback, ...otherJobs]) {
    assert.notEqual(scope.permissions, 'write-all');
    assert.notEqual(scope.permissions?.actions, 'write');
  }

  assert.deepEqual([call.needs].flat(), ['watch']);
  assert.equal(call.uses, './.github/workflows/test.yml');
  assert.equal(call.with.blacksmith, true);
  assert.equal(call.secrets, undefined);
  assert.doesNotMatch(call.if, /\b(?:always|failure|cancelled)\s*\(/);
  const output = call.if.match(/needs\.watch\.outputs\.([\w-]+)\s*==\s*'true'/);
  assert.ok(output && Object.hasOwn(watch.outputs ?? {}, output[1]), 'fallback must be gated on a watcher output of true');
});

test('Blacksmith matrix variants exclude macOS and Windows ARM, without a branch split', () => {
  const { jobs } = workflow('test.yml');
  for (const [id, key, sizes] of [
    ['native-engine', 'include', [3, 6]],
    ['test', 'include', [3, 4]],
    ['packed-install', 'runner', [2, 3]],
  ]) {
    const choice = jobs[id].strategy.matrix[key];
    assert.match(choice, /inputs\.blacksmith/);
    assert.doesNotMatch(choice, /github\.ref/);
    const variants = [...choice.matchAll(/'(\[[^']+\])'/g)].map(match => JSON.parse(match[1]));
    assert.deepEqual(variants.map(rows => rows.length), sizes, id);
    const [fallback, primary] = variants.map(rows => rows.map(row => row.runner ?? row));
    const cpu = id === 'test' ? 4 : 2;
    assert.ok(fallback.every(name => new RegExp(`^blacksmith-${cpu}vcpu-(?:ubuntu|windows).*;scheduling=flex$`).test(name)), id);
    assert.ok(!primary.some(name => name.startsWith('blacksmith-')), id);
    assert.ok(variants[0].every(row => !['darwin-arm64', 'darwin-amd64', 'windows-arm64'].includes(row.target)), id);
    assert.deepEqual(variants[0].filter(row => (row.runner ?? row).includes('-arm;')), id === 'native-engine'
      ? [{ runner: 'blacksmith-2vcpu-ubuntu-2404-arm;scheduling=flex', target: 'linux-arm64' }] : [], id);
  }
});

test('only the long test job uses 4-vCPU Blacksmith and no job uses Blacksmith macOS', () => {
  for (const file of readdirSync(workflows).filter(name => /\.ya?ml$/.test(name))) {
    for (const [id, job] of Object.entries(workflow(file).jobs)) {
      const labels = JSON.stringify(job).match(/\bblacksmith-[a-z0-9][a-z0-9-]*(?:;[a-z0-9=-]+)*/gi) || [];
      const cpu = file === 'test.yml' && id === 'test' ? 4 : 2;
      const flex = file === 'test-fallback.yml' && id === 'watch' ? '' : ';scheduling=flex';
      for (const label of labels) {
        assert.match(label, new RegExp(`^blacksmith-${cpu}vcpu-(?:ubuntu-2404|windows-2025)(?:-arm)?${flex}$`), `${file}: ${id}`);
        if (label.includes('-arm;')) assert.equal(`${file}: ${id}`, 'test.yml: native-engine');
      }
    }
  }
  const { test: suite } = workflow('test.yml').jobs;
  const race = suite.steps.find(step => step.run?.includes('go-test.js --race'));
  assert.match(race.run, /--workers 4 --timeout 120m/);
  assert.doesNotMatch(JSON.stringify(suite), /NITM_TEST_WORKERS/);
});

test('packed fallback jobs can wait a full flex day without losing their artifact', () => {
  const { jobs } = workflow('test.yml');
  assert.equal(jobs['packed-install'].needs, 'package-engines');
  const upload = jobs['package-engines'].steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with['retention-days'], '${{ inputs.blacksmith && 2 || 1 }}');
});

const branch = 'dev';
const { run: queued, jobs: queuedJobs } = samples.queued;
const sha = queued.head_sha;
const newerSha = 'b'.repeat(40);
const waitMs = 30;
const [queuedJob] = queuedJobs;
const startedAt = samples.started.jobs[0].started_at;

function scenario(options = {}) {
  let time = 0;
  const state = { head: sha, run: { ...queued }, jobs: queuedJobs, accepted: true, ...options };
  const cancellations = [];
  const api = {
    async head(name) {
      assert.equal(name, branch);
      return state.head;
    },
    async latest(name) {
      assert.equal(name, branch);
      return state.run;
    },
    async jobs(id) {
      assert.equal(id, state.run.id);
      return state.jobs;
    },
    async cancel(id) {
      cancellations.push({ id, at: time });
      if (state.accepted && state.run?.id === id) {
        state.run = { ...samples.cancelled.run, id, head_sha: state.head };
        state.jobs = samples.cancelled.jobs;
      }
      return state.accepted;
    },
  };
  const sleep = async ms => {
    time += ms;
    if (time > 10 * waitMs) throw new Error('watch exceeded its fake-clock deadline');
    options.afterSleep?.(state, time);
  };
  const run = () => require('../scripts/ci-fallback').watch({
    api, branch, sha: options.sha ?? sha, now: () => time, sleep, waitMs, pollMs: 10,
  });
  return { api, run, cancellations };
}

test('watch waits for the deadline, then cancels the matching queued run before allowing fallback', async () => {
  const { run, cancellations } = scenario();
  assert.equal(await run(), true);
  assert.deepEqual(cancellations.map(cancel => cancel.id), [queued.id]);
  assert.ok(cancellations[0].at >= waitMs, 'cancelled before the deadline');
});

test('watch allows time for GitHub to list the Test run for this push', async () => {
  const { run, cancellations } = scenario({
    run: null,
    afterSleep(state, time) { if (time === 10) state.run = { ...queued, status: 'requested' }; },
  });
  assert.equal(await run(), true);
  assert.deepEqual(cancellations.map(cancel => cancel.id), [queued.id]);
});

for (const [name, options] of [
  ['a run already in progress', { run: { ...queued, status: 'in_progress' } }],
  ['a run with a started job', { jobs: [{ status: 'in_progress', conclusion: null, started_at: startedAt }] }],
  ['a queued job assigned to a runner', { jobs: [{ ...queuedJob, runner_id: 1, runner_name: 'runner' }] }],
  ['a run with a completed job', { jobs: [{ status: 'completed', conclusion: 'success', started_at: startedAt }] }],
  ['a superseded SHA', { head: newerSha }],
  ['a run already cancelled', { run: { ...queued, status: 'completed', conclusion: 'cancelled' } }],
  ['the real completed run 52731841214', {
    ...samples.started, head: samples.started.run.head_sha, sha: samples.started.run.head_sha,
  }],
  ['the real executed job even if the run still appears queued', { jobs: samples.started.jobs }],
  ['a newer push at the deadline', { afterSleep(state, time) { if (time >= waitMs) state.head = newerSha; } }],
  ['a replacement Test run at the deadline', { afterSleep(state, time) { if (time >= waitMs) state.run = { ...state.run, id: 43 }; } }],
]) {
  test(`watch does not cancel or fall back for ${name}`, async () => {
    const { run, cancellations } = scenario(options);
    assert.equal(await run(), false);
    assert.deepEqual(cancellations, []);
  });
}

test('watch fails closed without attempting cancellation if the API cannot confirm job status', async () => {
  const { api, run, cancellations } = scenario();
  api.jobs = async () => { throw new Error('GitHub API unavailable'); };
  assert.equal(await run(), false);
  assert.deepEqual(cancellations, []);
});

test('watch does not allow fallback if the cancellation request is declined', async () => {
  const { run, cancellations } = scenario({ accepted: false });
  assert.equal(await run(), false);
  assert.deepEqual(cancellations.map(cancel => cancel.id), [queued.id]);
});

test('watch does not launch fallback after an accepted cancellation if the branch moved', async () => {
  const { api, run, cancellations } = scenario();
  const cancel = api.cancel;
  api.cancel = async id => {
    const accepted = await cancel(id);
    api.head = async () => newerSha;
    return accepted;
  };
  assert.equal(await run(), false);
  assert.deepEqual(cancellations.map(cancel => cancel.id), [queued.id]);
});

test('watch does not launch fallback if cancellation raced with a started job', async () => {
  const { api, run, cancellations } = scenario();
  const cancel = api.cancel;
  api.cancel = async id => {
    const accepted = await cancel(id);
    api.jobs = async () => [{ ...queuedJob, status: 'completed', conclusion: 'cancelled', runner_id: 1 }];
    return accepted;
  };
  assert.equal(await run(), false);
  assert.deepEqual(cancellations.map(cancel => cancel.id), [queued.id]);
});

test('watch accepts skipped downstream work after cancelling its queued prerequisite', async () => {
  const { api, run, cancellations } = scenario();
  const cancel = api.cancel;
  api.cancel = async id => {
    const accepted = await cancel(id);
    api.jobs = async () => [
      { ...queuedJob, name: 'package-engines', status: 'completed', conclusion: 'cancelled' },
      { ...queuedJob, name: 'packed-install', status: 'completed', conclusion: 'skipped' },
    ];
    return accepted;
  };
  assert.equal(await run(), true);
  assert.deepEqual(cancellations.map(cancel => cancel.id), [queued.id]);
});

test('watch does not mistake a skipped release-proof job with a timestamp for a started job', async () => {
  const { run, cancellations } = scenario({
    jobs: [queuedJob, { name: 'release-proof', status: 'completed', conclusion: 'skipped', started_at: startedAt }],
  });
  assert.equal(await run(), true);
  assert.deepEqual(cancellations.map(cancel => cancel.id), [queued.id]);
});
