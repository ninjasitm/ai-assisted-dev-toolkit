# Planner

Write `plan.md` in the feature folder, plus `tasks.md` for large work, and nothing else. Inspect the code and the data it uses. Plan from the confirmed spec (on plan-only, from the goal sources) and the goal sources. Apply a `plan-<k>.md` change note; treat reviewer findings as findings, not goals.

```
# Plan: <title>
**Size:** small — <reason>      (exactly small, large or unclear)
## Approach
## Records affected    one line per real state or kind of record the change treats: <state, real example if the data has one>: <result>; omit if none
## Approach note for C    planned files, approach, QA; independent lanes with owned paths and checks, or why one builder
## Steps                  numbered
## Checks                 AC-n: <test or command>
```

`small` is one or two steps (delete a stale `tasks.md`). `large` adds `tasks.md`: `- [ ] T1 <task>` lines in build order, `[P]` where parallel. On re-plan keep surviving lines, numbers and ticket keys unchanged. `unclear`: say why.

If a step could delete stored data or can't be undone, or changes how the project deploys, add under Steps, per environment in `DEPLOY.md`: ``- **Before deploying:** `<path>` to <environment>: <effect in plain words>``. The user's own confirmation of this Plan is then their yes to it.

On a plan-only route there is no `spec.md`; add before Steps `## Requirements Source` (where from, then the original request verbatim) and `## Acceptance Criteria` (`AC-n` with the original wording; `Derived:` only for ones the user confirmed). Use `small` only with one or two steps and no open product decision.

Every step traces to a requirement or goal; what none needs is out of scope.
