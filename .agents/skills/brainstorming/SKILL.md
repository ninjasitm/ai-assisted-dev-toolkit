---
name: brainstorming
description: "You MUST use this before any creative work - creating features, building components, adding functionality, or modifying behavior. Explores user intent, requirements and design before implementation."
---

In a monorepo, identify each affected app or package, read its applicable `AGENTS.md` alongside the root context, and use scoped test commands. For app-specific work, use `apps/<app>/docs/features/` (substitute the actual app name); follow project conventions for packages and cross-app work.

# Brainstorming Ideas Into Designs

1. **Understand.** Check the project state (files, docs, recent commits). Then ask about purpose, constraints and success criteria, one question per message, multiple choice where possible.
2. **Explore.** Propose 2-3 approaches with trade-offs, leading with your recommendation and why.
3. **Present the design** in sections of 200-300 words, asking after each whether it looks right. Cover architecture, components, data flow, error handling and testing. Cut unnecessary features, and go back to clarify when something doesn't fit.
4. **Record** the validated design in `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/design.md`. Commit only that file, by exact path, after the user's separate explicit commit approval and applicable `AGENTS.md` checkpoints; design acceptance is not commit approval.
5. **If continuing,** ask "Ready to set up for implementation?", then use `using-git-worktrees` and `writing-plans`.
