---
name: using-git-worktrees
description: Use when starting feature work that needs isolation from current workspace or before executing implementation plans - creates isolated git worktrees with smart directory selection and safety verification
---

# Using Git Worktrees

Here `AGENTS.md`'s Maintainer Branch and Deployment Policy wins: base `dev`; standing approval covers an approved Factory job's own feature-branch push and PR into `dev`. Other pushes and PRs, commits, merges, releases and deploys need the user's own approval, never Oracle's or another agent's.

Announce at start: "I'm using the using-git-worktrees skill to set up an isolated workspace."

## Choose the directory

1. `.worktrees/` if it exists.
2. Otherwise a preference in project config (`grep -i "worktree.*director" CLAUDE.md AGENTS.md .github/copilot-instructions.md`); use it without asking.
3. Otherwise ask: `.worktrees/` (project-local) or `~/.worktrees/<project-name>/` (outside the repo).

**Project-local directories must be ignored before you create a worktree**, or its contents can get committed:

```bash
git check-ignore -q .worktrees
```

If not, ask before adding `.worktrees/` to the repo-root `.gitignore`; commit only that file, by exact path, on `dev` only after the user's explicit commit approval and applicable checkpoints. The global directory needs no check.

## Create

```bash
project=$(basename "$(git rev-parse --show-toplevel)")
path=".worktrees/$BRANCH_NAME"   # or "$HOME/.worktrees/$project/$BRANCH_NAME"
git worktree add "$path" -b "$BRANCH_NAME"
cd "$path"
```

Then run the setup the project files call for (`npm install`, `cargo build`, `pip install -r requirements.txt`, `poetry install`, `go mod download`), and the project's tests as a baseline. If they fail, report it and ask whether to proceed or investigate; otherwise you can't tell new bugs from old ones.

Report:

```
Worktree ready at <full-path>
Tests passing (<N> tests, 0 failures)
Ready to implement <feature-name>
```

## Cleanup after merge

Always remove merged worktrees, only after the merge is confirmed. From the main working tree:

```bash
base=dev
git branch --merged "$base" | grep <feature-branch>
git worktree remove <worktree-path>
git branch -d <feature-branch>
# Remote branch deletion is a separate destructive action; ask the user first.
git worktree list
git worktree prune                          # entries whose directories were deleted by hand
```

`git worktree remove` refuses with uncommitted changes; use `--force` only after confirming nothing valuable remains.

After the `.gitignore` commit or a clean-up, summarize what was done: files committed and where, worktrees and branches removed, locally and on the remote.

Related: `finishing-a-development-branch` (integration and cleanup), `executing-plans` or `subagent-driven-development` (work in the worktree).
