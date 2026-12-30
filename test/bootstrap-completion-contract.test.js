'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// Prompt-contract regression checks for the bootstrap completion checklist, the guided upgrade
// route, the handoff and the README. Text-based and read-only: no live harness, and no project
// writes outside a tmp dir. Run: node --test test/bootstrap-completion-contract.test.js
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cli = require('../bin/cli.js');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const LAYOUTS = ['repo', 'monorepo'];
const snippet = (layout, name) => read(`src/${layout}/.claude/prompt-snippets/${name}.md`);

// The section from its heading up to the next level-2 heading.
function section(text, heading) {
  const start = text.indexOf(`## ${heading}\n`);
  if (start < 0) return null;
  const rest = text.slice(start + 1);
  const next = rest.search(/^## /m);
  return text.slice(start, next < 0 ? undefined : start + 1 + next);
}

// The text from a `### 12.` / `### Step 12:` heading up to the next `### 13` / `### Step 13` heading.
function step(text, n) {
  const start = text.search(new RegExp(`^### (?:Step )?${n}[.:]`, 'm'));
  const end = text.search(new RegExp(`^### (?:Step )?${n + 1}[.:]`, 'm'));
  assert.ok(start >= 0 && end > start, `step ${n} present`);
  return text.slice(start, end);
}

test('completion contract: one short canonical section per template, identical across both layouts', () => {
  const sections = LAYOUTS.map((layout) => {
    const text = snippet(layout, 'bootstrap');
    assert.equal(text.split('## Completion Contract').length - 1, 1, `${layout}: exactly one section`);
    const body = section(text, 'Completion Contract');
    assert.ok(body, `${layout}: section present`);
    assert.ok(body.split('\n').length <= 30, `${layout}: short (${body.split('\n').length} lines)`);
    return body;
  });
  assert.equal(sections[0], sections[1], 'the two layouts carry the same checklist text');
  const [body] = sections;
  for (const needle of [
    'Cite before you fill',
    'No guessed required facts',
    'Ask, then park',
    'Omit unsupported optional blocks',
    'Verify what you changed',
    'the active files they link to or affect',
    '**Statuses.** *Applied* means written',
    '*Reviewer-accepted* means an independent reviewer returned PASS',
    'Human approvals given during bootstrap are established',
    'Removals need explicit approval',
    'Retirement is not removal',
    '`npx nitm-ai-assisted-dev-toolkit doctor` is advisory',
  ]) assert.ok(body.includes(needle), `checklist item: ${needle}`);
  assert.match(body, /Guided patch and upgrade load it once, before any change/);
  assert.match(body, /report any unchecked or unknown setup checks as unverified, with the reason and next step/);
});

test('completion contract: the handoff written to .nitm/BOOTSTRAP.md inlines the checklist', () => {
  const origLog = console.log;
  console.log = () => {};
  try {
    for (const flags of [{ repo: true }, { monorepo: true }]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nitm-contract-'));
      cli.cmdInstall(dir, flags);
      const handoff = fs.readFileSync(path.join(dir, cli.HANDOFF_FILE), 'utf8');
      assert.equal(handoff.split('## Completion Contract').length - 1, 1, JSON.stringify(flags));
    }
  } finally {
    console.log = origLog;
  }
});

test('bootstrap steps no longer fill required facts from defaults that the contract forbids', () => {
  for (const layout of LAYOUTS) {
    const text = snippet(layout, 'bootstrap');
    assert.doesNotMatch(text, /else `main`/, `${layout}: default branch is asked, not assumed`);
    assert.match(text, /otherwise ask \(never assume `main`\)/, layout);
    assert.doesNotMatch(text, /Scripts, config, or framework default|Config or framework defaults\b/, layout);
    assert.doesNotMatch(text, /All placeholders replaced \(list any remaining\)/, `${layout}: no all-placeholders claim`);
    assert.match(text, /No required `\{\{PLACEHOLDER\}\}` left live in changed files/, layout);
    assert.match(text, /a question, not a default; park the work that depends on it/, layout);
    // Factory review lenses are asked or omitted, never defaulted to code, security.
    assert.doesNotMatch(text, /Default `code, security`/, `${layout}: no imposed Factory lens default`);
    assert.match(text, /Ask which review lenses to run .*If none is chosen, omit the setting; no default is assumed/, layout);
    // Completion wording is for after verification only: no premature "Complete" headings.
    assert.doesNotMatch(text, /Bootstrap Complete!/, `${layout}: no premature completion heading`);
    assert.match(text, /write only after (?:Step 10 verification passes|final verification)/, layout);
  }
});

test('statuses: the completion report is written only after verification, and no final human vote is required', () => {
  for (const layout of LAYOUTS) {
    const text = snippet(layout, 'bootstrap');
    assert.match(text, /Guided patch and upgrade need the user's approval to write and answers to unresolved required questions, but no final human acceptance vote/, layout);
  }
});

test('completion contract: linked placeholders, frontmatter, removal approval and review of the current result', () => {
  for (const layout of LAYOUTS) {
    const body = section(snippet(layout, 'bootstrap'), 'Completion Contract');
    assert.match(body, /syntax, frontmatter and links in changed files and the active files they link to or affect/, layout);
    assert.match(body, /No required `\{\{PLACEHOLDER\}\}` left live in changed files, or in the active files they link to or affect/, layout);
    assert.match(body, /after a backup, separate approval and scoped reference cleanup/, layout);
    assert.match(body, /independent reviewer returned PASS on the current outcome, after verification/, layout);
  }
});

for (const layout of LAYOUTS) {
  test(`${layout}/bootstrap-patch: confirmed Codex use loads the Codex rules and keeps its prohibitions`, () => {
    const patch = snippet(layout, 'bootstrap-patch');
    const codex = patch.split('\n').find((line) => line.startsWith('**Codex:**'));
    assert.ok(codex, 'Codex paragraph');
    for (const re of [/read the Codex section of `bootstrap-extras\.md`/, /parse `\.codex\/config\.toml` as TOML/,
      /never migrate or activate servers automatically/, /Add no model, provider, approval/]) assert.match(codex, re);
    const extras = section(snippet(layout, 'bootstrap-extras'), 'Codex (confirmed Codex only)');
    assert.match(extras, /change model\/provider/);
    assert.match(extras, /do not migrate or activate servers/);
  });

  test(`${layout}/bootstrap-upgrade: routes to patch or bootstrap and writes nothing itself`, () => {
    const text = snippet(layout, 'bootstrap-upgrade');
    assert.ok(text.indexOf('## OpenCode version preflight') < text.indexOf('## Toolkit version routing'), 'gate precedes routing');
    const routing = section(text, 'Toolkit version routing');
    assert.match(routing, /\*\*7\.0\.0 up to the target\*\*: read and follow `bootstrap-patch\.md`[^\n]*\*\*STOP\*\*/);
    assert.match(routing, /\*\*Older, or no marker\*\*: this is an existing project\. Read and follow `bootstrap\.md`[^\n]*never clobbers[^\n]*\*\*STOP\*\*/);
    assert.match(routing, /\*\*Newer than the target, or unparseable\*\*: \*\*STOP\*\* and ask; never guess a route or downgrade/);
    assert.match(routing, /`## Completion Contract` from `bootstrap\.md`/);
    assert.doesNotMatch(text, /legacy|Snippet Directories|git add|chmod/i);
  });
}

test('README: patch preserves owned state and distinguishes install handoff backup behavior', () => {
  const readme = read('README.md');
  assert.doesNotMatch(readme, /the CLI `patch` command only adds missing files/);
  assert.doesNotMatch(readme, /or `patch` to add only missing files/);
  assert.match(readme, /When the target supports reviewed patch behavior, normal `upgrade` follows it: adds a missing handoff, refreshes a proven toolkit-owned unchanged handoff, and keeps customized or ownership-unknown handoffs/);
  assert.match(readme, /When the target supports reviewed patch behavior, normal `upgrade` follows it/);
  assert.match(readme, /`upgrade --force` uses `install --force`, so it overwrites existing files; only the existing handoff has the handoff-specific backup behavior/);
  assert.match(readme, /Review-token flags \(`--skip-path` and `--expect`\) require an exact target-version pin/);
  assert.match(readme, /Plain patch detects all conflicts before writing/);
  assert.match(readme, /backs up that handoff under `\.nitm\/backups\/` before replacing it/);
  assert.match(readme, /This is not a general backup of forced template writes/);
});
