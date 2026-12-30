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

test('Factory plans expose independently checked record outcomes for confirmation', () => {
  for (const layout of ['repo', 'monorepo']) {
    const dir = path.join(__dirname, '..', 'src', layout, '.agents/skills/factory');
    const file = name => fs.readFileSync(path.join(dir, name), 'utf8');
    assert.match(file('roles/plan.md'), /## Approach\n## Records affected\s+one line per real state or kind of record the change treats: <state, real example if the data has one>: <result>; omit if none\n## Approach note for C/);
    assert.match(file('roles/plan.md'), /Inspect the code and the data it uses\./);
    assert.match(file('roles/plan.md'), /On a plan-only route there is no `spec\.md`/);
    assert.match(file('roles/check.md'), /with its result\. In the plan's `## Records affected`, a missing line, a left-out example the data has or a different result is a blocking finding for the planner, not by itself a user decision\./);
    assert.match(file('references/spec-plan.md'), /plan: approach, every `## Records affected` line, steps,/);
  }
});

test('Factory intake and review rules are present', () => {
  const dir = path.join(__dirname, '..', 'src/repo/.agents/skills/factory');
  const file = name => fs.readFileSync(path.join(dir, name), 'utf8');
  const intake = file('references/intake.md');
  assert.match(intake, /user-visible choice/);
  assert.match(file('roles/check.md'), /\*\*B\*\*.{0,80}`intake\.md`/);
  for (const role of ['check', 'review-code', 'review-security', 'review-ui', 'review-ux']) {
    assert.match(file(`roles/${role}.md`), /without the code fence/, role);
  }
});

test('questions and approval reports have clear, consistent forms in both layouts', () => {
  for (const layout of ['repo', 'monorepo']) {
    const dir = path.join(__dirname, '..', 'src', layout, '.agents/skills');
    const file = name => fs.readFileSync(path.join(dir, name), 'utf8');
    assert.match(file('factory/references/intake.md'), /one decision each, none about technical choices users won't notice/);
    assert.match(file('factory/references/intake.md'), /saying what users get, with a real example; a generic label does not show it/);
    assert.match(file('factory/roles/check.md'), /from code and data, not `intake\.md`/);
    assert.match(file('factory/roles/check.md'), /confirmed decision \(what the user confirmed at the intake gate counts when it was named there\); a generic exclusion or unanswered question is not confirmation/);
    assert.match(file('factory/roles/check.md'), /unresolved choice users would notice, records or not/);
    assert.match(file('factory/references/spec-plan.md'), /ask, one decision per question/);
    assert.match(file('grill-me/SKILL.md'), /each one to the user as its own question/);
    assert.match(file('grill-me/SKILL.md'), /Check real states and records in code and data\..*neither the request nor a documented rule.*naming the state and a real record\. Otherwise ask nothing about it\..*Your default, reused code or a generic exclusion does not settle it\./);
    const fit = fs.readFileSync(path.join(dir, '../../.claude/rules-snippets/fit-review.md'), 'utf8');
    const autonomousFit = file('autonomous-mode/fit-review.md');
    assert.equal(fit, autonomousFit);
    assert.match(fit, /For affected records, inspect code and data independently\. Trace each real state and its planned result to the request, documented rules or confirmed decisions\. An unresolved user-visible difference requires a user decision\./);
    assert.match(file('factory/roles/approve.md'), /first line exactly `VERDICT: APPROVE` or `VERDICT: ESCALATE`/);
    assert.match(file('factory/references/review.md'), /`VERDICT: ESCALATE`/);
    assert.match(file('retro/SKILL.md'), /decision word without `VERDICT:`/);
    assert.match(file('learn/SKILL.md'), /`VERDICT: APPROVE` or `APPROVE`/);
  }
});
