# Implement Fixes

Fix bugs with validation and documentation.

## Usage

```
/nitm:implement-fixes {{ISSUE_KEY}}-456
/nitm:implement-fixes "Fix authentication timeout issue"
```

> **🛑 First read [implement.md](implement.md): every fix runs its delivery loop.** Only the differences are below. No spec or plan first, and no inline fix.
> Same bug, same root cause: one builder and one owner for the whole fix. Only genuinely separate defects (their own root cause, disjoint files) run as parallel batches, each with its own builder and loop, per [Split Before Dispatch](../rules-snippets/subagent-workflow.md#split-before-dispatch); no new gate is added.

> **📋 Standards**: [Coding Standards](../rules-snippets/coding-standards.md), [Documentation](../rules-snippets/documentation.md).

1. **Criteria** (step 1): the reported bug and expected behavior are the requirement, for example "the bug no longer occurs" and "behavior it touches still works".

2. **Branch, then baseline**, before any reproduction or build:

   ```bash
   git checkout dev
   git pull origin dev
   git checkout -b fix/my-fix   # replace with a descriptive branch name
   ```

3. **Reproduce and Build** (step 2): C and D apply only with an accepted spec or plan ([fit-review Applicability](../rules-snippets/fit-review.md#applicability)). Pass the approach note to the builder only where C ran. Dispatch one builder with the bug report, the AC list, the discovered checks, the base commit, the baseline, for this root cause. It finds the root cause and writes a **failing test that reproduces the bug** first, fixes only that and keeps backward compatibility.

4. **Verify, Review and Decide** (steps 3-5):
   - Implementation review D: with an accepted spec or plan, run it immediately after the builder declares done, before verification and code review, and again after every repair. A supplied-only fix skips D.
   - Verify: rerun the reproducing test, every AC check and the full test suite.
   - Review: the independent read-only reviewer also checks the reproducing test.

5. **Commit and Push** (only after `ACCEPTED`, following implement's Commit rule). **Each commit and deployment requires the user's explicit approval; pushes and PRs do too, except an approved Factory job's own feature-branch push and PR into `dev` under the standing policy in `AGENTS.md`. Tracker writes require authorization for the exact action. Acceptance alone is not consent.** Without approval, stop before that action, report it as pending and ask.

   ```bash
   git commit -m "fix(root): describe the fix"   # only with explicit user commit approval
   ```

6. **Publish**: for an approved Factory job, use `nitm factory publish <job>` via the [maintainer Factory wrapper](../../.agents/skills/factory/SKILL.md); never use `git push` or `gh pr create`. Otherwise, obtain separate user approvals to push and create a PR to `dev`: root cause, approach, testing (with the reproducing test's fail-then-pass output), potential impact.

7. **Report Status**: root cause, verdict (`ACCEPTED`, or `BLOCKED` / `NOT ACCEPTED: needs decision` with open items), evidence per AC, and one row per file+issue pair, covering every fix:

   ```markdown
   ## Fixes Applied

   | File | Issue | Fix |
   | ---- | ----- | --- |
   ```

For significant fixes, add to `CHANGELOG.md`: `### Fixed` with the issue, root cause and solution. No unrelated refactoring.
