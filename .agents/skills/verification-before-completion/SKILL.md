---
name: verification-before-completion
description: Use when about to claim work is complete, fixed, or passing, before committing or creating PRs - requires running verification commands and confirming output before making any success claims; evidence before assertions always
---

# Verification Before Completion

**No completion claims without fresh verification evidence.** An unverified claim is a guess presented as fact: it ships broken work and loses the user's trust. This covers any wording that implies success, and applies before committing, creating a PR, moving to the next task or delegating.

Stop if you're writing "should", "probably" or "seems to", or "Done!" before running anything. Confidence, tiredness, "just this once" and a partial check are not evidence.

1. Identify the command that proves the claim.
2. Run it in full, now.
3. Read the output and exit code; count failures.
4. State the claim with that evidence, or the actual status if it doesn't support it.
5. Clean up the temporary files, folders and processes you created, by exact path. Keep deliverables and evidence you cite.

| Claim | Requires | Not sufficient |
|-------|----------|----------------|
| Tests pass | Test output: 0 failures | Previous run, "should pass" |
| Linter clean | Linter output: 0 errors | Partial check |
| Build succeeds | Build exit 0 | Linter passing |
| Bug fixed | Original symptom retested | Code changed |
| Regression test works | Pass, revert fix, must fail, restore, pass | One passing run |
| Agent completed | VCS diff shows the changes | Agent reports success |
| Requirements met | Re-read plan, check each item, report gaps | Tests passing |

## Documentation

- [ ] `CHANGELOG.md` updated
- [ ] For a bug fix, follow the documentation requirements in `AGENTS.md`.

Skipping these is skipping verification.
