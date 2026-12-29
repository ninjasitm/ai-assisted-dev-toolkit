'use strict';

require('./helpers/tmp-clean.js');
// The per-project DEPLOY.md: both layouts ship the same text, no placeholder, and autonomous runs ask by default.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (layout) => fs.readFileSync(path.join(ROOT, 'src', layout, 'DEPLOY.md'), 'utf8');

test('deployment rule: both layouts ship the same text', () => {
  assert.equal(read('repo'), read('monorepo'));
});

test('deployment rule: no placeholder ships', () => {
  assert.doesNotMatch(read('repo'), /\{\{|\{ \{/);
});

test('deployment rule: each environment names every required line the engine reads', () => {
  const required = ['Deploys', 'Starts when', 'First', 'Checks before', 'Proof', 'Ask first', 'In autonomous runs', 'Source'];
  for (const environment of ['Staging', 'Production']) {
    const section = read('repo').split(`## ${environment}\n`)[1].split('\n## ')[0];
    for (const label of required) assert.match(section, new RegExp(`^- \\*\\*${label}:\\*\\* `, 'm'), `${environment}: ${label}`);
  }
});

test('deployment rule: each environment ships an "If it fails" line for the agent to fill', () => {
  assert.equal(read('repo').split('\n').filter((line) => line.startsWith('- **If it fails:**')).length, 2);
});

test('deployment rule: each environment asks in autonomous runs by default', () => {
  const lines = read('repo').split('\n').filter((line) => line.startsWith('- **In autonomous runs:**'));
  assert.equal(lines.length, 2);
  for (const line of lines) assert.equal(line, '- **In autonomous runs:** ask');
});
