'use strict';

require('./helpers/tmp-clean.js');
// `factory panel` writes a self-contained extension zip. Everything happens in the test's own folder.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const dist = require('../scripts/v7-dist.js');
const { hostTarget } = require('../bin/engine.js');
require('./helpers/no-real-hosts.js');

const ROOT = path.join(__dirname, '..');
const PKG = require('../package.json');
const [BIN] = Object.keys(PKG.bin);
const skip = !hostTarget() && 'no engine target for this host';
const noPractice = process.platform !== 'linux' && 'In-app exercise preparation is supported on Linux/WSL2 only (macOS: #53)';
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nitm panel test ')));
test.after(() => fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 3 }));
const folder = (name) => fs.mkdtempSync(path.join(BASE, `${name} `));
const HOME = folder('home');
const TMP = folder('tmp');
const ENV = { ...process.env, HOME, USERPROFILE: HOME, TMPDIR: TMP, TEMP: TMP, TMP };

// The packed package, unpacked: what npx or a verified download runs. This tree has no engines
// (a release build stages them), so it gets stand-ins.
let pkg;
function packed() {
  if (pkg) return pkg;
  const packs = folder('pack');
  const win = process.platform === 'win32';
  const r = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', win ? `"${packs}"` : packs],
    { cwd: ROOT, encoding: 'utf8', shell: win, timeout: 180000 });
  assert.equal(r.status, 0, r.stderr);
  const into = folder('unpacked');
  assert.equal(spawnSync('tar', ['-xzf', path.join(packs, JSON.parse(r.stdout)[0].filename), '-C', into]).status, 0);
  pkg = path.join(into, 'package');
  const dir = path.join(pkg, 'bin', 'nitm-engine');
  fs.mkdirSync(dir);
  const artifacts = dist.targets.map((target) => {
    const bytes = Buffer.from(`engine for ${target}\n`.repeat(100));
    fs.writeFileSync(path.join(dir, dist.filename(target)), bytes);
    return { target, file: dist.filename(target), sha256: sha(bytes) };
  });
  const manifest = JSON.stringify({ schema: 1, goVersion: 'go1.22.0', sourceRevision: 'a'.repeat(40), artifacts });
  fs.writeFileSync(path.join(dir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(pkg, 'bin', 'nitm-engine.sha256'), `${sha(manifest)}\n`);
  return pkg;
}

const panel = (from, ...args) => spawnSync(process.execPath, [path.join(from, 'bin', 'cli.js'), 'factory', 'panel', ...args],
  { cwd: HOME, env: ENV, encoding: 'utf8' });

function build(...args) {
  const out = path.join(folder('out'), 'panel.zip');
  const r = panel(packed(), '--out', out, ...args);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return { out, stdout: r.stdout };
}

// Reads a zip the way OpenChamber does: local headers, then the central directory.
function unzip(file) {
  const zip = fs.readFileSync(file);
  const files = new Map();
  let at = 0;
  while (zip.readUInt32LE(at) === 0x04034b50) {
    const [flags, method, crc, size, full, nameLength, extra] = [zip.readUInt16LE(at + 6), zip.readUInt16LE(at + 8),
      zip.readUInt32LE(at + 14), zip.readUInt32LE(at + 18), zip.readUInt32LE(at + 22), zip.readUInt16LE(at + 26), zip.readUInt16LE(at + 28)];
    const start = at + 30 + nameLength + extra;
    const raw = zip.subarray(start, start + size);
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
    assert.equal(flags & 9, 0);
    assert.equal(data.length, full);
    if (zlib.crc32) assert.equal(zlib.crc32(data), crc);
    files.set(zip.toString('utf8', at + 30, at + 30 + nameLength), data);
    at = start + size;
  }
  // The end record must point at the central directory and count every file, or other tools refuse.
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  assert.equal(zip.readUInt16LE(end + 10), files.size);
  assert.equal(zip.readUInt32LE(end + 16), at);
  assert.equal(zip.readUInt32LE(at), 0x02014b50);
  return files;
}

function extract(file) {
  const to = folder('installed extension');
  for (const [name, data] of unzip(file)) {
    fs.mkdirSync(path.dirname(path.join(to, name)), { recursive: true });
    fs.writeFileSync(path.join(to, name), data);
  }
  return to;
}

