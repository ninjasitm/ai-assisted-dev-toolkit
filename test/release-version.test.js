'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const toolStub = require('./helpers/tool-stub.js');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const yaml = require('yaml');
const { targets, filename } = require('../scripts/v7-dist');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');

const workflow = yaml.parse(fs.readFileSync(path.join(__dirname, '../.github/workflows/publish.yml'), 'utf8'));
const guard = workflow.jobs.build.steps.find(s => s.name === 'Require final main commit, compatible tag and successful Test').run;
const verify = workflow.jobs.verify.steps.find(s => s.name === 'Verify independent manifests and retained single tarball').run;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const run = (cwd, script, env) => spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
const linuxOnly = { skip: process.platform !== 'linux' && 'the release workflow runs in Linux bash' };
const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('every npm publish is confined to the gated environment and OIDC job', () => {
  const publishing = Object.entries(workflow.jobs).filter(([, job]) =>
    job.steps.some(step => typeof step.run === 'string' && /\bnpm\s+publish\b/.test(step.run)));
  assert.deepEqual(publishing.map(([name]) => name), ['publish']);
  assert.equal(workflow.jobs.publish.environment, 'npm-publish');
  assert.equal(workflow.jobs.publish.if, '${{ false }}');
  assert.equal(workflow.jobs.publish.permissions['id-token'], 'write');
  assert.notEqual(workflow.permissions['id-token'], 'write');
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name !== 'publish') assert.notEqual(job.permissions?.['id-token'], 'write');
  }
});

const steps = job => job.steps.map(s => s.run || '').join('\n');

test('only verified main runs can start, and a tag cannot', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['workflow_dispatch', 'workflow_run']);
  assert.deepEqual(workflow.on.workflow_run, { workflows: ['Test'], types: ['completed'], branches: ['main'] });
  assert.equal(workflow.on.workflow_dispatch, null); // no operator-supplied inputs
  for (const job of [workflow.jobs.route, workflow.jobs.build]) {
    assert.match(job.if, /workflow_run\.head_repository\.full_name == github\.repository/);
    assert.match(job.if, /workflow_run\.head_branch == 'main'/);
    assert.match(job.if, /workflow_run\.event == 'push'/);
  }
  assert.match(workflow.jobs.route.if, /github\.ref == 'refs\/heads\/main'/);
});

test('every publishing route goes through promotion and the environment', () => {
  const { route, build, verify: check, promote, publish } = workflow.jobs;
  assert.deepEqual(Object.keys(workflow.jobs), ['route', 'build', 'verify', 'promote', 'publish']);
  assert.equal(build.needs, 'route');
  assert.match(build.if, /mode == 'candidate'/);
  assert.equal(check.needs, 'build');
  assert.equal(check.name, undefined); // promotion looks the job up by this name
  assert.equal(check.if, undefined);
  assert.equal(promote.needs, 'route');
  assert.equal(promote.if, "needs.route.outputs.mode == 'promote'");
  assert.equal(publish.needs, 'promote');
  assert.equal(route.environment, undefined);
  assert.doesNotMatch(steps(promote), /npm (?:publish|pack|install|ci)\b|v7-dist\.js build|go build/);
  // Promotion re-uploads the verified bytes; publish takes nothing else.
  const downloads = publish.steps.filter(s => s.uses?.startsWith('actions/download-artifact@'));
  assert.deepEqual(downloads.map(s => s.with), [{ name: 'release-promoted', path: 'promoted' }]);
  assert.equal(publish.steps.at(-1).env.EXPECTED_SHA256, '${{ needs.promote.outputs.sha256 }}');
});

