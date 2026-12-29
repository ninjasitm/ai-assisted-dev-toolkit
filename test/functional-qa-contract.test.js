'use strict';

require('./helpers/tmp-clean.js');
// Functional QA contract. The shared loop (implement.md and its inherited callers) and the Factory gates
// (SKILL.md, the role briefs, and factory/README.md) must state the same rules in both layouts. These checks
// cover the boundary conditions: what blocks acceptance, what stays pending, what is never a signoff, what
// Factory refuses on /factory approve, what counts as stale evidence, and where human answers are kept.
// They check the contract tokens that carry those rules, not every sentence. Every checked section must be
// non-empty, so a renamed heading cannot pass by being absent.
// Run with: node --test test/functional-qa-contract.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LAYOUTS = ['src/repo', 'src/monorepo'];
const FACTORY = (layout) => `${layout}/.agents/skills/factory`;
const IMPLEMENT = (layout) => `${layout}/.claude/prompt-snippets/implement.md`;

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Lines of the section that starts at an exact `## ` heading, up to the next `## ` heading.
function section(content, heading) {
  const lines = content.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

const sharedFiles = (layout) => [
  IMPLEMENT(layout),
  `${layout}/.claude/prompt-snippets/implement-feature.md`,
  `${layout}/.claude/prompt-snippets/implement-fixes.md`,
];

for (const layout of LAYOUTS) {
  test(`functional QA: ${layout} implement.md runs automated checks for every AC and adds human checks only where needed`, () => {
    const body = section(read(IMPLEMENT(layout)), '## Functional QA');
    assert.ok(body.length > 0, 'implement.md must have a "## Functional QA" section');
    for (const label of ['`local`', '`covered`', '`na`', '`human`']) {
      assert.ok(body.includes(label), `label ${label} missing`);
    }
    assert.match(body, /Every AC gets every feasible automated check\. A human check never replaces one\./);
    assert.match(body, /Add a `human` check to an AC when a person must judge it/);
    assert.match(body, /A process that starts, a page that loads, or a passing build is not evidence/);
  });

  test(`functional QA: ${layout} human answers need PASS and an explicit accept for the tested tree`, () => {
    const body = section(read(IMPLEMENT(layout)), '## Functional QA');
    assert.match(body, /needs both a `PASS` result and an explicit `accept` for the tree the handoff named/);
    assert.match(body, /`not run` with `accept` stays pending/);
    assert.match(body, /The absence of an answer is never signoff/);
    assert.match(body, /never signs off for the user/);
    assert.match(body, /QA-<n>: PASS \| FAIL \| not run/);
    assert.match(body, /Acceptance: accept \| reject \| defer/);
  });

  test(`functional QA: ${layout} unavailable evidence and human answers are needs-decision, not a repair loop`, () => {
    const content = read(IMPLEMENT(layout));
    assert.doesNotMatch(content, /An unmet requirement, a failing check, or a `not verified` result always loops back to repair/,
      'the unconditional repair rule must be gone');
    assert.match(content, /A `not verified` result loops back to repair only when the missing piece is code or test work the builder can do/);
    assert.match(content, /\*\*Needs user decision \(exit for the affected work\):\*\*[^\n]*awaiting human QA/);
    assert.ok(content.includes('NOT ACCEPTED: needs decision'), 'the existing needs-decision label must be reused');
    assert.doesNotMatch(content, /Pending human QA \(exit/, 'no new exit may be added');
    assert.doesNotMatch(content, /NOT ACCEPTED: awaiting human QA/, 'no new exit label may be added');
  });

  test(`functional QA: ${layout} safety is stated for local processes the agent started`, () => {
    const body = section(read(IMPLEMENT(layout)), '## Functional QA');
    assert.match(body, /Start only the local processes a check needs/);
    assert.match(body, /Stop the ones the agent started/);
    assert.match(body, /leave existing servers running/);
    assert.doesNotMatch(body, /Start only the processes the agent started/);
  });

  test(`functional QA: ${layout} inherited feature and fix callers still reach the shared exits`, () => {
    for (const rel of sharedFiles(layout).slice(1)) {
      assert.doesNotMatch(read(rel), /NOT ACCEPTED: awaiting human QA/, `${rel} must not enumerate a new exit`);
    }
    assert.match(read(`${layout}/.claude/prompt-snippets/implement-fixes.md`), /NOT ACCEPTED: needs decision/);
  });

  test(`functional QA: ${layout} README states the human gate and keeps the checklist non-gating`, () => {
    const readme = read(`${layout}/factory/README.md`);
    const qa = section(readme, '## Functional QA (`qa.md`)');
    assert.ok(qa.length > 0, 'README must have a "## Functional QA (`qa.md`)" section');
    assert.match(qa, /The job waits at `awaiting-human`, even in `auto`/);
    assert.match(qa, /Optional checks\*\* are listed as limitations\. They never block/);
    assert.match(qa, /saves your answer in `build.md`/);
    assert.doesNotMatch(readme, /human-qa-/);
  });
}
