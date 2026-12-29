'use strict';

require('./helpers/tmp-clean.js');
// Static contract checks for the post-build fit checks (A, B, C, D). They read template text only: they
// show that the instructions name each checkpoint, its gate, its no-scope-expansion and decision branches,
// its repair and rework ordering, its Oracle-or-reviewer fallback, its evidence freshness, its per-round and
// per-family file rules, its approve and resume blockers, its persistence ordering, its round recovery, its
// Tracking-before-sync and worktree or in-place handling, and that the repo and monorepo layouts agree.
// They do not prove how an agent behaves at runtime.
// Run with: node --test test/alignment-checkpoints.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LAYOUTS = ['src/repo', 'src/monorepo'];
const BRIEF = '.claude/rules-snippets/fit-review.md';
const IMPLEMENT = '.claude/prompt-snippets/implement.md';
const FEATURE = '.claude/prompt-snippets/implement-feature.md';
const FIXES = '.claude/prompt-snippets/implement-fixes.md';
const FACTORY = '.agents/skills/factory/SKILL.md';
const BUILD_ROLE = '.agents/skills/factory/roles/build.md';

const read = (layout, file) => fs.readFileSync(path.join(ROOT, layout, file), 'utf8');
const order = (text, first, second) => {
  const a = text.indexOf(first);
  const b = text.indexOf(second);
  assert.notEqual(a, -1, `missing: ${first}`);
  assert.notEqual(b, -1, `missing: ${second}`);
  assert.ok(a < b, `"${first}" must come before "${second}"`);
};
const section = (text, startHeading, endHeading) => {
  const start = text.indexOf(startHeading);
  const end = text.indexOf(endHeading, start + 1);
  assert.ok(start >= 0 && end > start, `section ${startHeading} bounded by ${endHeading}`);
  return text.slice(start, end);
};
const reference = (layout, name) => {
  const rel = `references/${name}.md`;
  assert.ok(read(layout, FACTORY).includes(`](${rel})`), `${layout}: Factory must load ${rel}`);
  return read(layout, path.posix.join(path.posix.dirname(FACTORY), rel));
};
const postBuild = (layout) => section(reference(layout, 'build-review'), '### Post-build fit check', '### Builder continuity');
const resumeState = (layout) => section(reference(layout, 'job-state'), '### Resume of build and review state', '### 4. Create a new job');
const reworkState = (layout) => section(reference(layout, 'rework-approve'), '## Rework', '## Approve');

// Source of truth: the shared brief and the implement loop are identical across layouts.
test('source of truth: brief and implement loop are identical across src/repo and src/monorepo', () => {
  assert.equal(read('src/repo', BRIEF), read('src/monorepo', BRIEF));
  assert.equal(read('src/repo', IMPLEMENT), read('src/monorepo', IMPLEMENT));
});

