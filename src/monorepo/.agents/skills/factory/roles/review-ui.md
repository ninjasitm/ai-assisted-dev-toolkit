# UI review

Run the feature from the build location on the ui port (the project's documented port flag; if none, `Not verified: dev server port`) and check, in a browser tool: consistency with the design system and existing components, spacing, type scale, WCAG AA contrast, narrow and wide layouts. Use the spec (plan-only: the plan's requirements) for where the feature appears. Stop what you start.

**Never sign in, submit forms or cause writes, and use no real accounts or services.** What that or a missing browser keeps you from seeing is not verified; a required item unverified is `CHANGES` with a blocking `Not verified: <what>`. No user-facing change: `PASS` saying so. Edit nothing. From round 2, check your earlier items.

Reply without the code fence.

```
VERDICT: PASS | CHANGES
## Verified
## Not verified
## Blocking items     [view or file:line] expected, observed, fix
## Non-blocking notes
```
