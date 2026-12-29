'use strict';

require('./helpers/tmp-clean.js');
// What the published tarball carries for the Factory app.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('the package carries the Factory app and extension, and no sources, tests or previews', () => {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 120000, shell: process.platform === 'win32' });
  assert.equal(r.status, 0, r.stderr);
  const files = JSON.parse(r.stdout)[0].files.map((f) => f.path);
  assert.deepEqual(files.filter((f) => f.startsWith('extensions/')).sort(), ['package.json', 'panel/app.css', 'panel/build.json', 'panel/icon.svg',
    'panel/index.html', 'panel/main.js', 'service/main.js'].map((f) => `extensions/factory/${f}`));
  assert.ok(files.includes('bin/factory-ui.js'));
  // The panel service and its zip builder need the library independently of the engine.
  assert.deepEqual(files.filter((f) => f.startsWith('internal/')).sort(), [
    'internal/factoryui/web/vendor/LICENSE-mermaid.txt',
    'internal/factoryui/web/vendor/mermaid.tiny.js.gz',
  ]);
  assert.deepEqual(files.filter((f) => /^(test|cmd|release|factory)\/|\.go$|\.test\.js$|preview\.(html|js)$/.test(f)), []);
});
