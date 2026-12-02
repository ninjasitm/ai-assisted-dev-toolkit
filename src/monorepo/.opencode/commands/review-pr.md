---
description: "Review pull request for code quality and best practices"
---

# PR Review

## Agent Dispatch

| Agent | When to use |
|-------|-------------|
| `reviewer` | Standard PR review — correctness, test coverage, patterns |
| `oracle` | Complex PR review — architecture, security, cross-system impact |

Conduct comprehensive code review for pull requests.


$ARGUMENTS

## Project input or bundled fallback

If `.claude/prompt-snippets/review-pr.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

## Primary bundled fallback

# Review Pull Request

Conduct comprehensive code review for pull requests with structured fix tracking.

> **📋 Builds on `.claude/prompt-snippets/review.md` (or its supporting bundled fallback)** — Uses the same review categories and report format. This prompt adds PR-specific workflows: comment retrieval, fix tracking, and thread resolution.

## Usage

```bash
/review-pr 42
/review-pr <PR-or-MR-url>
```

## Orchestrator Checkpoint

> **🛑 For large PRs** (10+ files or 3+ domains): Dispatch specialist reviewers in parallel:
>
> - **Backend Architect** → architecture, API design, database
> - **Frontend Developer** → UI, components, accessibility
> - **Reviewer** → code quality, SOLID, DRY
> - **Documenter** → documentation completeness
>   Each reviewer returns findings independently; the orchestrator merges results.
>   See `.claude/rules-snippets/subagent-workflow.md` for patterns.

## Process

1. **Load PR Context**:
   - Get PR details (title, description, changed files)
   - Extract issue reference if available
   - Read and follow the `code-review` skill for the PR diff rule. Get the PR diff and file changes from the PR host for the PR's base and head. Do not use the local working tree or local branch
   - Evidence boundary: the PR host's base-to-head diff plus the PR's own comments and threads. Staged, unstaged, untracked, and local-branch files are not review input. If the PR diff cannot be fetched, stop and report it
   - **CRITICAL — Comment Retrieval Strategy**:
     1. **Use issue tracker MCP tools** (preferred) to retrieve ALL comments:
        - Get PR/MR details and review comments
        - Get the active PR/MR context
        - Fetch **top-level conversation comments** (often missed!)
        - Fetch **inline review comments** (comments on specific lines of code)
        - Fetch **pending review comments** (from in-progress reviews)
     2. **If MCP tools fail or unavailable**, fall back to the CLI — see the `issue-tracker` skill (the `issue-tracker` skill) for your tracker's API commands.
     3. **Always check BOTH** top-level conversation comments AND inline review comments — agents commonly miss top-level comments by only checking inline review comments
   - Identify which comments are **unresolved/open** vs already resolved

2. **Review PR Comments from ALL Reviewers**:
   - **CRITICAL**: Use `manage_todo_list` tool to create comprehensive todo list
   - Extract and categorize ALL **unresolved/open** PR comments by severity:
     - Critical (blocking issues)
     - High Priority (should be fixed before merge)
     - Medium Priority (important improvements)
   - For each comment:
     - Summarize the reviewer's feedback
     - Assess confidence in the resolution — can you fix this with high confidence?
     - **If the comment is unclear, ambiguous, or you cannot determine the right fix**:
       - **STOP and ask the user for clarification** before proceeding
       - Present 2-3 recommended solutions with trade-offs for each
       - Explain what you understand and what is unclear
       - Do NOT guess at a fix when the intent is ambiguous
     - If confident, propose a resolution plan with 99.9% confidence level
     - Add to todo list with appropriate status

3. **Verify Requirements**:
   - Read and follow the `code-review` skill for the requirements source. If none applies, mark the requirements-fit lens not assessed
   - Check task completion against acceptance criteria
   - Verify all requirements met, or record each gap as a finding

4. **Apply Review Checklist**:
   - Apply all review categories from `.claude/prompt-snippets/review.md` (or its supporting bundled fallback) (Architecture & Patterns, Functionality, Code Quality, Error Handling, Security, Performance, Testing, Documentation)
   - Add all identified issues to todo list

5. **Review Decision**:
   - **✅ Approve**: All criteria met, ready for merge
   - **❌ Request Changes**: Blocking issues found
   - **💬 Comment**: Non-blocking suggestions only

6. **Provide Actionable Improvements**:
   - For each suggestion:
     - Provide clear explanation of why improvement is needed
     - Include specific code examples or patterns
     - Reference best practices or conventions

7. **Output Format**:

   Use the standard report format from `.claude/prompt-snippets/review.md` (or its supporting bundled fallback), including its Lenses block (scope is the PR diff), with these PR-specific additions:

   ```markdown
   ## Review Summary

   **Decision**: [✅ Approve | ❌ Request Changes | 💬 Comment]

   [Concise 2-3 sentence summary of review findings]

   ## PR Comments & Resolution Plan

   | Severity | Reviewer | Comment   | Resolution Plan | Confidence |
   | -------- | -------- | --------- | --------------- | ---------- |
   | Critical | @user    | [Summary] | [Plan]          | 99.9%      |
   | High     | @user    | [Summary] | [Plan]          | 99.9%      |
   | Medium   | @user    | [Summary] | [Plan]          | 99.9%      |

   ## Code Quality Findings

   [Use the standard categories from review.md: Architecture & Patterns, Functionality, Code Quality, Error Handling, Security, Performance, Testing, Documentation]

   ## Action Items Checklist

   - [ ] Fix: [Critical issue 1]
   - [ ] Fix: [Critical issue 2]
   - [ ] Address: [High priority comment]
   - [ ] Improve: [Medium priority suggestion]

   ## Fixes Applied

   _After fixes are implemented, populate this table with every change made:_

   | File              | Issue                           | Fix                              |
   | ----------------- | ------------------------------- | -------------------------------- |
   | `ExampleFile.php` | Missing import → fatal error    | Added `use Namespace\ClassName;` |
   | `ExampleFile.php` | Unreachable code after `return` | Removed dead `break` statements  |
   | `AnotherFile.php` | Field missing from `$casts`     | Added `'field' => 'datetime'`    |

   Every fix must appear in this table — one row per file+issue pair.
   ```

8. **Report Review Status**:
   - Review decision with clear justification
   - Summary of key findings by severity
   - Inline comments for specific code locations
   - Todo list status showing progress
   - Next steps if changes requested

9. **Confirm Execution Plan**
   - If there are changes, ask the user to confirm the execution plan with a (Y/n)

10. **If the plan is confirmed, proceed with fix Tracking with Internal Todo List**:
    - **Before Starting Work**:
      - Use `manage_todo_list` to create comprehensive list of ALL fixes:
        - PR comments requiring fixes (by severity)
        - Code quality issues
        - Potential bugs or security concerns
        - Performance improvements
    - **During Implementation**:
      - Mark ONE todo as `in-progress` before starting
      - Complete the specific fix
      - Test the fix (if applicable)
      - Mark todo as `completed` IMMEDIATELY after finishing
      - Move to next todo and repeat
    - **Never batch completions** - mark each done immediately

11. **Resolve PR Comment Threads After Fixing**:
    - **CRITICAL**: After each comment is addressed and the fix is pushed:
      1. **Resolve the comment thread** via your issue tracker's tools:
         - Use the issue tracker MCP tools to submit a review resolving threads
         - Or reply to each resolved thread with a brief summary of what was fixed
         - Or use the CLI — see the `issue-tracker` skill for your tracker's API commands
      2. **If a comment could NOT be addressed**:
         - Reply to the thread explaining why (e.g., out of scope, needs more context, trade-off decision)
         - Ask the user whether to leave it open or resolve with an explanation
      3. **Verify resolution** — after pushing, confirm the comment threads show as resolved in the PR

## Supporting bundled fallback: .claude/prompt-snippets/review.md

Use `.claude/prompt-snippets/review.md` when present in the project; otherwise follow this copy.

# Code Review

Comprehensive code review checklist for quality, security, and maintainability.

> **📋 This is the base review prompt.** [/review-pr](review-pr.md) and [/review-staged](review-staged.md) build on this with scenario-specific guidance. All three share the same review categories and report format defined here.

## Usage

```
/review <source-directory>/feature/component.<file-extension>
/review feature-name
/review
```

## Orchestrator Checkpoint

> **🛑 For large PRs** (10+ files or 3+ domains): Dispatch specialist reviewers in parallel:
>
> - **Backend Architect** → architecture, API design, database
> - **Frontend Developer** → UI, components, accessibility
> - **Reviewer** → code quality, SOLID, DRY
> - **Documenter** → documentation completeness
>   Each reviewer returns findings independently; the orchestrator merges results.
>   See `.claude/rules-snippets/subagent-workflow.md` for patterns.

> **🛑 Subagent isolation**: For independent quality reviews (especially after implementation), dispatch the Reviewer as a fresh subagent with NO shared conversation context. Shared context creates anchoring bias and causes reviewers to rubber-stamp work they watched being built.

## Process

> **📋 Standards**: Review against `.claude/rules-snippets/coding-standards.md` and `.claude/rules-snippets/testing.md`.

1. **Determine Context**:
   - If file path provided, review that file
   - If feature name provided, review related files
   - If no argument, resolve local scope per the `code-review` skill: staged, unstaged, and new relevant files. Skip unrelated dirty files and name them. Use chat history only to judge relevance

2. **Load Context**:
   - Retrieve file contents and changes
   - Load `AGENTS.md` for project patterns
   - Check linked issues if available
   - **Git context** (when reviewing changes): note the base SHA (before changes) and head SHA (after changes) to scope the diff
   - Read and follow the `code-review` skill for scope rules and the requirements source rule

3. **Conduct Review**:
   Apply the review checklist through the project-standards lens. Assess the requirements-fit lens per the code-review skill, or report it as not assessed. Never write a pass for an unassessed lens.

## Review Categories

### Architecture & Patterns

- [ ] Controllers/handlers are thin (business logic in services/models)
- [ ] Proper separation of concerns
- [ ] Appropriate use of design patterns
- [ ] Follows project architecture from `AGENTS.md`

### Functionality

- [ ] Code does what it's supposed to do
- [ ] Edge cases are handled
- [ ] No obvious bugs or logic errors

### Code Quality

- [ ] Code is readable and well-structured
- [ ] Functions are small and focused
- [ ] Variable names are descriptive
- [ ] No code duplication
- [ ] Follows project conventions from `AGENTS.md`

### Error Handling

- [ ] Errors are handled gracefully
- [ ] User-facing errors are friendly
- [ ] Errors are logged appropriately

### Security

- [ ] No security vulnerabilities
- [ ] Input validation is present
- [ ] Authorization checks in place
- [ ] Sensitive data handled properly
- [ ] No hardcoded secrets or credentials

### Performance

- [ ] No obvious performance issues
- [ ] Database queries optimized (no N+1)
- [ ] Appropriate caching where needed
- [ ] No unnecessary loops or operations

### Testing

- [ ] Tests verify actual behavior (not mocked behavior)
- [ ] Edge cases covered
- [ ] Tests are readable and maintainable
- [ ] No brittle or over-specified tests

### Documentation

- [ ] Complex logic is commented
- [ ] Public APIs are documented
- [ ] README updated if needed

## Report Format

```markdown
## Code Review: [file/feature]

