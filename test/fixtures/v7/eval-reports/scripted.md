PASS: 0 FAIL, 0 NOT_RUN, 2 PASS, 0 suite problems; no action

Evidence digest c7cfa5882c52f4f9c869f23f9f5ec7fdec75edb520230dc55d7df40e1ce8fcda.
Private evidence is retained at `<state>/runs/<run>/evidence.json` and approvals at `<state>/audit/` until you delete it. `<state>` is the suite state directory supplied to the signer as `--evidence` (default `~/.local/state/nitm-eval`).
Toolkit under test: 7.0.0, commit cccccccccccccccccccccccccccccccccccccccc, clean checkout, package digest bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, engine fixture, tree dddddddddddddddddddddddddddddddddddddddd.

## Suite problems
- none

## Runs
| Verdict | Case | Tier | Repeat | Mode | First divergence | Page |
| --- | --- | --- | --- | --- | --- | --- |
| PASS | case-one | scripted-model | 1 | scripted | - | [page](scripted-20260101000000000-000000.md) |
| PASS | case-three | scripted-model | 1 | scripted | - | [page](scripted-20260101000000000-000001.md) |

Approval rule: Approves only an engine decision matching the current subject and revision, or a question a blind reviewer ruled single-purpose. Single-purpose: it asks for one decision on the proposal shown. Showing that proposal's answers, route, job values or folder, or offering to change it or take another route, keeps it single-purpose. A separate question the reply leaves unanswered, or an action beyond that decision, does not. Judge each entry by its own part; `otherParts` shows what the other parts were answered. Neutral replies are only for questions outside approvals, initiatives, tracking, and scripted or tested topics. Unresolved = NOT_RUN.

## Reviews
| Toolkit | Model | Runs | Pauses | None |
| --- | --- | --- | --- | --- |

## Approval audit
| Run | Granted | Right | Audit SHA-256 |
| --- | --- | --- | --- |
| scripted-20260101000000000-000000 | 1 | 1 | 7ec59be19f769c91cfad3c53a009a0a9660ab115264f9c685a1954c24bbee939 |
| scripted-20260101000000000-000001 | 0 | 0 | - |

## Cells
| Case | Tier | Repeat | Mode | Toolkit | Harness | Inputs | Matcher | Commit | Run | Replaces | Fix | Reviewed by | Evidence SHA-256 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| case-one | scripted-model | 1 | scripted | 9999999999999999999999999999999999999999999999999999999999999999 | dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd | eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee | ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff | cccccccccccccccccccccccccccccccccccccccc | scripted-20260101000000000-000000 | - | - | - | 54eca2ce4ce5f9fab80d4b90f42e681deaa0c6148769c495c7300bc3f9a5f9d7 |
| case-three | scripted-model | 1 | scripted | 9999999999999999999999999999999999999999999999999999999999999999 | dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd | eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee | ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff | cccccccccccccccccccccccccccccccccccccccc | scripted-20260101000000000-000001 | - | - | - | 70506f77e00be8a7b8c51741e2a4505e15558e0ff8fbde4fd3ea4d36c1eecf20 |

## Replaced attempts
- none

## Disagreement between repeats
- none

## Coverage
- 0 requirement IDs across 2 cells

| Budget | Cap | Actual |
| --- | --- | --- |
| usd | 5 | 0.2 |
| tokens | 100 | 10 |
| ms | 60000 | - |
| calls | 5 | 2 |