test('panel state is read-only, version-aware, and compares same-version bytes but not the gzip', { skip }, () => {
  const data = folder('openchamber data');
  const { panelState } = require(path.join(packed(), 'bin/factory-panel.js'));
  assert.equal(panelState(data), 'missing');
  const unpacked = extract(build().out);
  const installed = path.join(data, 'extensions', 'nitm-factory');
  fs.mkdirSync(path.dirname(installed));
  fs.renameSync(unpacked, installed);
  const manifest = path.join(installed, 'package.json');
  const pin = path.join(installed, 'bin/nitm-engine.sha256');
  const originalPin = fs.readFileSync(pin);
  const original = fs.readFileSync(manifest);
  assert.equal(panelState(data), 'current');
  const gzip = path.join(installed, 'service/toolkit.json.gz');
  const compressed = zlib.gzipSync(zlib.gunzipSync(fs.readFileSync(gzip)), { level: 1 });
  fs.writeFileSync(gzip, compressed);
  assert.equal(panelState(data), 'missing');
  fs.writeFileSync(path.join(installed, 'service/toolkit.sha256'), `${sha(compressed)}\n`);
  assert.equal(panelState(data), 'current');
  const engineManifest = path.join(installed, 'bin/nitm-engine/manifest.json');
  const originalManifest = fs.readFileSync(engineManifest);
  const engine = path.join(path.dirname(engineManifest), dist.filename(hostTarget()));
  const originalEngine = fs.readFileSync(engine);
  for (const bytes of ['', 'wrong engine']) {
    fs.writeFileSync(engine, bytes);
    assert.equal(panelState(data), 'missing');
  }
  fs.writeFileSync(engine, originalEngine);
  fs.writeFileSync(engineManifest, '{}');
  assert.equal(panelState(data), 'missing');
  fs.writeFileSync(pin, `${sha('{}')}\n`);
  assert.equal(panelState(data), 'missing');
  const otherManifest = JSON.stringify({ ...JSON.parse(originalManifest), sourceRevision: 'f'.repeat(40) });
  fs.writeFileSync(engineManifest, otherManifest);
  fs.writeFileSync(pin, `${sha(otherManifest)}\n`);
  assert.equal(panelState(data), 'older');
  fs.writeFileSync(engineManifest, originalManifest);
  fs.writeFileSync(pin, originalPin);
  fs.appendFileSync(path.join(installed, 'panel/main.js'), '\n// another build\n');
  assert.equal(panelState(data), 'older');
  for (const [version, state] of [['8.0.0', 'current'], ['6.9.9', 'older'], ['invalid', 'missing']]) {
    fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), version }));
    assert.equal(panelState(data), state);
  }
  fs.writeFileSync(manifest, original);
  fs.truncateSync(path.join(installed, 'panel/main.js'), 41 * 1024 * 1024);
  assert.equal(panelState(data), 'missing');
  const panel = path.join(installed, 'panel');
  fs.rmSync(panel, { recursive: true });
  fs.symlinkSync(path.join(packed(), 'extensions/factory/panel'), panel, 'junction');
  assert.equal(panelState(data), 'missing');
  fs.rmSync(panel, { recursive: true });
  fs.rmSync(path.join(installed, 'bin'), { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), version: '8.0.0' }));
  assert.equal(panelState(data), 'current', 'a newer release may reorganize its files');
  fs.rmSync(installed, { recursive: true });
  fs.symlinkSync(path.join(packed(), 'extensions/factory'), installed, 'junction');
  assert.equal(panelState(data), 'missing');
  assert.equal(fs.existsSync(path.join(data, 'extensions.json')), false);
});

test('only an absolute OpenChamber data directory overrides the private fallback', () => {
  for (const [input, expected] of [['relative/path', path.join(ENV.XDG_CONFIG_HOME, 'openchamber')], [HOME, HOME]]) {
    const r = spawnSync(process.execPath, ['-p', 'require("./bin/factory-panel.js").dataDir()'], {
      cwd: ROOT, env: { ...ENV, OPENCHAMBER_DATA_DIR: input }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), expected);
  }
});

