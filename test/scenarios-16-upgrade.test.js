'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// Appendix 16.2: offline upgrade from one 7.x release to the next.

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
const hash = (b) => crypto.createHash('sha256').update(b).digest('hex');
const current = require('../package.json').version;
const next = current.replace(/\d+$/, (n) => String(Number(n) + 1));

// A self-contained offline release of this toolkit with a stub engine.
function release(dir, version, layout) {
  for (const name of ['bin', 'src', 'scripts']) fs.cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, version }, null, 2) + '\n');
  if (version === current) {
    const agents = path.join(dir, 'src', layout, 'AGENTS.md');
    fs.writeFileSync(agents, fs.readFileSync(agents, 'utf8').replace(/  \*\*Tickets\*\*: [^\n]*\n/, '  Tracker writes require approval.\n'));
  }
  if (version !== current) fs.appendFileSync(path.join(dir, 'src', layout, 'AGENTS.md'), `\nRelease ${version}\n`);
  const bundle = path.join(dir, 'bin', engine.BUNDLE_DIR);
  fs.rmSync(bundle, { recursive: true, force: true });
  fs.mkdirSync(bundle);
  const bytes = Buffer.from(`#!/bin/sh\n# ${version}\nprintf '{"outcome":"ok","status":"consistent","wrote":[],"requiredActions":[]}\\n'\n`);
  const artifacts = dist.targets.map((target) => {
    fs.writeFileSync(path.join(bundle, dist.filename(target)), bytes);
    return { target, file: dist.filename(target), sha256: hash(bytes) };
  });
  const manifest = Buffer.from(JSON.stringify({ schema: 1, goVersion: 'go1.22.0', sourceRevision: 'a'.repeat(40), artifacts }) + '\n');
  fs.writeFileSync(path.join(bundle, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(dir, 'bin', engine.PIN_FILE), hash(manifest) + '\n');
  const candidate = path.join(dir, 'candidate.json');
  const snapshot = spawnSync(process.execPath, [path.join(dir, 'bin', 'skill-integrity.js'), 'snapshot', candidate], { encoding: 'utf8' });
  assert.equal(snapshot.status, 0, snapshot.stderr);
  fs.renameSync(candidate, path.join(dir, 'bin', 'skill-integrity.manifest.json'));
  return { cli: path.join(dir, 'bin', 'cli.js'), bytes };
}

for (const layout of ['repo', 'monorepo']) test(`16.2 offline ${layout} upgrade keeps choices and custom files`, { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-scenario-16-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home'), project = path.join(dir, 'project'), bin = path.join(dir, 'path');
  for (const p of [home, project, bin]) fs.mkdirSync(p, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'opencode'), '#!/bin/sh\necho 2.6.7\n', { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const old = release(path.join(dir, 'old'), current, layout), upgraded = release(path.join(dir, 'new'), next, layout);
  const node = (args) => spawnSync(process.execPath, args, { cwd: project, env, encoding: 'utf8' });

  const install = node([old.cli, 'install', `--${layout}`, '--exclude', 'cursor']);
  assert.equal(install.status, 0, install.stdout + install.stderr);
  fs.appendFileSync(path.join(project, 'CLAUDE.md'), '\nmy rule\n');
  fs.writeFileSync(path.join(project, 'mine.md'), 'mine\n');
  const customized = fs.readFileSync(path.join(project, 'CLAUDE.md'), 'utf8');
  const oldAgents = fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8');
  const customProject = path.join(dir, 'custom-project');
  fs.cpSync(project, customProject, { recursive: true });
  const customAgents = oldAgents.replace('Tracker writes require approval.', 'Local consent: leave tickets alone.');
  assert.notEqual(customAgents, oldAgents, 'the custom rule was put in');
  fs.writeFileSync(path.join(customProject, 'AGENTS.md'), customAgents);
  // Released packages carry prior release hashes; a source checkout does not.
  fs.writeFileSync(path.join(dir, 'new/bin/template-history.json'),
    JSON.stringify({ [current]: { 'AGENTS.md': [hash(fs.readFileSync(path.join(dir, 'old/src', layout, 'AGENTS.md')))] } }));

  const script = `const cli=require(process.argv[1]);
const result=cli.cmdUpgrade(process.cwd(),cli.parseFlags(['upgrade','${next}','--${layout}']),{
  npmView:()=>'${next}',
  spawn:(cmd,args,opts)=>require('node:child_process').spawnSync(process.execPath,[process.argv[2],...args.slice(2)],opts)
});
process.exitCode=result.status;`;
  const result = node(['-e', script, old.cli, upgraded.cli]);
  assert.equal(result.status, 0, result.stdout + result.stderr);

  assert.equal(fs.readFileSync(path.join(project, 'CLAUDE.md'), 'utf8'), customized, 'customized file kept');
  assert.equal(fs.readFileSync(path.join(project, 'mine.md'), 'utf8'), 'mine\n');
  const expectedAgents = fs.readFileSync(path.join(dir, 'new/src', layout, 'AGENTS.md'), 'utf8');
  assert.notEqual(expectedAgents, oldAgents, 'new release changes the template');
  assert.match(expectedAgents, new RegExp(`Release ${next.replaceAll('.', '\\.')}`));
  const installedAgents = fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8');
  assert.deepEqual(installedAgents.split('\n'), expectedAgents.split('\n'), 'untouched file updated');
  assert.match(installedAgents, /keep the tickets for the current work up to date without asking/);
  const customResult = spawnSync(process.execPath, ['-e', script, old.cli, upgraded.cli], { cwd: customProject, env, encoding: 'utf8' });
  assert.equal(customResult.status, 0, customResult.stdout + customResult.stderr);
  assert.equal(fs.readFileSync(path.join(customProject, 'AGENTS.md'), 'utf8'), customAgents);
  assert.match(customResult.stdout, /AGENTS\.md[\s\S]*review|review[\s\S]*AGENTS\.md/i);
  assert.equal(fs.existsSync(path.join(project, '.cursor')), false, 'excluded harness stays excluded');
  const config = JSON.parse(fs.readFileSync(path.join(project, '.nitm', 'toolkit.json'), 'utf8'));
  assert.deepEqual(config.exclude, ['cursor']);
  assert.equal(fs.readFileSync(path.join(project, '.toolkit-version'), 'utf8').trim(), next);
  const installed = path.join(home, '.nitm', 'engines', next, engine.hostTarget(), hash(upgraded.bytes), 'nitm');
  assert.deepEqual(fs.readFileSync(installed), upgraded.bytes);
  assert.equal(fs.existsSync(path.join(home, '.config', 'opencode')), false);
  assert.ok(result.stdout.indexOf('Roadmap (') >= 0, 'roadmap reported');
  assert.doesNotMatch(result.stdout, /Runtime status|gate closed/);
});
