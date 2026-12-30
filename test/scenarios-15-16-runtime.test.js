'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// Appendix 15.1-2 and 16.1, 16.3. v7 removed the runtime formatter and the runtime report, so 15.x
// checks replacement wording that still needs the operator's approval.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const dist = require('../scripts/v7-dist.js');
const engine = require('../bin/engine.js');

const root = path.join(__dirname, '..');
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const read = file => fs.readFileSync(file, 'utf8');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nitm-scenario-15-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A package copy with a stub engine that records what the installer asked of it.
function toolkit(t) {
  const dir = tmp(t);
  const pkg = path.join(dir, 'pkg'), home = path.join(dir, 'home'), project = path.join(dir, 'project'), bin = path.join(dir, 'path');
  for (const p of [pkg, home, project, bin]) fs.mkdirSync(p, { mode: 0o700 });
  for (const part of ['bin', 'scripts', 'src', 'package.json']) fs.cpSync(path.join(root, part), path.join(pkg, part), { recursive: true });
  const bundle = path.join(pkg, 'bin', engine.BUNDLE_DIR);
  fs.rmSync(bundle, { recursive: true, force: true });
  fs.mkdirSync(bundle);
  const bytes = Buffer.from('#!/bin/sh\nprintf \'{"outcome":"ok","status":"consistent","wrote":[],"requiredActions":[]}\\n\'\n');
  const artifacts = dist.targets.map(target => {
    fs.writeFileSync(path.join(bundle, dist.filename(target)), bytes);
    return { target, file: dist.filename(target), sha256: sha(bytes) };
  });
  const manifest = Buffer.from(JSON.stringify({ schema: 1, goVersion: 'go1.22.0', sourceRevision: 'a'.repeat(40), artifacts }) + '\n');
  fs.writeFileSync(path.join(bundle, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(pkg, 'bin', engine.PIN_FILE), sha(manifest) + '\n');
  fs.writeFileSync(path.join(bin, 'opencode'), '#!/bin/sh\necho 2.6.7\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [path.join(pkg, 'bin', 'cli.js'), ...args], { cwd: project, env, encoding: 'utf8', timeout: 120000 });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const config = path.join(project, '.opencode', 'opencode.jsonc');
  return { home, project, config, cli };
}

// Comments carry no settings; the templates' schema URL is inside a string and survives.
const settings = text => text.replace(/^\s*\/\/.*$/gm, '');
const noPlugin = text => assert.match(settings(text), /"plugins": \[\s*\]/);

test('16.1 install scaffolds, then creates the roadmap, and registers no plugin', { skip: process.platform === 'win32' }, t => {
  const f = toolkit(t);
  const r = f.cli('install', '--only', 'opencode');
  assert.equal(r.status, 0, r.out);
  const scaffold = r.out.indexOf('Copied '), roadmap = r.out.indexOf('Roadmap (');
  assert.ok(r.out.includes('Engine verified'), r.out);
  assert.ok(scaffold >= 0 && roadmap > scaffold, r.out);
  noPlugin(read(f.config));
  assert.equal(fs.existsSync(path.join(f.home, '.config', 'opencode')), false, 'no global registration');
  assert.doesNotMatch(read(path.join(f.project, '.nitm', 'toolkit.json')), /"runtime"|"setupPlugin"/);
});

test('16.3 patch keeps a customized config and a saved format opt-out, and applies only what was reviewed', { skip: process.platform === 'win32' }, t => {
  const f = toolkit(t);
  assert.equal(f.cli('install', '--only', 'opencode').status, 0);
  const mine = read(f.config).replace('"lsp": true', '"lsp": true,\n\t"formatter": false // mine');
  assert.notEqual(mine, read(f.config));
  fs.writeFileSync(f.config, mine);
  const saved = path.join(f.project, '.nitm', 'toolkit.json');
  fs.writeFileSync(saved, JSON.stringify({ ...JSON.parse(read(saved)), runtime: { format: false } }, null, 2) + '\n');

  const dry = f.cli('patch', '--dry-run');
  const token = /Review token: ([0-9a-f]{64})/.exec(dry.out)?.[1];
  assert.ok(token, dry.out);
  fs.writeFileSync(f.config, `${mine}// changed after the review\n`);
  const stale = f.cli('patch', '--expect', token);
  assert.notEqual(stale.status, 0, stale.out);
  assert.equal(read(f.config), `${mine}// changed after the review\n`);

  fs.writeFileSync(f.config, mine);
  const applied = f.cli('patch', '--expect', token);
  assert.equal(applied.status, 0, applied.out);
  assert.equal(read(f.config), mine);
  noPlugin(read(f.config));
  assert.deepEqual(JSON.parse(read(saved)).runtime, { format: false });
});

// ---- 15.1-2, proposed wording. ----

test('15.1 the toolkit ships no formatter and sets none', () => {
  for (const layout of ['repo', 'monorepo']) {
    assert.doesNotMatch(settings(read(path.join(root, 'src', layout, '.opencode', 'opencode.jsonc'))), /"formatter"/);
  }
  const plugin = path.join(root, 'bin', 'runtime-v7');
  for (const file of fs.readdirSync(plugin).filter(x => /\.m?js$/.test(x))) {
    assert.doesNotMatch(read(path.join(plugin, file)), /formatter|prettier|gofmt|\.format\.before|hook\(["']format/i, file);
  }
});

test('15.2 a failed edit gets nothing from the plugin and a successful one leaves the file alone', async t => {
  const { createEffects } = await import('../bin/runtime-v7/sink.mjs');
  const dir = tmp(t);
  const file = path.join(dir, 'a.js');
  fs.writeFileSync(file, 'const  a=1\n');
  const info = { location: { directory: dir } };
  const sessions = { peek: () => null, resolve: async () => ({ binding: { job: 'j' } }), info: async () => info, cached: () => info, beganWith: () => undefined };
  const effects = createEffects({ ctx: { options: {}, location: info.location }, sessions });
  // Queues one reminder, so a result the plugin does touch is visibly different.
  await effects.event({ type: 'session.forked', data: { sessionID: 's', parentID: 'p' } });
  const edit = status => {
    const event = { sessionID: 's', tool: 'edit', id: status, status, input: { path: file }, result: { content: 'result' } };
    effects.after(event);
    return event.result.content;
  };
  assert.equal(edit('error'), 'result');
  assert.match(edit('completed'), /^result\nnitm: this fork is not bound/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'const  a=1\n');
});
