'use strict';

require('./helpers/tmp-clean.js');
require('./helpers/no-real-hosts.js');

// The ordinary commands: each safeguard is findable in the snippet the agent reads, the files
// stay under a size ceiling, and the global installer makes the OpenCode pointer commands
// self-contained (global installs have no .claude/). Patterns are short on purpose: reword freely.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { packaged } = require('../bin/global');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const flat = (p) => read(p).replace(/\s+/g, ' ');

const RULES = {
  implement: [
    /Only you accept work/, /Accepting does not commit/, /no spec or plan first/, /Split Before Dispatch/,
    /Never authors a plan or approach note/, /never builds/, /dated entry/, /none the task does not state/,
    /never a pass/, /one targeted question/, /Take a baseline snapshot once, before any build/, /needs the user's agreement/,
    /VERDICT: PASS` releases the round-1 build/, /C and D apply only with an accepted spec or plan/, /requires user decision; do not auto-repair/, /pending expansion is a `CHANGES`/,
    /writable paths.*AC ids/, /writes a failing test first/i, /uncommitted and unstaged/, /same root-cause owner/,
    /No new owner until/, /builder's report is a lead, not evidence/, /Never invent commands/, /read each one in full/,
    /does not edit, format, stage or commit/, /Scope drift/, /review PASS alone never accepts/, /explicit `accept`/,
    /NOT ACCEPTED: needs decision/, /awaiting human QA/, /invalidates the evidence/, /never commits by itself/,
    /sole owner of the index/, /exit status first/, /index must be empty/, /never `git add -A`/, /cached --binary/,
    /self-review is never presented/, /never bypassed/, /not host enforcement/,
    /`local`.*`covered`.*`na`.*Human validation/, /passing build is not evidence/, /QA-time snapshot/,
    /never written out/, /Acceptance: accept \| reject \| defer/, /never signs off for the user/,
    /Without authorization: no production/, /Never weaken authentication/, /`autonomous-mode`/,
    /tick a task only after you accept it/, /unknown or undeclared runs serially/, /do not re-dispatch a lane's writer/,
  ],
  'implement-feature': [
    /each require explicit authorization covering that action/, /acceptance alone is not consent/,
    /Every task and the whole feature run/, /only you accept/, /approval gate that already applies/,
    /unknown or undeclared write set/, /before any build/, /coordinator only, after acceptance\): follow the Commit rule/,
    /tick only checkboxes under the current task's heading/, /only with an accepted spec or plan/, /for D, including decisions, repairs, reuse/,
    /aggregate acceptance is `BLOCKED`/, /git merge-base/, /one root-cause owner/, /only after the feature review is accepted/,
    /full required regression checks once/,
  ],
  'implement-fixes': [
    /each require explicit authorization covering that action/, /acceptance alone is not consent/,
    /every fix runs its delivery loop/, /one builder and one owner/, /failing test that reproduces the bug/,
    /before any reproduction or build/, /C and D apply only with an accepted spec or plan/, /only after `ACCEPTED`/,
    /following implement's Commit rule/, /## Fixes Applied/,
  ],
  specify: [
    /`grill-me`/, /Get the user's permission/, /NEEDS CLARIFICATION/, /## Acceptance Criteria/, /## Out of Scope/,
    /fresh independent reviewer/, /VERDICT: PASS` or `VERDICT: CHANGES/, /self-review cannot substitute/,
    /human still confirms the spec/, /same finding returns unchanged/,
  ],
  plan: [
    /never executes the work/, /outcome planning/, /human confirmation/, /\*\*Requirements Source\*\*/,
    /ignore stale specifications/, /Approach note for later C/, /Report BLOCKED only when neither/,
    /do not implement the plan/, /## Approach note for C/,
  ],
  tasks: [
    /needs no `tasks\.md`/, /ignore stale Specs/, /- \[ \] T1 /, /\[P\]/, /— <ticket key>/,
    /do not dispatch implementation or bypass required human approval/,
  ],
  'assign-tasks': [
    /tracker ownership and authorization/, /Keys are `\{\{PROJECT_KEY\}\}-<digits>` \(Jira, Linear\) or `#<number>` \(GitHub, GitLab\)/, /Legacy/, /never write back/,
    /before any tracker write/, /until the user approves that exact breakdown/, /at most 5/, /429/,
  ],
  review: [/`code-review` skill/, /Never write a pass for an unassessed lens/, /NO shared context/, /MUST be fixed/],
  'review-pr': [
    /each require explicit authorization covering that action/, /acceptance alone is not consent/,
    /Do not use the local working tree/, /top-level conversation comments/, /STOP and ask the user/,
    /confirm \(Y\/n\)/, /only once the fix is pushed/,
  ],
  'review-staged': [/staged index only/, /If nothing is staged, stop/, /no secrets/],
  'create-skill': [
    /Stage privately/, /as inert data/, /Never execute or invoke staged content/, /self-review cannot substitute/,
    /explicit approval before copying/, /before first invocation/, /any publication/,
  ],
  constitution: [/Retain its original content/, /VERDICT: PASS/, /self-review cannot substitute/, /amendment governance/],
  'release-notes': [/Ask which format/, /no credentials or internal URLs/],
  'commit-push': [
    /each require explicit authorization covering that action/, /acceptance alone is not consent/,/Show the commit message before executing/, /never directly to `\{\{DEFAULT_BRANCH\}\}`/, /after a successful push|only after the fix is pushed|pushed change/i],
};

