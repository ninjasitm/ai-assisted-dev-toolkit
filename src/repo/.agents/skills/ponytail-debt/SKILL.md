---
name: ponytail-debt
description: >
  Harvest every `ponytail:` comment in the codebase into a debt ledger, so the
  deliberate shortcuts and deferrals ponytail leaves behind get tracked instead
  of rotting into "later means never". Use when the user says "ponytail debt",
  "/ponytail-debt", "what did ponytail defer", "list the shortcuts", "ponytail
  ledger", or "what did we mark to do later". One-shot report, changes nothing.
---

Collect every `ponytail:` comment into a ledger so deferrals don't quietly become permanent. Skip `node_modules`, `.git` and build output:

`grep -rnE '(#|//) ?ponytail:' .`  (add your stack's comment prefixes)

One row per marker, grouped by file:

`<file>:<line>, <what was simplified>. ceiling: <the limit named>. upgrade: <the trigger to revisit>.`

Tag a marker naming no upgrade path or trigger `no-trigger`. Optional owner: `git blame -L<line>,<line>`. End with `<N> markers, <M> with no trigger.`, or `No ponytail: debt. Clean ledger.`

One-shot, changes nothing; write a file (e.g. `PONYTAIL-DEBT.md`) only if asked. "stop ponytail-debt" or "normal mode" reverts.