test('permissions are minimal and the OIDC job runs no repository code', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const { jobs } = workflow;
  // The exact set per job, so any added scope or job fails. Only promote asks GitHub whether
  // the commits came from merged pull requests.
  assert.deepEqual(Object.fromEntries(Object.entries(jobs).map(([name, job]) => [name, job.permissions])), {
    route: undefined,
    build: { contents: 'read', actions: 'read' },
    verify: undefined,
    promote: { contents: 'read', actions: 'read', 'pull-requests': 'read' },
    publish: { contents: 'read', 'id-token': 'write' },
  });
  assert.deepEqual(jobs.publish.steps.filter(s => s.uses).map(s => s.uses.split('@')[0]),
    ['actions/download-artifact', 'actions/setup-node']);
  assert.doesNotMatch(steps(jobs.publish), /(?:^\s*|\$\(|[;&|]\s*)(?:node|git|go|bash|sh|npm (?:install|ci|run|test))\s|scripts\//m);
  assert.doesNotMatch(steps(jobs.route), /\b(?:node|npm|go|bash)\b|scripts\//);
});

test('checkouts are pinned to the run commit and no credential persists', () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const s of job.steps.filter(s => s.uses?.startsWith('actions/checkout@'))) {
      assert.equal(s.with.ref, '${{ github.event.workflow_run.head_sha || github.sha }}', name);
      assert.equal(s.with['persist-credentials'], false, name);
    }
    for (const s of job.steps) {
      // Attacker-influenced values reach shell only through env.
      assert.doesNotMatch(s.run || '', /\$\{\{\s*(?:github|needs|steps|inputs|env|vars|secrets)\b/, name);
    }
  }
  const names = workflow.jobs.promote.steps.map(s => s.name || s.uses);
  const guardAt = names.indexOf('Require the current main commit');
  const firstCode = workflow.jobs.promote.steps.findIndex(s => /\bnode\b|scripts\//.test(s.run || ''));
  assert.ok(guardAt > 0 && guardAt < firstCode);
});

test('every action is pinned to a full commit SHA with its version', () => {
  const source = fs.readFileSync(path.join(__dirname, '../.github/workflows/publish.yml'), 'utf8');
  const parsed = Object.values(workflow.jobs).flatMap(job => [job, ...job.steps]).filter(s => s.uses);
  for (const { uses } of parsed) assert.match(uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/);
  const commented = source.match(/uses: \S+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/gm) || [];
  assert.equal(commented.length, parsed.length);
});

test('qualification records stay outside the published package and build output', () => {
  for (const entry of require('../package.json').files) assert.ok(!entry.startsWith('release'), entry);
  assert.doesNotMatch(steps(workflow.jobs.build), /mkdir release\s*$/m);
});

for (const [scenario, expected] of Object.entries({
  'no record': 'candidate', 'record added': 'promote', 'record corrected': 'promote',
  'later commit': 'none', 'later manual run': 'promote',
})) {
  test(`release route: ${scenario}`, linuxOnly, t => {
    const dir = tmp(t);
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'user.email', 'test@example.invalid');
    const commit = (file, data) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), data);
      git(dir, 'add', file);
      git(dir, 'commit', '-qm', file);
    };
    commit('package.json', '{"version":"7.0.0"}');
    commit('a', 'a');
    if (scenario !== 'no record') commit('release/qualification/7.0.0.json', '{}');
    if (scenario === 'record corrected') commit('release/qualification/7.0.0.json', '{ }');
    if (scenario.startsWith('later')) commit('b', 'b');
    const output = path.join(dir, 'output');
    const result = run(dir, workflow.jobs.route.steps.find(s => s.id === 'route').run, {
      EVENT_NAME: scenario === 'later manual run' ? 'workflow_dispatch' : 'workflow_run',
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(output, 'utf8'), `mode=${expected}\n`);
  });
}

for (const scenario of ['valid', 'wrong ref', 'main moved', 'digest mismatch', 'two tarballs']) {
  test(`publish step recheck: ${scenario}`, linuxOnly, t => {
    const dir = tmp(t);
    const stub = path.join(dir, 'stub');
    fs.mkdirSync(stub);
    fs.mkdirSync(path.join(dir, 'promoted'));
    fs.writeFileSync(path.join(dir, 'promoted/a.tgz'), 'bytes');
    if (scenario === 'two tarballs') fs.writeFileSync(path.join(dir, 'promoted/b.tgz'), 'bytes');
    toolStub(stub, 'gh', 'console.log(process.env.MAIN_SHA);');
    toolStub(stub, 'npm', "require('fs').writeFileSync('published', process.argv.slice(2).join(' ') + '\\n');");
    const sha = 'b'.repeat(40);
    const result = run(dir, workflow.jobs.publish.steps.at(-1).run, {
      PATH: `${stub}:${process.env.PATH}`, GITHUB_REPOSITORY: 'test/repo', GITHUB_SHA: sha,
      GITHUB_REF: scenario === 'wrong ref' ? 'refs/tags/7.0.0' : 'refs/heads/main',
      MAIN_SHA: scenario === 'main moved' ? 'c'.repeat(40) : sha,
      EXPECTED_SHA256: digest(scenario === 'digest mismatch' ? 'other' : 'bytes'),
    });
    assert.equal(result.status === 0, scenario === 'valid', result.stderr);
    assert.equal(fs.existsSync(path.join(dir, 'published')), scenario === 'valid');
    if (scenario === 'valid') {
      assert.equal(fs.readFileSync(path.join(dir, 'published'), 'utf8'),
        'publish ./promoted/a.tgz --ignore-scripts --access public --provenance\n');
    }
  });
}

