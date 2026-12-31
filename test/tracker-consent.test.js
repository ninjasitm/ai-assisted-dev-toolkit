'use strict';
require('./helpers/tmp-clean.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
for (const tree of ['repo', 'monorepo']) test(`${tree}: tracker consent is separate from publication`, () => {
  const root = path.join(__dirname, '..', 'src', tree);
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  for (const file of walk(root).filter(f => /\.(md|mdc)$/.test(f))) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /push[^.\n]*PR creation[^.\n]*deployment[^.\n]*tracker writes/i, file);
  }
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.match(agents, /comment on or change the status of only the tickets covering the current work without asking/);
  assert.match(agents, /comment on partial progress/);
  assert.match(agents, /all the ticket.s tasks/);
  const tracking = fs.readFileSync(path.join(root, ".agents/skills/factory/references/tracking.md"), "utf8");
  assert.match(tracking, /all the ticket.s tasks/);
  assert.doesNotMatch(tracking, /Move parent and subtasks to/);
  const merge = fs.readFileSync(path.join(root, ".agents/skills/factory/references/merge.md"), "utf8");
  assert.match(merge, /Update existing tickets now per \[tracking\]\(tracking.md\)/);
  const readme = fs.readFileSync(path.join(root, "factory/README.md"), "utf8");
  assert.doesNotMatch(readme, /(?:tickets to Done|move together|tickets stay In Review)/i);
  for (const name of ["implement-feature", "implement-fixes"]) {
    const text = fs.readFileSync(path.join(root, `.claude/prompt-snippets/${name}.md`), "utf8");
    assert.doesNotMatch(text, /acceptance alone is not consent unless/);
  }
  assert.match(agents, /definition of done/i);
  assert.match(agents, /customer or payment IDs/);
});
