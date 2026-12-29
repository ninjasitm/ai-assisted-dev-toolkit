'use strict';

require('./helpers/tmp-clean.js');
// Regression checks for the implement commands. The shared loop lives in prompt-snippets/implement.md:
// the orchestrator sets checks, a builder builds, a read-only reviewer returns a verdict, and the
// orchestrator decides. These checks pin the loop's structure and contract tokens, the wiring from each
// harness wrapper to its snippet, the order of review before commit, and the tool grants that let the
// orchestrator dispatch a builder and a reviewer. They do not compare prose.
// Run with: node --test test/implement-loop.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LAYOUTS = ['src/repo', 'src/monorepo'];
const COMMANDS = ['implement', 'implement-feature', 'implement-fixes'];

// Wrapper path (relative to a layout) for each harness.
const WRAPPER = {
  claude: (name) => `.claude/commands/nitm/${name}.md`,
  cursor: (name) => `.cursor/commands/nitm-${name}.md`,
  opencode: () => '.opencode/opencode.jsonc',
  copilot: (name) => `.github/prompts/nitm-${name}.prompt.md`,
};

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function frontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  return match ? match[1] : '';
}

function assertOrder(content, first, second) {
  const a = content.indexOf(first);
  const b = content.indexOf(second);
  assert.notEqual(a, -1, `missing: ${first}`);
  assert.notEqual(b, -1, `missing: ${second}`);
  assert.ok(a < b, `"${first}" must come before "${second}"`);
}

