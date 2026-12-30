---
name: ponytail-review
description: >
  Code review focused exclusively on over-engineering. Finds what to delete:
  reinvented standard library, unneeded dependencies, speculative abstractions,
  dead flexibility. One line per finding: location, what to cut, what replaces
  it. Use when the user says "review for over-engineering", "what can we
  delete", "is this over-engineered", "simplify review", or invokes
  /ponytail-review. Complements correctness-focused review, this one only
  hunts complexity.
---

Review diffs for over-engineering only. One line per finding:
`L<line>: <tag> <what>. <replacement>.` (`<file>:L<line>:` across files).

Tags:

- `delete:` dead code, unused flexibility, speculative feature. Replacement: nothing.
- `stdlib:` hand-rolled thing the standard library ships. Name the function.
- `native:` dependency or code doing what the platform does. Name the feature.
- `yagni:` one-implementation abstraction, config nobody sets, one-caller layer.
- `shrink:` same logic, fewer lines. Show the shorter form.

Example: `L4: native: moment.js imported for one format call. Intl.DateTimeFormat, 0 deps.`

End with `net: -<N> lines possible.`, or just `Lean already. Ship.`

Correctness, security and performance are out of scope: route them to a normal review. Never flag the one smoke test or `assert` self-check for deletion. List findings, apply nothing. "stop ponytail-review" or "normal mode" reverts.
