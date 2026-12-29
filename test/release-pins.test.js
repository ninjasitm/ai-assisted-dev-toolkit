'use strict';

require('./helpers/tmp-clean.js');
// One script sets every shipped version pin, and a prerelease such as 7.0.0-rc.1 works like its release.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
require('./helpers/no-real-hosts.js');
const cli = require('../bin/cli.js');

const ROOT = path.join(__dirname, '..');
const PKG = require('../package.json');
const RC = '99.1.0-rc.1';
const FILES = ['package.json', 'extensions/factory/package.json', 'plugins/nitm-setup/plugin.json',
  'plugins/nitm-setup/.claude-plugin/plugin.json', '.antigravity-plugin/plugin.json',
  'plugins/nitm-setup/skills/nitm-project-setup/SKILL.md', 'README.md', 'INSTALL.md'];
const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');

function copy(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm pins '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of [...FILES, 'scripts/set-version.js']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(root, file));
  }
  return root;
}
const script = (root, ...args) => spawnSync(process.execPath, [path.join(root, 'scripts/set-version.js'), ...args], { encoding: 'utf8' });

test('every shipped pin in this tree agrees', () => {
  const r = script(ROOT, '--check');
  assert.equal(r.status, 0, r.stderr);
});

test('one value sets every pin, to a prerelease and back', (t) => {
  const root = copy(t);
  assert.equal(script(root, RC).status, 0);
  assert.equal(script(root, '--check').status, 0);
  for (const file of FILES.slice(0, 5)) assert.equal(JSON.parse(read(root, file)).version, RC, file);
  const skill = read(root, FILES[5]);
  assert.ok(skill.includes(`${PKG.name}@${RC}`) && skill.includes(`${PKG.name}-${RC}.tgz`));
  assert.ok(!skill.includes(PKG.version));
  assert.ok(!new RegExp(`${PKG.name}@\\d`).test(read(root, 'README.md').replaceAll(`${PKG.name}@${RC}`, '')));
  assert.equal(script(root, PKG.version).status, 0);
  for (const file of FILES) assert.equal(read(root, file), read(ROOT, file), file);
});

test('--check names each file that disagrees', (t) => {
  for (const file of FILES.slice(0, 7)) {
    const root = copy(t);
    const pin = file.endsWith('.md') && !file.endsWith('SKILL.md') ? `${PKG.name}@` : '';
    fs.writeFileSync(path.join(root, file), read(root, file).replace(`${pin}${PKG.version}`, `${pin}1.2.3`));
    if (file === 'package.json') {
      assert.equal(script(root, '--check').status, 1, file);
      continue;
    }
    const r = script(root, '--check');
    assert.equal(r.status, 1, file);
    assert.ok(r.stderr.includes(file), `${file}: ${r.stderr}`);
  }
});

test('a value that is not an exact version changes nothing', (t) => {
  const root = copy(t);
  for (const bad of ['latest', '^7.0.0', 'v7.0.0', '7.0', '7.0.0+build', '7.0.0-rc.1.tgz ', '']) {
    assert.equal(script(root, bad).status, 1, bad);
  }
  for (const file of FILES) assert.equal(read(root, file), read(ROOT, file), file);
});

test('upgrade accepts a prerelease of the minimum release, and orders it below the release', () => {
  assert.ok(cli.compareVersions('7.0.0-rc.1', '7.0.0') < 0);
  assert.ok(cli.compareVersions('7.0.0-rc.1', '7.0.0-rc.2') < 0);
  assert.equal(cli.resolveUpgradeVersion('7.0.0-rc.1', () => '7.0.0-rc.1\n'), '7.0.0-rc.1');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-rc-'));
  try {
    let spawned;
    const spawn = (command, args) => { spawned = args; return { status: 0 }; };
    const upgrade = (version) => cli.cmdUpgrade(dir, { _: ['upgrade', version] }, { npmView: () => `${version}\n`, spawn });
    upgrade('7.0.0-rc.1');
    assert.ok(spawned.join(' ').includes(`${PKG.name}@7.0.0-rc.1`), String(spawned));
    assert.throws(() => upgrade('6.9.0'), /or later/);
    assert.throws(() => upgrade('6.9.0-rc.1'), /or later/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unpinned upgrade refuses a prerelease tagged latest; an explicit pin is allowed', () => {
  assert.throws(() => cli.resolveUpgradeVersion(undefined, () => '7.1.0-rc.1\n'), /prerelease.*upgrade 7\.1\.0-rc\.1/);
  assert.equal(cli.resolveUpgradeVersion('7.1.0-rc.1', () => '7.1.0-rc.1\n'), '7.1.0-rc.1');
});

test('numeric prerelease identifiers of any length keep their order', () => {
  assert.ok(cli.compareVersions('7.0.0-rc.9007199254740992', '7.0.0-rc.9007199254740993') < 0);
  assert.ok(cli.compareVersions('7.0.0-rc.10000000000000000000', '7.0.0-rc.9999999999999999999') > 0);
});

test('the bootstrap guides do not treat a prerelease as older than its release', () => {
  for (const layout of ['repo', 'monorepo']) {
    for (const name of ['bootstrap.md', 'bootstrap-patch.md', 'bootstrap-upgrade.md']) {
      const file = `src/${layout}/.claude/prompt-snippets/${name}`;
      assert.match(read(ROOT, file), /A prerelease counts as its release/, file);
    }
  }
});