### Strengths

[What was done well — call out good patterns, clean code, solid testing]

### Findings

#### Critical 🔴

- [Must fix before merge — security issues, data loss risks, broken functionality]

#### Important 🟡

- [Should address — performance problems, maintainability concerns, missing error handling]

#### Minor 🟢

- [Optional improvements — style inconsistencies, naming suggestions, documentation gaps]

### Lenses

- Scope: <staged | unstaged | new | range <base>...HEAD | PR #n>
- Skipped: <unrelated dirty or untracked files, with reason | none>
- Project standards: <n findings, or pass with checks made>
- Requirements fit: <pass | n gaps | not assessed>
- Requirements source: <request | linked approved artifact at <exact path or link> | absent (requirements fit is not assessed)>

### Assessment

[✅ Approved | ⚠️ Approved with suggestions | ❌ Changes required]
```

## Review Loop

After findings are reported:

1. **Critical issues**: MUST be fixed before proceeding. Re-review after fixes.
2. **Important issues**: SHOULD be fixed. Reviewer re-reviews after fixes.
3. **Minor issues**: Can be deferred or fixed at implementer's discretion.

If fixes are applied, verify them before marking the review complete.

## Supporting bundled fallback: .claude/rules-snippets/subagent-workflow.md

Use `.claude/rules-snippets/subagent-workflow.md` when present in the project; otherwise follow this copy.

# Subagent Workflow

## 🛑 BEFORE STARTING: Orchestration Checkpoint

**READ THIS SECTION FIRST if you are about to start work.** This instruction file is loaded automatically for multi-step tasks, meaning:

1. **You are likely handling 2+ of:** research, planning, implementation, testing, review, validation
2. **You MUST answer:** Does this task involve independent subtasks or multiple domains?
3. **If YES:** Use a coordinator agent (Feature Builder, TDD, or other) instead of single-agent execution
4. **If NO (single focused task):** Document why you're using a single agent, then proceed

### Signs You Should Use Orchestrator-First

- ✅ Multiple files across different directories
- ✅ Planning phase + implementation phase
- ✅ Multiple independent reviewable chunks
- ✅ Different domain areas (backend + frontend + docs)
- ✅ Test coverage needed alongside changes
- ✅ Architecture decisions before coding
- ✅ Direct code review feedback (no implementation)
- ✅ Research task (no code changes)

### Signs Single Agent Is OK

- ✅ Single file edit
- ✅ Quick typo/syntax fix
- ✅ Small documentation update

**When in doubt, use orchestrator-first.** It is lower-cost than sequential agent work and provides better code review isolation.

---

## Orchestrator-First Principle

**Default to using a coordinator agent for non-trivial work.** Coordinators break complex tasks into focused subtasks and dispatch specialized subagents with context isolation.

### Model Availability Fallback (oh-my-opencode-slim)

Only a confirmed **model unavailable, quota/capacity, or rate-limit** failure qualifies; task, tool, and validation errors do not.

1. Confirm the run is terminal and inspect partial work. Preserve the original agent, task, and context.
2. In the same live OpenCode instance/session and project location, confirm the active Slim preset when runtime access permits. Load the Slim skill, actual user config (`~/.config/opencode/oh-my-opencode-slim.jsonc` or `.json`), and relevant project overrides (known `.opencode/oh-my-opencode-slim.json` or `.jsonc` only). In config, use the ordered `presets.<preset>.<agent>.model` array of `{id, variant}` entries as configured intent; RPC `agentModels` is a map of model strings, not a fallback chain. Do not mistake disk config for merged live state. Resolve conflicting or unknown overrides before proceeding.
3. Verify the next configured model ID and variant with the models tool, then relaunch that same agent/task in the same session once using the explicit `model#variant`. Do not guess IDs, change config, or silently take over. If the fallback cannot be established, runtime/config sources conflict, or the retry fails, report the blocker.

