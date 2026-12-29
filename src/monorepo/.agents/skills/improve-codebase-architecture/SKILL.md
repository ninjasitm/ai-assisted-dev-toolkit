---
name: improve-codebase-architecture
description: Opt-in, report-only architecture review. Use only when the user explicitly asks to review a scope or find shallow modules and poor seams. Never edits files or writes to git or a tracker. For over-engineering-only requests, use ponytail-audit instead.
---

# Improve Codebase Architecture

Report, with evidence, where a module boundary might be simpler: one short report in chat.

_Attribution: the candidate-seam approach, deletion test, and depth-versus-shallowness framing are adapted from mattpocock/skills (MIT), `skills/engineering/improve-codebase-architecture/SKILL.md` and `skills/engineering/codebase-design/SKILL.md` at commit `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`. License: https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/LICENSE. This new adaptation copies no source text._

## When to Use

Only on an explicit request ("find shallow modules in `src/billing`"), never on your own initiative, as a side effect, or as a Factory gate. For diff correctness or standards use `code-review`; for over-engineering only, `ponytail-audit`; for test or behavior changes, `test-driven-development` after a decision. With no scope and no hotspot signal, ask for the scope in one line.

## Boundaries

- Read files and local history only. No writing git commands (`commit`, `stash`, `checkout`, `reset`, `fetch`, `pull`, `push`, `add`), edits, new files (HTML and temporary output included), branches, or tracker, PR or ADR writes.
- Don't interview the user; put missing decisions in the report as assumptions and open questions.
- Subagents are optional: a delegated exploration agent is read-only and reports to the caller.
- Plan follow-on work (`writing-plans`) only when the user directs it.

## Process

1. **Scope.** The named scope, else at most 10 recently changed source files from `git log --since="30 days ago" --name-only --pretty=format:`, excluding lockfiles, generated files and docs. State the rule used.
2. **Guidance.** Read `AGENTS.md`/`CLAUDE.md` and ADRs under `docs/architecture/` or `docs/adr/`. A recorded decision outranks a fresh opinion; flag a reversal as a decision to revisit, only when the friction is real.
3. **Evidence.** For each module read its real call sites and the tests of its public interface, citing `path:line`. Record observed friction: bouncing between modules to understand one behavior, an interface nearly as complex as its implementation, a leaking seam, one change touching several places. Caller count and churn are only clues: one caller can be the right seam, a busy module can be well shaped, and neither number alone decides. Don't invent callers, tests or history; say when a check can't run.
4. **Deletion test.** Imagine deleting each suspect module:
   - Complexity vanishes: a pass-through. Verify the behavior is trivial (callers, side effects) before proposing consolidation.
   - It reappears across callers: it earns its keep; don't recommend deleting it.
   - It collects into one better owner: consolidate only with evidence that owner exists and fits.
5. **Candidates.** At most 3, ranked, each with observed friction, a simpler seam in one or two sentences, caller or test evidence, and no unflagged conflict with a recorded decision. Zero is valid.

## Output

Write only this:

```markdown
## Architecture review: <scope>

**Scope rule:** <named | recent hotspots: rule used>
**Guidance read:** <files and ADRs, or "none found">

### Candidates
1. **<name>**: <one-line summary>
   - Friction seen: <observations, with path:line>
   - Current vs proposed seam: <plain language>
   - Deletion test: <vanishes | reappears in <callers> | collects in <owner>>
   - Callers and tests: <path:line list>
   - Maintainability and testability: <what a maintainer touches now vs after, no invented counts; testable through the public interface?>
   - Risk and missing evidence: <what could break, what is unverified>

### Recommendation
<no change recommended | consider candidate N>, in two sentences. List open questions here; don't ask them interactively.
```

With no candidate, Candidates reads "None met the bar" plus one line per module checked.
