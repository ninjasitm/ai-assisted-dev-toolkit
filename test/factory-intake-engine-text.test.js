'use strict';

require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = layout => fs.readFileSync(path.join(__dirname, '..', 'src', layout, '.agents/skills/factory/references/engine.md'), 'utf8');

test('Factory engine transition examples use the required evidence and decision shapes', () => {
  const source = read('repo');
  assert.equal(source, read('monorepo'));
  const row = op => source.split('\n').find(line => line.startsWith(`| \`${op}\` |`)) || '';
  assert.match(row('approach'), /`evidence`: `\[ref\]`.*`--kind review --revision <contentDigest>`/);
  assert.match(row('completion'), /`evidence`: `\[ref\]`.*`--kind verification --revision <full HEAD SHA of the build location>`/);
  assert.match(row('completion'), /`documentation`: `\{"status":"updated"\}` or `\{"status":"not_applicable","reason":…\}`/);
  assert.match(row('approver'), /`verdict` `APPROVE` \\\| `ESCALATE`.*`decision`: `\{"kind":"approval","prompt":…\}`/);
});