Runtime discovery/authentication must use the active instance and location; never hardcode a host or credentials. **Slim 3.0.7 limitation:** `POST /api/rpc/oh-my-opencode-slim.session-preset.v1/read` (body `{"input":{"sessionID":"<current-session-id>"}}`, current `location[directory]`) returns `output.presetName` and resolved `output.team.agentModels` / `agentVariants`, not the fallback chain. Use these only to confirm the active preset; they do not prove merged effective state or identify the next fallback.

## When to Use Orchestrator + Subagents

- Features spanning multiple files or domains
- Tasks requiring planning → implementation → review cycles
- Work that benefits from domain specialization (backend, frontend, API)
- Any task with 2+ independent subtasks

## When to Use a Single Agent Directly

- Quick one-file fixes or small edits
- Research questions that don't require code changes
- Ad-hoc code reviews (invoke Reviewer directly)
- Simple documentation updates
- Domain-specific advice without implementation

## Available Coordinators

| Coordinator         | Purpose                                      | Dispatches                                                                                                                  |
| ------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Feature Builder** | End-to-end feature development orchestration | Planner, Implementer, Reviewer, Researcher, Backend Architect, Frontend Developer, API Specialist, Admin Portal, Documenter |
| **TDD**             | Red-green-refactor cycle coordination        | Red, Green, Refactor                                                                                                        |