for (const layout of LAYOUTS) {
  test(`${layout}: brief defines checkpoints A, B, C and D with their trigger and users`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /## Letters \(one meaning each\)/);
    assert.match(brief, /\| \*\*A\*\* \| Spec goal-fit check/);
    assert.match(brief, /\| \*\*B\*\* \| Plan goal-fit check/);
    assert.match(brief, /\| \*\*C\*\* \| Approach goal-fit check/);
    assert.match(brief, /\| \*\*D\*\* \| Implementation review/);
  });

  test(`${layout}: brief requires the reply to name the checkpoint, the reviewed inputs, and B's classification`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /Checkpoint: <A\|B\|C\|D>/);
    assert.match(brief, /Reviewed inputs: <paths, commit, changed files, plan and sources, or approach note>/);
    assert.match(brief, /CLASSIFICATION: <repair\|plan change\|spec change>/);

  });

  test(`${layout}: brief forbids findings from authorizing scope and sends goal changes to the user`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /reviewer finding alone never authorizes new scope/);
    assert.match(brief, /pending expansion; planner revision required/);
    assert.match(brief, /fallback reviewer \(not Oracle\).*requires user decision/);
    assert.match(brief, /goal-changing, out-of-goal or ambiguous expansion always requires a user decision/);
  });

  test(`${layout}: brief lets any user decision win over repairable findings in the same verdict`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /\*\*Decision wins\.\*\*.*do not repair even the repairable findings/);
    order(brief, '**Decision wins.**', '**Repairs.**');
  });

  test(`${layout}: brief never reuses a PASS after a CHANGES`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /After any `CHANGES`, the check runs again on the changed inputs; reuse is never allowed after a `CHANGES`/);
    assert.match(brief, /a stale PASS or self-attestation is not a current review/);
  });

  test(`${layout}: brief binds freshness to exact artifact and dependency revisions and records evidence`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /exact subject revision and dependent input revisions/);
    assert.match(brief, /again when any dependent input changes/);
    assert.match(brief, /R runs again on every resume or rework/);
  });

  test(`${layout}: brief gives an Oracle-or-reviewer fallback and blocks progression without an independent reviewer`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /Oracle is not available read-only, a fresh independent reviewer/);
    assert.match(brief, /BLOCKED: no independent reviewer.*unrelated authorized work continues/);
  });

  test(`${layout}: brief keeps the existing PASS and stop rules for alignment repairs`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /`BLOCKED` when a repair changes nothing or the same finding returns unchanged/);
    assert.match(brief, /user decision stops the affected work and its dependents/);
    assert.doesNotMatch(brief, /VERDICT: DECISION|`DECISION`/);
  });

  test(`${layout}: Oracle role row names its checkpoint C reviewer duty and still forbids building`, () => {
    const content = read(layout, IMPLEMENT);
    const row = content.split('\n').find((line) => line.startsWith('| Oracle'));
    assert.ok(row, 'Oracle row exists');
    assert.match(row, /never builds/);
    assert.match(row, /goal-fit checks A, B, and C/);
    assert.match(row, /Its feedback is guidance\. It may recommend considering a justified in-goal expansion; that recommendation is a planner revision request under the Expansion rule in fit-review and never authorizes scope\./);
    assert.doesNotMatch(row, /may authorize/, 'the Oracle row must never grant expansion authority');
  });

  test(`${layout}: implement-feature checkpoint D keeps the merge-base review scope`, () => {
    const content = read(layout, FEATURE);
    assert.match(content, /git merge-base/);
    assert.doesNotMatch(content, /git diff \{\{DEFAULT_BRANCH\}\}\.\.\.HEAD/);
  });

  test(`${layout}: no new round cap or third verdict word in the checkpoint text`, () => {
    // The Factory file keeps its existing three-review-round budget for review repairs, so it is checked
    // through the post-build fit check, resume, and rework sections only (see the tests above).
    for (const file of [BRIEF, IMPLEMENT, FEATURE, FIXES]) {
      const text = read(layout, file);
      assert.doesNotMatch(text, /VERDICT: DECISION|`DECISION`/, `${layout}/${file}`);
      assert.doesNotMatch(text, /round cap|three review rounds|max(imum)? 3 rounds/i, `${layout}/${file}`);
    }
  });
}

