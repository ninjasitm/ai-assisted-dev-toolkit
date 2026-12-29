'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// T14: verified engine acquisition and the roadmap pair.
// Engine-executing cases build ./cmd/nitm for the host with the local Go toolchain (offline) and
// skip when Go is unavailable. Everything runs in temporary directories.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const engine = require('../bin/engine.js');
const setup = require('../bin/v7-setup.js');
const cli = require('../bin/cli.js');
const dist = require('../scripts/v7-dist.js');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = (t, prefix = 'nitm-v7i-') => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Skipped only when Go is not installed or the host has no target; a failing build fails the run.
let nativeBinary = null;
let buildDir = null;
before(() => {
  const host = engine.hostTarget();
  if (!host) return;
  buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-v7i-go-'));
  const file = path.join(buildDir, dist.filename(host));
  const r = spawnSync('go', ['build', '-trimpath', '-o', file, './cmd/nitm'], {
    cwd: ROOT, encoding: 'utf8', timeout: 170000,
    env: { ...process.env, GOTOOLCHAIN: 'local', GOPROXY: 'off', GOFLAGS: '', CGO_ENABLED: '0' },
  });
  if (r.error && r.error.code === 'ENOENT') return;
  assert.equal(r.status, 0, `go build ./cmd/nitm failed: ${r.error ? r.error.message : r.stderr}`);
  nativeBinary = file;
});
after(() => { if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true }); });