## Domain Specialist Selection

When dispatching implementation tasks, match the specialist to the domain. Autonomous runs use this same routing and never default to one agent (see the `autonomous-mode` skill):

| Domain                             | Specialist             |
| ---------------------------------- | ---------------------- |
| API design, databases, system arch | **Backend Architect**  |
| UI components, state, responsive (UI-only repairs: see UI Work Routing) | **Frontend Developer** |
| API contracts, docs, versioning    | **API Specialist**     |
| Admin dashboards, RBAC, reporting  | **Admin Portal**       |
| Project documentation              | **Documenter**         |
| General / cross-cutting            | **Implementer**        |

### UI Work Routing

Factory's Subagent dispatch table is canonical for UI repairs and rework, and this section states the same rule for any UI dispatch. It overrides the domain table above for UI repairs.

Agent choice:

- **UI-only fixes** (visual-only fixes, regardless of which lens reported them; no interaction-flow, code-lens, or security finding) go to an edit-enabled `designer`. Fallback: `frontend-developer`, then `implementer`.
- **Combined UI/UX work, or mixed UI and code,** goes wholly to an edit-enabled `frontend-developer`. Fallback: `implementer`. Never split a mixed task between agents.
- **Security findings** stay on `implementer`, even when UI is involved.
- A UI builder never reviews its own round. The ux and ui reviews run on a fresh `reviewer`.

