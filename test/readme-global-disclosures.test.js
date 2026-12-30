'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

test('Evals documents where exercises run and what they cost', () => {
  // The Evals table moved from the README to the Factory panel guide.
  const guide = fs.readFileSync(path.join(__dirname, '..', 'docs', 'guides', 'panel.md'), 'utf8');
  const row = /^\| Exercises \|.*$/m.exec(guide)?.[0] || '';
  assert.match(row, /Linux or WSL 2.*your own API key.*paid model costs money/i);
});

test('global mode documents project input precedence and its age trade-off', () => {
  assert.match(readme, /project snippet or template[\s\S]*?project copy takes priority[\s\S]*?project copy is older[\s\S]*?update the project copy/i);
});

test('global writes document rechecks, backups and concurrent-editor limits', () => {
  assert.match(readme, /rechecks against the preview before each write and keeps backups/i);
  assert.match(readme, /not atomic against concurrent editors or other tools/i);
});

test('optional rules loader documents duplication and untested model delivery', () => {
  assert.match(readme, /optional global rules loader[\s\S]*?duplicate guidance from retained project rule copies/i);
  assert.match(readme, /delivery of global rules to the model was not live-tested/i);
});