// A staged bin/ dir per the v7-dist contract: host artifact real (when given), others dummy bytes.
function stage(binDir, { hostBytes } = {}) {
  const dir = path.join(binDir, engine.BUNDLE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const host = engine.hostTarget();
  const artifacts = dist.targets.map((t) => {
    const bytes = t === host && hostBytes ? hostBytes : Buffer.from(`dummy ${t}\n`);
    fs.writeFileSync(path.join(dir, dist.filename(t)), bytes);
    return { target: t, file: dist.filename(t), sha256: sha(bytes) };
  });
  const manifest = Buffer.from(`${JSON.stringify({ schema: 1, goVersion: 'go1.22.0', sourceRevision: 'b'.repeat(40), artifacts }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(binDir, engine.PIN_FILE), `${sha(manifest)}\n`);
  return { dir, pin: sha(manifest) };
}

test('engine: no bundle and no pin is unavailable; never a download', (t) => {
  const bin = tmp(t);
  assert.deepEqual(Object.keys(engine.resolveEngine({ binDir: bin })).sort(), ['reason', 'status']);
  assert.equal(engine.resolveEngine({ binDir: bin }).status, 'unavailable');
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'bin', 'engine.js'), 'utf8'), /require\(['"](?:https?|net|dns)['"]\)|fetch\(/);
});

test('engine: partial, malformed or tampered bundles are refused', (t) => {
  const bin = tmp(t);
  const { dir } = stage(bin);
  assert.equal(engine.resolveEngine({ binDir: bin }).status, engine.hostTarget() ? 'verified' : 'unsupported');

  const pin = fs.readFileSync(path.join(bin, engine.PIN_FILE));
  fs.writeFileSync(path.join(bin, engine.PIN_FILE), pin.toString().trim());
  assert.throws(() => engine.resolveEngine({ binDir: bin }), /must be 64 lowercase hex characters and a newline/);
  fs.writeFileSync(path.join(bin, engine.PIN_FILE), `${'0'.repeat(64)}\n`);
  assert.throws(() => engine.resolveEngine({ binDir: bin }), engine.EngineIntegrityError);
  fs.writeFileSync(path.join(bin, engine.PIN_FILE), pin);

  fs.appendFileSync(path.join(dir, dist.filename(dist.targets[5])), 'x');
  assert.throws(() => engine.resolveEngine({ binDir: bin }), /integrity mismatch/);

  fs.rmSync(path.join(bin, engine.PIN_FILE));
  assert.throws(() => engine.resolveEngine({ binDir: bin }), /without the packaged nitm-engine\.sha256/);
  fs.writeFileSync(path.join(bin, engine.PIN_FILE), pin);
  fs.rmSync(dir, { recursive: true });
  assert.throws(() => engine.resolveEngine({ binDir: bin }), /nitm-engine\/ is missing/);
});

test('engine: an extra file in the bundle or a linked artifact is refused (v7-dist verify)', (t) => {
  const bin = tmp(t);
  const { dir } = stage(bin);
  fs.writeFileSync(path.join(dir, 'extra'), 'x');
  assert.throws(() => engine.resolveEngine({ binDir: bin }), /inventory/);
  fs.rmSync(path.join(dir, 'extra'));
  const victim = path.join(dir, dist.filename(dist.targets[1]));
  const copy = path.join(bin, 'outside');
  fs.renameSync(victim, copy);
  fs.symlinkSync(copy, victim);
  assert.throws(() => engine.resolveEngine({ binDir: bin }), engine.EngineIntegrityError);
});

test('engine: unsupported host is reported, not executed', (t) => {
  const bin = tmp(t);
  stage(bin);
  const r = engine.resolveEngine({ binDir: bin, platform: 'freebsd', arch: 'x64' });
  assert.equal(r.status, 'unsupported');
  assert.equal(r.file, undefined);
  assert.equal(engine.hostTarget('win32', 'arm64'), 'windows-arm64');
  assert.equal(engine.hostTarget('darwin', 'x64'), 'darwin-amd64');
  assert.equal(engine.hostTarget('linux', 'ia32'), null);
});

test('engine: replacing the artifact after verification is refused at invocation', (t) => {
  if (!engine.hostTarget()) return t.skip('no host target');
  const bin = tmp(t);
  stage(bin);
  const e = engine.resolveEngine({ binDir: bin });
  fs.writeFileSync(e.file, 'replaced');
  assert.throws(() => engine.materialize(e), /changed after verification/);
  assert.throws(() => engine.runEngine(e, ['roadmap', 'status']), /changed after verification/);
});

test('engine: extract refuses project-local or existing destinations', (t) => {
  if (!engine.hostTarget()) return t.skip('no host target');
  const bin = tmp(t);
  stage(bin, { hostBytes: Buffer.from('#!/bin/sh\nexit 0\n') });
  const e = engine.resolveEngine({ binDir: bin });
  const project = tmp(t);
  fs.mkdirSync(path.join(project, 'tools'));
  assert.throws(() => engine.extract(e, path.join(project, 'tools'), project), /outside the project/);
  assert.throws(() => engine.extract(e, 'relative', project), /absolute/);
  fs.mkdirSync(path.join(project, '..cache'));
  assert.throws(() => engine.extract(e, path.join(project, '..cache'), project), /outside the project/);
  assert.throws(() => engine.extract(e, project, project), /outside the project/);
  const dest = tmp(t);
  const r = engine.extract(e, dest, project);
  assert.equal(sha(fs.readFileSync(r.file)), e.sha256);
  assert.throws(() => engine.extract(e, dest, project), /already exists/);
});

test('roadmap step: deferred without a verified engine', () => {
  assert.equal(setup.roadmapStep('/nonexistent', { status: 'unavailable', reason: 'x' }, { write: true }).status, 'deferred');
});

test('roadmap step with the engine: dry run writes nothing, write creates the pair, handwritten Markdown is preserved', (t) => {
  if (!nativeBinary) return t.skip('Go toolchain or host target unavailable');
  const bin = tmp(t);
  stage(bin, { hostBytes: fs.readFileSync(nativeBinary) });
  const e = engine.resolveEngine({ binDir: bin });
  const repo = tmp(t);
  const dry = setup.roadmapStep(repo, e, { write: false });
  assert.equal(dry.status, 'ok');
  assert.deepEqual(dry.wrote, []);
  assert.equal(fs.existsSync(path.join(repo, 'docs')), false);
  const real = setup.roadmapStep(repo, e, { write: true });
  assert.deepEqual(real.wrote.sort(), ['docs/roadmap.json', 'docs/roadmap.md']);
  const md = fs.readFileSync(path.join(repo, 'docs', 'roadmap.md'));
  assert.deepEqual(setup.roadmapStep(repo, e, { write: true }).wrote, []);
  assert.deepEqual(fs.readFileSync(path.join(repo, 'docs', 'roadmap.md')), md);

  const hand = tmp(t);
  fs.mkdirSync(path.join(hand, 'docs'));
  fs.writeFileSync(path.join(hand, 'docs', 'roadmap.md'), '# My roadmap\n');
  const conflict = setup.roadmapStep(hand, e, { write: true });
  assert.notEqual(conflict.status, 'ok');
  assert.equal(fs.readFileSync(path.join(hand, 'docs', 'roadmap.md'), 'utf8'), '# My roadmap\n');
});

const cliHomes = new Map();
after(() => { for (const home of cliHomes.values()) fs.rmSync(home, { recursive: true, force: true }); });
function runCli(args, cwd, pkgBin = path.join(ROOT, 'bin')) {
  if (!cliHomes.has(cwd)) cliHomes.set(cwd, fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-v7i-home-')));
  const home = cliHomes.get(cwd);
  return spawnSync(process.execPath, [path.join(pkgBin, 'cli.js'), ...args], {
    cwd, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local', 'share') },
  });
}

function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = sha(fs.readFileSync(p));
    }
  };
  walk(dir);
  return out;
}

test('cli: an existing project keeps its old job records; --dest and -- are refused where they do not apply', (t) => {
  const cwd = tmp(t);
  const job = path.join(cwd, 'factory', 'jobs', '001-a', 'job.json');
  fs.mkdirSync(path.dirname(job), { recursive: true });
  fs.writeFileSync(job, '{"stage":"review"}');
  const r = runCli(['patch'], cwd);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(job, 'utf8'), '{"stage":"review"}');
  assert.match(runCli(['patch', '--dest', '/tmp'], cwd).stdout, /only for engine extract/);
  assert.match(runCli(['doctor', '--', 'x'], cwd).stdout, /only for engine run/);
  assert.deepEqual(cli.parseFlags(['engine', 'run', '--', 'roadmap', 'validate', '--dry-run'])._,
    ['engine', 'run', '--', 'roadmap', 'validate', '--dry-run']);
});

test('cli: engine command fails closed when this package carries no verified bundle', (t) => {
  if (fs.existsSync(path.join(ROOT, 'bin', engine.PIN_FILE))) return t.skip('a release bundle is staged');
  const cwd = tmp(t);
  const r = runCli(['engine', 'run', '--', 'roadmap', 'validate'], cwd);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Engine unavailable/);
  assert.match(runCli(['engine', 'verify', '--force'], cwd).stdout, /not an option of engine/);
  assert.match(runCli(['engine', 'run', 'roadmap'], cwd).stdout, /Usage: nitm-ai-assisted-dev-toolkit engine/);
});

// A private package copy (bin, scripts, src, package.json) with a staged bundle, so the full CLI
// path runs against a verified engine without touching the real package.
function packageCopy(t) {
  const pkg = tmp(t, 'nitm-v7i-pkg-');
  for (const part of ['bin', 'scripts', 'src', 'package.json']) fs.cpSync(path.join(ROOT, part), path.join(pkg, part), { recursive: true });
  for (const f of [engine.PIN_FILE, engine.BUNDLE_DIR]) fs.rmSync(path.join(pkg, 'bin', f), { recursive: true, force: true });
  stage(path.join(pkg, 'bin'), { hostBytes: fs.readFileSync(nativeBinary) });
  return path.join(pkg, 'bin');
}

test('cli with a verified engine: install creates the roadmap pair and keeps selections; tampering stops writes', (t) => {
  if (!nativeBinary) return t.skip('Go toolchain or host target unavailable');
  const bin = packageCopy(t);
  const cwd = tmp(t);
  fs.mkdirSync(path.join(cwd, '.nitm'));
  fs.writeFileSync(path.join(cwd, '.nitm', 'toolkit.json'), JSON.stringify({ exclude: [], only: [], runtime: { format: false, notify: true } }));
  const r = runCli(['install', '--exclude', 'cursor'], cwd, bin);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Engine verified/);
  const roadmapAt = r.stdout.indexOf('Roadmap (');
  assert.ok(roadmapAt > r.stdout.indexOf('Scaffold complete'), 'roadmap after templates');
  assert.ok(fs.existsSync(path.join(cwd, 'docs', 'roadmap.json')) && fs.existsSync(path.join(cwd, 'docs', 'roadmap.md')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, '.nitm', 'toolkit.json'), 'utf8')).runtime, { format: false, notify: true });

  const dry = runCli(['patch', '--dry-run'], cwd, bin);
  const token = /Review token: ([0-9a-f]{64})/.exec(dry.stdout)[1];
  assert.equal(runCli(['patch', '--expect', token], cwd, bin).status, 0);
  assert.equal(runCli(['engine', 'run', '--', 'roadmap', 'validate', '--root', '.'], cwd, bin).status, 0);

  const victim = path.join(bin, engine.BUNDLE_DIR, dist.filename(dist.targets[2]));
  fs.appendFileSync(victim, 'tampered');
  const before = tree(cwd);
  for (const args of [['patch'], ['install', '--force'], ['engine', 'verify']]) {
    const bad = runCli(args, cwd, bin);
    assert.equal(bad.status, 1, args.join(' '));
    assert.match(bad.stdout, /Engine integrity check failed/);
  }
  assert.deepEqual(tree(cwd), before);
});

test('dcp: inherited registrations are reported per owner, comments ignored, unreadable locations not claimed clean, nothing edited', (t) => {
  const cwd = tmp(t);
  const home = tmp(t);
  fs.mkdirSync(path.join(cwd, '.opencode'));
  const projectText = '{\n  // "plugins": ["@tarquinen/opencode-dcp"],\n  "plugins": ["my-plugin"]\n}\n';
  fs.writeFileSync(path.join(cwd, '.opencode', 'opencode.jsonc'), projectText);
  const clean = setup.detectInheritedDcp(cwd, { home, env: {} });
  assert.deepEqual(clean, { found: [], unchecked: [] });

  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  const userText = '{ "plugin": ["@tarquinen/opencode-dcp@latest"] }';
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), userText);
  fs.writeFileSync(path.join(cwd, 'extra.jsonc'), '{"plugins":["opencode-dynamic-context-pruning"]}');
  fs.mkdirSync(path.join(cwd, 'opencode.json'));
  const r = setup.detectInheritedDcp(cwd, { home, env: { OPENCODE_CONFIG: 'extra.jsonc' } });
  assert.deepEqual(r.found.map((f) => f.owner).sort(), ['environment', 'user']);
  assert.match(r.found.find((f) => f.owner === 'user').remediation, /operator-owned[\s\S]*never edits/);
  assert.deepEqual(r.unchecked.map((u) => [u.owner, u.reason]), [['project', 'not a regular file']]);
  assert.equal(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8'), userText);
  assert.equal(fs.readFileSync(path.join(cwd, '.opencode', 'opencode.jsonc'), 'utf8'), projectText);
});

test('dcp: a customized project config registering DCP is kept by patch and reported with project remediation', (t) => {
  const cwd = tmp(t);
  const installed = runCli(['install', '--only', 'opencode'], cwd);
  assert.equal(installed.status, 0, installed.stdout);
  const file = path.join(cwd, '.opencode', 'opencode.jsonc');
  const text = fs.readFileSync(file, 'utf8').replace(/\{/, '{\n  "plugin": ["@tarquinen/opencode-dcp"],');
  fs.writeFileSync(file, text);
  const r = runCli(['patch'], cwd);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /Inherited DCP registration in .*opencode\.jsonc[\s\S]*project configuration \(yours\)/);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('cli: the review token binds the engine verifier code (scripts/v7-dist.js)', (t) => {
  if (!nativeBinary) return t.skip('Go toolchain or host target unavailable');
  const bin = packageCopy(t);
  const cwd = tmp(t);
  const first = runCli(['install'], cwd, bin);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const token = /Review token: ([0-9a-f]{64})/.exec(runCli(['patch', '--dry-run'], cwd, bin).stdout)[1];
  fs.appendFileSync(path.join(bin, '..', 'scripts', 'v7-dist.js'), '\n// changed\n');
  const r = runCli(['patch', '--expect', token], cwd, bin);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Review token does not match/);
});

test('bootstrap snippets: one identical v7 section per layout; patch and upgrade defer to it', () => {
  const read = (layout, name) => fs.readFileSync(path.join(ROOT, 'src', layout, '.claude', 'prompt-snippets', `${name}.md`), 'utf8');
  const section = (text) => {
    const start = text.indexOf('## v7 engine and roadmap\n');
    assert.ok(start >= 0);
    const rest = text.slice(start + 1);
    return text.slice(start, start + 1 + rest.search(/^## /m));
  };
  for (const name of ['bootstrap', 'bootstrap-patch', 'bootstrap-upgrade']) {
    const [repo, mono] = ['repo', 'monorepo'].map((l) => read(l, name));
    assert.equal(section(repo), section(mono), name);
    assert.equal(repo.split('## v7 engine and roadmap').length, 2, name);
  }
  const details = ['engine', 'manual', 'fallback', 'roadmap', 'tracker', 'runner'].map((n) => `bootstrap-${n}`);
  for (const name of details) assert.equal(read('repo', name), read('monorepo', name), name);
  const core = section(read('repo', 'bootstrap'));
  // The v7 section holds the safeguards; the engine, roadmap and tracker commands are in the detail files.
  const full = [core, read('repo', 'bootstrap'), ...details.map((n) => read('repo', n))].join('\n');
  for (const re of [/node "\$SOURCE_ROOT\/bin\/cli\.js" engine verify/, /downloads nothing/, /never run a project-local `nitm`/i,
    /Never use `npx` or a copy under the project's `node_modules`/,
    /roadmap validate/, /roadmap bootstrap --root \. --write/, /Never edit `docs\/roadmap\.md` by hand/,
    /The CLI does not run tracker discovery/, /already configured and authorized CLI or MCP adapter/, /TrackerHost\.BootstrapPreview/, /nitm host tracker preview/,
    /No extra protected runner is required/, /tracker sync --local --root \./,
    /Never create or change tracker records/, /local roadmap only/, /tracker discovery unavailable/,
    /Edit none of those files/]) assert.match(full, re);
  assert.match(full, /Read the CLI report and resolve only work it reported as deferred, refused or needing resolution; do not rerun completed checks or writes/);
  assert.match(full, /only if the CLI reported the roadmap deferred or needing resolution/);
  assert.match(section(read('repo', 'bootstrap-patch')), /section of `bootstrap\.md`/);
});

test('bootstrap tracker discovery: read-only discovery and protected preview retain scope and authority boundaries', () => {
  for (const layout of ['repo', 'monorepo']) {
    const read = (name) => fs.readFileSync(path.join(ROOT, 'src', layout, '.claude', 'prompt-snippets', `${name}.md`), 'utf8');
    const core = read('bootstrap');
    assert.match(core, /preview a tracker read-only per `bootstrap-tracker\.md`; never create or change tracker records or apply associations/, layout);
    assert.ok(core.indexOf('only once the tracker is confirmed') > core.indexOf('**Ask** in one round'), `${layout}: confirm before discovery`);
    for (const re of [/read-only operations/, /Do not request or create credentials, broaden access, activate adapters, call writes/,
      /never claim completeness if pagination or scope is uncertain/]) {
      assert.match(read('bootstrap-tracker'), re, layout);
    }
    for (const re of [/unchanged output only when it exits 0 with outcome `ok`/,
      /connection, project, workspace and repository match the roadmap/, /Neither path authorizes tracker changes or associations/]) {
      assert.match(read('bootstrap-runner'), re, layout);
    }
  }
});

test('inventory: the CI continuation guide is project-only content in every harness scope', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'bin', 'global-inventory.json'), 'utf8'));
  assert.doesNotMatch(JSON.stringify(inventory), /ci-continuation/);
  for (const layout of ['repo', 'monorepo']) {
    const rel = path.join('docs', 'guides', 'ci-continuation.md');
    if (!cli.templateFiles(layout).includes(rel)) continue;
    for (const env of [undefined, ...Object.keys(cli.ENV_DIRS)]) assert.ok(cli.scopeFiles([rel], env).includes(rel), `${layout} ${env}`);
  }
});

test('bootstrap snippets: input built from the tracker field list is accepted by the engine', (t) => {
  if (!nativeBinary) return t.skip('Go toolchain or host target unavailable');
  const text = fs.readFileSync(path.join(ROOT, 'src', 'repo', '.claude', 'prompt-snippets', 'bootstrap-tracker.md'), 'utf8');
  const scope = { Provider: 'jira', Connection: 'jira-main', Repository: 'github.com/example/app', Project: 'ONB', Workspace: '', ParentKinds: ['Epic'], ChildKinds: ['Story'] };
  const record = (id, kind, extra) => ({ Ref: { connection: 'jira-main', project: 'ONB', id, key: `ONB-${id}` },
    Repository: scope.Repository, Workspace: '', Kind: kind, Title: kind, ...extra });
  const input = { scope, snapshot: { Complete: true, Records: [record('1', 'Epic'), record('2', 'Story', { ParentID: '1' })] } };
  const names = [...Object.keys(input), ...Object.keys(scope), ...Object.keys(input.snapshot), ...Object.keys(record('1', 'Epic', { ParentID: '' })), ...Object.keys(record('1', 'Epic').Ref)];
  for (const name of names) assert.ok(text.includes(`\`${name}\``), `field ${name} is listed`);

  const repo = tmp(t);
  const nitm = (args, body) => spawnSync(nativeBinary, [...args, '--root', repo], { input: body, encoding: 'utf8' });
  assert.equal(nitm(['roadmap', 'bootstrap', '--write']).status, 0);
  const preview = (value) => {
    const r = nitm(['tracker', 'preview'], JSON.stringify(value));
    assert.equal(r.status, 0, r.stdout);
    return JSON.parse(r.stdout);
  };
  const out = preview(input);
  assert.equal(out.records.length, 2);
  assert.equal(out.complete, true);
  const github = preview({ scope: { Provider: 'github', Connection: 'github-main', Repository: 'github.com/o/r', Project: 'o/r', ParentKinds: ['Milestone'], ChildKinds: ['Issue'] },
    github: { complete: true, milestones: [{ id: 1, number: 1, title: 'Goal' }], issues: [{ id: 2, number: 2, title: 'Work', milestone: { id: 1 } }] } });
  assert.equal(github.records.length, 2);

  // The preview exits 0 on incomplete results, so the guide reads the output fields.
  assert.equal(preview({ scope, snapshot: { ...input.snapshot, Complete: false } }).complete, false);
  // The offline record takes schemaVersion, which the preview refuses, and saves only `sources`.
  const state = path.join(tmp(t), 'state');
  const sync = nitm(['tracker', 'sync', '--local', '--state', state], JSON.stringify({ schemaVersion: 1, scope, snapshot: { ...input.snapshot, Complete: false } }));
  if (process.platform === 'win32') {
    assert.equal(sync.status, 4, sync.stdout);
    assert.deepEqual(JSON.parse(sync.stdout), { schemaVersion: 1, outcome: 'refused', error: 'local tracker sync cannot verify private state permissions on Windows' });
    assert.equal(fs.existsSync(state), false);
  } else {
    assert.equal(sync.status, 2, sync.stdout);
    assert.deepEqual(JSON.parse(sync.stdout).pending || [], []);
  }
  assert.notEqual(nitm(['tracker', 'preview'], JSON.stringify({ schemaVersion: 1, ...input })).status, 0);
});

