---
name: finishing-a-development-branch
description: Use when implementation is complete, all tests pass, and you need to decide how to integrate the work - guides completion of development work by presenting structured options for merge, PR, or cleanup
---

# Finishing a Development Branch

Here `AGENTS.md`'s Maintainer Branch and Deployment Policy wins: base `dev`; the approved Factory job's push and PR have standing approval, while commits, other pushes and PRs, merges, releases and deploys need the user's own explicit approval, never Oracle's or another agent's.

Announce at start: "I'm using the finishing-a-development-branch skill to complete this work."

## 1. Verify tests

Run the project's test suite. If it fails, show the failures, say merge/PR can't proceed, and stop.

## 2. Base branch

Use `dev`: `git merge-base HEAD dev`.

## 3. Present exactly these options, without explanation

```
Implementation complete. What would you like to do?

1. Merge back to <base-branch> locally
2. Push, then create a Pull Request (separate approvals)
3. Keep the branch as-is (I'll handle it later)
4. Discard this work

Which option?
```

## 4. Execute

For any Factory job, follow `.agents/skills/factory/SKILL.md` instead of the generic options below; publish approved jobs through `nitm factory publish <job>`, never direct Git or forge commands.

**1. Merge locally**

Obtain explicit user approval for this merge.

```bash
git checkout <base-branch>
git pull
git merge <feature-branch>
<test command>                  # on the merged result
git branch -d <feature-branch>  # only if tests pass
```

**2. Push and create PR**

For a Factory job, stop here and follow `.agents/skills/factory/SKILL.md` (the maintainer wrapper). If unavailable, stop. Choosing this option cannot replace the scoped `/nitm:factory approve` interaction or a protected grant. Never use the generic commands below for a Factory job.

For other work, obtain separate explicit user approvals for the push and PR creation. Choosing this option alone is not approval for both.

```bash
git push -u origin <feature-branch>
gh pr create --base dev --title "<title>" --body "$(cat <<'EOT'
## Summary
<2-3 bullets of what changed>

## Test Plan
- [ ] <verification steps>
EOT
)"
```

**3. Keep:** report "Keeping branch <name>. Worktree preserved at <path>."

**4. Discard:** first show this and wait for the exact word:

```
This will permanently delete:
- Branch <name>
- All commits: <commit-list>
- Worktree at <path>

Type 'discard' to confirm.
```

Then `git checkout <base-branch>` and `git branch -D <feature-branch>`.

## 5. Worktree

For options 1 and 4 only, if `git worktree list` shows the branch in a worktree, `git worktree remove <worktree-path>` (before deleting the branch). Keep it for 2 (the PR may need changes) and 3.

Never delete work without that confirmation, or force-push without an explicit request.
