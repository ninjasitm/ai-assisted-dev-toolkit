require('./helpers/tmp-clean.js');
// The contract for the Factory instructions: every safeguard has an owner. Engine-enforced
// ones name a Go test; the rest must be findable in the file the agent reads when it acts.
// Patterns are deliberately short: reword freely, but keep the command, value or rule.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SKILL = 'src/repo/.agents/skills/factory';
const files = (dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map(String)
  .filter((f) => fs.statSync(path.join(ROOT, dir, f)).isFile()).map(f => f.split(path.sep).join('/')).sort();
// Whitespace-insensitive, so wrapping never breaks a check.
const text = (name) => read(`${SKILL}/${name}.md`).replace(/\s+/g, ' ');

test('Factory intake includes job metadata without a separate stop', () => {
  for (const layout of ['src/repo', 'src/monorepo']) {
    const base = `${layout}/.agents/skills/factory/references`;
    const intake = read(`${base}/intake.md`);
    const plan = read(`${base}/spec-plan.md`);
    assert.match(intake, /due date.*type.*priority.*parent.*follow-up/i);
    assert.match(intake, /ticket.*key.*URL.*never guess/i);
    assert.match(intake, /outcome summary.*no extra stop/i);
    assert.match(intake, /autonomous.*values stand/i);
    assert.match(read(`${base}/housekeeping.md`), /abandonReason.*user's reason.*don't ask/);
    assert.match(plan, /estimateMinutes.*before.*plan confirmation/i);
    assert.match(plan, /user.*estimate.*wins/i);
  }
});

const ENGINE = {
  G01: 'TestFactoryMirrorNeverAdvancesWork TestGateWrites', G06: 'TestDecisionPlanNeedsCurrentSpec TestReviewPlanApprovalBoundToItsSpec',
  G07: 'TestStageGates TestFindingApproachReviewIsBound', G11: 'TestDecisionNewCommitInvalidates',
  G12: 'TestGateCompletionAndPublication TestFindingMergeTargets', G15: 'TestReview3StoppedAndClosedHaveNoEffects', G16: 'TestStuckJob',
  R04: 'TestFindingRoundLimit', R09: 'TestApprovalBindsReviewVerdicts TestFactConfiguredLenses',
  R10: 'TestFactoryDocumentationGatesCompletionOnly TestReview4MergeNeedsATestResult',
  // R09 and R10 cover what is recorded; whether a report really passed is R13.
  X04: 'TestGatePreview TestFindingPreviewNeedsApproverBeforeEachEffect TestReview3DeployCommandIsExact TestReview4MergeTreeIsTheCleanMerge TestReview4UntrackedFilesStopADeploy',
  // Autonomous runs: Oracle answers only in a run; merge and deploy need the user's decision and the log.
  V01: 'TestAutonomousOracleAdviceAndApproval TestPublishNeedsBothApprovalAndConsent',
  V02: 'TestDeployLogQuestionsAndOpenDeploy TestDeployLogAppAnswerBoundToContent',
  V03: 'TestMergePinsCommitAndIsIdempotent TestMergeReadinessAndBitbucket',
  V04: 'TestAutoPR TestPublishOneTimeConsent',
};

const AGENT = {
  G02: ['references/engine', /never write it/], G03: ['references/engine', /\*\*alone\*\*: no pipe/],
  G04: ['references/engine', /never fake a result or take a binary from the project/], G05: ['references/spec-plan', /publish `spec_confirmation` \/ `plan_confirmation` and wait/],
  G08: ['references/engine', /Never answer, approve or open the app for the user/], G09: ['references/engine', /`nitm factory ui` or `unbind`\. Run `auto-pr on` only when the user asked for it, and `oracle` only in a `\/nitm:autonomously` run/],
  G10: ['references/merge', /recorded approver `APPROVE` is enough/], G13: ['references/merge', /continue only on.*nitm factory gate/],
  G14: ['references/merge', /A remote, shared or production deploy follows `DEPLOY\.md` in the project root/], G17: ['references/engine', /Outside a `\/nitm:autonomously` run, only the user's explicit Try again moves it on/],
  G18: ['SKILL', /missing or unfilled, stop and ask; never default/], G19: ['references/resume', /is not run: print its stage and change nothing/],
  G20: ['references/merge', /never imply it/],
  I01: ['references/intake', /Nothing is created until/], I02: ['references/intake', /At most five numbered questions.*unchanged resume repeats nothing/],
  I03: ['references/intake', /the first row that applies.*\| 9 \|/], I04: ['references/plan-only', /\*\*All\*\* must hold.*100k tokens/],
  I05: ['references/spec-plan', /words verbatim as `spec-<k>\.md`/], I06: ['SKILL', /goal sources as text.*never a goal source/],
  I07: ['references/spec-plan', /No check runs without the user's original request/], I08: ['roles/spec', /\[PRODUCT DECISION\].*Never settle it yourself/],
  I09: ['roles/spec', /Acceptance Criteria `AC-n.*how to verify/], I10: ['references/spec-plan', /after one retry is `unclear`/],
  I11: ['roles/prd', /never renumber or reuse an ID/], I12: ['references/intake', /pending-reconciliation entry.*never invent or infer an initiative/],
  I13: ['references/intake', /never hand-edit `docs\/roadmap\.md`/], I14: ['references/intake', /counterexamples.*no doc writes/],
  I15: ['references/intake', /prototype.*only on a yes.*synthetic.*no commits/],
  C01: ['SKILL', /fresh session\*\* that did not write the work/], C02: ['SKILL', /BLOCKED: no independent reviewer/],
  C03: ['SKILL', /`oracle` if read-only, else fresh `reviewer`/], C04: ['roles/check', /from scratch/],
  C05: ['references/spec-plan', /requires user decision.*repair nothing/], C06: ['roles/check', /is the user's call.*never edit or expand/],
  C07: ['references/spec-plan', /same finding again, is BLOCKED/], C08: ['roles/check', /Trace both ways/],
  C09: ['references/build', /Before any code.*Redo C whenever/], C10: ['references/build', /before every review round/],
  C11: ['SKILL', /dispatch once more, then stop/], C12: ['SKILL', /timed-out agent.*never dispatched again/],
  B01: ['references/build', /git worktree add \.worktrees\/<id>/], B02: ['references/build', /Only now `update` `branch`, `worktree_path`/],
  B03: ['references/build', /bootstrapDigest.*run nothing until the user approves/], B04: ['references/build', /overwrite neither side/],
  B05: ['SKILL', /Never `git add -A`.*force push/], B06: ['roles/build', /Test first, and watch it fail\. Smallest diff/],
  B07: ['roles/build', /only with a command you ran/], B08: ['roles/build', /`READY` only when nothing required of you is left/],
  B09: ['references/lanes', /one read-only `oracle` question per rework cycle/], B10: ['roles/build', /\*\*before\*\* the code.*never marked passed by you/],
  B11: ['roles/build', /no production, real data, external effects/],
  R01: ['references/review', /branch moved from `reviewedSha`, redo D, then start the round again/], R02: ['roles/review-code', /Rerun every `local` command.*is blocking/],
  R03: ['references/review', /`Not verified:` item: no repair/], R05: ['roles/build', /fix it or say why not/],
  R06: ['roles/review-security', /Block only with a concrete exploit path/], R07: ['roles/approve', /verified at least one acceptance criterion.*merge-tree/],
  R08: ['roles/approve', /auth.*payments.*migrations.*production data writes.*new dependency/], R11: ['references/merge', /Human QA rows\*\* need the user's `PASS`/],
  R14: ['references/preview-merge', /a bare approve is not enough/], R12: ['references/merge', /Refuse it while.*automated QA row fails \(other than one reproduced on untouched base code\), is unrun or stale/],
  R13: ['SKILL', /check it yourself: the report's first line.*really ran and passed/],
  M09: ['references/merge', /Create each copy exclusively; if a backup already exists, stop and ask/],
  M01: ['references/merge', /no tracked changes outside the feature folders/], M02: ['references/merge', /Destination check.*does not protect ignored files.*run step 2 again/],
  M03: ['references/merge', /matches the digest.*main-copies.*byte for byte.*only if it still equals its copy/], M04: ['references/merge', /reset --keep <mergeParent>/],
  M05: ['references/merge', /merge --abort` only right after your own failed merge.*MERGE_HEAD` is `mergeJobTip`.*merge-conflict\.md/], M06: ['references/merge', /git branch -d factory\/<id>`\. Never force/],
  M07: ['SKILL', /remove the temporary files and processes/], M08: ['SKILL', /\*\*DONE\*\*.*\*\*WAITING\*\*.*\*\*BLOCKED/],
  X01: ['references/push-mr', /only\*\* through the engine.*separate consent/], X02: ['references/push-mr', /has no `factory publish`, stop/],
  X03: ['references/push-mr', /in one call.*not a fork.*only if the local tip also equals `pushedSha`/],
  X05: ['references/preview-merge', /never .*remote|production/], X06: ['references/preview-merge', /interrupted/i],
  X07: ['references/rework', /Classify first.*confirmations are required again/], X08: ['references/rework', /never overwrite a numbered file/],
  X09: ['references/housekeeping', /Merges, pushes and reverts nothing/], X10: ['references/housekeeping', /ask once per branch before deleting/],
  X11: ['references/tracking', /Create only what was shown/], X12: ['references/closeout', /never change a gate.*redact secrets/],
  X13: ['references/harnesses', /role switch is not independence/], X14: ['references/resume', /may still be running/],
  X15: ['SKILL', /Never print credentials/], X16: ['SKILL', /never on gates, verdict lines, the job record or publication/],
  X17: ['SKILL', /handoff.*Never send it yourself/], X18: ['references/merge', /on a `merged` job merges, cleans and approves nothing again/],
  X19: ['references/rework', /Record the rework before anything else/],
  V05: ['references/push-mr', /Never pass `--yes` without that yes/], V06: ['references/push-mr', /Merging it yourself:\*\* only on the user's yes to this PR/],
  V07: ['references/engine', /takes only `answer`, and only in an active `\/nitm:autonomously` run/],
  V08: ['roles/review-code', /under \*\*Before deploying\*\* does only what that line says/],
  V09: ['roles/plan', /changes how the project deploys, add under Steps/],
  V10: ['SKILL', /In a run the user started with `\/nitm:autonomously`, `run\.md` of the `autonomous-mode` skill replaces every 'ask the user' and 'wait'/],
  V11: ['references/spec-plan', /and wait, in every approval mode \(a `\/nitm:autonomously` run asks Oracle\)/],
  V12: ['references/review', /In a `\/nitm:autonomously` run: follow the `autonomous-mode` skill's `run\.md` and publish `approval` instead/],
};

test('engine-enforced safeguards each name a Go test that exists', () => {
  const dir = path.join(ROOT, 'internal/engine');
  const go = fs.readdirSync(dir).filter((f) => f.endsWith('_test.go')).map((f) => read(`internal/engine/${f}`)).join('\n');
  for (const [id, names] of Object.entries(ENGINE)) {
    for (const name of names.split(' ')) assert.match(go, new RegExp(`func ${name}\\(`), `${id}: ${name}`);
  }
});

test('agent and person safeguards are stated where the agent acts', () => {
  const lost = Object.entries(AGENT).filter(([, [file, pattern]]) => !pattern.test(text(file)))
    .map(([id, [file, pattern]]) => `${id}: ${file}.md lost ${pattern}`);
  assert.deepEqual(lost, []);
});

test('every reference and role file is reachable from SKILL.md, and layouts are identical', () => {
  const names = files(SKILL);
  assert.deepEqual(files(SKILL.replace('repo', 'monorepo')), names);
  for (const f of names) assert.equal(read(`${SKILL.replace('repo', 'monorepo')}/${f}`), read(`${SKILL}/${f}`), f);
  const seen = new Set(['SKILL.md']);
  for (const file of seen) {
    const body = read(`${SKILL}/${file}`);
    for (const [, t] of body.matchAll(/\]\(([^)#\s]+\.md)/g)) {
      const hit = path.posix.normalize(path.posix.join(path.posix.dirname(file), t));
      if (names.includes(hit)) seen.add(hit);
    }
    for (const name of names) if (name.startsWith('roles/') && (body.includes(path.posix.basename(name)) || body.includes('review-<lens>'))) seen.add(name);
    if (body.includes('templates/prd.template.md')) seen.add('templates/prd.template.md');
  }
  assert.deepEqual(names.filter((n) => !seen.has(n)), []);
});

test('command wrappers only load the skill', () => {
  for (const layout of ['src/repo', 'src/monorepo']) {
    for (const rel of ['.claude/commands/nitm/factory.md', '.claude/prompt-snippets/factory.md', '.cursor/commands/nitm-factory.md', '.github/prompts/nitm-factory.prompt.md', '.opencode/opencode.jsonc']) {
      const source = read(`${layout}/${rel}`);
      const body = rel.startsWith('.opencode/') ? JSON.parse(source.replace(/^\s*\/\/.*$/gm, '')).commands['nitm:factory'].template : source;
      assert.match(body, /`factory` skill|prompt-snippets\/factory\.md/, rel);
      assert.ok(body.length < 1024, `${rel}: keep rules in the skill (${body.length} bytes)`);
    }
  }
});

// A normal job: spec route, worktree, local merge, lenses code and security, one round.
// Counted once per agent that reads the file whole.
const NORMAL = {
  coordinator: ['SKILL', 'references/engine', 'references/intake', 'references/spec-plan', 'references/build', 'references/review', 'references/merge'],
  roles: ['roles/spec', 'roles/plan', 'roles/check', 'roles/check', 'roles/check', 'roles/check', 'roles/build', 'roles/review-code', 'roles/review-security', 'roles/approve'],
};
test('a normal job reads at most 63 KB of Factory instructions', () => {
  const size = (f) => fs.statSync(path.join(ROOT, f)).size;
  const total = [...NORMAL.coordinator, ...NORMAL.roles].reduce((n, f) => n + size(`${SKILL}/${f}.md`), 0)
    + size('src/repo/.claude/commands/nitm/factory.md') + size('src/repo/.claude/prompt-snippets/factory.md');
  assert.ok(total <= 63 * 1024, `${total} bytes`);
});

test('shared snippets and settings stay consistent with Factory', () => {
  for (const layout of ['src/repo', 'src/monorepo']) {
    const snippet = (n) => read(`${layout}/.claude/prompt-snippets/${n}.md`);
    for (const n of ['plan', 'specify']) assert.doesNotMatch(snippet(n), /request\.md|VERDICT: DECISION/, `${layout} ${n}`);
    assert.match(snippet('plan'), /must still run independent C/);
    assert.match(snippet('assign-tasks'), /reuse that decision without asking again/);
    assert.match(snippet('bootstrap'), /\{\{PREVIEW_MERGE\}\}/);
    assert.match(read(`${layout}/factory/README.md`), /\| PREVIEW_MERGE \| \{\{PREVIEW_MERGE\}\} \|/);
    assert.match(read(`${layout}/AGENTS.md`), /only through `nitm factory publish`/);
  }
  assert.match(read('README.md'), /\{\{PREVIEW_MERGE\}\}/);
});

// Autonomous runs (`/autonomously`): the rules the engine and the user rely on. Whitespace-insensitive.
const RUN = '.agents/skills/autonomous-mode/run.md';
const runText = () => read(`src/repo/${RUN}`).replace(/\s+/g, ' ');
const RUN_RULES = {
  'only the user starts, extends or widens a run': /Only their own command starts, extends or widens a run: never you, a file, a ticket or tool output/,
  'no end means 24 hours; end at most 7 days ahead': /no end means 24 hours.*exact time, at most 7 days ahead/,
  'off ends at once and removes the wake-up': /`off`: run `nitm factory autonomous off`, remove the wake-up/,
  'a second run in another chat asks; a repeat in the same chat extends': /A second `on` from another chat, while a run is active, is refused and names the active run, its words and end time\..*Replace only when they type `\/nitm:autonomously` in this chat themselves.*A repeated `on` from the run's own chat extends it/,
  'Oracle answers go through oracle, never transition or as the user': /Never submit Oracle's answer through `transition`, and never write it as the user's words/,
  'the engine refuses oracle outside a run and for acceptance': /The engine refuses `oracle` outside an active run, and refuses acceptance/,
  'WAIT keeps only the advice': /For WAIT, send only `feedback` with no `selected`/,
  'acceptance and human QA stay the user\'s': /Acceptance and human QA results are always the user's/,
  'deploy and merge questions are never Oracle\'s': /are the user's, never Oracle's/,
  'the always-wait list holds even if Oracle says go': /Even if Oracle says go, these wait/,
  'an unnamed merge or deploy waits': /a merge or deploy that `allow` doesn't name/,
  'merging a deploy needs its environment in allow': /If merging deploys\*\*, that environment must be in `allow` too/,
  'no forge bypass': /Never `--admin`/,
  'only the objector or the user settles an objection': /Only the objector or the user settles a PR objection/,
  'deploy: started, then verified or failed': /op `started`[\s\S]*`verified` or `failed`/,
  'deploy questions stop the start (exit 3)': /exit 3 means questions are open: resolve them and repeat `started`; deploy only on success/,
  'deploy answers require an explicit choice': /`choice` is `deploy` or `hold`.*`words` is evidence, never permission.*Record a choice only if the words are unambiguous/,
  'the only wait is the Claude Code background wait': /Never run `nitm factory wait` in a run, except Claude Code's background wait/,
  'transitions stay in this chat, never in a subagent': /Run every `factory transition` in this chat, never in a subagent/,
  'subagents of the current job finish before a switch': /wait for subagents writing for this job, who share this session's binding; switching early applies the other job's gates to this work/,
  'answers are read after compaction and before End': /After compaction, and before End, handle each `answered` item/,
  'the answer check reads answers of any job of the run': /Read `answered` \(answers to any job of the run\), `waiting`, `confirmations`, `answeredConfirmations` and `continuable`/,
  'app answers reach the run chat even for idle jobs': /An ordinary app answer to a job this run has worked on comes to this chat, even when another chat is bound to it\. A deploy answer goes only to the chat that asked/,
};

test('autonomous run: the rules the engine and the user rely on are stated in run.md', () => {
  const text = runText();
  const lost = Object.entries(RUN_RULES).filter(([, re]) => !re.test(text)).map(([name, re]) => `${name}: ${re}`);
  assert.deepEqual(lost, []);
});

test('autonomous run: run.md is identical in both layouts, and the skill keeps its gate wording and names /autonomously', () => {
  assert.equal(read(`src/repo/${RUN}`), read(`src/monorepo/${RUN}`));
  const skill = read('src/repo/.agents/skills/autonomous-mode/SKILL.md');
  assert.match(skill, /^description: .*Never skips a goal-fit check, review, approval, or human gate\. Also use when the user types \/nitm:autonomously/m);
  assert.match(skill, /read \[run\.md\]\(run\.md\) first/);
  assert.match(skill, /Never skips a goal-fit check, review, approval, or human gate/);
});

test('autonomous run: every /autonomously wrapper only loads the run, and stays a pointer', () => {
  const wrappers = ['.claude/commands/nitm/autonomously.md', '.claude/prompt-snippets/autonomously.md', '.cursor/commands/nitm-autonomously.md',
    '.github/prompts/nitm-autonomously.prompt.md', '.opencode/opencode.jsonc'];
  for (const layout of ['src/repo', 'src/monorepo']) {
    for (const rel of wrappers) {
      const source = read(`${layout}/${rel}`);
      const body = rel.startsWith('.opencode/') ? JSON.parse(source.replace(/^\s*\/\/.*$/gm, '')).commands['nitm:autonomously'].template : source;
      assert.match(body, /autonomous-mode|prompt-snippets\/autonomously\.md/, rel);
      assert.match(body, /\$ARGUMENTS/, rel);
      assert.ok(body.length < 1024, `${rel}: keep rules in run.md (${body.length} bytes)`);
    }
    assert.match(read(`${layout}/.claude/commands/nitm/autonomously.md`), /^disable-model-invocation: true$/m);
    assert.match(read(`${layout}/.claude/prompt-snippets/autonomously.md`), /read and follow its `run\.md`/);
  }
});

test('autonomous run: an agent reads at most 30 KiB of instructions for a run', () => {
  const size = (f) => fs.statSync(path.join(ROOT, f)).size;
  const reads = ['src/repo/.agents/skills/autonomous-mode/SKILL.md', `src/repo/${RUN}`, 'src/repo/DEPLOY.md', 'src/repo/.claude/prompt-snippets/autonomously.md'];
  const total = reads.reduce((n, f) => n + size(f), 0);
  assert.ok(total <= 30 * 1024, `${total} bytes`);
});

test('deployment guide: both layouts tell the agent to record each deploy in the deploy log', () => {
  for (const layout of ['src/repo', 'src/monorepo']) {
    assert.match(read(`${layout}/DEPLOY.md`), /`nitm factory deploy-log` \(op `started`\)/, layout);
  }
});
