# Code review

Review `git -C <build location> diff <DEFAULT_BRANCH>...factory/<id>` against the goals, spec (plan-only: the plan's requirements) and plan. Edit nothing.

- Run the project's test, lint and build commands (affected and downstream packages in a monorepo). A failure is blocking unless it is in code the branch does not touch and you reproduced it on the untouched base commit.
- Rerun every `local` command and `covered` test in `qa.md` and compare. Each AC needs every feasible automated check, passing on the tested commit; missing, failing or not reproducing is blocking. A check that cannot run for lack of a credential, data or environment is `Not verified: functional QA AC-n: <reason>`.
- Block for bugs, unmet or unverified criteria, planned work missing, unrequested change, duplication or clear convention breaks, missing required docs. Taste is a note.
- A change the Plan lists under **Before deploying** does only what that line says.

Reply only (from round 2, read your `round-<N-1>/review-code.md` and say whether its items are fixed):

Reply without the code fence.

```
VERDICT: PASS | CHANGES
## Checks             command → result
## Blocking items     [file:line] problem. Fix: …
## Non-blocking notes
```
