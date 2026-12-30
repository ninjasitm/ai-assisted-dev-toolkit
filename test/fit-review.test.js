'use strict';

require('./helpers/tmp-clean.js');
// Static contract and parity checks for the goal-fit review. These tests read
// template text only. They show that the instructions name the gates, sources,
// verdicts, and stop rules. They do not prove how an agent behaves at runtime.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LAYOUTS = ['src/repo', 'src/monorepo'];
const BRIEF = '.claude/rules-snippets/fit-review.md';
const FACTORY = '.agents/skills/factory/SKILL.md';
const factoryRef = (name) => path.posix.join(path.posix.dirname(FACTORY), `references/${name}.md`);
const read = (layout, file) => fs.readFileSync(path.join(ROOT, layout, file), 'utf8');
const count = (text, pattern) => (text.match(pattern) || []).length;
const reference = (layout, name) => {
  const rel = `references/${name}.md`;
  assert.ok(read(layout, FACTORY).includes(`](${rel})`), `${layout}: Factory must load ${rel}`);
  return read(layout, factoryRef(name));
};

for (const layout of LAYOUTS) {
  test(`${layout}: shared brief states sources, verdicts, and decision rules`, () => {
    const brief = read(layout, BRIEF);
    for (const re of [
      /^# Goal-Fit Brief/,
      /Oracle is not available read-only, a fresh independent reviewer/,
      /self-review/,
      /the caller reports `BLOCKED/,
      /from scratch on every run, including resumed runs/,
      /original user request, verbatim, and every explicit user amendment/,
      /as text in the dispatch/,
      /Not goal sources: a slug/,
      /do not infer goals/,
      /Quote the original request/,
      /\*\*Forward:\*\*[\s\S]*\*\*Backward:\*\*/,
      /\*\*Ponytail:\*\*[\s\S]*SOLID and SRP, proportional/,
      /stays blocking until the user resolves it with an explicit amendment/,
      /You do not write repair notes or repair files/,
      /VERDICT: PASS/,
    ]) assert.match(brief, re);
    assert.ok(Buffer.byteLength(brief) < 8500, 'size ceiling');
  });

  test(`${layout}: /plan extends the existing review gate without a second one`, () => {
    const plan = read(layout, '.claude/prompt-snippets/plan.md');
    assert.equal(count(plan, /The orchestrator runs the plan goal-fit check \(B\)/g), 1);
    assert.equal(count(plan, /\*\*Review and Accept Planning Artifacts\*\*/g), 1);
    assert.match(plan, /read and follow \[fit-review\]\(\.\.\/rules-snippets\/fit-review\.md\)/);
    assert.match(plan, /Use read-only Oracle for this goal-fit check; if Oracle is unavailable, use a fresh independent reviewer\. Report BLOCKED only when neither can run\./);
    assert.match(plan, /trace goals and plan items both ways/);
    assert.match(plan, /`VERDICT: PASS` or `VERDICT: CHANGES`/);
    assert.match(plan, /A finding that needs a user decision is blocking, marked `requires user decision; do not auto-repair`; stop and ask the user\./);
    assert.match(plan, /Repeat until PASS or blocked, or until the user decides\./);
    assert.match(plan, /Stop as BLOCKED with the reason when a repair changes nothing or the same finding returns unchanged/);
    assert.match(plan, /A goal change from the check is a user decision, not a repair\./);
    assert.match(plan, /Open decisions block PASS until the user resolves them\./);
    assert.doesNotMatch(plan, /round limit|3 rounds|three rounds/i);
  });

  test(`${layout}: /specify gains an accepted-spec gate before completion`, () => {
    const specify = read(layout, '.claude/prompt-snippets/specify.md');
    assert.equal(count(specify, /\*\*Review and Accept the Specification\*\*/g), 1);
    assert.match(specify, /read and follow \[fit-review\]\(\.\.\/rules-snippets\/fit-review\.md\)/);
    assert.match(specify, /original request \(verbatim, with any later user amendments\)/);
    assert.match(specify, /A finding that needs a user decision is blocking, marked `requires user decision; do not auto-repair`; stop and ask the user\./);
    assert.match(specify, /self-review cannot substitute for independent acceptance/);
    assert.match(specify, /Only the orchestrator presents the spec for human confirmation, and only after an explicit independent PASS/);
    assert.match(specify, /Stop as BLOCKED with the reason when a repair changes nothing/);
    assert.match(specify, /Open decisions block PASS until the user resolves them\./);
    assert.match(specify, /Acceptance is separate from human approval/);
    const gate = specify.indexOf('**Review and Accept the Specification**');
    const completion = specify.search(/\*\*(?:Report Completion|Output)\*\* \(?only after artifact acceptance/);
    assert.ok(gate > 0 && completion > gate, 'gate must precede completion, which is conditional on acceptance');
    assert.doesNotMatch(specify, /round limit|3 rounds|three rounds/i);
  });

}

test('fit brief is identical across src/repo and src/monorepo', () => {
  assert.equal(read('src/repo', BRIEF), read('src/monorepo', BRIEF));
});

test('root plan and specify use independent goal-fit checks and human confirmation', () => {
  const brief = read('.', BRIEF);
  assert.match(brief, /never approves or decides a human gate/);
  assert.doesNotMatch(brief, /Oracle session may also decide/);
  for (const [file, gate] of [['plan.md', 'B'], ['specify.md', 'A']]) {
    const prompt = read('.', `.claude/prompt-snippets/${file}`);
    assert.match(prompt, new RegExp(`goal-fit check \\(${gate}\\)`));
    assert.match(prompt, /read and follow \[fit-review\]\(\.\.\/rules-snippets\/fit-review\.md\)/);
    assert.match(prompt, /fresh independent reviewer/);
    assert.match(prompt, /human confirmation/);
    assert.match(prompt, /requires user decision; do not auto-repair/);
  }
});

test('root Factory engine settings match the maintainer wrapper', () => {
  const readme = read('.', 'factory/README.md');
  const wrapper = read('.', FACTORY);
  const settings = readme.split('## Project settings')[1];
  assert.ok(settings, 'engine settings section exists');
  for (const [key, value] of [['DEFAULT_BRANCH', 'dev'], ['MERGE_MODE', 'push-mr'],
    ['APPROVAL_MODE', 'human'], ['FACTORY_REVIEW_LENSES', 'code, security, ux']]) {
    const row = settings.split(/\r?\n/).find((line) => line.split('|')[1]?.trim() === key);
    assert.ok(row, `missing ${key}`);
    assert.equal(row.split('|')[2].trim().replace(/^`|`$/g, ''), value);
    assert.match(wrapper, new RegExp(`\\| ${key} \\| \`${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\``));
  }
});

