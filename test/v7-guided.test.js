'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// The guided installer: questions in a terminal, --apply, and what every run ends with.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const guided = require('../bin/guided.js');
const cli = require('../bin/cli.js');
const { fixture, inTerminal, SPEC } = require('./helpers/guided-fixture.js');

test('the question helper: one line per question, default no, closed input is no', (t) => {
  const saved = { ...guided.io };
  t.after(() => Object.assign(guided.io, saved));
  const chunks = ['y\nn\n', 'ye', 's\n'];
  let out = '';
  Object.assign(guided.io, { read: () => chunks.shift() || '', write: (text) => { out += text; } });
  assert.equal(guided.yes('One?'), true);
  assert.equal(guided.yes('Two?'), false);
  assert.equal(guided.yes('Three?'), true);
  assert.equal(guided.yes('Four?'), false);
  assert.match(out, /One\? \[y\/N\] /);
});

test('guided only in a terminal with no --dry-run, --expect or --apply', (t) => {
  const saved = { ...guided.io };
  t.after(() => Object.assign(guided.io, saved));
  guided.io.isatty = () => true;
  assert.equal(guided.guided({}), true);
  for (const flags of [{ dryRun: true }, { expect: 'x' }, { apply: true }]) assert.equal(guided.guided(flags), false);
  guided.io.isatty = (fd) => fd === 0;
  assert.equal(guided.guided({}), false);
});

test('--apply and -y are install, patch and upgrade flags, never with --dry-run', (t) => {
  assert.equal(cli.parseFlags(['patch', '--apply']).apply, true);
  assert.equal(cli.parseFlags(['patch', '-y']).apply, true);
  const f = fixture(t);
  for (const command of ['install', 'patch', 'upgrade']) {
    const r = f.cli([command, '--apply', '--dry-run']);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /--apply cannot be combined with --dry-run\. Nothing was written\./);
  }
  const other = f.cli(['doctor', '--apply']);
  assert.equal(other.status, 1, other.out);
  assert.match(other.out, /--apply is only for install, patch and upgrade/);
  assert.deepEqual(fs.readdirSync(f.project), []);
});

test('--apply --setup-plugin is consent to that change; without either it is still refused', (t) => {
  for (const command of ['install', 'patch']) {
    const f = fixture(t);
    const refused = f.cli([command, '--setup-plugin', 'project']);
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /run the same command with --dry-run/);
    assert.deepEqual(fs.readdirSync(f.project), []);
    const applied = inTerminal(f, [command, '-y', '--setup-plugin', 'project'], '');
    assert.equal(applied.status, 0, applied.out);
    assert.ok(!applied.out.includes('[y/N]'), applied.out);
    assert.ok(f.read('.opencode/opencode.jsonc').includes(SPEC));
  }
});

test('--apply with --expect still needs the matching token', (t) => {
  const f = fixture(t);
  const bad = f.cli(['patch', '--apply', '--expect', '0'.repeat(64)]);
  assert.equal(bad.status, 1, bad.out);
  assert.match(bad.out, /Review token does not match/);
  assert.deepEqual(fs.readdirSync(f.project), []);
});

test('upgrade passes --apply to releases that know it', () => {
  assert.ok(cli.upgradeArgs({ apply: true }, '7.0.0').includes('--apply'));
  assert.ok(!cli.upgradeArgs({ apply: true }, '7.0.0-rc.1').includes('--apply'));
  assert.ok(!cli.upgradeArgs({}, '7.0.0').includes('--apply'));
});
