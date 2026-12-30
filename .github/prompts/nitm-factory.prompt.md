---
name: "nitm:factory"
description: "Run an opt-in factory job: intake assessment and routing, PRD, spec and plan gates as routed, build in a worktree or in place, reviews, approval, merge (local, or a merge request on the forge)"
tools: ["agent", "edit", "search", "read", "runInTerminal", "terminalLastCommand"]
argument-hint: "[--in-place] [--retro] [--learn] <feature request> | start [--in-place] [--retro] [--learn] <request | KEY | slug | job-id> | approve <job-id> [QA answer] | rework <job-id> <note> | abandon <job-id> | status [--all] | watch [--all] | archive [--all] [--dry-run] | prune [--all] [--abandoned] [--dry-run]"
---

# Factory

Read and follow [.claude/prompt-snippets/factory.md](../../.claude/prompt-snippets/factory.md).

$ARGUMENTS