test('the zip is the extension with its engine for this computer, within OpenChamber limits', { skip }, (t) => {
  const { out, stdout } = build();
  const files = unzip(out);
  if (process.env.FACTORY_PANEL_TOOLS) require('../scripts/build-factory-panel.js').check(process.env.FACTORY_PANEL_TOOLS, extract(out));
  for (const name of [
    'bin/engine.js', 'service/toolkit.json.gz', 'service/toolkit.sha256',
    `bin/nitm-engine.sha256`, `bin/nitm-engine/manifest.json`, `bin/nitm-engine/${dist.filename(hostTarget())}`,
    'package.json', 'panel/app.css', 'panel/icon.svg', 'panel/index.html', 'panel/main.js', 'scripts/v7-dist.js', 'service/main.js',
    'service/mermaid.tiny.js.gz', 'service/LICENSE-mermaid.txt',
  ]) assert.ok(files.has(name), `missing ${name}`);
  assert.match(files.get('service/LICENSE-mermaid.txt').toString('utf8'), /Knut Sveidqvist/);
  const { openchamber } = JSON.parse(files.get('package.json'));
  assert.equal(openchamber.id, 'nitm-factory');
  assert.equal(openchamber.contributes.panel.mobile, true);
  assert.ok(fs.statSync(out).size < 20 * 1024 * 1024);
  assert.ok(files.size < 500, `${files.size} entries`);
  const unpacked = [...files.values()].reduce((sum, data) => sum + data.length, 0);
  assert.ok(unpacked < 40 * 1024 * 1024);
  t.diagnostic(`${files.size} files, ${fs.statSync(out).size} zipped bytes, ${unpacked} unpacked bytes (test engine)`);
  const compressed = files.get('service/toolkit.json.gz');
  assert.equal(`${sha(compressed)}\n`, files.get('service/toolkit.sha256').toString());
  const data = JSON.parse(zlib.gunzipSync(compressed));
  const names = new Set(data.files.map(([name]) => name));
  for (const name of ['bin/doctor-facts.js', 'bin/doctor-reader.js', 'bin/setup-facts-link.js', 'src/repo/AGENTS.md', 'src/monorepo/AGENTS.md']) assert.ok(names.has(name), name);
  const shipped = (dir) => fs.readdirSync(path.join(packed(), dir), { withFileTypes: true }).flatMap((e) => {
    const name = `${dir}/${e.name}`;
    if (name === 'bin/nitm-engine' || name === 'bin/nitm-engine.sha256') return [];
    return e.isDirectory() ? shipped(name) : [name];
  });
  assert.deepEqual([...names].sort(), [...shipped('bin'), ...shipped('src'), 'package.json'].sort());
  for (const wording of [out, 'Settings > Extensions > Add', 'full account access', 'Reinstall', 'approve', hostTarget(), 'delete']) {
    assert.ok(stdout.includes(wording), `missing ${wording}:\n${stdout}`);
  }
  assert.doesNotMatch(stdout, /openchamber:\/\//);
  assert.deepEqual(fs.readdirSync(HOME), []);
});

test('the OpenChamber extractor accepts the real archive', { skip: skip || !process.env.OPENCODE_EXTRACTOR }, async () => {
  const { pathToFileURL } = require('node:url');
  const { extractZipBuffer } = await import(pathToFileURL(process.env.OPENCODE_EXTRACTOR).href);
  const { out } = build();
  const result = await extractZipBuffer(fs.readFileSync(out), folder('openc extractor'));
  assert.deepEqual(result, { ok: true });
});

test('private toolkit prepares an exercise, verifies data, restores missing copies and cleans up', {
  skip: skip || noPractice,
}, (t) => {
  const { out } = build();
  const ext = extract(out);
  const { toolkitCopy, sweep } = require(path.join(ext, 'service/main.js'));
  const toolkit = toolkitCopy();
  const root = path.dirname(path.dirname(toolkit.ensure()));
  const timings = Array.from({ length: 10 }, () => {
    const start = process.hrtime.bigint();
    toolkit.ensure();
    return Number(process.hrtime.bigint() - start) / 1e6;
  }).sort((a, b) => a - b);
  t.diagnostic(`toolkit ensure median ${timings[5].toFixed(2)} ms`);
  const practice = folder('practice');
  const script = `require(${JSON.stringify(path.join(root, 'bin/practice/prepare.js'))}).prepare(${JSON.stringify({
    practice, toolkit: path.join(root, 'src/repo'), skills: ['factory'],
  })})`;
  const prepared = spawnSync(process.execPath, ['-e', script], { cwd: practice, env: ENV, encoding: 'utf8' });
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.ok(fs.existsSync(path.join(practice, '.agents/skills/factory/SKILL.md')));
  assert.ok(fs.existsSync(path.join(practice, '.claude/prompt-snippets/implement.md')));
  const changed = path.join(root, 'src/repo/AGENTS.md');
  const original = fs.readFileSync(changed);
  fs.writeFileSync(changed, 'changed');
  toolkit.ensure();
  assert.deepEqual(fs.readFileSync(changed), original);
  fs.rmSync(changed);
  fs.symlinkSync(path.join(practice, 'AGENTS.md'), changed);
  assert.throws(() => toolkit.ensure(), /unsafe/i);
  fs.rmSync(changed);
  toolkit.ensure();
  assert.deepEqual(fs.readFileSync(changed), original);
  const directory = path.join(root, 'src/repo/.agents/skills/factory');
  fs.rmSync(directory, { recursive: true });
  fs.symlinkSync(practice, directory);
  assert.throws(() => toolkit.ensure(), /unsafe/i);
  fs.rmSync(directory);
  toolkit.ensure();
  assert.ok(fs.existsSync(path.join(directory, 'SKILL.md')));
  const dead = path.join(os.tmpdir(), `nitm-factory-ui-99999999-test-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dead);
  sweep();
  assert.equal(fs.existsSync(dead), false);
  assert.equal(fs.existsSync(root), true, 'sweep preserves this process');
  fs.rmSync(root, { recursive: true });
  assert.equal(path.dirname(path.dirname(toolkit.ensure())), root);
  toolkit.cleanup();
  assert.equal(fs.existsSync(root), false);
  fs.appendFileSync(path.join(ext, 'service/toolkit.json.gz'), 'damage');
  const damaged = toolkitCopy();
  assert.throws(() => damaged.ensure(), /integrity/);
  damaged.cleanup();
});

test('toolkit refuses unsafe paths, modes and duplicate entries before publishing a copy', { skip }, () => {
  const ext = extract(build().out);
  const { toolkitCopy } = require(path.join(ext, 'service/main.js'));
  const compressed = path.join(ext, 'service/toolkit.json.gz');
  const digest = path.join(ext, 'service/toolkit.sha256');
  const valid = ['bin/one', 0o600, Buffer.from('data').toString('base64')];
  for (const files of [
    [['../outside', 0o600, '']], [['/src/outside', 0o600, '']],
    [['src/../outside', 0o600, '']], [['src\\outside', 0o600, '']],
    [['src/a:outside', 0o600, '']], [['scripts/unexpected', 0o600, '']],
    [['src/unsafe', 0o777, '']], [valid, valid],
  ]) {
    const bytes = zlib.gzipSync(Buffer.from(JSON.stringify({ files })));
    fs.writeFileSync(compressed, bytes);
    fs.writeFileSync(digest, `${sha(bytes)}\n`);
    const copy = toolkitCopy();
    assert.throws(() => copy.ensure(), /unsafe|inventory/);
    copy.cleanup();
  }
});

test('toolkit refuses linked engine and verifier parent folders', { skip: skip || process.platform === 'win32' }, () => {
  for (const name of ['bin', 'scripts']) {
    const ext = extract(build().out);
    const { toolkitCopy } = require(path.join(ext, 'service/main.js'));
    fs.renameSync(path.join(ext, name), path.join(ext, `${name}-real`));
    fs.symlinkSync(`${name}-real`, path.join(ext, name));
    const copy = toolkitCopy();
    assert.throws(() => copy.ensure(), /unsafe source directory/);
    copy.cleanup();
  }
});

test('packed npm and isolated extension return identical facts, including engine verification', { skip }, () => {
  const { out } = build();
  const ext = extract(out);
  const toolkit = require(path.join(ext, 'service/main.js')).toolkitCopy();
  const privateRoot = path.dirname(path.dirname(toolkit.ensure()));
  const project = folder('facts project');
  const calculate = (from) => {
    const script = `process.stdout.write(JSON.stringify(require(${JSON.stringify(path.join(from, 'bin/doctor-facts.js'))}).setupFacts(${JSON.stringify(project)})))`;
    const r = spawnSync(process.execPath, ['-e', script], { cwd: project, env: ENV, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const fromNpm = calculate(packed());
  const fromZip = calculate(privateRoot);
  assert.equal(fromNpm.factory.engine, 'verified');
  assert.deepEqual(fromZip, fromNpm);
  const definitions = (from) => require(path.join(from, 'bin/doctor-facts.js')).definitions();
  assert.equal(definitions(privateRoot), definitions(packed()));
  for (const from of [packed(), privateRoot]) {
    const script = `
const fs = require('fs'), path = require('path'), cp = require('child_process');
for (const name of ['spawn', 'spawnSync', 'exec', 'execFile', 'execFileSync']) cp[name] = () => { throw Error('executed a process'); };
for (const name of ['readFileSync', 'readdirSync', 'lstatSync', 'statSync', 'existsSync', 'openSync']) {
  const original = fs[name];
  fs[name] = function(p, ...args) {
    if (typeof p === 'string' && (path.resolve(p) === process.cwd() || path.resolve(p).startsWith(process.cwd() + path.sep)))
      throw Error('read the project');
    return original.call(this, p, ...args);
  };
}
require(${JSON.stringify(path.join(from, 'bin/cli.js'))});`;
    const loaded = spawnSync(process.execPath, ['-e', script], { cwd: project, env: ENV, encoding: 'utf8' });
    assert.equal(loaded.status, 0, loaded.stderr);
    assert.equal(loaded.stdout, '');
    assert.equal(loaded.stderr, '');
  }

  const bin = path.join(privateRoot, 'bin', 'nitm-engine');
  const host = path.join(bin, dist.filename(hostTarget()));
  fs.appendFileSync(host, 'tampered');
  assert.equal(calculate(privateRoot).factory.engine, 'refused');
  fs.rmSync(host);
  const other = dist.targets.find((target) => target !== hostTarget());
  fs.writeFileSync(path.join(bin, dist.filename(other)), Buffer.from(`engine for ${other}\n`.repeat(100)));
  assert.equal(calculate(privateRoot).factory.engine, 'refused');
  toolkit.cleanup();
});

test('doctor and both launchers agree for repo, root-pattern monorepo and linked worktree', { skip, timeout: 240000 }, async (t) => {
  const pkg = folder('real npm package');
  fs.cpSync(packed(), pkg, { recursive: true });
  const program = path.join(folder('engine build'), 'nitm');
  const built = spawnSync('go', ['build', '-o', program, './cmd/nitm'], { cwd: ROOT, env: ENV, encoding: 'utf8', timeout: 120000 });
  assert.equal(built.status, 0, built.stderr);
  const bundle = path.join(pkg, 'bin', 'nitm-engine');
  const bytes = fs.readFileSync(program);
  fs.writeFileSync(path.join(bundle, dist.filename(hostTarget())), bytes);
  const manifestFile = path.join(bundle, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.artifacts.find((a) => a.target === hostTarget()).sha256 = sha(bytes);
  const encoded = JSON.stringify(manifest);
  fs.writeFileSync(manifestFile, encoded);
  fs.writeFileSync(path.join(pkg, 'bin', 'nitm-engine.sha256'), `${sha(encoded)}\n`);
  const archive = path.join(folder('real zip'), 'panel.zip');
  const made = panel(pkg, '--out', archive);
  assert.equal(made.status, 0, made.stderr + made.stdout);
  const ext = extract(archive);
  const { createService, toolkitCopy } = require(path.join(ext, 'service/main.js'));
  const toolkit = toolkitCopy();
  const privateRoot = path.dirname(path.dirname(toolkit.ensure()));
  t.after(() => toolkit.cleanup());
  const copies = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`nitm-factory-ui-${process.pid}-`));
  const beforeService = new Set(copies());
  const service = createService({ token: 'test-token', env: ENV });
  const [serviceCopy] = copies().filter((n) => !beforeService.has(n));
  assert.ok(serviceCopy);
  const serviceRoot = path.join(os.tmpdir(), serviceCopy);
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${service.server.address().port}`;
  const fetchStage = async (stage, url, options) => {
    try { return await fetch(url, options); }
    catch (error) { throw new Error(`${stage}: ${error.message}`, { cause: error }); }
  };
  try {
    for (const type of ['repo', 'monorepo', 'worktree']) {
      const main = folder(`sample ${type}`);
      assert.equal(spawnSync('git', ['init', '-q', main], { env: ENV }).status, 0);
      let project = main;
      if (type === 'worktree') {
        const commit = spawnSync('git', ['-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
          'commit', '-q', '--allow-empty', '-m', 'start'], { env: ENV, encoding: 'utf8' });
        assert.equal(commit.status, 0, commit.stderr);
        const remote = spawnSync('git', ['-C', main, 'remote', 'add', 'origin', 'https://github.com/example/example.git'], { env: ENV });
        assert.equal(remote.status, 0, String(remote.stderr));
        project = path.join(BASE, 'linked-checkout');
        const added = spawnSync('git', ['-C', main, 'worktree', 'add', '-q', project], { env: ENV, encoding: 'utf8' });
        assert.equal(added.status, 0, added.stderr);
      }
      if (type === 'monorepo') {
        fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ workspaces: ['*'] }));
        fs.mkdirSync(path.join(project, 'orders'));
        fs.writeFileSync(path.join(project, 'orders', 'package.json'), '{"dependencies":{"react":"1"}}');
      }
      const install = spawnSync(process.execPath, [path.join(pkg, 'bin/cli.js'), 'install', type === 'monorepo' ? '--monorepo' : '--repo', '--env', 'codex'],
        { cwd: project, env: ENV, encoding: 'utf8', timeout: 60000 });
      assert.equal(install.status, 0, install.stderr + install.stdout);

      const stages = type === 'repo' ? ['codex', 'codex-cursor', 'unrecorded', 'antigravity'] : ['codex'];
      for (const stage of stages) {
      const manifestPath = path.join(project, '.nitm', 'manifest.json');
      if (stage === 'codex-cursor') {
        const second = spawnSync(process.execPath, [path.join(pkg, 'bin/cli.js'), 'install', '--repo', '--env', 'cursor', '--force'],
          { cwd: project, env: ENV, encoding: 'utf8', timeout: 60000 });
        assert.equal(second.status, 0, second.stderr + second.stdout);
      }
      if (stage === 'unrecorded') {
        const saved = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        delete saved.harnesses;
        fs.writeFileSync(manifestPath, JSON.stringify(saved));
      }
      if (stage === 'antigravity') {
        const saved = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        saved.harnesses = ['antigravity'];
        fs.writeFileSync(manifestPath, JSON.stringify(saved));
      }
      const expected = stage === 'codex' ? ['codex'] : stage === 'codex-cursor' ? ['codex', 'cursor'] : stage === 'antigravity' ? ['antigravity'] : [];
      const getFacts = (from) => {
        const script = `process.stdout.write(JSON.stringify(require(${JSON.stringify(path.join(from, 'bin/doctor-facts.js'))}).setupFacts(${JSON.stringify(project)})))`;
        const result = spawnSync(process.execPath, ['-e', script], { cwd: project, env: ENV, encoding: 'utf8', timeout: 30000 });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      let npmFacts = getFacts(pkg);
      assert.deepEqual(npmFacts.selection.harnesses, expected, stage);
      if (type === 'monorepo') {
        assert.ok(npmFacts.inputs.dirs.includes('.'));
        assert.ok(!npmFacts.files.unchecked.includes('package.json'));
      }
      if (type === 'worktree') {
        const config = fs.readFileSync(path.join(main, '.git', 'config'));
        assert.deepEqual(npmFacts.inputs.gitCommon, { sha256: sha(config) });
        assert.ok(!npmFacts.files.unchecked.includes('.git'));
        // Only what can be removed is listed, so leave an old copy of the GitHub-origin project's unneeded guide.
        fs.cpSync(path.join(pkg, 'src/repo/.agents/skills/glab-cli'), path.join(project, '.agents/skills/glab-cli'), { recursive: true });
        npmFacts = getFacts(pkg);
        assert.ok(npmFacts.notRelevant.some((topic) => topic.id === 'tracker:gitlab'));
      }
      assert.deepEqual(getFacts(privateRoot), npmFacts, `packed facts agree: ${stage}`);

      const doctorCwd = type === 'monorepo' ? path.join(project, 'orders') : project;
      const callDoctor = `let lines=[];console.log=(...a)=>lines.push(a.join(' '));const r=require(${JSON.stringify(path.join(pkg, 'bin/cli.js'))}).cmdDoctor(${JSON.stringify(doctorCwd)},{});process.stdout.write(JSON.stringify({report:r.engine.setup,reason:r.engine.setupError,output:lines.join('\\n')}))`;
      const doctor = spawnSync(process.execPath, ['-e', callDoctor], { cwd: project, env: ENV, encoding: 'utf8', timeout: 60000 });
      assert.equal(doctor.status, 0, `${type}/${stage} doctor: ${doctor.error || doctor.signal || ''}\n${doctor.stderr}`);
      const doctorOutput = JSON.parse(doctor.stdout);
      const doctorResult = doctorOutput.report;
      if (type === 'monorepo') assert.ok(doctorOutput.output.includes(project), 'doctor names the checkout root');
      assert.equal(doctorResult?.version, '7.0.0', `${type}/${stage}: doctor ran a real check: ${doctorOutput.reason || JSON.stringify(doctorResult)}`);
      const harness = stage === 'codex' ? 'Codex' : stage === 'codex-cursor' ? 'Codex, Cursor' : stage === 'antigravity' ? 'Antigravity' : '';
      assert.equal(doctorResult.harness, harness, `doctor harness: ${stage}`);

      const request = await fetchStage(`${type} ${stage} extension check`, `${origin}/api/evals/check?directory=${encodeURIComponent(project)}`, {
        method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', Connection: 'close' }, body: '{}',
      });
      assert.equal(request.status, 200);
      const extensionResult = await request.json();
      assert.equal(extensionResult.version, '7.0.0', 'extension used real facts');
      assert.equal(extensionResult.harness, harness, `extension harness: ${stage}`);
      assert.equal(extensionResult.setup.stale, false);
      if (type === 'repo' && stage === 'codex') {
        // No facts makes the real engine return an unknown report, not a failed process.
        const withoutFacts = `const engine = require(${JSON.stringify(path.join(pkg, 'bin/engine.js'))});
          const run = engine.runEngine;
          engine.runEngine = (e, args, options) => run(e, args, args[0] === 'setup' ? {...options, input: ''} : options);
          ${callDoctor}`;
        const unknown = spawnSync(process.execPath, ['-e', withoutFacts], { cwd: project, env: ENV, encoding: 'utf8', timeout: 60000 });
        assert.equal(unknown.status, 0, `${unknown.error || unknown.signal || ''}\n${unknown.stderr}`);
        const unknownResult = JSON.parse(unknown.stdout);
        assert.equal(unknownResult.report?.setup.status, 'unknown', unknownResult.reason);
        const next = unknownResult.report.setup.unchecked.find((item) => item.id === 'facts')?.next;
        assert.ok(next && unknownResult.output.includes(`Next: ${next}`));

        for (const rel of [`bin/nitm-engine/${dist.filename(hostTarget())}`, 'src/repo/.claude/prompt-snippets/implement.md', 'src/repo/.agents/skills/factory']) {
          const target = path.join(serviceRoot, rel);
          fs.rmSync(target, { recursive: true });
          const retry = await fetchStage(`restore ${rel}`, `${origin}/api/evals/check?directory=${encodeURIComponent(project)}`, {
            method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', Connection: 'close' }, body: '{}',
          });
          assert.equal(retry.status, 200, `${rel}: ${await retry.clone().text()}`);
          assert.equal((await retry.json()).setup.stale, false);
          assert.ok(fs.existsSync(target), `restored ${rel}`);
          assert.equal(getFacts(serviceRoot).factory.engine, 'verified');
          assert.deepEqual(getFacts(serviceRoot), npmFacts, `facts restored after ${rel}`);
        }
        await t.test('the restored copy can still prepare an exercise', { skip: noPractice }, () => {
          const practice = folder('restored practice');
          const prepare = `require(${JSON.stringify(path.join(serviceRoot, 'bin/practice/prepare.js'))}).prepare(${JSON.stringify({
            practice, toolkit: path.join(serviceRoot, 'src/repo'), skills: ['factory'],
          })})`;
          const result = spawnSync(process.execPath, ['-e', prepare], { cwd: practice, env: ENV, encoding: 'utf8' });
          assert.equal(result.status, 0, result.stderr);
          assert.ok(fs.existsSync(path.join(practice, '.agents/skills/factory/SKILL.md')));
        });
      }
      if (type === 'worktree') {
        const { id, digest } = npmFacts.notRelevant.find((topic) => topic.id === 'tracker:gitlab');
        const preview = await fetchStage('extension removal preview', `${origin}/api/evals/remove/preview?directory=${encodeURIComponent(project)}`, {
          method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', Connection: 'close' },
          body: JSON.stringify({ project: extensionResult.project, topics: [{ id, digest }] }),
        });
        assert.equal(preview.status, 200, await preview.clone().text());
        assert.match((await preview.json()).digest, /^[a-f0-9]{64}$/);
      }
      if (stage === 'antigravity') {
        assert.ok(extensionResult.setup.unchecked.some((item) => item.id === 'harness.unsupported'));
        const saved = await fetchStage('antigravity saved', `${origin}/api/evals?directory=${encodeURIComponent(project)}`, {
          headers: { Authorization: 'Bearer test-token', Connection: 'close' },
        });
        assert.equal((await saved.json()).setup.stale, false);
      }

      const runner = `process.stdin.isTTY=true;process.stdout.isTTY=true;require(${JSON.stringify(path.join(pkg, 'bin/factory-ui.js'))}).cmdFactoryUI(${JSON.stringify(project)}).then(code=>process.exitCode=code)`;
      const terminal = spawn(process.execPath, ['-e', runner], { cwd: project, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
      t.after(() => terminal.kill('SIGKILL'));
      let output = '';
      let errors = '';
      terminal.stderr.on('data', (chunk) => { errors += chunk; });
      const link = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('terminal did not start')), 15000);
        terminal.once('error', (error) => { clearTimeout(timer); reject(error); });
        terminal.once('exit', () => { clearTimeout(timer); reject(new Error(`terminal stopped: ${errors}`)); });
        terminal.stdout.on('data', (chunk) => {
          output += chunk;
          const match = /http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{43}/.exec(output);
          if (match) { clearTimeout(timer); resolve(new URL(match[0])); }
        });
      });
      try {
        const paired = await fetchStage(`${type} ${stage} terminal pair`, `${link.origin}/api/pair`, { method: 'POST',
          headers: { Origin: link.origin, 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ code: link.hash.slice(1) }) });
        assert.equal(paired.status, 200);
        const { token } = await paired.json();
        const response = await fetchStage(`${type} ${stage} terminal check`, `${link.origin}/api/evals/check`, { method: 'POST',
          headers: { Origin: link.origin, 'Content-Type': 'application/json', 'X-Factory-Token': token, Connection: 'close' }, body: '{}' });
        assert.equal(response.status, 200);
        const terminalResult = await response.json();
        assert.equal(terminalResult.version, '7.0.0', 'terminal used real facts');
        assert.equal(terminalResult.harness, harness, `terminal harness: ${stage}`);
        const comparable = (r) => { const { delta, ...setup } = r.setup; return setup; };
        assert.deepEqual(comparable(extensionResult), comparable(doctorResult));
        assert.deepEqual(comparable(terminalResult), comparable(doctorResult));
      } finally {
        terminal.stdin.end();
        if (terminal.exitCode === null && terminal.signalCode === null)
          await new Promise((resolve) => terminal.once('close', resolve));
      }
      if (stage === 'codex-cursor') {
        const scoped = `console.log=()=>{};const r=require(${JSON.stringify(path.join(pkg, 'bin/cli.js'))}).cmdDoctor(${JSON.stringify(project)},{env:'codex'});process.stdout.write(JSON.stringify({report:r.engine.setup,reason:r.engine.setupError}))`;
        const one = spawnSync(process.execPath, ['-e', scoped], { cwd: project, env: ENV, encoding: 'utf8', timeout: 60000 });
        assert.equal(one.status, 0, one.stderr);
        const scopedResult = JSON.parse(one.stdout);
        assert.equal(scopedResult.report?.harness, 'Codex', scopedResult.reason);
        const after = await fetchStage('transient check history', `${origin}/api/evals?directory=${encodeURIComponent(project)}`, {
          headers: { Authorization: 'Bearer test-token', Connection: 'close' },
        });
        const saved = await after.json();
        assert.equal(saved.harness, 'Codex, Cursor', 'scoped doctor did not replace the app result');
        assert.equal(saved.history.length, extensionResult.history.length + 1, 'only the terminal recheck was saved');
      }
      }
      if (type === 'monorepo' || type === 'worktree') {
        if (type === 'monorepo') fs.mkdirSync(path.join(project, 'new-workspace'));
        else fs.appendFileSync(path.join(main, '.git', 'config'), '\n# changed after check\n');
        const response = await fetchStage(`${type} freshness`, `${origin}/api/evals?directory=${encodeURIComponent(project)}`, {
          headers: { Authorization: 'Bearer test-token', Connection: 'close' },
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).setup.stale, true, `${type} input change is detected`);
      }
    }
  } finally {
    await service.close();
  }
});

