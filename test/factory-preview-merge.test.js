'use strict';

require('./helpers/tmp-clean.js');
// Text-assertion tests for the Factory preview merge (local, opt-in). Recovery is one state table: these tests check
// its rows and columns, the preflight and pinning rules, the merge and abort preconditions, the batch rollback, the
// pass derivation, retirement on rework, the lens and approver recovery, the local and push-mr merge safety rules,
// the builder routing rule, mode independence, guided dispatch, checkpoint letters, entry points, the README, and
// placeholder tables. They check SKILL.md in both layouts and that shared sections are identical.
// Run with: node --test test/factory-preview-merge.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LAYOUTS = ['src/repo', 'src/monorepo'];
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FACTORY = (layout) => `${layout}/.agents/skills/factory`;
const REFS = ['job-state', 'intake-routing', 'gates', 'build-review', 'build-lanes', 'rework-approve', 'merge', 'preview-merge', 'housekeeping', 'dispatch', 'engine'];
const ref = (layout, name) => read(`${FACTORY(layout)}/references/${name}.md`);
// The whole Factory instruction set: the slim SKILL.md plus every on-demand reference it points to.
const skill = (layout) => read(`${FACTORY(layout)}/SKILL.md`) + '\n' + REFS.map((n) => ref(layout, n)).join('\n');

