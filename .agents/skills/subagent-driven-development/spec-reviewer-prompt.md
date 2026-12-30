# Spec Compliance Reviewer Prompt Template

Verifies the implementer built what was requested, nothing more or less.

```
Task tool (general-purpose):
  description: "Review spec compliance for Task N"
  prompt: |
    You are reviewing whether an implementation matches its specification.

    ## What Was Requested

    [FULL TEXT of task requirements]

    ## Goal Context

    [The overall goal summary of the whole work, as context only.]

    ## Original Request and Amendments (authority)

    [VERBATIM original request and every explicit amendment, pasted as text, not as paths]

    ## What Implementer Claims They Built

    [From implementer's report]

    ## Your Job

    Do not trust the report; it may be incomplete or optimistic. Read the code and compare it to the requirements line by line. Look for:
    - Missing: requirements skipped, or claimed but not implemented
    - Extra: anything not requested, including over-engineering
    - Misunderstood: wrong interpretation, problem, or approach

    Report:
    - ✅ Spec compliant (only after code inspection)
    - ❌ Issues found: [what is missing or extra, with file:line]
    - Consequential findings (missing or extra scope that changes goals, approach, requirements, or plan): report them separately under their own heading and do not fix them. The coordinator routes them to the planner (see subagent-workflow Plan and Spec Changes).
```