Mockups:

- **Simple UI fixes** (contrast, focus states, spacing, copy, or a small layout fix on an existing screen) are implemented directly by the UI builder above, with no question about mockups.
- **Work beyond simple** (a new screen, a layout or flow change, or a visual direction) asks the user once, at spec or plan time, whether they want mockups first. Record the answer in the spec or plan; Factory stores it as `mockups` in `job.json` (`true` or `false`). If no answer is recorded when the affected dispatch is due, obtain it before that dispatch: the UI work waits and is not sent to another agent.
- If mockups are requested, the designer produces them before implementation. The mockup answer does not select the builder. In Factory, use its Subagent dispatch table, including `implementer` for every initial build.
- When a mockup has more than one state to review (for example empty, loading, error and populated, open and closed, or different roles or breakpoints), the designer adds a small floating control to the mockup that switches between those states, so the reviewer can step through each one in place. Keep the control visually separate from the design, and leave it out of the implementation.

Only the user answers the mockup question. Goal-fit checks and Oracle never decide it.

## Orchestration Patterns

### Delegation Default

- **Delegate by default.** Hand substantial, safely separable discovery, implementation, test, and review work to subagents. Do trivial work directly, as listed under "When to Use a Single Agent Directly". A single builder for substantial coupled work is still delegation; see Split Before Dispatch.
- **The coordinator keeps outcome responsibility.** It defines each task's scope, reconciles every result, makes sure verification runs, and reports the final outcome. A subagent reporting success is not the outcome.
- **Work directly only** for trivial changes (one small edit, a quick answer) or when the context is too heavy to hand off cheaply, such as work that depends on large context the coordinator already holds. Say why when you skip delegation.
- **No delegation capability.** If the host offers no subagent dispatch, say so explicitly in the report. Do permitted direct work where it is safe. Never self-review in place of an independent gate: record the gate as pending and end as BLOCKED or WAITING.