for (const layout of LAYOUTS) {
  for (const name of COMMANDS) {
    for (const [harness, wrapper] of Object.entries(WRAPPER)) {
      test(`implement loop: ${layout} ${harness} ${name} wrapper reaches its own snippet`, () => {
        const rel = `${layout}/${wrapper(name)}`;
        assert.ok(fs.existsSync(path.join(ROOT, rel)), `missing wrapper ${rel}`);
        const source = read(rel);
        const body = harness === 'opencode'
          ? JSON.parse(source.replace(/^\s*\/\/.*$/gm, '')).commands[`nitm:${name}`].template
          : source;
        assert.ok(body.includes(`prompt-snippets/${name}.md`),
          `${rel} must name prompt-snippets/${name}.md`);
      });
    }

    test(`implement loop: ${layout} ${name} Claude command allows Task so the orchestrator can dispatch`, () => {
      const rel = `${layout}/.claude/commands/nitm/${name}.md`;
      assert.match(frontmatter(read(rel)), /^allowed-tools:.*\bTask\b/m, `${rel} must allow Task`);
    });

    test(`implement loop: ${layout} ${name} Copilot prompt grants agent when it restricts tools`, () => {
      // A prompt without a tools line uses the harness default, which already allows dispatch.
      const rel = `${layout}/.github/prompts/nitm-${name}.prompt.md`;
      const tools = frontmatter(read(rel)).match(/^tools:.*$/m);
      if (tools) assert.match(tools[0], /"agent"/, `${rel} restricts tools without "agent"`);
    });
  }

  test(`implement loop: ${layout} implement.md has the five loop steps in order and the verdict contract`, () => {
    const content = read(`${layout}/.claude/prompt-snippets/implement.md`);
    const steps = [...content.matchAll(/^### ([1-5])\. /gm)].map((m) => m[1]);
    assert.deepEqual(steps, ['1', '2', '3', '4', '5']);
    assert.ok(content.includes('`VERDICT: PASS`'), 'PASS verdict token missing');
    assert.ok(content.includes('`VERDICT: CHANGES`'), 'CHANGES verdict token missing');
    assertOrder(content, '### 2. Build', '### 4. Review');
    assertOrder(content, '### 4. Review', '### 5. Decide');
  });

  test(`implement loop: ${layout} builder snippet leaves acceptance to the orchestrator`, () => {
    const content = read(`${layout}/.claude/agents-snippets/implementer.md`);
    assert.match(content, /orchestrator[^\n]*accept|accept[^\n]*orchestrator/i,
      'the builder guidance must say the orchestrator accepts');
  });

  for (const name of ['implement-feature', 'implement-fixes']) {
    test(`implement loop: ${layout} ${name} links the shared loop and reviews before committing`, () => {
      const content = read(`${layout}/.claude/prompt-snippets/${name}.md`);
      assert.ok(content.includes('(implement.md)'), 'must link to the shared loop');
      assertOrder(content, '(implement.md)', 'git commit -m');
    });
  }

  test(`implement loop: ${layout} implement-feature ticks tasks only after the commit`, () => {
    assertOrder(read(`${layout}/.claude/prompt-snippets/implement-feature.md`),
      'git commit -m', 'Mark Task Complete');
  });

  test(`implement loop: ${layout} feature binds task-local inputs before each task loop`, () => {
    const content = read(`${layout}/.claude/prompt-snippets/implement-feature.md`);
    const task = content.slice(content.indexOf('For each dependent task, in dependency order'),
      content.indexOf('5. **Feature Review**'));
    assert.match(task, /bind the current task's original text unchanged, task-local acceptance criteria, and applicable real checks/);
    assert.match(task, /implement\.md step 1/);
    assert.match(task, /Do not use another task's criteria or require later tasks to pass/);
    assert.match(task, /Keep the saved baseline unchanged/);
    assertOrder(task, 'bind the current task', 'c. **Delivery loop for the task**');
  });

  test(`implement loop: ${layout} feature preserves and restores full-feature inputs for aggregate review`, () => {
    const content = read(`${layout}/.claude/prompt-snippets/implement-feature.md`);
    const setup = content.slice(0, content.indexOf('2. **Parallelization Analysis**'));
    const aggregate = content.slice(content.indexOf('5. **Feature Review**'),
      content.indexOf('6. **Create Pull Request**'));
    assert.match(setup, /Preserve the original full-feature text, acceptance criteria, and real checks separately/);
    assert.match(aggregate, /Restore the saved full-feature text, acceptance criteria, and real checks/);
    assertOrder(aggregate, 'Restore the saved full-feature', 'Run implement.md steps 3, 4 and 5');
    assert.match(aggregate, /against every requirement from step 1, not only the last task/);
  });

  test(`implement loop: ${layout} implement-fixes pushes only after acceptance`, () => {
    assertOrder(read(`${layout}/.claude/prompt-snippets/implement-fixes.md`),
      '(implement.md)', 'git push -u origin');
  });
}

// Evidence freshness, integrated final checks, unknown write sets, ad-hoc routing, user amendments, and the
// prompt-gate disclaimer. Each check pins one safeguard's wording in both layouts.
for (const layout of LAYOUTS) {
  const implement = `${layout}/.claude/prompt-snippets/implement.md`;
  const feature = `${layout}/.claude/prompt-snippets/implement-feature.md`;

  test(`implement loop: ${layout} acceptance evidence must match the accepted tree and invalidation is scoped`, () => {
    const content = read(implement);
    assert.match(content, /\*\*Evidence freshness\.\*\*/);
    assert.match(content, /invalidates the evidence it affects: rerun the checks covering those ACs and re-review the changed diff/);
    assert.match(content, /Reuse evidence that the edit cannot affect/);
    assert.match(content, /If unsure whether an edit affects a check, treat it as affected/);
    assert.match(content, /Do not rerun everything for an unrelated edit/);
  });

  test(`implement loop: ${layout} unknown or undeclared write sets run serially in both loop and feature`, () => {
    assert.match(read(implement), /write set is unknown or undeclared runs serially/);
    assert.match(read(feature), /Tasks with an unknown or undeclared write set → keep sequential/);
  });

  test(`implement loop: ${layout} ad-hoc changes follow the small-fix rule; the loop needs an independent reviewer`, () => {
    const content = read(implement);
    assert.match(content, /Outside these commands, a small fix follows AGENTS\.md's small-fix rule; any larger code change runs this loop, even with one builder/);
    assert.match(content, /Context-heavy work may be built directly, but acceptance still needs an independent reviewer; without one it is BLOCKED/);
    assert.doesNotMatch(content, /Trivial|Nontrivial|nontrivial/);
  });

  test(`implement loop: ${layout} AGENTS states the small-fix rule before any other rule, for every behaviour change`, () => {
    const agents = read(`${layout}/AGENTS.md`);
    const rule = agents.match(/^- \*\*Small-fix rule\*\*.*$/m);
    assert.ok(rule, 'small-fix rule bullet');
    assert.ok(agents.indexOf(rule[0]) < agents.indexOf('**Delegate by default**'), 'rule first in the checkpoint list');
    assert.match(rule[0], /any behaviour change, even one line/);
    assert.match(rule[0], /not comments, docs, typos or version bumps/);
    assert.match(rule[0], /check who calls or depends on the changed code first/);
    assert.match(rule[0], /test that fails first \(for a bug, one reproducing it\)/);
    assert.match(rule[0], /independent review before calling it done/);
    assert.match(rule[0], /Nothing else affected: test and review just this change, one reviewer, no plan, spec or routine questions/);
    assert.match(rule[0], /Affected code elsewhere: test and review it too/);
    assert.match(rule[0], /only the review must be independent/);
    assert.match(rule[0], /Tell the reviewer to start with `VERDICT: PASS` or `VERDICT: CHANGES`; re-review code changed afterwards/);
    assert.match(rule[0], /Stricter project rules win/);
    assert.match(rule[0], /A Factory job keeps its own route/);
  });

  test(`implement loop: ${layout} the run stops only when no authorized work remains or a mandatory gate applies`, () => {
    const content = read(implement);
    assert.match(content, /Stop the run only when no authorized work remains or a mandatory approval, security, or permission gate applies/);
    assert.match(content, /Mandatory approval, security, and permission gates are never bypassed/);
    assert.match(content, /apply to the affected work, or to the whole run when the gate is global/);
    assert.match(content, /A review PASS alone never accepts/);
    assert.match(content, /an independent reviewer produced the verdict/);
  });

  test(`implement loop: ${layout} prompt gates are instructions, with no automatic-resume guarantee`, () => {
    const content = read(implement);
    assert.match(content, /prompt instructions, not host enforcement/);
    assert.match(content, /does not guarantee automatic resume/);
  });
}

// No mandatory pre-build planning gate: the supplied task is the requirement. Spec and plan files are
// optional context, so the shared loop and the feature snippet must not require them before a build.
for (const layout of LAYOUTS) {
  test(`implement loop: ${layout} implement.md does not gate the build on spec or plan files`, () => {
    assert.doesNotMatch(read(`${layout}/.claude/prompt-snippets/implement.md`), /\b(spec|plan)\.md\b/);
  });

  test(`implement loop: ${layout} implement-feature does not require spec or plan reads before building`, () => {
    const content = read(`${layout}/.claude/prompt-snippets/implement-feature.md`);
    assert.doesNotMatch(content, /^\s*-\s*Read (specification|implementation plan) from/m);
  });
}

// The loop repeats: repair loops back to the build step, and acceptance, a blocker, or a user decision are the only exits.
for (const layout of LAYOUTS) {
  test(`implement loop: ${layout} implement.md repair loops back to the build step and exits are explicit`, () => {
    const content = read(`${layout}/.claude/prompt-snippets/implement.md`);
    assert.ok(content.includes('**Repair (back to step 2):**'), 'repair must loop back to step 2');
    assertOrder(content, '**Repair (back to step 2):**', '**Accept (exit):**');
    assert.ok(content.includes('**Blocked (exit for the affected work):**'), 'blocked exit missing');
    assert.ok(content.includes('**Needs user decision (exit for the affected work):**'), 'needs-decision exit missing');
  });
}

// Bypass regressions found by independent review. Each check pins one way the loop could accept work it should not.
for (const layout of LAYOUTS) {
  const implement = `${layout}/.claude/prompt-snippets/implement.md`;
  const feature = `${layout}/.claude/prompt-snippets/implement-feature.md`;
  const fixes = `${layout}/.claude/prompt-snippets/implement-fixes.md`;

  test(`implement loop: ${layout} no round cap: the loop ends only at accept, blocked or a user decision`, () => {
    for (const rel of [implement, feature, fixes]) {
      assert.doesNotMatch(read(rel), /round cap|three review rounds|\bmax(imum)? (3|three) (review )?rounds/i, rel);
    }
  });

  test(`implement loop: ${layout} review covers preexisting baseline and untracked files without staging`, () => {
    const content = read(implement);
    for (const token of ['git status --porcelain', 'git diff --binary HEAD', 'baseline/files/',
      'read each one in full']) {
      assert.ok(content.includes(token), `implement.md must include: ${token}`);
    }
    assert.doesNotMatch(content, /pre\.patch|minus the preexisting patch/, 'the review must compare content, not subtract patches');
  });

  test(`implement loop: ${layout} accepting only reports; commits happen only where the calling flow asks`, () => {
    const content = read(implement);
    assert.doesNotMatch(content, /Then commit, and report|The orchestrator commits|orchestrator commits and ticks/);
    assert.ok(content.includes('The loop never commits by itself'), 'the loop must state it does not commit');
    assert.doesNotMatch(content, /^\s*git add -A\s*$/m, 'no blanket staging');
    const agent = read(`${layout}/.claude/agents-snippets/implementer.md`);
    assert.doesNotMatch(agent, /The orchestrator commits/, 'the builder guidance must not imply an automatic commit');
  });


  test(`implement loop: ${layout} supplied-task exception covers the spec and plan prerequisites narrowly`, () => {
    for (const rel of [`${layout}/AGENTS.md`, `${layout}/.claude/rules-snippets/documentation.md`]) {
      const content = read(rel);
      assert.match(content, /supplied-task exception/i, `${rel} must state the exception`);
      assert.match(content, /implement-fixes|implement-feature/, `${rel} must name the commands it covers`);
    }
  });

  test(`implement loop: ${layout} no subagent-driven-development dispatch in generic or feature prompts`, () => {
    for (const rel of [implement, feature]) {
      assert.doesNotMatch(read(rel), /subagent-driven-development/, rel);
    }
  });

  test(`implement loop: ${layout} no fixed AC count and no "one to three" limit`, () => {
    assert.doesNotMatch(read(implement), /one to three|\bmax(imum)? (\d+|one|two|three|four|five) (AC|criteria)/i);
  });

  test(`implement loop: ${layout} feature review diffs against the merge-base, not the stale branch range`, () => {
    const content = read(feature);
    assert.match(content, /git merge-base/);
    assert.doesNotMatch(content, /git diff \{\{DEFAULT_BRANCH\}\}\.\.\.HEAD/);
    assert.ok(content.includes('implement.md steps 3, 4 and 5'), 'feature review must run verify, review and decide');
  });

  test(`implement loop: ${layout} fixes use one builder, not a single-agent inline fix`, () => {
    const content = read(fixes);
    assert.doesNotMatch(content, /single-agent/i);
    assert.match(content, /one builder/i);
  });
}

// Parallel lanes: split before dispatch, lane batching per command, and repairs stay with the same owner.
for (const layout of LAYOUTS) {
  const implement = `${layout}/.claude/prompt-snippets/implement.md`;
  const feature = `${layout}/.claude/prompt-snippets/implement-feature.md`;
  const fixes = `${layout}/.claude/prompt-snippets/implement-fixes.md`;

  test(`implement dispatch: ${layout} links the canonical Split Before Dispatch rule`, () => {
    assert.ok(read(`${layout}/.claude/rules-snippets/subagent-workflow.md`).includes('### Split Before Dispatch'));
    for (const rel of [implement, feature, fixes]) {
      assert.ok(read(rel).includes('subagent-workflow.md#split-before-dispatch'), `${rel} must link the rule`);
    }
  });

}

// Reconciliation: [P] is an optional hint, round-1 context is scoped, resume uses the existing progress record,
// and feature and fixes batching stay consistent with the single-builder rule for one root cause.
for (const layout of LAYOUTS) {
  const implement = `${layout}/.claude/prompt-snippets/implement.md`;
  const feature = `${layout}/.claude/prompt-snippets/implement-feature.md`;

  test(`implement reconcile: ${layout} [P] markers are optional hints, never a reason to serialize`, () => {
    const content = read(implement);
    assert.match(content, /`\[P\]` markers, when present, are optional hints/);
    assert.match(content, /their absence never makes a task sequential/);
    assert.doesNotMatch(content, /Dispatch `\[P\]` tasks in parallel only when/);
  });

  test(`implement reconcile: ${layout} feature wording has no sequential-only framing`, () => {
    const content = read(feature);
    assert.match(content, /Scan the task list for independent tasks/);
    assert.match(content, /For each dependent task, in dependency order/);
  });
}

// Integration ownership: the coordinator alone stages, commits and ticks; workers never do; repair scopes batch only when independent.
for (const layout of LAYOUTS) {
  const implement = `${layout}/.claude/prompt-snippets/implement.md`;
  const feature = `${layout}/.claude/prompt-snippets/implement-feature.md`;

  test(`implement integration: ${layout} feature order applies to dependent work; approval gates honored, none added`, () => {
    const f = read(feature);
    assert.match(f, /For each dependent task, in dependency order \(independent ready lanes run as a batch per step 2/);
    assert.match(f, /honor it\. This flow adds no new spec or plan approval requirement/);
  });

}

// Index guard and single-owner repair routing: the coordinator never commits a foreign staged path, and each ordinary finding has one owner.
for (const layout of LAYOUTS) {
  const implement = `${layout}/.claude/prompt-snippets/implement.md`;
  const feature = `${layout}/.claude/prompt-snippets/implement-feature.md`;
  const fixes = `${layout}/.claude/prompt-snippets/implement-fixes.md`;

}

// Single-owner repair wording and index guard: the obsolete per-file routing phrase is gone from every implement snippet.
for (const layout of LAYOUTS) {
  test(`index guard: ${layout} no snippet routes repairs to the builder that owns each file`, () => {
    for (const name of ['implement', 'implement-feature', 'implement-fixes']) {
      assert.doesNotMatch(read(`${layout}/.claude/prompt-snippets/${name}.md`), /(Repairs|goes) to the builder that owns each file/, `${layout} ${name}`);
    }
  });

}