// Role boundary (user correction): the planner authors plans and approach notes; Oracle and reviewers are
// read-only guidance and feedback; the builder implements and repairs code and never authors plans.
for (const layout of LAYOUTS) {

  test(`${layout}: role table: Oracle is read-only guidance, Planner authors plans, Builder never authors plans`, () => {
    const c = read(layout, IMPLEMENT);
    const oracle = c.split('\n').find((line) => line.startsWith('| Oracle'));
    assert.match(oracle, /Read-only steering only/);
    assert.match(oracle, /Never authors or edits a plan, approach note, or code, and never builds/);
    const planner = c.split('\n').find((line) => line.startsWith('| Planner'));
    assert.ok(planner, 'Planner row exists');
    assert.match(planner, /Authors and revises any plan or approach note/);
    assert.match(planner, /Never edits code/);
    const builder = c.split('\n').find((line) => line.startsWith('| Builder'));
    assert.match(builder, /Never authors a plan or approach note/);
  });

  test(`${layout}: brief: reviewers never author or edit, and planner revisions get review and user confirmation`, () => {
    const b = read(layout, BRIEF);
    assert.match(b, /checker is read-only and independent.*authors nothing \(a planner authors revisions\)/);
    assert.match(b, /summary and goals as context/);
    assert.match(b, /explicit user amendment/);
    assert.match(b, /independent check reviews the revision.*confirmed by the user/);
  });

  test(`${layout}: implement-fixes has no approach note: a fix skips C`, () => {
    const f = read(layout, FIXES);
    assert.doesNotMatch(f, /approach note is reviewed against the bug report/);
    assert.doesNotMatch(f, /builder's read-only approach note/);
  });

}

// Plan review and routing contracts (approved propagation plan). Static text checks in both layouts.
const SUBWF = '.claude/rules-snippets/subagent-workflow.md';
const WRITING = '.agents/skills/writing-plans/SKILL.md';
const EXEC = '.agents/skills/executing-plans/SKILL.md';
const SDD = '.agents/skills/subagent-driven-development/SKILL.md';
const RCR = '.agents/skills/receiving-code-review/SKILL.md';
const SDD_IMPL = '.agents/skills/subagent-driven-development/implementer-prompt.md';
const SDD_SPEC = '.agents/skills/subagent-driven-development/spec-reviewer-prompt.md';
const SDD_QUAL = '.agents/skills/subagent-driven-development/code-quality-reviewer-prompt.md';
const PLANNER_SNIP = '.claude/agents-snippets/planner.md';
const REVIEWER_SNIP = '.claude/agents-snippets/reviewer.md';
const BUILDER_SNIP = '.claude/agents-snippets/feature-builder.md';

test('plan review: shared routing text is identical across src/repo and src/monorepo', () => {
  for (const rel of [SUBWF, EXEC, RCR, SDD_IMPL, SDD_SPEC, SDD_QUAL, PLANNER_SNIP, REVIEWER_SNIP, BUILDER_SNIP]) {
    assert.equal(read('src/repo', rel), read('src/monorepo', rel), rel);
  }
});

for (const layout of LAYOUTS) {
  test(`plan review: ${layout} brief names a plan review section before checkpoints A to D`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /## Plan goal-fit check \(B\)/);
    order(brief, '## Plan goal-fit check (B)', '## Checkpoints and dispatch');
    assert.match(brief, /It is letter B\. It is not a separate checkpoint\./);
  });

  test(`plan review: ${layout} brief lists what is excluded and resists evasion by format`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /not bookkeeping todos, approach notes covered by C, or trivial single-file work/);
    assert.match(brief, /Substance decides, not format/);
  });

  test(`plan review: ${layout} brief fixes the exact reply labels for a plan review`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /exactly `VERDICT: PASS` or `VERDICT: CHANGES`, then `Checkpoint: <A\|B\|C\|D>` and `Reviewed inputs:/);
  });


  test(`plan review: ${layout} brief makes the coordinator own freshness and reuse, with no duplicate from the entry point`, () => {
    const brief = read(layout, BRIEF);
    assert.match(brief, /coordinator owns freshness and reuse.*never starts a second check/);
  });

  test(`plan review: ${layout} subagent-workflow has one routing section and orders plan changes`, () => {
    const s = read(layout, SUBWF);
    assert.equal(s.split('## Plan and Spec Changes').length - 1, 1, 'one routing section');
    const sec = section(s, '## Plan and Spec Changes', '## Quality Gates');
    assert.match(sec, /An ordinary repair \(a fix inside the accepted plan and goals\) stays with the builder or specialist that owns the files/);
    assert.match(sec, /the planner authors the revision/);
    order(sec, 'the planner authors the revision', 'a plan goal-fit check (B) (fit-review)');
    order(sec, 'a plan goal-fit check (B) (fit-review)', 'applicable existing confirmation');
    order(sec, 'applicable existing confirmation', 'resume the affected work');
    assert.match(sec, /verbatim original request and explicit amendments/);
    assert.match(sec, /overall summary and goals as context/);
    assert.match(sec, /The summary is not authority/);
    assert.match(sec, /No new record schema or structured-file field is added/);
    assert.match(sec, /Oracle may recommend considering a justified in-goal expansion; this is advice, not authorization/);
    assert.doesNotMatch(sec, /Oracle may authorize/, 'Oracle must never be given expansion authority');
  });

  test(`plan review: ${layout} subagent-workflow gates plans and bypasses and follows the calling reviewer contract`, () => {
    const s = read(layout, SUBWF);
    assert.match(s, /Every plan must pass the plan goal-fit check \(B\) \(fit-review\) before implementation begins/);
    assert.match(s, /A standalone Planner-to-Implementer handoff is a bypass: it must get the plan gate and classify each feedback item/);
    assert.match(s, /A reviewer dispatched under a goal-fit check or review contract follows that contract's reply format, not the generic review summary/);
  });

  test(`plan review: ${layout} writing-plans gates execution-ready handoff on an explicit PASS`, () => {
    const w = read(layout, WRITING);
    order(w, '## Plan Review Before Handoff', '## Execution Handoff');
    assert.match(w, /The plan is execution-ready only after an explicit PASS and any applicable human confirmation/);
    assert.match(w, /A revised plan is checked again before it is handed off/);
  });

  test(`plan review: ${layout} executing-plans checks review evidence, classifies feedback, and reroutes partner plan updates`, () => {
    const e = read(layout, EXEC);
    assert.match(e, /check for applicable plan goal-fit evidence: an explicit B PASS for this plan \(fit-review\)/);
    assert.match(e, /Classify each feedback item first: an ordinary repair stays within the plan; a plan or spec change follows Plan and Spec Changes in subagent-workflow/);
    assert.doesNotMatch(e, /^- Partner updates the plan based on your feedback$/m, 'bare partner line must be rerouted');
    assert.match(e, /- Partner updates the plan based on your feedback: Planner revises it → plan goal-fit check \(B\) → applicable existing confirmation → resume the affected work\. The partner's amendment remains the authoritative goal input\./);
  });

  test(`plan review: ${layout} subagent-driven entry requires an explicit plan review PASS AND any applicable confirmation`, () => {
    const para = section(read(layout, SDD), '## Direct Entry and Plan Changes', '## The Process');
    assert.match(para, /starts only from a plan that has an explicit plan goal-fit check \(B\) PASS and any applicable existing confirmation/);
    assert.doesNotMatch(para, /explicit plan review PASS,? or from a plan the user has confirmed/, 'PASS-or-confirmation bypass');
    assert.doesNotMatch(para, /PASS or /, 'no alternative to the PASS');
  });

  test(`plan review: ${layout} subagent-driven process gates, orders reviews, and routes consequential findings`, () => {
    const s = read(layout, SDD);
    assert.match(section(s, '## Direct Entry and Plan Changes', '## The Process'), /Stop if either is missing/);
    assert.match(s, /consequential finding \(scope, approach, requirement, or plan\) is not fixed/);
    assert.match(s, /Only after spec passes, quality review/);
  });

  test(`plan review: ${layout} feature-builder handoff carries verbatim authority, summary context, and routing`, () => {
    const ht = section(read(layout, BUILDER_SNIP), '## Task Handoff Template', '## Completion');
    assert.match(ht, /5\. The overall goal summary of the whole work, as context only, and the verbatim original request with every explicit amendment, which are the authority\./);
    assert.match(ht, /6\. Routing: any needed scope, approach, requirement, or plan change is returned to the coordinator, not implemented/);
    assert.match(read(layout, BUILDER_SNIP), /dispatch the original specialist to fix every ordinary issue\./);
  });

  test(`plan review: ${layout} spec-reviewer template has the verbatim placeholder before the trust section and returns consequential findings`, () => {
    const block = read(layout, SDD_SPEC).split('```')[1];
    assert.match(block, /\[VERBATIM original request and every explicit amendment, pasted as text, not as paths\]/);
    order(block, '## Goal Context', '## Original Request and Amendments (authority)');
    order(block, '## Original Request and Amendments (authority)', '## What Implementer Claims They Built');
    assert.match(block, /Consequential findings \(missing or extra scope that changes goals, approach, requirements, or plan\): report them separately under their own heading and do not fix them\./);
  });

  test(`plan review: ${layout} code-quality template passes goal context, verbatim authority, and consequential routing`, () => {
    const block = read(layout, SDD_QUAL).split('```')[1];
    assert.match(block, /GOAL_CONTEXT: \[overall goal summary of the whole work, as context only\]/);
    assert.match(block, /ORIGINAL_REQUEST_AND_AMENDMENTS: \[VERBATIM original request and every explicit amendment, pasted as text; the authority\]/);
    assert.match(block, /CONSEQUENTIAL_FINDINGS: report separately and do not fix them\./);
    order(block, 'DESCRIPTION:', 'GOAL_CONTEXT:');
  });

  test(`plan review: ${layout} subagent prompts carry goal context and return proposed expansions`, () => {
    const impl = read(layout, SDD_IMPL);
    assert.match(impl, /overall goal summary/);
    assert.match(impl, /## Scope Changes/);
    assert.match(impl, /Return the proposed expansion to the coordinator/);
    assert.match(read(layout, SDD_SPEC), /## Goal Context/);
    assert.match(read(layout, SDD_QUAL), /follow that contract's reply format instead of that template/);
  });

  test(`plan review: ${layout} plan adaptation orders planner, plan review PASS, confirmation, then execution, with plan-specific repairs and freshness`, () => {
    const sec = section(read(layout, BRIEF), '## Plan goal-fit check (B)', '## Checkpoints and dispatch');
    order(sec, 'planner revision', 'B `PASS`');
    order(sec, 'B `PASS`', 'human confirmation');
    order(sec, 'human confirmation', 'execution. Repairs');
    assert.match(sec, /Repairs from B go to the planner, not the builder/);
    assert.match(sec, /no new file/);
  });


  test(`plan review: ${layout} receiving-code-review references classification only, with no new gate`, () => {
    const r = read(layout, RCR);
    assert.match(r, /## Plan and Spec Feedback/);
    order(r, '## Plan and Spec Feedback', '## Implementation Order');
    assert.match(r, /Classify feedback as an ordinary repair or a plan or spec change, and follow Plan and Spec Changes in subagent-workflow/);
    assert.doesNotMatch(r, /plan review PASS is required before any reply/i);
  });

  test(`plan review: ${layout} agent snippets: planner authors revisions, reviewer follows the calling contract, feature builder gates the bypass`, () => {
    assert.match(read(layout, PLANNER_SNIP), /You author every plan revision: revise only the listed findings within the goals and return the revised plan\. Reviewers and Oracle never author or edit plans\./);
    assert.match(read(layout, REVIEWER_SNIP), /When dispatched under a goal-fit check or review contract, follow that contract's reply format/);
    const fb = read(layout, BUILDER_SNIP);
    assert.match(fb, /A standalone Planner-to-Implementer handoff is a bypass: it needs the same plan gate and feedback classification/);
  });

  test(`plan review: ${layout} CHANGELOG and README extend the pending entries with plan review`, () => {
    assert.match(read('.', 'CHANGELOG.md'), /Plan review/);
    assert.match(read('.', 'README.md'), /Plan goal-fit check \(B\)/);
  });
}