// ---- Review regressions: AC-9 DCP privacy (bin/v7-setup.js). ----

test('dcp identity: exact canonical names only; any other specifier is dropped or redacted, never echoed', () => {
  assert.equal(setup.dcpIdentity('@tarquinen/opencode-dcp@latest'), '@tarquinen/opencode-dcp');
  assert.equal(setup.dcpIdentity('OPENCODE-DCP'), 'opencode-dcp');
  assert.equal(setup.dcpIdentity('opencode-dcp-fork'), null);
  assert.equal(setup.dcpIdentity('my-dcp'), null);
  assert.equal(setup.dcpIdentity('file:///home/a/dcp'), null);
  assert.equal(setup.dcpIdentity(''), null);
  assert.equal(setup.dcpIdentity('https://u:p@h.test/x/opencode-dcp.git'), setup.NON_REGISTRY_ENTRY);
  assert.equal(setup.dcpIdentity('git+https://u:p@h.test/x/opencode-dcp.git#v1?token=t'), setup.NON_REGISTRY_ENTRY);
});

test('jsonc reader: comments, trailing commas and a BOM are read; malformed input is refused', () => {
  const root = setup.parseJsonc('﻿// c\n{"a": [1, -2.5e3, true, null,], /* x */ "b": {"c": "d\\u0041"},}');
  assert.deepEqual(root.pairs.map(([k]) => k), ['a', 'b']);
  for (const bad of ['{"a":1', '{"a" 1}', '{"a":"x\ny"}', '[1 2]', '{"a":1} x', '/* open', '{"a":tru}', '"\\x"']) {
    assert.throws(() => setup.parseJsonc(bad), SyntaxError, bad);
  }
});