test('a prerelease is published under `next`, never `latest`', linuxOnly, t => {
  const dir = tmp(t);
  const stub = path.join(dir, 'stub');
  fs.mkdirSync(stub);
  fs.mkdirSync(path.join(dir, 'promoted'));
  fs.writeFileSync(path.join(dir, 'promoted/toolkit-7.0.0-rc.1.tgz'), 'bytes');
  toolStub(stub, 'gh', 'console.log(process.env.MAIN_SHA);');
  toolStub(stub, 'npm', "require('fs').writeFileSync('published', process.argv.slice(2).join(' ') + '\\n');");
  const sha = 'b'.repeat(40);
  const result = run(dir, workflow.jobs.publish.steps.at(-1).run, {
    PATH: `${stub}:${process.env.PATH}`, GITHUB_REPOSITORY: 'test/repo', GITHUB_SHA: sha, MAIN_SHA: sha,
    GITHUB_REF: 'refs/heads/main', EXPECTED_SHA256: digest('bytes'),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(path.join(dir, 'published'), 'utf8'), / --provenance --tag next\n$/);
});

test('package announces the 7.0.0 major release', () => {
  assert.equal(require('../package.json').version.split('-')[0], '7.0.0');
  assert.match(fs.readFileSync(path.join(__dirname, '../CHANGELOG.md'), 'utf8'), /^## \[7\.0\.0\]/m);
});

for (const scenario of ['untagged', 'matching tag', 'conflicting tag', 'stale workflow', 'stale main', 'stale event', 'stale test', 'prerelease', 'wrong version', 'dirty']) {
  test(`release guard: ${scenario}`, linuxOnly, t => {
    const dir = tmp(t);
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: { 'wrong version': '7.0.0+build', prerelease: '7.0.0-rc.1' }[scenario] || '7.0.0' }));
    git(dir, 'add', 'package.json');
    git(dir, 'commit', '-qm', 'release');
    const sha = git(dir, 'rev-parse', 'HEAD');
    const stale = 'a'.repeat(40);
    git(dir, 'update-ref', 'refs/remotes/origin/main', sha);
    if (scenario === 'stale main' || scenario === 'conflicting tag') {
      git(dir, 'commit', '--allow-empty', '-qm', 'later');
      const later = git(dir, 'rev-parse', 'HEAD');
      git(dir, 'reset', '--hard', '-q', sha);
      if (scenario === 'stale main') git(dir, 'update-ref', 'refs/remotes/origin/main', later);
      else git(dir, 'tag', '7.0.0', later);
    }
    if (scenario === 'matching tag') git(dir, 'tag', '7.0.0', sha);
    if (scenario === 'dirty') fs.appendFileSync(path.join(dir, 'package.json'), ' ');
    const stub = path.join(dir, 'stub');
    fs.mkdirSync(stub);
    toolStub(stub, 'gh', 'console.log(process.env.TEST_SHA);');
    const result = run(dir, guard, {
      PATH: `${stub}:${process.env.PATH}`, EVENT_SHA: scenario === 'stale event' ? stale : sha,
      WORKFLOW_SHA: scenario === 'stale workflow' ? stale : sha,
      TEST_SHA: scenario === 'stale test' ? stale : sha, GITHUB_REPOSITORY: 'test/repo',
    });
    assert.equal(result.status, ['untagged', 'matching tag', 'prerelease'].includes(scenario) ? 0 : 1, result.stderr);
  });
}

