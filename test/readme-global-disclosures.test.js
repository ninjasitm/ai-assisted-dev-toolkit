'use strict';

require('./helpers/tmp-clean.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');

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
