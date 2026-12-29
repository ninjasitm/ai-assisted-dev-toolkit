'use strict';

const fs = require('node:fs');
const path = require('node:path');

const names = 'bootstrap bootstrap-patch bootstrap-upgrade constitution create-skill specify plan tasks assign-tasks implement implement-feature implement-fixes playwright-test review review-pr review-staged commit-push release-notes factory autonomously'.split(' ');
const ponytail = 'ponytail ponytail-audit ponytail-debt ponytail-review'.split(' ');
const root = process.argv[2] || path.join(__dirname, '..');
let errors = 0;

function fail(message) {
  console.error(message);
  errors++;
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch { fail(`MISSING ${file}`); return ''; }
}

function entries(dir, expected) {
  let actual;
  try { actual = fs.readdirSync(dir).sort(); }
  catch { fail(`MISSING ${dir}`); return; }
  const want = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(want)) {
    fail(`DRIFT ${dir}: expected ${want.join(', ')}; found ${actual.join(', ')}`);
  }
}

for (const layout of ['repo', 'monorepo']) {
  const base = path.join(root, 'src', layout);
  const claude = path.join(base, '.claude/commands');
  const cursor = path.join(base, '.cursor/commands');
  const copilot = path.join(base, '.github/prompts');
  const codex = path.join(base, '.codex/skills');
  const opencode = path.join(base, '.opencode/commands');
  entries(claude, ['nitm', ...ponytail.map(n => `${n}.md`)]);
  entries(path.join(claude, 'nitm'), names.map(n => `${n}.md`));
  entries(cursor, [...names.map(n => `nitm-${n}.md`), ...ponytail.map(n => `${n}.md`)]);
  entries(copilot, [...names.map(n => `nitm-${n}.prompt.md`), ...ponytail.map(n => `${n}.prompt.md`)]);
  entries(codex, names.map(n => `nitm-${n}`));
  entries(opencode, ponytail.map(n => `${n}.md`));
  let commands = {};
  try {
    const source = read(path.join(base, '.opencode/opencode.jsonc'));
    commands = JSON.parse(source.replace(/^\s*\/\/.*$/gm, '')).commands || {};
  } catch (err) { fail(`Invalid OpenCode config in ${layout}: ${err.message}`); }
  if (JSON.stringify(Object.keys(commands).sort()) !== JSON.stringify(names.map(n => `nitm:${n}`).sort())) {
    fail(`DRIFT ${layout}: OpenCode command names`);
  }
  for (const name of names) {
    const snippet = `.claude/prompt-snippets/${name}.md`;
    for (const file of [path.join(claude, 'nitm', `${name}.md`), path.join(cursor, `nitm-${name}.md`),
      path.join(copilot, `nitm-${name}.prompt.md`), path.join(codex, `nitm-${name}`, 'SKILL.md')]) {
      if (!read(file).includes(`prompt-snippets/${name}.md`)) fail(`DRIFT ${file}: missing prompt pointer`);
    }
    const prompt = read(path.join(copilot, `nitm-${name}.prompt.md`));
    if (!new RegExp(`^name:\\s*["']?nitm:${name}["']?\\s*$`, 'm').test(prompt)) fail(`DRIFT ${layout} Copilot ${name}: name`);
    const skill = read(path.join(codex, `nitm-${name}`, 'SKILL.md'));
    if (!new RegExp(`^name:\\s*nitm-${name}\\s*$`, 'm').test(skill) || !/^description:\s*\S/m.test(skill)) fail(`DRIFT ${layout} Codex ${name}: metadata`);
    const policy = read(path.join(codex, `nitm-${name}`, 'agents/openai.yaml'));
    if (!/policy:\s*\n\s+allow_implicit_invocation:\s*false/.test(policy)) fail(`DRIFT ${layout} Codex ${name}: invocation policy`);
    const command = commands[`nitm:${name}`];
    if (!command || typeof command.description !== 'string' || !command.description.trim() ||
        typeof command.template !== 'string' || !command.template.includes(snippet) || !command.template.includes('$ARGUMENTS')) {
      fail(`DRIFT ${layout} OpenCode ${name}: description, pointer or arguments`);
    }
  }
}

if (errors) process.exitCode = 1;
else console.log('  OK  20 commands and four ponytail commands in both layouts');