// A section starts at a heading with this text (any level) and ends at the next heading of the same or higher level.
// With a marker as the second argument it ends at that exact text instead (for in-section bullets).
function section(content, heading, nextMarker) {
  const want = heading.replace(/^#+ /, '').replace(/\n$/, '');
  const lines = content.split('\n');
  const start = lines.findIndex((l) => /^#+ /.test(l) && l.replace(/^#+ /, '') === want);
  if (start === -1) {
    if (!nextMarker) return '';
    const a = content.indexOf(heading), b = content.indexOf(nextMarker, a + heading.length);
    return a < 0 || b < 0 ? '' : content.slice(a, b);
  }
  const level = lines[start].match(/^#+/)[0].length;
  const rest = lines.slice(start);
  let end = rest.length;
  for (let i = 1; i < rest.length; i++) {
    const m = rest[i].match(/^(#+) /);
    if (m && m[1].length <= level) { end = i; break; }
  }
  const body = rest.slice(0, end).join('\n');
  if (!nextMarker || !nextMarker.startsWith('- **')) return body;
  const cut = body.indexOf(nextMarker);
  return cut < 0 ? body : body.slice(0, cut);
}
// Preview merge, merge procedure and dispatch are one reference document each.
const preview = (text) => section(text, '# Preview merge (local, opt-in)');
const stateTable = (text) => section(text, '## Preview state', '- **Config.**');
const routing = (text) => section(text, '# Subagent dispatch and harness notes');
const approve = (text) => section(text, '## Approve');
const rowOf = (text, start) => text.split('\n').find((l) => l.startsWith('| ' + start)) || '';
const stateRow = (text, step) => text.split('\n').find((l) => l.startsWith('| `' + step + '` |')) || '';

// Preview safeguards. The engine gate enforces activation, the approver verdict, the lens and evidence checks, the
// clean merge of the pinned commit, the checkout, the exact deploy command and tracked or untracked dirt
// (internal/engine: TestGatePreview, TestFactPreviewSettings, TestFindingPreviewNeedsApproverBeforeEachEffect,
// TestReview4MergeTreeIsTheCleanMerge, TestReview4UntrackedFilesStopADeploy, TestReview3DeployCommandIsExact,
// TestFactDeployRunsInMainCheckout). These are the rules only the agent can follow: one short phrase each.
const PREVIEW_RULES = {
  'calls the gate before the merge and every deploy': /before the merge \(`preview`\) and before \*\*every\*\* deploy/,
  'never remote, production or data changes': /never touches a remote or production[^.]*migration/,
  'no fall-through to the ordinary merge': /never falls through/,
  'push-mr never previews': /only with `MERGE_MODE` `local`/,
  'inactive preview is said once': /`Preview inactive: <reason>` once/,
  'deploy reaches only the local stack': /reaches only the local stack\. Unknown means stop/,
  'read-only health checks': /GET requests or documented read-only/,
  'changed deploy inputs need approval': /startup or deploy script they run, get the user's approval/,
  'preflight per exact SHA': /any other SHA needs its own/,
  'rebuild-only, data kept, no secrets': /rebuild-only and keep data volumes and keys.*no `\.env`/,
  'data-safety scan of contents': /Scan the diff contents/,
  'fresh post-build fit': /current `PASS` for this exact SHA/,
  'isolated tests': /never in the build location or main checkout/,
  'temporary worktree removed': /Remove that worktree and prune on every exit/,
  'persist before acting': /Persist each step and its identity with `update` \*\*before\*\*/,
  'interrupted state changes nothing': /change nothing\. Report expected and observed/,
  'guarded merge abort': /`HEAD` is `previewBase` and `MERGE_HEAD` is `previewJobSha`/,
  'collision check before the merge': /\[collision check\]\(merge\.md#local-merge\)/,
  'fixed merge message, pinned SHA': /merge --no-ff --no-overwrite-ignore <previewJobSha> -m "Merge factory\/<id> \(preview\)"/,
  'never revert an existing HEAD': /never revert an existing `HEAD`/,
  'identity read from the stack': /from the stack itself, never from deploy output/,
  'HTTP success is not identity': /HTTP success is not identity/,
  'mismatch refuses the pass': /A mismatch refuses the pass[^.]*never adopt the observed SHA/,
  'ancestry before pass': /ancestor of the default branch/,
  'answer saved before merged': /## Preview QA answer[^,]*`? first/,
  'other answers are not a pass': /Anything else is a `## Preview QA note`/,
  'pass is not acceptance': /never acceptance/,
  'no second merge': /No second merge/,
  'revert required after a push': /\(a\), required once the default branch was pushed/,
  'batch reset is guarded': /`git reset --keep <pre>` \(never `--hard`\) only on the default branch, clean/,
  'batch restore targets the prior SHA': /prior running SHA \(never `pre`\)/,
  'unverified restore stops': /set `previewRollback` `unverified` and stop/,
  'batch member blocked while pending': /refused while a shared step is pending/,
};





















// Routing answers, read from the Subagent dispatch role table and its routing rule.
test('README: one PREVIEW_MERGE row, the preview handoff paragraph before the approval-mode bullets, and the in-place rule (P9, P10)', () => {
  for (const layout of LAYOUTS) {
    const readme = read(`${layout}/factory/README.md`);
    const rows = section(readme, '## Placeholders', '## Invocations').split('\n').filter((l) => l.startsWith('| PREVIEW_MERGE |'));
    assert.equal(rows.length, 1, layout + ': one PREVIEW_MERGE row');
    assert.match(readme.slice(readme.indexOf('## Project settings')), /\| PREVIEW_MERGE \| \{\{PREVIEW_MERGE\}\} \|/, layout + ': project setting');
    const approval = readme.indexOf('## Approval modes');
    const handoff = readme.indexOf('When local preview is active and eligible, both modes merge and deploy locally first');
    const human = readme.indexOf('- **`human`** (default).');
    assert.ok(approval > 0 && handoff > approval && human > handoff, layout + ': paragraph before the bullets');
    assert.match(readme, /The job never enters stage `merged` without that pass\./, layout + ': never merged without pass');
    assert.match(readme, /Use `\/nitm:factory approve <id>` to pass the displayed checks, or `\/nitm:factory rework <id> <failed row and observation>` to report a problem\./, layout + ': both destinations');
    assert.match(readme, /except during a local merge or preview: then it is on the default branch and stays there through preview QA and any stop-and-report state/, layout + ': in-place rule (P10)');
  }
});

// Round 4 text checks: batch deployment record, pinned persistence, cleanup, bootstrap digest, push-mr precondition, health probe.




// Round 5 text checks: pinned publication (W3), MR finish verification (W4), QA prompt on a displaced stack (W10),
// QA prompt staging (W7), step counts (W11), and builder continuity by content (G4).
