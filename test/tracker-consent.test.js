'use strict';
require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const trees = ['repo', 'monorepo'];
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

// Routine ticket updates are their own rule: no shipped file may put tracker writes in the same
// authorization sentence as push, PR creation or deployment again.
test('no shipped instruction lists tracker writes with push, PR creation or deployment', () => {
  for (const tree of trees) {
    for (const file of walk(path.join(__dirname, '..', 'src', tree)).filter((f) => /\.(md|mdc)$/.test(f))) {
      const text = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(text, /push[^.\n]*PR creation[^.\n]*deployment[^.\n]*tracker writes/i, file);
      assert.doesNotMatch(text, /tracker writes? (?:each )?require/i, file);
    }
  }
});

const TRACKER = /^  \*\*Tickets\*\*: in the tracker named in AGENTS\.md, keep the tickets for the current work up to date without asking\./m;

for (const tree of trees) test(`${tree}: the full ticket rule is stated once in Consent`, () => {
  const agents = read('src', tree, 'AGENTS.md');
  assert.match(agents, TRACKER);
  const line = agents.split('\n').find((l) => l.startsWith('  **Tickets**: '));
  assert.match(line, /In the same turn that work starts, merges, is released or gets blocked, change the status or comment; comment on partial progress too\. Touch only those tickets\./);
  assert.match(line, /comment on partial progress/);
  assert.match(line, /Done requires all the ticket.s tasks and the project.s definition of done; a development-branch merge is not a release/);
  assert.match(line, /If done is undefined, leave the last clear state and say so/);
  assert.match(line, /Ask before creating follow-ups \(autonomous runs may create and report them\)/);
  assert.match(line, /plan breakdowns require the exact preview and consent/);
  assert.match(line, /deleting or reassigning tickets, or editing unrelated ones/);
  assert.match(line, /Exclude secrets, personal data and customer or payment IDs/);
  assert.match(line, /Stricter project rules and a user.s .leave the tickets alone. win/);
  assert.match(line, /If an update is forbidden or fails, say so and ask; failure never blocks work/);
  assert.match(agents, /Push, PR creation and deployment each require explicit authorization[^\n]*acceptance alone is not consent/);
  const conduct = read('src', tree, '.claude', 'rules-snippets', 'agent-conduct.md');
  assert.match(conduct, /Tracker updates follow the Consent rule in AGENTS\.md/);
  assert.doesNotMatch(conduct, /definition of done/, 'agent-conduct must not carry a second copy');
  assert.match(conduct, /Push, PR creation, merging a PR and deployment each require/);
});

test('both trees carry the same tracker paragraph', () => {
  const pick = (tree) => read('src', tree, 'AGENTS.md').split('\n').find((l) => l.startsWith('  **Tickets**: '));
  assert.ok(pick('repo'));
  assert.equal(pick('repo'), pick('monorepo'));
});

test('tracking, merge and README say ticket updates now, Done only on the project definition', () => {
  for (const tree of trees) {
    const root = path.join('src', tree);
    const tracking = read(root, '.agents', 'skills', 'factory', 'references', 'tracking.md');
    assert.match(tracking, /all the ticket.s tasks/);
    assert.doesNotMatch(tracking, /Move parent and subtasks to/);
    const merge = read(root, '.agents', 'skills', 'factory', 'references', 'merge.md');
    assert.match(merge, /Update existing tickets now per \[tracking\]\(tracking.md\)/);
    assert.doesNotMatch(merge, /after the merge, when the user says/);
    const readme = read(root, 'factory', 'README.md');
    assert.doesNotMatch(readme, /(?:tickets to Done|move together|tickets stay In Review)/i);
  }
  for (const name of ['implement-feature', 'implement-fixes']) {
    assert.doesNotMatch(read('src', 'repo', '.claude', 'prompt-snippets', `${name}.md`), /acceptance alone is not consent unless/);
  }
});
