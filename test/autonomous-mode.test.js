'use strict';

require('./helpers/tmp-clean.js');
// Static contract checks for the autonomous-mode skill and its wiring into /implement and /implement-feature.
// They read template text only: they show activation (trivial single task, multiple tasks, accepted input),
// gate placement and checkpoint positions, calling-flow authority, the canonical blocker classes, stable Oracle
// keys, parking, gated completion, both entry boundaries, mirror parity, and link integrity. They also check
// that no task, plan, or spec file is created. They do not prove runtime behavior.
// Run with: node --test test/autonomous-mode.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LAYOUTS = ['src/repo', 'src/monorepo'];
const SKILL = '.agents/skills/autonomous-mode/SKILL.md';
const IMPLEMENT = '.claude/prompt-snippets/implement.md';
const FEATURE = '.claude/prompt-snippets/implement-feature.md';
const SUBAGENT = '.claude/rules-snippets/subagent-workflow.md';

const read = (layout, file) => fs.readFileSync(path.join(ROOT, layout, file), 'utf8');

// Relative markdown links in a file, resolved against that file's directory.
function localLinks(layout, file) {
  const dir = path.dirname(path.join(ROOT, layout, file));
  return [...read(layout, file).matchAll(/\]\(((?:\.\.?\/)?[a-zA-Z0-9_.\/-]+\.md)(#[^)]*)?\)/g)]
    .map((m) => ({ target: m[1], anchor: m[2] || '', resolved: path.resolve(dir, m[1]) }));
}

// Mirror: the skill is identical in both layouts.
test('autonomous-mode: SKILL.md is identical in src/repo and src/monorepo', () => {
  assert.equal(read('src/repo', SKILL), read('src/monorepo', SKILL), 'autonomous-mode differs between layouts');
});

test('autonomous-mode: SKILL.md has the skill frontmatter with name autonomous-mode', () => {
  assert.match(read('src/repo', SKILL), /^---\nname: autonomous-mode\ndescription: .+\n---\n/);
});

for (const layout of LAYOUTS) {
  const text = read(layout, SKILL);

  // One short check per rule that must survive an edit. Not a prose pin.
  const RULES = {
    'loads only with an accepted source': /only when an accepted source exists[\s\S]*supplied authorized task[\s\S]*authorized feature or task list[\s\S]*no plan required[\s\S]*human confirmation gate/,
    'trivial task loads at first blocker': /do not load this skill up front\. Load this skill at the first blocker/,
    'C, D and post-build checks still gate': /check C still gates.*review D still gates.*post-build fit check/,
    'no approval, scope or checkpoint waiver': /grants no approval, scope or checkpoint waiver.*not widen the calling flow's permissions/,
    'lawful writes only, no new files or fields': /Do not create plan, spec or task files, and do not add record fields/,
    'commands are never guessed': /Invent no command\./,
    'implement keeps the supplied-task exception': /\/nitm:implement`:\*\* the supplied task is the authority[\s\S]*only supplied-only work without an accepted spec or plan skips them/,
    'implement-feature keeps D and code review': /code review always runs/,
    'Factory never confirms gates': /never confirms a spec or plan gate.*APPROVAL_MODE=human/,
    'grill-me is pre-approval': /`grill-me` is pre-approval.*not run during execution/,
    'eligibility and serial fallback': /dependencies are accepted.*writable scope is disjoint.*undeclared write set runs serially/,
    'park the smallest closure': /Park only a blocked unit and its transitive dependents/,
    'five blocker classes': /\*\*Technical-unknown\*\*[\s\S]*\*\*Requirement meaning\*\*[\s\S]*\*\*Role or permission\*\*[\s\S]*\*\*Undefined check command\*\*[\s\S]*\*\*Human approval or decision\*\*/,
    'human wins a mixed class': /fits a human and a technical class is human/,
    'Oracle once per stable key': /Stable key.*not the global commit[\s\S]*Never consult the same key twice/,
    'Oracle guidance is not authority': /Guidance is not authority: Oracle cannot change goals, scope, plan, criteria or checks, or approve/,
    'parking record': /existing progress record, or the conversation; add no file or schema[\s\S]*resume trigger[\s\S]*never drop one silently/,
    'not done while parked': /not completed, ready or merged[\s\S]*not DONE while one is parked/,
    'one turn state': /exactly one state from the subagent workflow, Turn Completion and Waiting/,
    'global gate': /Global gate exception[\s\S]*stops dependent work immediately[\s\S]*Keep running units that do not depend on it/,
    'hard rules': /Never delegate a human-only item[\s\S]*Never commit, stage or push beyond[\s\S]*Never weaken a check[\s\S]*Mandatory gates are never skipped/,
  };
  test(`autonomous-mode: ${layout} keeps each rule and stays small`, () => {
    for (const [name, re] of Object.entries(RULES)) assert.match(text, re, name);
    assert.ok(Buffer.byteLength(text) < 7500, 'size ceiling');
    const subagent = read(layout, SUBAGENT);
    assert.match(subagent, /^## Autonomous Execution and Blockers$/m);
    assert.match(subagent, /^## Turn Completion and Waiting$/m);
  });

  test(`autonomous-mode: ${layout} every relative link in the skill resolves`, () => {
    const links = localLinks(layout, SKILL);
    assert.ok(links.length >= 2, 'expected bundled fit-review and subagent-workflow links');
    for (const link of links) {
      assert.ok(fs.existsSync(link.resolved), `broken link: ${link.target}`);
    }
  });
}

// Wiring: each feature snippet links the skill and states its boundary inside the flow.
for (const layout of LAYOUTS) {

  test(`autonomous-mode: ${layout} implement.md still names no spec or plan file`, () => {
    assert.doesNotMatch(read(layout, IMPLEMENT), /\b(spec|plan)\.md\b/);
  });
}

test('autonomous-mode: the wiring lines are identical across layouts for implement and implement-feature', () => {
  const lines = (layout, file, token) => read(layout, file).split('\n').filter((l) => l.includes(token));
  for (const token of ['`autonomous-mode` skill', 'Autonomous mode: start aggregate review']) {
    for (const file of [IMPLEMENT, FEATURE]) {
      assert.deepEqual(lines('src/monorepo', file, token), lines('src/repo', file, token),
        `${file} differs for "${token}"`);
    }
  }
});
