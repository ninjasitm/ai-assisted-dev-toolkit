#!/usr/bin/env node
// Files the COORDINATOR of each command requires for one stated scenario, with sizes.
// Checkers' and workers' reads are listed as left out, not counted. Maintainer measurement only:
// the lists are read by hand from the prompts, so update them when a prompt adds or drops a required read.
// Always-loaded instructions (AGENTS.md, rules) are not counted. Run: node scripts/required-context.js
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const R = '.claude/rules-snippets/';
const P = '.claude/prompt-snippets/';
const skill = (name) => `.agents/skills/${name}/SKILL.md`;
const wrap = (name) => [`.claude/commands/${name}.md`, `${P}${name}.md`];
const BUILD = [`${P}implement.md`, `${R}subagent-workflow.md`, `${R}coding-standards.md`, `${R}testing.md`,
  `${R}documentation.md`, skill('verification-before-completion')];

// "file#Heading" counts that section only.
const SCENARIOS = {
  implement: ['one nontrivial supplied task, no spec or plan, no blocker',
    [...wrap('implement'), ...BUILD.slice(1), `${R}documentation-reference.md`, skill('autonomous-mode')]],
  'implement-fixes': ['one bug fix logged in the monthly log, no spec or plan, no blocker',
    [...wrap('implement-fixes'), ...BUILD, `${R}documentation-reference.md`]],
  'implement-feature': ['several tasks with an accepted spec and plan, changelog entry',
    [...wrap('implement-feature'), ...BUILD, `${R}fit-review.md`, `${R}documentation-reference.md`,
      skill('autonomous-mode'), skill('dispatching-parallel-agents')]],
  plan: ['single-domain non-UI plan, one checker, no roadmap file',
    [...wrap('plan'), `${R}outcome-planning.md`, `${R}documentation.md`, `${R}patterns.md`, skill('grill-me'), skill('verification-before-completion'),
      `${R}fit-review.md#Goal sources`, `${R}fit-review.md#Plan goal-fit check (B)`, `${R}fit-review.md#Checkpoints and dispatch`, `${R}fit-review.md#Verdicts`]],
};

function size(root, entry) {
  const [file, heading] = entry.split('#');
  let text = fs.readFileSync(path.join(root, file), 'utf8');
  if (heading) {
    const section = text.split(/^(?=## )/m).find((s) => s.startsWith(`## ${heading}`));
    if (!section) throw new Error(`no section "${heading}" in ${file}`);
    text = section;
  }
  return Buffer.byteLength(text);
}

const WORKERS = `builder: task, ${R}coding-standards.md, testing.md, documentation.md and topic rules; reviewer: its agent brief and the same standards`;
const LEFT_OUT = {
  implement: WORKERS,
  'implement-fixes': WORKERS,
  'implement-feature': `${WORKERS}; goal-fit checker (C) and implementation reviewer (D): the whole ${R}fit-review.md`,
  plan: `plan checker (B): the whole ${R}fit-review.md, plan and sources; researchers, if dispatched: their briefs`,
};

for (const layout of ['repo', 'monorepo']) {
  const root = path.join(__dirname, '..', 'src', layout);
  for (const [command, [scenario, files]] of Object.entries(SCENARIOS)) {
    const rows = files.map((f) => [f, size(root, f)]);
    console.log(`\n${layout} /${command} (${scenario}): ${rows.reduce((n, r) => n + r[1], 0)} bytes, coordinator only`);
    for (const [f, n] of rows) console.log(`  ${String(n).padStart(6)}  ${f}`);
    console.log(`  left out: ${LEFT_OUT[command]}`);
  }
}
