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

test('Factory intake and review rules are present', () => {
  const dir = path.join(__dirname, '..', 'src/repo/.agents/skills/factory');
  const file = name => fs.readFileSync(path.join(dir, name), 'utf8');
  const intake = file('references/intake.md');
  assert.match(intake, /options.{0,50}different results.{0,20}ask/);
  assert.match(intake, /user-visible choice/);
  assert.match(file('roles/check.md'), /\*\*B\*\*.{0,80}`intake\.md`/);
  for (const role of ['check', 'review-code', 'review-security', 'review-ui', 'review-ux']) {
    assert.match(file(`roles/${role}.md`), /without the code fence/, role);
  }
});