test('without --out the zip goes into a new private folder; --link encodes its path', { skip }, () => {
  const r = panel(packed(), '--link');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const link = /openchamber:\/\/extensions\/install\?path=(\S+)/.exec(r.stdout);
  assert.ok(link, r.stdout);
  assert.doesNotMatch(link[1], /[ ()'"\\]/);
  const out = new URLSearchParams(`path=${link[1]}`).get('path');
  assert.ok(path.isAbsolute(out) && out.startsWith(TMP + path.sep) && out.endsWith('.zip'), out);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.dirname(out)).mode & 0o077, 0);
  fs.rmSync(path.dirname(out), { recursive: true });
});

test('--out never replaces a file, and needs a .zip name', { skip }, () => {
  const taken = path.join(folder('out'), 'mine.zip');
  fs.writeFileSync(taken, 'mine');
  for (const args of [['--out', taken], ['--out', path.join(BASE, 'x.tar')], ['--out'], ['--remove'], ['extra']]) {
    const r = panel(packed(), ...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.doesNotMatch(r.stdout, /Settings > Extensions/);
  }
  assert.equal(fs.readFileSync(taken, 'utf8'), 'mine');
});

test('a changed or missing engine writes no zip', { skip }, () => {
  const changed = folder('changed');
  fs.cpSync(packed(), changed, { recursive: true });
  fs.appendFileSync(path.join(changed, 'bin', 'nitm-engine', dist.filename(hostTarget())), 'x');
  for (const [from, message] of [[changed, /integrity/i], [ROOT, /engine/i]]) {
    const out = path.join(folder('out'), 'panel.zip');
    if (from === ROOT && fs.existsSync(path.join(ROOT, 'bin', 'nitm-engine'))) continue;
    const r = panel(from, '--out', out);
    assert.equal(r.status, 1);
    assert.match(r.stderr + r.stdout, message);
    assert.equal(fs.existsSync(out), false);
  }
});

test('a missing facts dependency prevents writing a zip', { skip }, () => {
  const incomplete = folder('incomplete');
  fs.cpSync(packed(), incomplete, { recursive: true });
  fs.rmSync(path.join(incomplete, 'bin', 'doctor-reader.js'));
  const out = path.join(folder('incomplete output'), 'panel.zip');
  const result = panel(incomplete, '--out', out);
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /dependency is missing/i);
  assert.equal(fs.existsSync(out), false);
});