test('dcp: only real plugin registrations are reported; URLs, options, other keys and secrets are never returned', (t) => {
  const cwd = tmp(t);
  const home = tmp(t);
  const SECRET = 'SECRET-sk-7f3a';
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.jsonc'), [
    '﻿{',
    '  // "plugin": ["@tarquinen/opencode-dcp"],',
    '  /* "plugins": ["opencode-dcp"], */',
    '  "$schema": "https://example.test/dcp-schema.json",',
    '  "description": "dynamic context pruning notes",',
    '  "model": "dcp-helper/model",',
    `  "provider": { "acme": { "options": { "apiKey": "${SECRET}", "baseURL": "https://dcp.example.test/v1" } } },`,
    '  "mcp": { "dcp": { "command": ["opencode-dcp"] } },',
    '  "plugin": [',
    '    "my-dcp-helper",',
    `    ["@tarquinen/opencode-dcp@1.2.3", { "token": "${SECRET}" }],`,
    `    "git+https://deploy:${SECRET}@git.example.test/fork/opencode-dcp.git#v1?token=${SECRET}",`,
    `    "/srv/${SECRET}/opencode-dcp",`,
    '    "opencode-dcp@latest",',
    '  ],',
    '}',
  ].join('\n'));
  const r = setup.detectInheritedDcp(cwd, { home, env: {} });
  assert.deepEqual(r.unchecked, []);
  assert.equal(r.found.length, 1);
  assert.equal(r.found[0].owner, 'user');
  assert.deepEqual(r.found[0].entries, ['@tarquinen/opencode-dcp', setup.NON_REGISTRY_ENTRY, 'opencode-dcp']);
  assert.doesNotMatch(JSON.stringify([r.found[0].entries, r.found[0].remediation]), /SECRET|example|deploy|srv|helper|1\.2\.3|token|fork|@latest/);
});

