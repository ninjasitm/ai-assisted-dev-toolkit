# Code Quality Reviewer Prompt Template

Checks that the implementation is clean, tested and maintainable. Dispatch only after spec compliance passes.

```
Task tool (code reviewer):
  Use template at code-review/code-reviewer.md. If the dispatch names a goal-fit check or review contract, follow that contract's reply format instead of that template.

  WHAT_WAS_IMPLEMENTED: [from implementer's report]
  PLAN_OR_REQUIREMENTS: Task N from [plan-file]
  BASE_SHA: [commit before task]
  HEAD_SHA: [current commit]
  UNTRACKED_FILES: [new files not yet tracked]
  Review the uncommitted diff and the listed untracked files; the SHA range alone misses them.
  DESCRIPTION: [task summary]
  GOAL_CONTEXT: [overall goal summary of the whole work, as context only]
  ORIGINAL_REQUEST_AND_AMENDMENTS: [VERBATIM original request and every explicit amendment, pasted as text; the authority]
  CONSEQUENTIAL_FINDINGS: report separately and do not fix them. Scope, approach, requirement, or plan findings go to the coordinator for the planner (see subagent-workflow Plan and Spec Changes).
```

The reviewer returns the Report Format in `.claude/prompt-snippets/review.md` (copied in `code-review/code-reviewer.md`). A format given in the dispatch wins, including a first-line `VERDICT:`.
