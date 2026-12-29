'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const inventory = require('../bin/global-inventory.json');
const relevance = require('../bin/relevance');
const root = path.join(__dirname, '..');
const expected = {
  agents: ['api-specialist','documenter','feature-builder','green','implementer','planner','red','refactor','researcher','reviewer','tdd'],
  commands: ['autonomously','factory','implement','specify','tasks','review-pr','review-staged','ponytail','ponytail-audit','ponytail-debt','ponytail-review'],
  rules: ['agent-conduct','logging-comments','ponytail','subagent-workflow'],
};
const project = {
  agents: ['admin-portal','backend-architect','frontend-developer'],
  commands: ['bootstrap','bootstrap-patch','bootstrap-upgrade','assign-tasks','release-notes','commit-push','implement-feature','implement-fixes','plan','review','create-skill','constitution','playwright-test'],
  rules: ['api-server','coding-standards','component-structure','core-libraries','environment-tooling','logging','project-context','server-client-separation','testing-quality','version-control','what-to-avoid','prisma-migrations','ui-accessibility'],
};
const sorted = a => [...a].sort();
const config = tree => JSON.parse(fs.readFileSync(path.join(root, 'src', tree, '.opencode/opencode.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
test('settings inventory exactly matches FR-33 and both trees', () => {
  for (const kind of Object.keys(expected)) {
    assert.deepEqual(sorted(inventory.settings.global[kind]), sorted(expected[kind]));
    assert.deepEqual(sorted(inventory.settings.project[kind]), sorted(project[kind]));
    for (const tree of ['repo','monorepo']) {
      const files = fs.readdirSync(path.join(root,'src',tree,'.opencode',kind)).filter(n => n.endsWith('.md')).map(n => n.slice(0,-3));
      const commands = kind === 'commands' ? Object.keys(config(tree).commands).map(name => {
        assert.match(name, /^nitm:/);
        return name.slice(5);
      }) : [];
      assert.deepEqual(sorted([...files, ...commands]), sorted([...expected[kind], ...project[kind]]));
    }
  }
});
for (const kind of Object.keys(expected)) for (const id of expected[kind]) test(`portable ${kind}: ${id}`, () => {
  const file = tree => path.join(root, 'src', tree, '.opencode', kind, `${id}.md`);
  const entry = kind === 'commands' && !id.startsWith('ponytail');
  const body = tree => entry ? config(tree).commands[`nitm:${id}`].template : fs.readFileSync(file(tree), 'utf8');
  const a = body('repo'), b = body('monorepo');
  assert.equal(a, b, `${kind}/${id}: bytes differ`);
  const text = a;
  for (const m of text.matchAll(/\{\{([A-Z][A-Z0-9_]*)\}\}/g)) assert.ok(inventory.runtimePlaceholders.includes(m[1]), `${kind}/${id}: placeholder ${m[0]}`);
  // FR-33 / AC-34: the settings file is its own bundled fallback. UX and
  // requirements reviewers check the project-first choice and inline guidance.
  const snippetKind = {agents: 'agents', commands: 'prompt', rules: 'rules'}[kind];
  const resource = `.claude/${snippetKind}-snippets/${id}.md`;
  assert.ok(fs.existsSync(path.join(root, 'src/repo', resource)), `${resource}: missing project input`);
  assert.ok(text.includes(resource), `${kind}/${id}: project input not named`);

});
for (const id of ['specify', 'tasks']) test(`monorepo command: ${id}`, () => {
  const text = config('repo').commands[`nitm:${id}`].template;
  // FR-9 / AC-10: conditional behavior is assessed by UX and requirements review.
  assert.match(text, /(?:apps|packages)\//, `${id}: no app/package path`);

});
test('wrapper audit exemption is restricted to inventoried OpenCode files', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 't1-wrapper-'));
  try {
    const paths = ['.opencode/commands/factory.md', '.opencode/commands/bootstrap.md', '.claude/commands/factory.md', '.opencode/commands/factory-extra.md'];
    for (const rel of paths) {
      fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
      fs.writeFileSync(path.join(cwd, rel), 'Unlinked policy.');
    }
    const out = relevance.auditWrappers(cwd, paths.map(rel => ({ rel })));
    assert.deepEqual(out.map(item => item.rel), paths.slice(1));
    assert.ok(out.every(item => item.status === 'diverged'));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