test('a changed panel file, or no record of its hashes, writes no zip', { skip }, () => {
  for (const [name, damage] of [
    ...['main.js', 'app.css', 'index.html'].map((file) => [file, (dir) => fs.appendFileSync(path.join(dir, file), 'x')]),
    ['build.json', (dir) => fs.rmSync(path.join(dir, 'build.json'))],
  ]) {
    const changed = folder('changed panel');
    fs.cpSync(packed(), changed, { recursive: true });
    damage(path.join(changed, 'extensions', 'factory', 'panel'));
    const out = path.join(folder('out'), 'panel.zip');
    const r = panel(changed, '--out', out);
    assert.equal(r.status, 1, name);
    assert.match(r.stderr, /integrity/i, name);
    assert.equal(fs.existsSync(out), false, name);
  }
});

function ask(service, directory) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: service.server.address().port, agent: false,
      path: `/api/jobs?${new URLSearchParams({ directory })}`, headers: { authorization: 'Bearer t' },
    }, (reply) => {
      let body = '';
      reply.on('data', (d) => { body += d; });
      reply.on('end', () => resolve({ status: reply.statusCode, body: JSON.parse(body) }));
    });
    request.on('error', reject);
    request.end();
  });
}

async function serve(t, extension) {
  const { createService } = require(path.join(extension, 'service', 'main.js'));
  const service = createService({ token: 't' });
  t.after(() => service.close());
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const checkout = folder('checkout');
  assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
  return ask(service, checkout);
}

