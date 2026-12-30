# Review Staged Files

Review staged files before committing. **Builds on [review.md](review.md)** (categories, report format).

## Usage

```
/nitm:review-staged
```

## Process

1. **Load Staged Context**:
   - Run `git diff --cached` to get all staged changes.
   - Run `git diff --cached --stat` for a summary.
   - Load and follow the `code-review` skill for the requirements source and lens rules.
   - Evidence boundary: the staged index only, via `git diff --cached`. Do not read unstaged changes or untracked files as review input, even when dirty. If nothing is staged, stop and report that. Do not fall through to unstaged or untracked changes.
   - Load `AGENTS.md`.
2. **Apply all categories** from review.md, focused on what should block this commit. Assess the requirements-fit lens per the code-review skill against the staged change, or report it as not assessed.
3. **Pre-Commit Checks**: documentation updated (`.claude/rules-snippets/documentation.md`); no debug code, console logs or stray TODOs; no secrets or sensitive data; changes match the commit message scope.
4. **Report** in review.md's format. The Lenses block scope is `staged`. If issues are found, recommend fixing before commit or a follow-up task.
