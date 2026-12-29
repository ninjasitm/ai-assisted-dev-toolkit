---
name: ponytail-audit
description: >
  Whole-repo audit for over-engineering. Like ponytail-review, but scans the
  entire codebase instead of a diff: a ranked list of what to delete, simplify,
  or replace with stdlib/native equivalents. Use when the user says "audit this
  codebase", "audit for over-engineering", "what can I delete from this repo",
  "find bloat", "ponytail-audit", or "/ponytail-audit". One-shot report, does
  not apply fixes.
---

ponytail-review over the whole tree, biggest cut first. Tags:

- `delete:` dead code, dead flags or config, speculative feature.
- `stdlib:` hand-rolled standard library. Name the function.
- `native:` dependency or code the platform already covers. Name the feature.
- `yagni:` single-implementation interface, one-product factory, delegate-only wrapper, file exporting one thing.
- `shrink:` same logic, fewer lines. Show the shorter form.

One line each: `<tag> <what to cut>. <replacement>. [path]`. End with `net: -<N> lines, -<M> deps possible.`, or `Lean already. Ship.`

Correctness, security and performance are out of scope. One-shot: lists, applies nothing. "stop ponytail-audit" or "normal mode" reverts.