test('damaged toolkit fails closed and shutdown removes its private copy', { skip }, async (t) => {
  const extension = extract(build().out);
  const { createService } = require(path.join(extension, 'service/main.js'));
  const copies = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(`nitm-factory-ui-${process.pid}-`)).sort();
  const before = copies();
  const service = createService({ token: 't' });
  assert.equal(copies().length, before.length + 1);
  await service.close();
  assert.deepEqual(copies(), before);
  fs.appendFileSync(path.join(extension, 'service/toolkit.json.gz'), 'damage');
  const reply = await serve(t, extension);
  assert.equal(reply.status, 424);
  assert.equal(reply.body.error.code, 'engine_refused');
  assert.deepEqual(copies(), before);
});

test('a zip from another platform answers with a plain error', { skip }, async (t) => {
  const extension = extract(build().out);
  const dir = path.join(extension, 'bin', 'nitm-engine');
  const other = dist.targets.find((target) => target !== hostTarget());
  fs.rmSync(path.join(dir, dist.filename(hostTarget())));
  fs.writeFileSync(path.join(dir, dist.filename(other)), `engine for ${other}\n`.repeat(100));
  const reply = await serve(t, extension);
  assert.equal(reply.status, 424);
  assert.equal(reply.body.error.code, 'engine_platform');
  assert.match(reply.body.error.message, /another operating system or processor.*factory panel/);
});

