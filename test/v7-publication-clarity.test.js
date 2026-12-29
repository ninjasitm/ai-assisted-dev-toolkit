'use strict';

require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (layout, file) => {
  const source = fs.readFileSync(path.join(root, 'src', layout, file), 'utf8');
  return file === '.opencode/opencode.jsonc'
    ? JSON.parse(source.replace(/^\s*\/\/.*$/gm, '')).commands['nitm:factory'].template
    : source;
};
const LAYOUTS = ['repo', 'monorepo'];

// Files whose content must be identical across both layouts.
const SHARED = [
  '.agents/skills/factory/SKILL.md',
  '.agents/skills/factory/references/merge.md',
  '.agents/skills/factory/references/rework-approve.md',
  '.agents/skills/factory/references/preview-merge.md',
  '.agents/skills/factory/references/build-review.md',
  '.agents/skills/factory/references/engine.md',
  '.agents/skills/factory/references/housekeeping.md',
  '.agents/skills/factory/references/job-state.md',
  '.claude/commands/nitm/factory.md',
  '.cursor/commands/nitm-factory.md',
  '.opencode/opencode.jsonc',
  '.github/prompts/nitm-factory.prompt.md',
  '.claude/prompt-snippets/factory.md',
];

for (const file of SHARED) {
}

for (const layout of LAYOUTS) {
  test(`${layout}: forge merge human gate names the protected live-grant exception`, () => {
    const readme = read(layout, 'factory/README.md');
    assert.match(readme, /the forge merge stays yours unless you decide otherwise: a protected host with a live grant, or `nitm factory merge` on your decision\)/);
    assert.match(readme, /\(the forge merge stays yours unless you decide otherwise, as in the setting table\)\./);
  });

  test(`${layout}: preview pass is a QA pass and never grants job acceptance`, () => {
    const preview = read(layout, '.agents/skills/factory/references/preview-merge.md');
    assert.match(preview, /never acceptance/);
    assert.doesNotMatch(preview, /explicit acceptance of the tested commit/);
    assert.doesNotMatch(preview, /refuse acceptance/);
    assert.doesNotMatch(preview, /writing the acceptance block/);
  });

  test(`${layout}: factory README separates publication from acceptance`, () => {
    const readme = read(layout, 'factory/README.md');
    assert.match(readme, /It never records acceptance, which you give separately/);
    assert.match(readme, /Only your explicit acceptance decision accepts it, given separately from `\/nitm:factory approve`/);
    assert.match(readme, /It records the merge, not your acceptance/);
    assert.match(readme, /a QA `accept` is a check result for that commit, not job acceptance/);
    assert.doesNotMatch(readme, /Approve pushes `factory\/<id>`/);
    assert.doesNotMatch(readme, /approve opens the request without a pause/);
  });

}

// Recurrence guard: wording that treated a QA pass, a preview pass or approve as acceptance.
const FORBIDDEN_ACCEPTANCE = [
  'marks the job accepted',
  'accepts the existing merge',
  'explicit acceptance of the tested commit',
  'refuse acceptance',
  'writing the acceptance block',
  'is also the operator\'s acceptance',
  'a qualifying preview pass, or',
  'finishing a forge-merged request',
  'opened only on `/factory approve`',
  'opened only on `/nitm:factory approve`',
  'authoritative for the handoff and for acceptance',
  'own its merge, acceptance and cleanup',
  'forge merge stays human)',
  'forge merge stays yours)',
  'forge merge stays the human gate.',
  'Privileged publication** is every push, forge request creation or update, forge merge and deployment',
];

function factoryScanFiles(layout) {
  const refDir = path.join(root, 'src', layout, '.agents/skills/factory/references');
  const refs = fs.readdirSync(refDir).filter(f => f.endsWith('.md')).map(f => `.agents/skills/factory/references/${f}`);
  return [
    ...refs,
    '.agents/skills/factory/SKILL.md',
    'factory/README.md',
    '.claude/commands/nitm/factory.md',
    '.cursor/commands/nitm-factory.md',
    '.opencode/opencode.jsonc',
    '.github/prompts/nitm-factory.prompt.md',
    '.claude/prompt-snippets/factory.md',
  ];
}

for (const layout of LAYOUTS) {
  test(`${layout}: no Factory file treats a QA pass, preview pass or approve as acceptance`, () => {
    for (const file of factoryScanFiles(layout)) {
      const text = read(layout, file);
      for (const phrase of FORBIDDEN_ACCEPTANCE) assert.ok(!text.includes(phrase), `${file} contains "${phrase}"`);
    }
  });

}

test('root README: retro runs only after recorded acceptance', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /`--retro` runs only after the operator's explicit acceptance is recorded, never after an approver decision;/);
  assert.doesNotMatch(readme, /runs at an acceptance decision before routing/);
});
