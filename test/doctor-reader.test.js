'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const symlink = require('./helpers/symlink.js');
const os = require('node:os');
const path = require('node:path');
const { createReader } = require('../bin/doctor-reader.js');
const relevance = require('../bin/relevance.js');
const cli = require('../bin/cli.js');

test('bounded reader refuses links, special files, oversize and escaping paths', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-reader-'));
  try {
    fs.writeFileSync(path.join(root, 'small'), 'ok');
    fs.writeFileSync(path.join(root, 'large'), '12345');
    if (!symlink(t, 'small', path.join(root, 'link'))) return;
    if (!symlink(t, root, path.join(root, 'directory-link'), 'junction')) return;
    fs.mkdirSync(path.join(root, 'directory'));
    const reader = createReader(root, { maxBytes: 4 });
    assert.equal(reader.read('small').buf.toString(), 'ok');
    assert.equal(reader.read('missing').kind, 'missing');
    for (const name of ['large', 'link', 'directory-link/small', 'directory', '../small', path.resolve(root, 'small')]) {
      assert.equal(reader.read(name).kind, 'unreadable', name);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('placeholder and wrapper audits mark unsafe reads unchecked', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-audits-'));
  try {
    fs.mkdirSync(path.join(root, '.claude', 'commands'), { recursive: true });
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '{{PROJECT_NAME}}');
    fs.writeFileSync(path.join(root, '.claude', 'commands', 'plan.md'), 'a wrapper larger than the limit');
    const reader = createReader(root, { maxBytes: 16 });
    const unchecked = [];
    assert.deepEqual(cli.scanPlaceholders(root, ['AGENTS.md'], reader, unchecked), ['AGENTS.md']);
    assert.deepEqual(relevance.auditWrappers(root, [{ rel: '.claude/commands/plan.md' }], reader, unchecked), []);
    assert.ok(unchecked.length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