test('the installed extension still checks every byte', { skip }, async (t) => {
  for (const damage of [
    (bin) => fs.appendFileSync(path.join(bin, 'nitm-engine', dist.filename(hostTarget())), 'x'),
    (bin) => fs.appendFileSync(path.join(bin, 'nitm-engine', 'manifest.json'), ' '),
    (bin) => fs.writeFileSync(path.join(bin, 'nitm-engine', 'extra'), 'x'),
    (bin) => fs.rmSync(path.join(bin, 'nitm-engine', dist.filename(hostTarget()))),
  ]) {
    const extension = extract(build().out);
    damage(path.join(extension, 'bin'));
    assert.equal((await serve(t, extension)).body.error.code, 'engine_refused');
  }
});

const noGo = spawnSync('go', ['version']).status !== 0 && 'Go is not on PATH';

test('the extension from the zip serves a project with the real engine, without exec bits', { skip: skip || noGo, timeout: 180000 }, async (t) => {
  const real = folder('real package');
  fs.cpSync(packed(), real, { recursive: true });
  const dir = path.join(real, 'bin', 'nitm-engine');
  const file = path.join(dir, dist.filename(hostTarget()));
  fs.rmSync(file);
  const built = spawnSync('go', ['build', '-o', file, './cmd/nitm'],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, GOTOOLCHAIN: 'local', GOPROXY: 'off', CGO_ENABLED: '0' } });
  assert.equal(built.status, 0, built.stderr);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  manifest.artifacts.find((a) => a.target === hostTarget()).sha256 = sha(fs.readFileSync(file));
  const text = JSON.stringify(manifest);
  fs.writeFileSync(path.join(dir, 'manifest.json'), text);
  fs.writeFileSync(path.join(real, 'bin', 'nitm-engine.sha256'), `${sha(text)}\n`);
  const out = path.join(folder('out'), 'panel.zip');
  assert.equal(panel(real, '--out', out).status, 0);
  const extension = extract(out);
  if (process.platform !== 'win32') for (const name of fs.readdirSync(path.join(extension, 'bin', 'nitm-engine'))) {
    assert.equal(fs.statSync(path.join(extension, 'bin', 'nitm-engine', name)).mode & 0o111, 0);
  }
  const reply = await serve(t, extension);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.jobs, []);
});

test('the setup skill offers the panel last, only in OpenChamber, and waits before deleting', () => {
  const text = fs.readFileSync(path.join(ROOT, 'plugins/nitm-setup/skills/nitm-project-setup/SKILL.md'), 'utf8');
  const step = text.slice(text.indexOf('\n## 6. '));
  assert.match(step, /only if (?:the )?doctor still reports the panel (?:is )?missing or out of date/i);
  assert.match(step, /Suggestion: the Factory panel is/);
  assert.match(step, /doctor (?:can't|cannot) run/);
  const order = ['OpenChamber', 'full account access', 'node "<source>/bin/cli.js" factory panel --link',
    'show the link', 'says it is installed', 'delete the temporary folder'].map((part) => step.indexOf(part));
  assert.ok(order.every((at) => at >= 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(!text.includes(`${BIN} factory panel`) && !text.includes('npm install -g'));
});