test('dcp: unparseable JSONC is unchecked, never clean; unrelated config matches are ignored', (t) => {
  const cwd = tmp(t);
  const home = tmp(t);
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), '{ "plugin": ["@tarquinen/opencode-dcp"]');
  fs.writeFileSync(path.join(cwd, 'opencode.json'), '{"plugin": ["some-other-plugin"], "tools": {"dcp": true}, "instructions": ["docs/dcp.md"]}');
  const r = setup.detectInheritedDcp(cwd, { home, env: {} });
  assert.deepEqual(r.found, []);
  assert.deepEqual(r.unchecked.map((u) => [u.owner, u.reason]), [['user', 'unparseable JSONC']]);
});

test('dcp: the CLI prints canonical identities only, never a specifier, URL or secret', (t) => {
  const cwd = tmp(t);
  const SECRET = 'SECRET-cli-91bd';
  fs.writeFileSync(path.join(cwd, 'opencode.json'), `{"plugin": ["https://u:${SECRET}@h.test/x/opencode-dcp.git"]}`);
  const r = runCli(['doctor'], cwd);
  assert.match(r.stdout, /Inherited DCP registration in .*opencode\.json \(\[non-registry plugin specifier, redacted\]\)/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(`${SECRET}|h\\.test`));
});

test('dcp: V2 { "package": ... } entries are detected, their options never read', (t) => {
  const cwd = tmp(t);
  fs.writeFileSync(path.join(cwd, 'opencode.json'), '{"plugins": [{"options": {"token": "SECRET"}, "package": "@tarquinen/opencode-dcp@2"}, {"package": "other"}, {}]}');
  const r = setup.detectInheritedDcp(cwd, { home: tmp(t), env: {} });
  assert.deepEqual(r.found.map((f) => f.entries), [['@tarquinen/opencode-dcp']]);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
});