// Bytes, about 10% over the current size. Raise one only for a new rule.
const CEILING = {
  implement: 19600, 'implement-feature': 7200, 'implement-fixes': 3300, specify: 4600, plan: 7100, tasks: 3100,
  'assign-tasks': 5500, review: 3200, 'review-pr': 3840, 'review-staged': 1500, 'create-skill': 4300,
  constitution: 2200, 'release-notes': 2200, 'commit-push': 2800,
};

for (const layout of ['src/repo', 'src/monorepo']) {
  for (const [name, rules] of Object.entries(RULES)) {
    const file = `${layout}/.claude/prompt-snippets/${name}.md`;
    test(`command safeguards: ${layout} ${name}`, () => {
      const text = flat(file);
      for (const rule of rules) assert.match(text, rule);
      assert.ok(fs.statSync(path.join(ROOT, file)).size <= CEILING[name], `${file} is over ${CEILING[name]} bytes`);
    });
  }
}

// Checked in as a pointer; the global installer inserts the snippet, so nothing can drift.
for (const name of ['implement', 'review-pr', 'review-staged', 'specify', 'tasks']) {
  test(`command safeguards: OpenCode ${name} is a pointer here and self-contained globally`, () => {
    const config = JSON.parse(read('src/repo/.opencode/opencode.jsonc').replace(/^\s*\/\/.*$/gm, ''));
    const command = config.commands[`nitm:${name}`].template;
    assert.ok(command.includes(`Read and follow \`.claude/prompt-snippets/${name}.md\``));
    assert.ok(command.length < 900, 'pointer only');
    const global = packaged()[`nitm/commands/${name}.md`].files[''].toString('utf8');
    assert.match(global, /\$ARGUMENTS[\s\S]*## Primary bundled fallback/);
    for (const line of read(`src/repo/.claude/prompt-snippets/${name}.md`).split('\n')) {
      if (line && !/\]\(|\{\{/.test(line)) assert.ok(global.replaceAll(' (if present)', '').includes(line), `missing from the global command: ${line}`);
    }
    assert.doesNotMatch(global, /\]\([^)]*\.md|load the `autonomous-mode` skill/);
  });
}

// A global install has only the inventory's global skills and no project files.
const inventory = require('../bin/global-inventory.json');
const SKILLS = fs.readdirSync(path.join(ROOT, 'src/repo/.agents/skills'));
function unresolved(text, units) {
  const bad = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const ref = m[1], after = text.slice(m.index + m[0].length, m.index + m[0].length + 30);
    if (/^( skill)? \(?(if|when) present/.test(after)) continue;
    const file = ref.match(/^~\/\.config\/opencode\/skills\/([^/]+)\/(.+)$/);
    if (file) { if (!units[`skills/${file[1]}`]?.files[file[2]]) bad.push(ref); }
    else if (SKILLS.includes(ref)) { if (!inventory.skills.global.includes(ref)) bad.push(ref); }
    else if (/^(\.claude\/.+\.md(#[\w-]+)?|AGENTS\.md)$/.test(ref)) bad.push(ref);
  }
  return bad;
}
test('command safeguards: global commands require only installed or optional files and skills', () => {
  const units = packaged();
  assert.deepEqual(unresolved('the CLI in the `issue-tracker` skill.', units), ['issue-tracker']);
  for (const name of ['implement', 'review-pr', 'review-staged', 'specify', 'tasks']) {
    // The opening choice names the project copies it prefers, each with its installed substitute.
    const body = units[`nitm/commands/${name}.md`].files[''].toString('utf8').split('## Primary bundled fallback\n')[1];
    assert.deepEqual(unresolved(body, units), [], name);
    if (name.startsWith('review-')) assert.match(body, /Large reviews/);
  }
});
