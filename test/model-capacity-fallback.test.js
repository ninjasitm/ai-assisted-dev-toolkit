'use strict';

require('./helpers/tmp-clean.js');
// Model capacity fallback guidance in the subagent workflow snippet, for both layouts. Checks that the
// section exists, that the two layouts carry the same text (source parity), and that the rules keep the
// agent fixed, change only the model, bound the attempts, and disclose the switch. It does not compare prose.
// Run with: node --test test/model-capacity-fallback.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LAYOUTS = ['src/repo', 'src/monorepo'];
const REL = '.claude/rules-snippets/subagent-workflow.md';
const HEADING = '## Model Capacity Fallback';

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// The section runs from its heading to the next level-2 heading (or end of file).
function section(content) {
  const start = content.indexOf(HEADING);
  if (start === -1) return '';
  const next = content.indexOf('\n## ', start + HEADING.length);
  return (next === -1 ? content.slice(start) : content.slice(start, next)).trim();
}

for (const layout of LAYOUTS) {
  test(`model fallback: ${layout} subagent-workflow has the capacity fallback section`, () => {
    assert.notEqual(section(read(`${layout}/${REL}`)), '', 'section missing');
  });
}

test('model fallback: both layouts carry the same section text', () => {
  const [repo, monorepo] = LAYOUTS.map((layout) => section(read(`${layout}/${REL}`)));
  assert.equal(repo, monorepo);
});

const RULES = {
  'same agent and task': /keep the agent and task[\s\S]*do not substitute an equivalent agent/i,
  'configured chain once, then the default once, then BLOCKED': /configured chain once, then the tool's default once\. Then report BLOCKED/,
  'no retry, cycle or waiting': /never wait for the reset[\s\S]*Never retry the unavailable model or cycle back/i,
  'no config edits or invented IDs': /Never edit config[\s\S]*do not invent model IDs/,
  'check partial work, one writer, independent review': /Check the partial work[\s\S]*never with two writers[\s\S]*reviewer stays a separate agent from the builder/,
  'models disclosed': /name the models used/,
};

test('model fallback: each rule is present', () => {
  const s = section(read(`src/repo/${REL}`));
  for (const [name, re] of Object.entries(RULES)) assert.match(s, re, name);
  assert.ok(Buffer.byteLength(s) < 1600, 'size ceiling');
});