// ---- engine path: how a new session finds the verified engine ----

// A package copy whose bundle is staged with dummy bytes: nothing here runs the engine.
function pathFixture(t) {
  const base = tmp(t, 'nitm engine path ');
  const pkg = path.join(base, 'the package');
  for (const part of ['bin', 'scripts', 'package.json']) fs.cpSync(path.join(ROOT, part), path.join(pkg, part), { recursive: true });
  for (const f of [engine.PIN_FILE, engine.BUNDLE_DIR]) fs.rmSync(path.join(pkg, 'bin', f), { recursive: true, force: true });
  stage(path.join(pkg, 'bin'));
  const cwd = path.join(base, 'a project'), home = path.join(base, 'a home');
  fs.mkdirSync(cwd);
  fs.mkdirSync(home, { mode: 0o700 }); // the engine refuses a group-writable home
  cliHomes.set(cwd, home);
  const version = require('../package.json').version;
  const run = (dir = cwd, bin = path.join(pkg, 'bin')) => {
    cliHomes.set(dir, home);
    return runCli(['engine', 'path'], dir, bin);
  };
  return { base, pkg, cwd, home, version, run };
}
const onlyLine = (r) => {
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim().split('\n').length, 1, r.stdout);
  return JSON.parse(r.stdout);
};
const refused = (r, reason) => {
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout + r.stderr, reason);
  assert.doesNotMatch(r.stdout, /"path"/);
};

