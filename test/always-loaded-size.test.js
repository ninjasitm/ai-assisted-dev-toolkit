'use strict';

require('./helpers/tmp-clean.js');
// What every agent session loads in an installed project. Move sometimes-needed text to a snippet or
// skill with a "read when" pointer instead of raising a ceiling.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

for (const layout of ['src/repo', 'src/monorepo']) {
  const root = path.join(__dirname, '..', layout);
  const size = (f) => fs.statSync(path.join(root, f)).size;
  const sum = (dir) => fs.readdirSync(path.join(root, dir)).reduce((n, f) => n + size(`${dir}/${f}`), 0);

  test(`${layout}: always-loaded instructions stay small`, () => {
    // repo: 512 bytes above 13 KiB (outside-text rule and review corrections). monorepo: 14.5 KiB, because its
    // AGENTS.md states the full tracker-update rule once (Consent), which the repo copy does too, plus its larger
    // Commands and app tables. No safeguard was dropped to make room.
    const agentsCap = layout === 'src/monorepo' ? 14 * 1024 + 512 : 13 * 1024 + 512;
    assert.ok(size('AGENTS.md') <= agentsCap, 'AGENTS.md');
    assert.ok(size('CLAUDE.md') + sum('.claude/rules') <= 8 * 1024, 'CLAUDE.md and .claude/rules');
    assert.ok(sum('.opencode/rules') <= 10 * 1024, '.opencode/rules');
  });

  test(`${layout}: AGENTS.md says when to read what it no longer carries`, () => {
    const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    for (const f of ['rules-snippets/subagent-workflow.md', 'rules-snippets/outcome-planning.md',
      'rules-snippets/documentation.md', 'prompt-snippets/bootstrap-opencode.md']) {
      assert.ok(agents.includes(`](.claude/${f})`), f);
      assert.ok(fs.existsSync(path.join(root, '.claude', f)), f);
    }
    assert.match(agents, /Clean up temporary artifacts you create/);
    assert.match(agents, /Delete only what you created, by exact path\. Keep deliverables and any evidence you cite/);
    assert.match(agents, /Ask first\*\* before adding or upgrading dependencies/);
    assert.match(agents, /Push, PR creation and deployment each require explicit authorization[^\n]*acceptance alone is not consent/);
    assert.match(agents, /Never silently change\*\* database schemas, API contracts, or auth flows/);
  });
}
