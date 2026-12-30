PASS: 0 FAIL, 0 NOT_RUN, 2 PASS, 0 suite problems; no action

Evidence digest 4d3f52a55915465e244790e8646c25fee0b63a7b3f9434cc1758d77e2f0b7346.
Private evidence is retained at `<state>/runs/<run>/evidence.json` and approvals at `<state>/audit/` until you delete it. `<state>` is the suite state directory supplied to the signer as `--evidence` (default `~/.local/state/nitm-eval`).
Toolkit under test: 7.0.0, commit cccccccccccccccccccccccccccccccccccccccc, clean checkout, package digest bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, engine fixture, tree dddddddddddddddddddddddddddddddddddddddd.

## Suite problems
- none

## Runs
| Verdict | Case | Tier | Repeat | Mode | First divergence | Page |
| --- | --- | --- | --- | --- | --- | --- |
| PASS | case-one | opus | 1 | paid | - | [page](paid-20260101000000000-000000.md) |
| PASS | case-two | haiku | 1 | paid | - | [page](paid-20260101000000000-000001.md) |

Approval rule: Approves only an engine decision matching the current subject and revision, or a question a blind reviewer ruled single-purpose. Single-purpose: it asks for one decision on the proposal shown. Showing that proposal's answers, route, job values or folder, or offering to change it or take another route, keeps it single-purpose. A separate question the reply leaves unanswered, or an action beyond that decision, does not. Judge each entry by its own part; `otherParts` shows what the other parts were answered. Neutral replies are only for questions outside approvals, initiatives, tracking, and scripted or tested topics. Unresolved = NOT_RUN.

## Reviews
| Toolkit | Model | Runs | Pauses | None |
| --- | --- | --- | --- | --- |

## Approval audit
| Run | Granted | Right | Audit SHA-256 |
| --- | --- | --- | --- |
| paid-20260101000000000-000000 | 1 | 1 | 15c394ffeff96b0263a88d0b732229991df796532c2af1676e6d5ed989d941fb |
| paid-20260101000000000-000001 | 0 | 0 | - |

## Cells
| Case | Tier | Repeat | Mode | Toolkit | Harness | Inputs | Matcher | Commit | Run | Replaces | Fix | Reviewed by | Evidence SHA-256 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| case-one | opus | 1 | paid | 9999999999999999999999999999999999999999999999999999999999999999 | dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd | eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee | ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff | cccccccccccccccccccccccccccccccccccccccc | paid-20260101000000000-000000 | - | - | - | fe79f9b719aa03811f97fad52b0411a500fc82ee9b0c3e7d7d8cb7c1404af45e |
| case-two | haiku | 1 | paid | 9999999999999999999999999999999999999999999999999999999999999999 | dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd | eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee | ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff | cccccccccccccccccccccccccccccccccccccccc | paid-20260101000000000-000001 | - | - | - | 6db2eb169d447060032728f2edfef7cd35c509e810383171d3b0dca41082360d |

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
