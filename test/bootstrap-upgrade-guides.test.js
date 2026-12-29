'use strict';

require('./helpers/tmp-clean.js');
// The two upgrade-only guides: identical in both layouts, and their rules stay in place. Text only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const GUIDES = ['bootstrap-skill-compression.md', 'bootstrap-upgrade-review.md'];
const read = (layout, name) => fs.readFileSync(path.join(ROOT, 'src', layout, '.claude', 'prompt-snippets', name), 'utf8');

test('both layouts ship identical upgrade guides', () => {
  for (const name of GUIDES) assert.equal(read('repo', name), read('monorepo', name), name);
});

for (const name of GUIDES) {
  test(`${name}: nothing is written before approval; backups never overwrite`, () => {
    const text = read('repo', name);
    assert.match(text, /\.nitm\/backups\//);
    assert.match(text, /never over an existing backup/);
    assert.match(text, /stop for that (?:skill|file) and ask/);
    assert.match(text, /Nothing is written before|only approved/);
  });

  test(`${name}: no per-item questions by default; one overview answer; one by one on request`, () => {
    const text = read('repo', name);
    assert.match(text, /one answer for all/);
    assert.match(text, /held back/);
    if (name === 'bootstrap-skill-compression.md') assert.match(text, /one by one if the user asks|one follow-up answer/);
    assert.doesNotMatch(text, /Offer, once/);
  });

  test(`${name}: settings values in the wrong place are shown with a fix, not copied`, () => {
    assert.match(read('repo', name), /Never copy such text|never copied/);
  });
}

test('skill guide: the new release is the base, and only the user\'s own changes carry over', () => {
  const text = read('repo', 'bootstrap-skill-compression.md');
  assert.match(text, /the new release's skill is the base/);
  assert.match(text, /Carry over only the lines the user added or changed/);
  assert.match(text, /Lines the base lacks are old toolkit text, not the user's/);
  assert.match(text, /a `references\/` file/);
});

test('skill guide: kinds, marker versions and unknown origin are defined', () => {
  const text = read('repo', 'bootstrap-skill-compression.md');
  assert.match(text, /`user-owned`: the name is not a toolkit skill/);
  assert.match(text, /lowest published version above it/);
  assert.match(text, /origin is unknown/);
});

test('skill guide: removed examples and diagrams are named, and small savings are skipped', () => {
  const text = read('repo', 'bootstrap-skill-compression.md');
  assert.match(text, /A dropped example or diagram is a removal/);
  assert.match(text, /every removed rule, safeguard, example, diagram or table/);
  assert.match(text, /saves under 20% of its words/);
});

test('review guide: the command drafts the merges; one summary, one answer, writes only with its token', () => {
  const text = read('repo', 'bootstrap-upgrade-review.md');
  assert.match(text, /node "\$SOURCE_ROOT\/bin\/cli\.js" upgrade-review/);
  assert.match(text, /changes nothing in the project/);
  assert.match(text, /resolve conflict markers only in the listed drafts/i);
  assert.match(text, /fill them in the draft from the project's files/);
  assert.match(text, /can't be found are asked with the one approval question/);
  assert.match(text, /a fresh read-only agent reads every diff/i);
  assert.match(text, /Approval also keeps the "Kept, not reviewed" files: pass `--keep` for each/);
  assert.match(text, /with `--repo` or `--monorepo`\. Exit 1 with a list of drafts is normal/);
  assert.match(text, /show the printed summary unchanged/i);
  assert.match(text, /`--expect <token>`, `--skip-path` for held files and `--keep` for declined ones/);
  assert.match(text, /`stillShipped: false`/);
  assert.doesNotMatch(text, /group summaries/);
});

test('bootstrap.md routes the upgrade review from its table', () => {
  for (const layout of ['repo', 'monorepo']) {
    const text = read(layout, 'bootstrap.md');
    assert.match(text, /^\| `\.nitm\/UPGRADE-REVIEW\.md` exists \| `bootstrap-upgrade-review\.md`, after Step 6 and before the Step 7 report \| required; don't hand-merge its files earlier \|$/m);
    assert.doesNotMatch(text, /After upgrading from before 7\.0\.0:/);
  }
});