test('engine path: prints the private copy, creating it once, without a project install', (t) => {
  if (!engine.hostTarget()) return t.skip('host target unavailable');
  const f = pathFixture(t);
  const found = onlyLine(f.run());
  assert.deepEqual(Object.keys(found), ['path', 'sha256', 'version']);
  assert.ok(path.isAbsolute(found.path) && found.path.startsWith(path.join(f.home, '.nitm', 'engines', f.version)), found.path);
  assert.equal(sha(fs.readFileSync(found.path)), found.sha256);
  assert.equal(found.version, f.version);
  const before = [tree(f.home), fs.statSync(found.path).mtimeMs];
  assert.deepEqual(onlyLine(f.run()), found);
  assert.deepEqual([tree(f.home), fs.statSync(found.path).mtimeMs], before, 'an existing copy is left alone');
  assert.deepEqual(fs.readdirSync(f.cwd), [], 'the project is not touched');
});

test('engine path: OpenCode global mode uses the global copy, also from outside the project', (t) => {
  if (!engine.hostTarget()) return t.skip('host target unavailable');
  const f = pathFixture(t);
  fs.mkdirSync(path.join(f.cwd, '.nitm'));
  fs.writeFileSync(path.join(f.cwd, '.nitm', 'toolkit.json'), JSON.stringify({ exclude: [], only: [], mode: 'global' }));
  const found = onlyLine(f.run());
  assert.ok(found.path.startsWith(path.join(f.home, '.config', 'opencode', 'nitm', 'engines')), found.path);
  const outside = path.join(f.base, 'somewhere else');
  fs.mkdirSync(outside);
  assert.deepEqual(onlyLine(f.run(outside)), found);
  assert.equal(fs.existsSync(path.join(f.home, '.nitm')), false);
});

test('engine path: a missing or tampered engine gives a reason and no path', (t) => {
  if (!engine.hostTarget()) return t.skip('host target unavailable');
  const f = pathFixture(t);
  const copy = onlyLine(f.run()).path;
  fs.appendFileSync(copy, 'x');
  refused(f.run(), /digest mismatch/);
  fs.rmSync(path.join(f.home, '.nitm'), { recursive: true });
  fs.appendFileSync(path.join(f.pkg, 'bin', engine.BUNDLE_DIR, dist.filename(engine.hostTarget())), 'x');
  refused(f.run(), /Engine integrity check failed/);
  for (const name of [engine.PIN_FILE, engine.BUNDLE_DIR]) fs.rmSync(path.join(f.pkg, 'bin', name), { recursive: true });
  refused(f.run(), /Engine unavailable/);
  assert.equal(fs.existsSync(path.join(f.home, '.nitm')), false, 'nothing was created');
  assert.throws(() => cli.enginePath(f.cwd, { engine: { status: 'unsupported', reason: 'no engine artifact for aix/ppc64' }, home: f.home }), /unsupported: no engine artifact/);
});

