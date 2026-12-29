'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const inventory = require('../bin/global-inventory.json');
const root = path.join(__dirname, '..');
const skills = tree => path.join(root, 'src', tree, '.agents/skills');
function files(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory()
    ? files(path.join(dir, e.name), path.join(prefix, e.name)) : [path.join(prefix, e.name)]).sort();
}
const sorted = a => [...a].sort();
test('skill inventory is a closed 33 global / 3 local partition in both trees', () => {
  assert.deepEqual(sorted(inventory.skills.project), ['issue-tracker', 'logging', 'project-documentation']);
  assert.equal(inventory.skills.global.length, 33);
  assert.equal(new Set([...inventory.skills.global, ...inventory.skills.project]).size, 36);
  for (const tree of ['repo', 'monorepo']) assert.deepEqual(sorted(fs.readdirSync(skills(tree))), sorted([...inventory.skills.global, ...inventory.skills.project]));
  // FR-8 permits APP_NAME either as a runtime placeholder or as an instruction.
  const required = ['FEATURE_NAME', 'ISSUE_ID', 'ISSUE_KEY', 'NAME'];
  assert.deepEqual(sorted(inventory.runtimePlaceholders.filter(n => n !== 'APP_NAME')), required);
  assert.equal(new Set(inventory.runtimePlaceholders).size, inventory.runtimePlaceholders.length);
});
for (const id of inventory.skills.global) test(`portable skill: ${id}`, () => {
  const repo = path.join(skills('repo'), id), mono = path.join(skills('monorepo'), id);
  const names = files(repo);
  assert.deepEqual(names, files(mono), `${id}: file inventory differs`);
  for (const name of names) {
    const a = fs.readFileSync(path.join(repo, name)), b = fs.readFileSync(path.join(mono, name));
    assert.ok(a.equals(b), `${id}/${name}: bytes differ`);
    const text = a.toString('utf8');
    for (const match of text.matchAll(/\{\{([A-Z][A-Z0-9_]*)\}\}/g)) assert.ok(inventory.runtimePlaceholders.includes(match[1]), `${id}/${name}: placeholder ${match[0]}`);
    const sibling = /\.agents\/skills\/([\w-]+)/g;
    for (const m of text.matchAll(sibling)) if (m[1] !== id && !inventory.skills.global.includes(m[1])) assert.fail(`${id}/${name}: project-local or optional skill path ${m[0]}`);

  }
});
// FR-8, FR-9, FR-11 and AC-8 to AC-10: prose meaning, optionality,
// and project-first fallback behavior require UX and requirements review; path checks cannot prove them.
for (const id of ['acli', 'bkt-cli', 'gh-cli', 'glab-cli', 'linear-cli']) test(`tracker project sources: ${id}`, () => {
  const text = files(path.join(skills('repo'), id)).map(n => fs.readFileSync(path.join(skills('repo'), id, n), 'utf8')).join('\n');
  assert.ok(text.includes('AGENTS.md'), `${id}: missing AGENTS.md`);
  assert.ok(text.includes('issue-tracker'), `${id}: missing issue-tracker ID`);
});

// AC-8: resolve Markdown links as if only the global skill folders existed; project files are absent.
for (const id of inventory.skills.global) test(`isolated links: ${id}`, () => {
  const base = skills('repo');
  for (const name of files(path.join(base, id)).filter(n => /\.md$/.test(n))) {
    const filename = path.join(base, id, name);
    const text = fs.readFileSync(filename, 'utf8').replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gm, '').replace(/`[^`\n]*`/g, '');
    for (const [, raw] of text.matchAll(/\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)/g)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(raw) || raw.includes('{{')) continue;
      const [relative] = raw.split('#');
      const target = relative ? path.resolve(path.dirname(filename), decodeURIComponent(relative.split('?')[0])) : filename;
      const parts = path.relative(base, target).split(path.sep);
      assert.ok(parts[0] !== '..' && inventory.skills.global.includes(parts[0]) && fs.existsSync(target), `${id}/${name}: dead isolated link ${raw}`);
      if (raw.includes('#') && fs.existsSync(target) && fs.statSync(target).isFile()) {
        const anchor = decodeURIComponent(raw.slice(raw.indexOf('#') + 1));
        const headings = fs.readFileSync(target, 'utf8').match(/^#{1,6} .+$/gm) || [];
        const slugs = headings.map(h => h.replace(/^#+\s+/, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '').replace(/ /g, '-'));
        assert.ok(!anchor || slugs.includes(anchor) || new RegExp(`(?:id|name)=["']${anchor}["']`).test(fs.readFileSync(target, 'utf8')), `${id}/${name}: dead anchor ${raw}`);
      }
    }
  }
});

// AC-8: local skills cannot be hard-linked. Whether an ID is truly optional is reviewed semantically.
test('factory refers to issue-tracker by ID without a hard path', () => {
  const dir = path.join(skills('repo'), 'factory');
  const text = files(dir).filter(n => /\.md$/.test(n)).map(n => fs.readFileSync(path.join(dir, n), 'utf8')).join('\n');
  assert.ok(text.includes('issue-tracker'));
  assert.doesNotMatch(text, /(?:\.agents\/skills\/|\.\.\/)issue-tracker\//);
});

// FR-8(3), FR-33 and AC-9: these tests establish path facts only; UX and
// requirements reviewers judge whether the project-first and fallback instructions actually work.
const inputs = {
  'autonomous-mode': ['.claude/rules-snippets/fit-review.md', '.claude/rules-snippets/subagent-workflow.md'],
  'dispatching-parallel-agents': ['.claude/rules-snippets/subagent-workflow.md'],
  'subagent-driven-development': ['.claude/rules-snippets/subagent-workflow.md'],
  factory: ['.claude/prompt-snippets/implement.md', '.claude/rules-snippets/documentation.md', '.claude/rules-snippets/fit-review.md', '.claude/rules-snippets/subagent-workflow.md', '.claude/rules-snippets/ui-accessibility.md', 'templates/feature-spec.template.md'],
};
for (const [id, resources] of Object.entries(inputs)) test(`input paths: ${id}`, () => {
  const dir = path.join(skills('repo'), id), names = files(dir);
  const text = names.filter(n => /\.md$/.test(n)).map(n => fs.readFileSync(path.join(dir, n), 'utf8')).join('\n');
  for (const resource of resources) {
    const source = path.join(root, 'src/repo', resource);
    assert.ok(fs.existsSync(source), `project input does not exist: ${resource}`);
    assert.ok(text.includes(resource), `${id}: project input not named: ${resource}`);
  }
  assert.ok(names.some(n => n !== 'SKILL.md' && (text.includes(n) || text.includes(path.basename(n)))),
    `${id}: no named, existing bundled input`);
});

// AC-10 / FR-9: check the app-scoped path facts; conditional use and scoped
// tests are prose semantics and are checked by the UX and requirements lenses.
for (const id of ['brainstorming', 'code-review', 'subagent-driven-development', 'writing-plans', 'factory']) test(`monorepo paths: ${id}`, () => {
  const dir = path.join(skills('repo'), id);
  const text = files(dir).filter(n => /\.md$/.test(n)).map(n => fs.readFileSync(path.join(dir, n), 'utf8')).join('\n');
  assert.match(text, /(?:apps|packages)\//, `${id}: no app/package path`);
});