for (const scenario of ['valid', 'missing runtime', 'extra runtime', 'changed runtime', 'linked runtime', 'manifest mismatch', 'revision mismatch', 'version mismatch', 'tarball tampered', 'multiple tarballs', 'archive manifest mismatch', 'missing pin', 'missing binary', 'tampered binary', 'missing earlier history']) {
  test(`retained artifact verification: ${scenario}`, linuxOnly, t => {
    const dir = tmp(t);
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'user.email', 'test@example.invalid');
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(path.join(__dirname, '../scripts/v7-dist.js'), path.join(dir, 'scripts/v7-dist.js'));
    fs.cpSync(path.join(__dirname, '../bin/runtime-v7'), path.join(dir, 'bin/runtime-v7'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"version":"7.0.0"}');
    git(dir, 'add', 'scripts/v7-dist.js', 'package.json', 'bin/runtime-v7');
    git(dir, 'commit', '-qm', 'tested');
    const sha = git(dir, 'rev-parse', 'HEAD');
    const candidate = path.join(dir, 'artifacts/release-candidate');
    const independent = path.join(dir, 'artifacts/release-independent');
    const contents = path.join(dir, 'contents/package');
    fs.mkdirSync(candidate, { recursive: true });
    fs.mkdirSync(independent, { recursive: true });
    fs.mkdirSync(path.join(contents, 'bin/nitm-engine'), { recursive: true });
    fs.cpSync(path.join(__dirname, '../bin/runtime-v7'), path.join(contents, 'bin/runtime-v7'), { recursive: true });
    const engine = path.join(contents, 'bin/nitm-engine');
    const artifacts = targets.map(target => {
      const file = filename(target);
      const bytes = Buffer.from(`fixture-${target}`);
      fs.writeFileSync(path.join(engine, file), bytes);
      return { target, file, sha256: digest(bytes) };
    });
    const manifest = JSON.stringify({ schema: 1, goVersion: 'go1.27.5', sourceRevision: sha, artifacts });
    const histories = { 'template-history.json': '{}\n', 'earlier-template-history.json.gz': 'fixture\n', 'earlier-template-text.json.br': 'texts\n' };
    for (const target of [candidate, independent]) {
      fs.writeFileSync(path.join(target, 'manifest.json'), manifest);
      fs.writeFileSync(path.join(target, 'revision'), `${sha}\n`);
      fs.writeFileSync(path.join(target, 'version'), '7.0.0\n');
      for (const [name, bytes] of Object.entries(histories)) fs.writeFileSync(path.join(target, name), bytes);
    }
    fs.writeFileSync(path.join(contents, 'package.json'), JSON.stringify({ version: '7.0.0' }));
    for (const [name, bytes] of Object.entries(histories)) fs.writeFileSync(path.join(contents, 'bin', name), bytes);
    fs.writeFileSync(path.join(contents, 'bin/nitm-engine/manifest.json'), scenario === 'archive manifest mismatch' ? '{}' : manifest);
    if (scenario !== 'missing pin') fs.writeFileSync(path.join(contents, 'bin/nitm-engine.sha256'), `${digest(manifest)}\n`);
    if (scenario === 'missing binary') fs.unlinkSync(path.join(engine, filename(targets[0])));
    if (scenario === 'tampered binary') fs.appendFileSync(path.join(engine, filename(targets[0])), 'changed');
    const runtime = path.join(contents, 'bin/runtime-v7');
    if (scenario === 'missing runtime') fs.unlinkSync(path.join(runtime, 'sink.mjs'));
    if (scenario === 'extra runtime') fs.writeFileSync(path.join(runtime, 'extra.mjs'), 'extra');
    if (scenario === 'changed runtime') fs.appendFileSync(path.join(runtime, 'sink.mjs'), 'changed');
    if (scenario === 'linked runtime') {
      fs.unlinkSync(path.join(runtime, 'sink.mjs'));
      fs.symlinkSync('analytics.mjs', path.join(runtime, 'sink.mjs'));
    }
    const entries = ['package/package.json', ...fs.readdirSync(runtime).map(name => `package/bin/runtime-v7/${name}`), ...Object.keys(histories).filter(name => scenario !== 'missing earlier history' || name !== 'earlier-template-history.json.gz').map(name => `package/bin/${name}`),
      ...(scenario === 'missing pin' ? [] : ['package/bin/nitm-engine.sha256']),
      ...fs.readdirSync(engine).map(file => `package/bin/nitm-engine/${file}`)];
    execFileSync('tar', ['-czf', path.join(candidate, 'candidate.tgz'), '-C', path.join(dir, 'contents'), ...entries]);
    const tarDigest = execFileSync('sha256sum', ['candidate.tgz'], { cwd: candidate, encoding: 'utf8' });
    fs.writeFileSync(path.join(candidate, 'tarball.sha256'), tarDigest);
    if (scenario === 'tarball tampered') fs.appendFileSync(path.join(candidate, 'candidate.tgz'), 'x');
    if (scenario === 'multiple tarballs') fs.copyFileSync(path.join(candidate, 'candidate.tgz'), path.join(candidate, 'extra.tgz'));
    if (scenario === 'manifest mismatch') fs.writeFileSync(path.join(independent, 'manifest.json'), '{}');
    if (scenario === 'revision mismatch') fs.writeFileSync(path.join(independent, 'revision'), 'other\n');
    if (scenario === 'version mismatch') fs.writeFileSync(path.join(independent, 'version'), '8.0.0\n');
    const result = run(dir, verify, { EVENT_SHA: sha });
    assert.equal(result.status, scenario === 'valid' ? 0 : 1, `${result.stdout}\n${result.stderr}`);
  });
}