test('engine path: another recorded toolkit version is refused', (t) => {
  if (!engine.hostTarget()) return t.skip('host target unavailable');
  const f = pathFixture(t);
  fs.writeFileSync(path.join(f.cwd, '.toolkit-version'), '9.9.9\n');
  refused(f.run(), /records toolkit 9\.9\.9.*nitm-ai-assisted-dev-toolkit@9\.9\.9/s);
  fs.writeFileSync(path.join(f.cwd, '.toolkit-version'), `${f.version}\n`);
  onlyLine(f.run());
});

test('engine path: a project-local nitm or toolkit copy is never used', (t) => {
  if (!engine.hostTarget()) return t.skip('host target unavailable');
  const f = pathFixture(t);
  fs.mkdirSync(path.join(f.cwd, '.git'));
  fs.mkdirSync(path.join(f.cwd, 'node_modules', '.bin'), { recursive: true });
  for (const file of ['nitm', 'node_modules/.bin/nitm']) fs.writeFileSync(path.join(f.cwd, file), '#!/bin/sh\necho planted\n', { mode: 0o755 });
  const found = onlyLine(f.run());
  assert.ok(!found.path.startsWith(f.cwd));
  assert.equal(sha(fs.readFileSync(found.path)), found.sha256);
  const sub = path.join(f.cwd, 'src');
  fs.mkdirSync(sub);
  for (const local of ['node_modules/nitm-ai-assisted-dev-toolkit', 'vendor/toolkit']) {
    fs.cpSync(f.pkg, path.join(f.cwd, local), { recursive: true });
    for (const dir of [f.cwd, sub]) refused(f.run(dir, path.join(f.cwd, local, 'bin')), /inside the project/);
  }
});

test('engine path: a Windows engine is named nitm.exe', (t) => {
  if (!engine.hostTarget()) return t.skip('host target unavailable');
  const f = pathFixture(t);
  const bin = path.join(f.pkg, 'bin');
  const windows = engine.resolveEngine({ binDir: bin, platform: 'win32', arch: 'x64' });
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  cli.enginePath(f.cwd, { engine: windows, home: f.home });
  t.mock.restoreAll();
  const found = JSON.parse(lines[0]);
  assert.equal(path.basename(found.path), 'nitm.exe');
  assert.equal(found.sha256, windows.sha256);
});

test('factory ui: reaches the app command, takes no arguments and is listed in help', (t) => {
  const dir = tmp(t);
  const piped = runCli(['factory', 'ui'], dir);
  assert.equal(piped.status, 1);
  assert.match(piped.stderr, /factory ui needs an interactive terminal/);
  const extra = runCli(['factory', 'ui', '--all'], dir);
  assert.equal(extra.status, 1);
  assert.match(extra.stdout + extra.stderr, /Usage: nitm-ai-assisted-dev-toolkit factory ui/);
  assert.match(runCli(['help'], dir).stdout, /factory ui: open your Factory jobs in a browser on this computer/);
});

test('engine path: a global install records its version in its own state, and that is read', (t) => {
  if (!engine.hostTarget()) return t.skip('host target unavailable');
  const f = pathFixture(t);
  const global = require('../bin/global.js');
  const options = { home: f.home, xdg: path.join(f.home, '.config'), version: '9.9.9', units: {} };
  global.apply({ ...options, expect: global.preview(options).token });
  const state = path.join(f.home, '.local', 'state', 'nitm-ai-assisted-dev-toolkit', 'state.json');
  assert.equal(JSON.parse(fs.readFileSync(state, 'utf8')).version, '9.9.9');
  assert.deepEqual(fs.readdirSync(f.cwd), []);
  refused(f.run(), /global install records toolkit 9\.9\.9.*nitm-ai-assisted-dev-toolkit@9\.9\.9/s);
  // A project's own record counts in project mode; the global one in global mode.
  fs.writeFileSync(path.join(f.cwd, '.toolkit-version'), `${f.version}\n`);
  onlyLine(f.run());
  fs.mkdirSync(path.join(f.cwd, '.nitm'));
  fs.writeFileSync(path.join(f.cwd, '.nitm', 'toolkit.json'), JSON.stringify({ exclude: [], only: [], mode: 'global' }));
  refused(f.run(), /global install records toolkit 9\.9\.9/);
});