### Split Before Dispatch

Run this at the start of each authorized phase (discovery, planning, implementation, verification, review) and again after each batch is reconciled.

1. **Find independent work.** List every substantial unit the phase can start now. Dispatch all ready units whose writable scopes and inputs do not interfere, as one batch. Do not hold a ready lane back to wait for an unrelated one.
2. **Keep unrelated lanes moving.** A blocker pauses only its own lane and that lane's dependents. Record the blocker on that task and continue the other ready lanes.
3. **No work ahead of gates.** Do not start work that needs a gate not yet passed, such as an unpassed review, an unsettled plan, or a missing approval.
4. **No fake splits.** Do not create tasks that restate the same work, add acceptance criteria, or add plan approvals. Split only when units can be completed and checked independently.
5. **No repeated checks.** Do not rerun discovery or status checks that the last batch already covered, unless their inputs changed.
6. **Match dispatch to host capability.** With native parallel dispatch, run ready lanes concurrently. With serial-only subagent dispatch, run the ready lanes one after another and say so in the report. With no subagent dispatch, follow Delegation Default: do permitted direct work where it is safe, never self-review in place of an independent gate, and record that gate as pending.

**Implementation units.** Examine every broad accepted unit, even one that looks like a single task:

- Record either the split or a one-builder reason (for example, "one file, one owner").
- Give each builder one verifiable outcome and a focused brief with: the applicable requirements, owned files, settled input and output contracts and dependencies, and the exact focused check to run.
- The brief adds no task, acceptance criterion, or plan approval. The project lead still owns review of the original request as a whole.
- Independent API and UI work may share a settled contract and run together. A UI unit waits only for unfinished output it consumes, or for a writable file it overlaps with. Shared read-only files create no wait.

**Ownership.** Use the Dependency Graph steps below for read and write sets, and apply these rules on top of them:

- Give each shared resource one owner. Separate shared writes into their own batch.
- With per-task commits, a successor must not overwrite unintegrated work from an earlier task.
- Before assigning a new writer to a prior scope, confirm the prior writer is done or stopped.
- Reconcile exact paths and validation evidence for every result before dispatching dependents.

Required review gates, the independent review or no-subagent fallback in Quality Gates, same-root repair, and settled-state verification still apply to every split.

### Dependency Graph and Parallel Batches (REQUIRED before dispatching)

Before dispatching any task list, the orchestrator builds the dependency graph. No `[P]` marker is required. If a task list has `[P]` markers, treat them as hints and verify them.

1. **Read and write sets.** For each task, list the files, directories, or packages it reads and writes.
2. **Exclusive writable scopes.** Each writer gets a scope no other concurrent task writes. Two tasks that share any writable path are dependent. A task whose write set is unknown or undeclared runs serially until its scope is established from the changed-file list.
3. **Data dependencies.** A task that reads what another task writes waits for that task.
4. **Ready batch.** Tasks whose dependencies are satisfied and whose writable scopes are disjoint form one batch. Dispatch the whole batch together. Tasks with unfinished dependencies or shared writable paths wait until those finish. Their newly ready, disjoint successors then join the next ready batch.
5. **Route by domain.** Backend tasks → Backend Architect; frontend → Frontend Developer (UI-only fixes: see UI Work Routing); API contracts → API Specialist; docs → Documenter; cross-cutting → Implementer.
6. **Track handles.** Record each dispatched task's handle, agent, writable scope, and status until its result is reconciled.
7. **Reconcile before dependents.** Inspect each result (changed files, summary, verification) before dispatching any task that depends on it. If a result changed a path the graph did not expect, stop the affected tasks and re-plan the batch.
8. **Continue the chain.** When a batch's results are reconciled, compute the next ready batch and dispatch it. Do not wait for the user unless a mandatory gate applies or no authorized, unblocked work remains (see Autonomous Execution and Blockers).