test('root autonomous run starts the engine and reserves human approvals', () => {
  const run = read('.', '.agents/skills/autonomous-mode/run.md');
  assert.match(run, /nitm factory autonomous on/);
  assert.match(run, /nitm factory autonomous status/);
  assert.match(run, /nitm factory autonomous off/);
  assert.match(run, /Oracle never approves a human gate/);
  assert.match(run, /only an approved Factory job's own branch push and PR into `dev`/);
  assert.match(run, /user explicitly approves the exact Factory merge/);
  assert.doesNotMatch(run, /Do not start an engine-backed autonomous run/);
  const link = run.match(/\]\((\.\.\/[^)]*src\/repo\/\.agents\/skills\/factory\/references\/push-mr\.md)\)/);
  assert.ok(link, 'push-mr reference points to shipped source');
  assert.ok(fs.existsSync(path.resolve(ROOT, '.agents/skills/autonomous-mode', link[1])));
});

test('root publication prompts route Factory jobs through the engine', () => {
  for (const file of ['implement-feature.md', 'implement-fixes.md', 'commit-push.md']) {
    const prompt = read('.', `.claude/prompt-snippets/${file}`);
    assert.match(prompt, /nitm factory publish <job>/);
    assert.match(prompt, /never.*(?:git push|direct Git push)/i);
  }
  const review = read('.', '.claude/prompt-snippets/review-pr.md');
  assert.match(review, /Factory exception in `AGENTS\.md`/);
  assert.match(read('.', '.agents/skills/autonomous-mode/run.md'), /Never treat a run or its `allow` as approval to merge/);
});

test('root factory skill is only a maintainer wrapper: thin, points at the shipped skill, and is not published', () => {
  const wrapperPath = path.join(ROOT, FACTORY);
  const wrapper = fs.readFileSync(wrapperPath, 'utf8');
  const link = wrapper.match(/\]\((\.\.\/[^)]*src\/repo\/\.agents\/skills\/factory\/SKILL\.md)\)/);
  assert.ok(link, 'root wrapper links the shipped factory skill');
  assert.ok(fs.existsSync(path.resolve(path.dirname(wrapperPath), link[1])), 'shipped skill link resolves');
  assert.doesNotMatch(wrapper, /^## Invocations$/m, 'root wrapper does not copy the shipped skill');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const entry of pkg.files) {
    assert.doesNotMatch(entry, /^\.?(agents|factory)(\/|$)/, `package.files does not publish ${entry}`);
  }
});
