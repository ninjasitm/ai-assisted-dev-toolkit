'use strict';

require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (layout, file) => fs.readFileSync(path.join(__dirname, '..', 'src', layout, file), 'utf8');

for (const layout of ['repo', 'monorepo']) {
  test(`${layout}: routing, artifacts and pending reconciliation remain explicit`, () => {
    const rule = read(layout, '.claude/rules-snippets/outcome-planning.md') + read(layout, '.claude/rules-snippets/roadmap-tracking.md');
    for (const phrase of [
      'the first that applies wins', 'supplied-only executable task', 'single phase', 'one or two steps',
      '100,000 tokens', 'multi-phase work never qualifies', 'Ignore stale Specs',
      'human confirmations remain mandatory', '`/nitm:plan` is artifact-only',
      'O → G → US → FR → AC → evidence', 'durable, idempotent pending reconciliation',
      'must not independently block authorized PRs or deployment',
      'never a separate requirements source', 'not tracker completion',
      'tracker owns native identity', 'Preview is not authorization',
      'tracker preview` is a preview, not a remote synchronization service',
      'only after explicit operator acceptance',
    ]) assert.ok(rule.toLowerCase().includes(phrase.toLowerCase()), phrase);
    const prd = read(layout, 'templates/prd.template.md');
    assert.match(prd, /^### US-1 /m);
    assert.match(prd, /Roadmap initiative: I-1/);
    assert.doesNotMatch(prd, /^Roadmap initiative:/m);
    assert.match(prd, /do not duplicate roadmap delivery status/);
    const fit = read(layout, '.claude/rules-snippets/fit-review.md');
    assert.match(fit, /exact subject revision and dependent input revisions/);
    assert.match(fit, /fresh independent reviewer/);
  });
}

test('portable updated skills and shared contract are identical', () => {
  for (const file of ['.claude/rules-snippets/outcome-planning.md', '.claude/rules-snippets/roadmap-tracking.md', ...['grill-me', 'retro', 'issue-tracker'].map(s => `.agents/skills/${s}/SKILL.md`)]) {
    assert.equal(read('repo', file), read('monorepo', file), file);
  }
});