**Dispatch shape:** 2+ independent ready lanes → parallel dispatch, one agent per lane. Use `dispatching-parallel-agents` for independent investigations or problems, and `subagent-driven-development` for planned task lists. One ready lane → one builder, with the reason recorded (see Split Before Dispatch). All lanes dependent → sequential. Mixed → dispatch each ready batch together, then continue the chain. A batch with one lane runs alone.

```
Example: 5 tasks → T1 (setup) → T2 (backend API) + T3 (frontend UI) + T4 (docs) → T5 (integration tests)
         Batches: [T1] → [T2, T3, T4] → [T5]
         T2, T3, and T4 run together only because their writable scopes are disjoint.
```

## Turn Completion and Waiting

During active multi-step execution, never end a turn silently, and never treat dispatch or partial progress as completion. End each such turn in exactly one of these states. Informational answers need no status line:

- **DONE:** the requested work is complete and verified under Quality Gates. State the outcome and the validation that ran.
- **WAITING:** name each pending task (handle and agent) and its resume trigger, such as a subagent notification or a user reply at a named gate. List what completed and what remains.
- **BLOCKED / NEEDS-DECISION:** state the blocker or decision, what completed, what remains, and the exact next user action.

Resume mechanics depend on the host:

- When the host notifies on subagent completion, reconcile the notified result and continue with the next eligible batch. Check each handle once per notification.
- When the host cannot resume in the background, do not claim that it will. Either run the batch in the foreground and collect the results within the turn, or end as WAITING and say that the user must send a message to resume, naming the exact step.
- Do not busy-poll. Never loop on status checks.

## Autonomous Execution and Blockers

During multi-step execution, work autonomously within the approved goal, scope, and permissions. Autonomy grants no extra authority.

- **A blocker pauses only the affected task and its dependents.** Independent ready work within authority continues in the next batch.
- **Record each unresolved blocker immediately** in the existing progress record or the conversation: the affected task, what is needed and why, safe options or a targeted input, and the next action. Keep it visible in progress updates and the final report. Never drop it silently.
- **Defer non-global blockers** as follow-up questions while work can safely advance.
- **Stop for user input** only when no authorized, unblocked work remains, or when a mandatory approval, security, or permission gate prevents the remaining work. Agents still running are WAITING, not blocked.
- **Ask clearly.** Present the consolidated outstanding questions through the harness's native question or clarification tool when one is available. Do not assume a tool name or support. Without one, give numbered options or a fill-in block in chat.
- **Answers can arrive early.** Do not require a blocking tool prompt while independent work continues. Report deferred questions in progress updates.
- **Never** silently choose a consequential scope or requirement change, bypass a required human approval, or mark a partially blocked task DONE.

## Long-Session Checkpoint

For sessions that span several batches or a context reset:

- Use existing progress records only: a progress section the plan or task list already has, Factory job notes, or task records, when they exist. Keep the approved goal, current step, active task handles, blocker, and next action in those notes or in the conversation.
- Never add fields to structured files such as Factory `job.json` (the job's documented fields, such as `spec_route`, are set only by the Factory skill), never rewrite accepted requirements or spec/plan text, and never replace an authoritative source with a summary.
- If no such records exist, a short checkpoint in the conversation is enough. Do not create new files for trivial work.
- On resume, reread the accepted source (spec, plan, or task text) instead of relying on the checkpoint summary, and check the working tree before dispatching anything.

## Factory Approvals

Spec and plan confirmations remain mandatory human steps; final approval, escalation, and merge behavior follow the job's `APPROVAL_MODE` and `MERGE_MODE`. Delegation, batching, autonomy, and subagent sign-offs never satisfy spec or plan human confirmation, or human final approval when `APPROVAL_MODE=human`. Mode-defined approver behavior is preserved. Stop at the gate and report it as WAITING or BLOCKED.

## Plan and Spec Changes

- **Route by substance.** An ordinary repair (a fix inside the accepted plan and goals) stays with the builder or specialist that owns the files. A plan or spec change, or any expansion, goes to the planner: the planner authors the revision, and no reviewer, Oracle, or builder does.
- **Order.** The planner authors the revision, then a plan goal-fit check (B) (fit-review), then the applicable existing confirmation (Factory's spec and plan gates, or none where the flow has no gate), then resume the affected work. A PASS on an earlier plan does not cover the revised one.
- **Handoff and resume.** Every handoff and resume carries the verbatim original request and explicit amendments as the goal authority, plus the overall summary and goals as context. The summary is not authority and never replaces them. No new record schema or structured-file field is added: use the existing progress record or the conversation.
- **Expansion.** Oracle may recommend considering a justified in-goal expansion; this is advice, not authorization. Under fit-review's Expansion rule it goes to the planner as a revision request, and no expansion is authorized until the planner's revision passes independent review and any applicable confirmation.
- **Feature Builder.** A standalone Planner-to-Implementer handoff is a bypass: it must get the plan gate and classify each feedback item as a repair or a plan or spec change before implementation.
- **Reviewers.** A reviewer dispatched under a goal-fit check or review contract follows that contract's reply format, not the generic review summary.

## Quality Gates

- Every implementation must pass **Reviewer** before proceeding
- Every plan must pass the plan goal-fit check (B) (fit-review) before implementation begins; the Reviewer gate applies to implementations
- Coordinators should not skip review even for "simple" changes
- If a reviewer requests changes, the original specialist fixes them and re-review occurs

## Model Capacity Fallback

When a subagent stops on a model capacity, quota, session limit, or reset-wait failure (most often Claude), switch its **model** and keep its **agent**. This is automatic for those failures; do not ask first.

- **Same agent, same role.** Re-dispatch the same agent with the same task, permissions, and context (and session, where the harness supports it). Do not substitute an equivalent agent.
- **Model order, one attempt each.** Try the next model in the configured fallback order for that agent. When the order is exhausted, try the harness's known available default, unless it was already tried. Then stop; do not cycle back.
- **Never** retry the same unavailable model, and never wait blindly for a quota reset.
- **Only supported switching.** Change the model through per-call selection the runtime supports, using only fallback models and defaults that are already configured or exposed. Do not invent model IDs, and do not edit persistent or global config, accounts, or billing.
- **Blocker when nothing is left.** If no configured fallback or default is available, or per-call selection is unsupported, the affected task is reported BLOCKED with the question of which model to use. Its dependents stop; independent authorized work continues (see Autonomous Execution and Blockers).
- **Inspect before resuming.** Check what the failed attempt left in the working tree, then resume from that partial work. Never run two writers on the same files at once.
- **Keep review independent.** The reviewer stays a separate agent from the builder, even when the builder moves to a fallback model.
- **Disclose.** The final report names the original model, each fallback attempted, and the model that finished the work.

## Skills Integration

These skills complement subagent workflows:

| Skill                            | When to Use                                      |
| -------------------------------- | ------------------------------------------------ |
| `writing-plans`                  | Creating implementation plans before execution   |
| `subagent-driven-development`    | Executing plans with fresh subagent per task     |
| `executing-plans`                | Following through on plans in a separate session |
| `dispatching-parallel-agents`    | Multiple independent problems to solve           |
| `requesting-code-review`         | Structured review between implementation stages  |
| `receiving-code-review`          | Responding constructively to review feedback     |
| `verification-before-completion` | Quality checks before claiming work done         |
| `finishing-a-development-branch` | Completing work after all tasks pass review      |
| `orient-to-recent-work`          | Build context from recent project activity       |
| `brainstorming`                  | Structured ideation when scope is fuzzy          |
| `systematic-debugging`           | Structured root cause investigation              |
| `using-superpowers`              | Leveraging the full skill system                 |
