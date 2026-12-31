# Factory (opt-in)

A file-driven pipeline for feature-sized work. One orchestrator session runs a feature through intake → spec → plan → build → review → approve → merge. Agents get their context only from files, and each agent writes only its own file. Feature docs live in feature folders (see Feature folders); job copies and reports live in `factory/jobs/`.

The factory is **opt-in**. It sits alongside Feature Builder and TDD and changes nothing they do. Nothing runs until you invoke `/nitm:factory`. Quick fixes stay direct.

Orchestrator: the `factory` skill. It runs on the native `planner`, `implementer`, and `reviewer` agents, using the role briefs bundled with that skill. See [Harnesses](#harnesses).

Toolkit v7 splits the work. The standalone `nitm` engine makes the deterministic decisions: route and readiness previews, revision-bound transitions, evidence references, authority checks before any external effect, and the root roadmap. Agents keep interpretation, drafting, review and semantic judgment. The engine never approves, accepts or publishes on its own. See [Operator authorization](#operator-authorization).

## Install

1. **Install it.** The toolkit installer copies this folder into your project root as `factory/`.
2. **Document your commands in `AGENTS.md`.** Agents read setup, dev, test, lint, and build commands from there, and the dev command must document how to pass a port (a flag or an env var). In a monorepo, document the root commands and the filtered form for each app and package, for example `--filter=<app>`. Without them the factory stops and asks you. Edit `factory/worktree-bootstrap.md` for the setup each new worktree needs (see Build location).
3. **Fill the Factory settings** in this project's `factory/README.md`. Bootstrap does this when it runs.
4. **Commit** `factory/README.md` and `factory/.gitignore`, along with any project-local factory skill copy. Runtime state is ignored (see Layout). Feature docs in the feature folders are committed with the code.
5. **Run it** from your harness: `/nitm:factory <feature request>` to start from a request, or `/nitm:factory start <KEY | slug | job-id>` to pick up an existing feature. See [Harnesses](#harnesses) for each entry point.

The package carries the `nitm` engine binary for each supported platform, with its SHA-256 manifest. Before use, the installed package checks the binary against that pinned digest. If the check fails, Factory refuses and writes nothing; reinstall the package rather than copying a binary in by hand.

## Placeholders

| Placeholder | Meaning | Default |
| --- | --- | --- |
| DEFAULT_BRANCH | Branch jobs start from and merge into | `main` |
| FACTORY_PORT_BASE | Base dev-server port. Job `n` uses builder `base + 10n`, ux `+1`, ui `+2` | `5100` |
| APPROVAL_MODE | `human`: stop at `awaiting-human` for `/nitm:factory approve`. `auto`: run the publish procedure on an agent `APPROVE` (local merge, or push and open an MR under `push-mr`; the forge merge stays yours unless you decide otherwise: a protected host with a live grant, or `nitm factory merge` on your decision). Spec and plan gates run in every mode. Publication needs your own consent, given in chat (see [Merge modes](#merge-modes)) | `human` |
| FACTORY_REVIEW_LENSES | Comma list from `code, security, ux, ui` | `code, security` |
| FACTORY_FEATURE_PATHS | Feature-folder roots, comma list, relative to the repo root. `*` matches one folder name. Search covers every root. New folders go to the first root without `*`, or to a `*` root when the request's code sits in one app | monorepo: `apps/*/docs/features, docs/features`; repo: `docs/features` |
| MERGE_MODE | `local`: `--no-ff` merge here, never pushed. `push-mr`: push and open a merge or pull request (see Merge modes). Any other value is `local` | `local` |
| PREVIEW_MERGE | Local preview settings, a JSON object: `enabled`, `stack`, `deployCommand`, `deployAgent`, `healthChecks`. Active only for `local` with `enabled` true, a local `stack`, and a deploy command or agent. See `references/preview-merge.md` in the Factory skill | `{"enabled": true, "stack": null, "deployCommand": null, "deployAgent": null, "healthChecks": []}` |

The seven settings in this table are project preferences. They never grant authority: operator policy sets the maximum, a project value can only narrow it, and no setting waives the spec or plan gate, accepts work or publishes it. Unrecognized values follow the rules in the table.

`ux` and `ui` need browser tooling to verify anything. Without it they report every check as `Not verified`, and the job goes straight to `needs-human`. Enable them only when your agents can drive a browser.

## Invocations

| Command | What it does |
| --- | --- |
| `/nitm:factory <request>` | Intake: the orchestrator reads the project and the features it touches, asks only the glaring questions, then asks you to continue or change the answers. Nothing is created before that |
| `/nitm:factory start <request \| KEY \| slug \| job-id>` | Find or create the feature folder, then start a job, or resume the open job for it (for example one waiting at a gate) |
| `/nitm:factory approve <job-id> [QA answer]` | At preview `ready`, use only after testing the displayed commit: the bare command means every listed check passed. It passes the QA checks for the existing merge, records no acceptance, and does not merge again. Outside preview, publish an eligible job: merge locally, or under `push-mr` publish with `nitm factory publish`. After the forge merges the MR, run it again to record the merge. It never records acceptance, which you give separately. On a `merged` job, update existing tickets per [tracking](../.agents/skills/factory/references/tracking.md). |
| `/nitm:factory rework <job-id> <note>` | Start a fresh builder with your note and a fresh retry budget |
| `/nitm:autonomously [what] [until <time> \| for <duration>]`, `/nitm:autonomously off` | Start or end an autonomous run: Oracle answers questions, and what only you can decide waits for the end. See the `autonomous-mode` skill's `run.md` |
| `/nitm:factory abandon <job-id>` | Close a job that will not continue. Nothing is merged. Removes its worktree and branch only when the branch has no unmerged commits. Tickets stay as they are |
| `/nitm:factory status [--all]` | Summarize open jobs from their `job.json` files. Closed jobs are hidden unless `--all` |
| `/nitm:factory watch [--all]` | Show the status table, then print the command for the live view to run in a terminal (read-only). Closed jobs are hidden unless `--all` |
| `/nitm:factory archive [--all] [--dry-run]` | Move closed jobs to `factory/archive/`. Open jobs never move. See [Archive](#archive) |
| `/nitm:factory prune [--all] [--abandoned] [--dry-run]` | Permanently delete closed jobs from `factory/jobs/` and `factory/archive/`, after one confirmation. Open jobs and feature folders are never touched. See [Prune](#prune) |

`--in-place` can follow either form (`/nitm:factory --in-place <request>`, `/nitm:factory start --in-place <...>`). It builds in the main checkout instead of a worktree. See [In-place builds](#in-place-builds). `--retro` works the same way: it turns on the advisory retro report for a new job (see [Retro](#retro)). `--learn` works the same way for the Learn report (see [Closeout and learn](#closeout-and-learn)).

There is no queue. Start each feature with a request, a ticket key, or a slug.

Completion, acceptance and publication are recorded separately. A job is complete when its implementation and required passing checks are recorded. Only your explicit acceptance decision accepts it, given separately from `/nitm:factory approve`. Publication needs its own authorization, and an authorized publication does not wait for acceptance. Each record is checked on its own before the job moves on.

## Intake and routing

Every new or materially changed request goes through `grill-me` before routing. That assessment is mandatory; questions are asked only for consequential uncertainty. Verbatim requests and amendments are preserved. An unchanged resume reuses the confirmed intake and asks nothing again.

Routing applies the first matching row:

| Priority | Condition | Route |
| --- | --- | --- |
| 1 | Existing compatible job | Reconcile recorded state, evidence and amendments; resume unchanged routing unless material changes require re-entry |
| 2 | Changed approved outcome or scope | Amend the PRD or outcome definition, reconfirm and reclassify; invalidate dependent approvals |
| 3 | Supplied-only executable implementation task | Existing direct-task safeguards, with no mandatory exploration or invented artifacts |
| 4 | Exploratory or unresolved intent | Brainstorm → `grill-me` → classify |
| 5 | Bounded fix or routine maintenance | Existing fix or maintenance workflow; escalate if product behavior expands |
| 6 | Eligible small new request, including a new capability | Confirmed plan-only |
| 7 | Full feature or multi-phase initiative | PRD → Spec → Plan |
| 8 | Existing feature adjustment | Outcome definition → Spec → Plan |
| 9 | Other defined development work | Outcome definition → Spec → Plan |

A full feature introduces a distinct product capability or an independently meaningful user journey. An adjustment changes an existing capability without redefining its outcome. An uncertain classification asks a question rather than guessing. `nitm workflow evaluate` returns the same decision for recorded facts as a preview; supplied facts never authorize a transition. Mandatory maintainer gates override every route. The outcome planning rules live in `.claude/rules-snippets/outcome-planning.md` when Claude Code is installed.

## Harnesses

The orchestrator and agents are the same in every harness. Each harness has its own entry point. Every role runs on a native agent: `planner` for the spec writer, the builder agent named by the routing rule (`implementer`, `designer`, or `frontend-developer`), and `reviewer` for each review lens and the approver, with the lens or approval mode named in the dispatch. The role briefs bundled with the `factory` skill hold the Factory rules.

Typed names: `/nitm:<name>` in Claude Code, OpenCode and Copilot, `/nitm-<name>` in Cursor, `$nitm-<name>` in Codex. The old names (`/factory`, `/plan`, ...) still work only where a project kept its own old command file.

| Harness | Entry point | Native agents |
| --- | --- | --- |
| Claude Code | `/nitm:factory` (`.claude/commands/nitm/factory.md`) | `.claude/agents/` |
| GitHub Copilot | `/nitm:factory` prompt (`.github/prompts/nitm-factory.prompt.md`) | `.github/agents/` |
| Cursor | `/nitm-factory` (`.cursor/commands/nitm-factory.md`) | `.cursor/agents/` |
| OpenCode | `/nitm:factory` (`commands` entry `nitm:factory` in `.opencode/opencode.jsonc`) | `.opencode/agents/` |
| Codex | `$nitm-factory` (`.codex/skills/nitm-factory/`), reading the `factory` skill | No native agent definitions. Role briefs run directly; spec and plan acceptance requires an independent review session. Single-session role switching cannot satisfy that gate (see Harness notes in the skill). |

In OpenCode with the Slim plugin, `oracle` runs only the read-only goal-fit checks (spec A, plan B, approach C) and never reviews or approves. Read-only blocker consultation in the autonomous pass stays allowed and never authorizes anything. `designer` can be a UI builder for UI-only fixes, or an optional ux/ui reviewer when configured edit-denied. Every other role uses the native agents; see the dispatch table in the Factory skill.

## Feature folders and sizing

Each job belongs to a feature folder: `docs/features/<KEY>-<slug>/` at the repository root, or `apps/<app>/docs/features/<KEY>-<slug>/` for work in one app (`<slug>` in place of `<KEY>-<slug>` before a ticket exists). The roots come from `FACTORY_FEATURE_PATHS`. The spec writer puts `spec.md` there on the spec route. A plan-only job has no `spec.md` (see Spec route). Then the plan step adds `plan.md`, which carries the size, and, for large work, a slim `tasks.md`, one line per task:

```
- [ ] T1 <one-line task> [P] — PROJ-1235
```

Where a new folder goes:

- Code in one app: `apps/<app>/docs/features/`. The per-app docs rules still cover the app's own docs.
- Code in several apps, or none: the root `docs/features/`.
- An existing folder stays where it is. Every root in `FACTORY_FEATURE_PATHS` is searched.

Sizing is decided in `plan.md`:

- **Small** (one or two steps): `plan.md` only on the plan-only route, or `spec.md` and `plan.md` on the spec route. No tickets.
- **Large**: `tasks.md` plus tickets, when your `AGENTS.md` documents a project management tool. Otherwise `tasks.md` only.
- **Unclear**: the orchestrator asks you at the plan gate.

### Managed features and dispositions

A managed feature is one registered in the roadmap, or one adopted through the Spec or plan-only route. Each managed feature has exactly one disposition in `docs/roadmap.json`: an initiative association, or, only for genuinely non-product work, an explicit operational classification. Product work is never classified as operational to pass validation. A new managed feature resolves its disposition at the existing applicable gate; plan-only resolves it at the plan confirmation. Inherited or unambiguous mappings need no extra prompt.

Supplied tasks, fixes and routine maintenance that do not become managed features need no feature folder, PRD, initiative or planning record. A directly supplied feature without an association is recorded as pending; see [Pending feature reconciliation](#pending-feature-reconciliation).

### Spec route

When the configured Factory workflow supports the plan-only route, intake may propose it; it skips `spec.md` and the spec gate, only for a small, well-defined job: its requirements and acceptance criteria are clear, it has no open product decision, and the total working context it needs (instructions, files, and expected tool results) stays confidently below 100,000 tokens with a reasonable margin. Near or unknown means the spec route. The estimate is judgment, not a tokenizer, and the limit is not enforced across harnesses. A new feature only: an existing feature folder, spec, plan, or job always takes the spec route. Intake shows the route and its basis; you confirm the skip there, or choose the spec route. Anything else takes the spec route, and so does a job with no recorded route. Plan-only still needs the plan goal-fit check (B) and your plan confirmation. If its plan turns out larger or unclear, or broader than the request, the job returns to the spec route and its spec gate. Jobs created before this route existed keep the spec route.

## Autonomous build

After plan confirmation, a build follows the `autonomous-mode` skill. It finishes every unblocked approved item first. Technical blockers go to a read-only Oracle, once for each unchanged input, and its advice is guidance, not approval. Work that still needs a person is parked and listed as exact next steps, in `build.md` under `## Needs you`. The job stops at `needs-human` only after that. A parked item keeps the job from READY, so it is never reviewed as finished or approved. Plan-only jobs have no `tasks.md`: their units are the approved plan steps. An interrupted build reruns the builder. A finished BLOCKED build with valid parked records re-enters the pass on `/nitm:factory start`, without a builder rerun. Oracle's answers are saved in `build.md` under `## Oracle advice`, one line per key, so a re-dispatch never asks again.

## Retro

`--retro` (or `"retro": true` in `job.json`) turns on an advisory retro report for one job; `RETRO` `on` in [Project settings](#project-settings) turns it on for every new job (missing means `off`; the installer asks). It is offered once, only after your explicit acceptance is recorded in `job.json`. It never runs after an approver `APPROVE` or `ESCALATE`, after passing tests, or after publication alone. The report is `round-<round>/retro-<decision>.md` in the job folder, where `<decision>` is `approve` or `escalate`. Its first two lines copy the basis of the current `decision.md` (`Decision` and `Tested commit`). If a report with the same basis exists, the run is skipped; an existing report is never overwritten. A job without `--retro`, and every legacy job, has no retro. Retro never changes a stage, verdict, approval, gate or merge.
## Closeout and learn

`--learn` (or `"learn": true` in `job.json`) turns on an advisory Learn step for a job that finished. It runs once, after the merge is verified and recorded in `job.json` (`merge`), and before cleanup removes the branch or worktree: after a local merge's tests pass, or after the forge reports a `push-mr` request merged. It runs only for an approved decision. It never runs for an escalated, abandoned, or unmerged job, and `/nitm:factory approve` only recovers a missing report, with no repeat of the merge, cleanup, or approval. It writes one short `factory/jobs/<id>/learn.md`, which proposes no change, one memory entry, or one small diff. Nothing is applied: an approved entry or diff is a separate later step. A later job reads `docs/agent-memory.md` (or the memory file an `AGENTS.md` pointer names) at intake, only for entries that match its request, as advice that never widens scope. Learn is off by default, and it is independent of Retro.

## Gates

Every job stops at the plan gate, in every approval mode, before anything is ticketed or built. A spec-route job stops at the spec gate first:

Before any confirmation, an independent read-only Oracle, or reviewer when Oracle is unavailable, checks goal fit. Revisions and resumed gates are reviewed again. Missing independent review blocks acceptance, including single-session Codex use; it does not block discussing unresolved decisions. If the original requirements cannot be recovered, the operator must confirm the recovered baseline rather than treating an agent-written summary as the original request. Autonomy, approval modes and grants never satisfy these gates.

1. **Spec gate** (`awaiting-spec`, spec route only). You read the spec summary, the acceptance criteria count, each open `[PRODUCT DECISION]` item, and open questions. Answer every open decision before you confirm: answers go in your change request, are saved as `spec-<k>.md`, and the spec writer records each one as `[DECIDED]`.
2. **Plan gate** (`awaiting-plan`). You read the plan, the tasks, the size, the tracking proposal, and the build mode. Confirm, request changes (saved as `plan-<k>.md`), or change size, tracking, or build mode. Requests that touch the spec go back through the spec gate.

Session ended at a gate? `/nitm:factory start <job-id | slug | KEY>` shows that gate again. A job whose build has started resumes without the prompt. A job that stopped before its build because a spec or plan step failed reruns that step with `/nitm:factory start <job-id>`.

## Approval modes

When local preview is active and eligible, both modes merge and deploy locally first, then wait at `needs-human` with `substate` `preview` for your QA answer. The job never enters stage `merged` without that pass. Use `/nitm:factory approve <id>` to pass the displayed checks, or `/nitm:factory rework <id> <failed row and observation>` to report a problem. The `awaiting-human` instructions below apply only outside preview.

- **`human`** (default). An approved job stops at `awaiting-human`. Read the branch and the QA handoff in `qa.md`, answer any pending human check, then run `/nitm:factory approve <job-id>`.
- **`auto`**. After an agent `APPROVE`, the job runs the publish procedure without the human step before publishing: a local merge, a preview on the local stack (which still waits for your QA pass), or a forge request under `push-mr` (the forge merge stays yours unless you decide otherwise, as in the setting table). The approver still escalates anything touching auth, payments, data security, deployment, migrations, email, production data, new dependencies, or unresolved product decisions. A job with a human QA check still stops at `awaiting-human`, because that check is required validation. Update existing tickets when work changes per [tracking](../.agents/skills/factory/references/tracking.md), without waiting for approve. Publication under `auto` still needs your consent for `nitm factory publish`; the approver's `APPROVE` is never consent.

Any value other than exactly `auto` is treated as `human`.

## Build location

By default each job builds in its own git worktree on branch `factory/<id>`, so the main checkout stays free. A job's `job.json` records this in `worktree` (`true`) and the worktree path in `worktree_path`. Worktrees live in `.worktrees/<id>/` at the git root; the factory adds `.worktrees/` to `.gitignore` if it is missing.

Tools that do not honor `.gitignore` (Jest/Vitest test discovery, ESLint, `tsc`, workspace globs) should exclude `.worktrees/`. The local merge runs tests in the main checkout while other job worktrees may still exist.

### Worktree bootstrap

Before the builder starts in a new worktree, the factory runs the steps listed in `factory/worktree-bootstrap.md`: one shell command per line, in order, from the worktree root. Typical steps install dependencies or vendored packages, copy `.env` from the main checkout, and create or migrate a database for the job. The file ships with no active steps, so edit it for your project. Each step receives `FACTORY_JOB_ID`, `FACTORY_PORT_BUILDER`, `FACTORY_WORKTREE`, and `FACTORY_MAIN_CHECKOUT`.

Steps must be safe to run again, because rework reruns them. A failing step stops the build and writes `bootstrap.md` in the job folder. Fix the cause, then run `/nitm:factory rework <job-id>`. In-place builds skip the bootstrap.

### In-place builds

Ask for an in-place build with `--in-place`, or by saying so at intake or at the plan gate. The build then runs in the main checkout, on branch `factory/<id>`.

- The job starts only when the main checkout is on the default branch with no tracked changes outside the feature folders, no other in-place job is open, and no worktree job holds its build location. Otherwise the job waits at the plan gate and says why.
- While the job is open, the main checkout stays on `factory/<id>`, except during a local merge or preview: then it is on the default branch and stays there through preview QA and any stop-and-report state, and Factory switches it back to `factory/<id>` when a rework starts. Do not switch branches by hand during normal operation. If Factory stops and reports a checkout mismatch, use its expected branch and SHA to restore the checkout before requesting rework.
- The feature docs are committed on the branch when the build starts, so the main checkout has no tracked feature-doc changes to block a merge.
- The merge switches the main checkout back to the default branch and removes only the branch, not a worktree.
- A worktree job cannot merge while an in-place job holds its build location, and an in-place job cannot start while a worktree job holds one. Each refusal names the job in the way.

## Merge modes

Set `MERGE_MODE`. The approval gates are the same in both modes.

- **`local`** (default). The merge runs in the main checkout: `--no-ff`, the test commands, then the worktree and branch are removed. Nothing is pushed. Use it for a solo repo with no forge review.
- **`push-mr`**. After approval, the branch is pushed and the request opened only by `nitm factory publish <job>`. It needs your separate consent, given in chat (`auto-pr` for the project, or your yes to this job's commit, destination and base, then `publish <job> --yes <commit>`). It never force-pushes, never pushes the base branch and refuses if the base moved. Review and merge on the forge, or let `nitm factory merge <job-id>` merge it on your decision. Update existing tickets at merge per [tracking](../.agents/skills/factory/references/tracking.md), then run `/nitm:factory approve <job-id>` to verify the merge and remove the worktree and branch. It records the merge, not your acceptance. It needs the forge's CLI, authenticated.

`push-mr` suits forge-reviewed setups, where required reviews or CI gates sit on the forge after your approval.

## Functional QA (`qa.md`)

The builder writes the QA plan into `qa.md` in the feature folder, on the job's branch, before it writes code. After the final code commit it records each check: the command, the expected result, the observed result, and `pass`, `fail`, `not run` (with the reason), or `NA`. Acceptance criteria that need a person are marked `human`, and their handoff lists the numbered steps, the expected results, and the response template.

- **Automated checks** run for every criterion on the job's tree. A failed check goes back to the builder. A check that could not run because a credential, data, or environment is missing stops the job for you, as a `Not verified` item.
- **Human checks** are added only where a person must judge: a new flow, or a judgement no safe automated check settles. They supplement the automated checks. The job waits at `awaiting-human`, even in `auto`. Answer the handoff with `PASS` and `accept`; a QA `accept` is a check result for that commit, not job acceptance. `/nitm:factory approve` saves your answer in `build.md` and merges only when every human check reads `PASS` with `accept`. A failure or rejection means `/nitm:factory rework <job-id> <note>`.
- **Optional checks** are listed as limitations. They never block.

The approver reads the functional QA record and escalates on a failed, missing, or stale check. Automated evidence is required, and any designated human checks must pass before acceptance. Only the suggested checks are optional. In local preview, the displayed per-job QA answer covers the required human rows on the running commit, and a missing `qa.md` is only noted when the job has no `local` or `human` criteria. Outside preview, the orchestrator prints blocking `Not verified` items and failed, not-run, or stale automated checks first. Only `## Not covered by automated tests` items appear under `Suggested checks before /nitm:factory approve — not a gate`. At preview `ready`, use the per-job handoff instead.

## Tickets

Tracked jobs and jobs with existing tickets update them per [tracking](../.agents/skills/factory/references/tracking.md), even when untracked:

| Job event | Tickets |
| --- | --- |
| Build starts | In Progress |
| Review starts | In Review |
| Merge or release | Update now; Done only when all ticket tasks and the project’s definition of done are met |
| Job abandoned | Left as they are |

Update only tickets covering current work; comment on partial progress. If done is undefined, leave the last clear state and say so. A development-branch merge is not a release. The orchestrator uses the project's status names, and asks once for them if it does not know them. If an update is forbidden or fails, report it and ask; record failures. It never blocks the pipeline.

## How a job runs

1. **Intake.** For `/nitm:factory <request>`, the orchestrator reads the project and asks only the glaring questions. You answer them, then choose to continue or change the answers. Nothing is created before you continue.
2. **Spec** (spec route only). `planner` (spec mode) inspects the code and writes `spec.md` with numbered acceptance criteria.
3. **Spec gate** (spec route only). You confirm the spec, or request changes.
4. **Plan.** `planner` in plan mode writes `plan.md` (with the size) and `tasks.md` for large work.
5. **Plan gate.** You confirm the plan, or request changes. Nothing is ticketed or built before you confirm.
6. **Tickets and build location.** If tracked, the parent and sub-tasks are created and their keys are written into `tasks.md`. The folder is renamed to carry the key. Then a builder gets its own git worktree on branch `factory/<id>` (bootstrapped first, see Build location), or the in-place branch. The job's feature docs are committed on that branch.
7. **Build.** The builder follows TDD, ticks `tasks.md` as it completes tasks, writes `build.md`, and writes `qa.md` (its functional QA plan before the code, and its results after).
8. **Review.** Every configured lens reviews the branch, and each reviewer's report is saved as `round-N/review-<lens>.md` with `VERDICT: PASS` or `VERDICT: CHANGES`.
9. **Repair.** Any `CHANGES` sends the builder back to fix it. Two repairs at most, so three review rounds. Then the job escalates to you.
10. **Approve.** `reviewer` in approval mode (fresh context) returns `APPROVE` or `ESCALATE`, and the orchestrator writes it to `decision.md`.
11. **Merge.** `local` mode: local only, never pushed. `push-mr` mode: publish the request with `nitm factory publish`, then use `/nitm:factory approve <job-id>` to reconcile the current request state; only a verified forge merge is recorded as merged (see Merge modes). For `local`, the `--no-ff` merge runs the affected apps and packages test commands before cleanup; feature docs in the main checkout are set aside first (copies in `main-copies/`).

Jobs that escalate (`needs-human`) keep their branch and worktree so you can inspect them. Use `/nitm:factory rework` or `/nitm:factory approve` to continue.

## Abandon

`/nitm:factory abandon <job-id>` closes a job that will not continue. It merges nothing. The worktree and branch are removed only when the branch has no unmerged commits. Tickets stay where they are, and the report lists their keys. A `push-mr` request stays open on the forge; the report gives its URL for the operator to close. An abandoned job cannot be resumed: `/nitm:factory start <slug or KEY>` starts a new one.

## Archive

`/nitm:factory archive [--all] [--dry-run]` moves closed jobs (`merged` or `abandoned`) from `factory/jobs/` to `factory/archive/`. Open jobs never move. `npx nitm-ai-assisted-dev-toolkit factory archive` makes the same moves on its own. `/nitm:factory archive` runs it, then handles branches.

- By default, only jobs last updated more than 7 days ago move. `--all` moves every closed job.
- `--dry-run` lists what would move and moves nothing.
- Archived jobs cannot be resumed. `/nitm:factory start <archived-id>` says the job is closed. Their ids still count, so new job ids never repeat until a prune removes them.
- For each archived abandoned job whose branch still exists, the orchestrator asks once whether to delete the branch and its worktree. Nothing is deleted without your yes. Branches of merged jobs are only listed.

## Prune

`/nitm:factory prune [--all] [--abandoned] [--dry-run]` permanently deletes closed jobs from `factory/jobs/` and `factory/archive/`. By default only `merged` jobs are deleted; `--abandoned` also deletes `abandoned` jobs. The age rule is the same as archive: jobs last updated more than 7 days ago, and `--all` drops the age limit. The list comes first, and nothing is deleted until you confirm once in chat. A pruned job cannot be recovered. Open jobs and feature folders are never touched.

Without `--abandoned`, abandoned jobs are kept and counted, and the flow offers to rerun with it. When abandoned jobs are pruned, each one whose branch still exists gets the same per-branch question as archive. Merged branches are only listed. `npx nitm-ai-assisted-dev-toolkit factory prune` lists by default; add `--yes` to delete (and `--abandoned` to include abandoned jobs).

## Layout

```
<feature root>/           tracked by the project (roots: FACTORY_FEATURE_PATHS)
  <KEY>-<slug>/
    spec.md               spec route only
    plan.md
    tasks.md              large work only
    qa.md                 builder, on the branch: automated evidence and required human checks (gate); suggested checks (optional)
factory/
  README.md               this file
  .gitignore              ignores jobs/ and archive/
  worktree-bootstrap.md   setup steps run in each new worktree (edit for your project)
  jobs/                   runtime state (ignored by git)
    <NNN-slug>/
      job.json            stage, spec_route, round, reviews, size, tracking, worktree, mr, failed_stage, approval mode
      intake.md           intake questions and answers (only when asked)
      spec-<k>.md         after a change request at the spec gate
      plan-<k>.md         after a change request at the plan gate
      build.md
      round-<N>/review-<lens>.md
      decision.md
      merge-conflict.md   after a merge conflict; blocks approve
      bootstrap.md        after a failed worktree bootstrap step; blocks the build
      rework-<k>.md
      main-copies/        feature docs moved aside at merge
  archive/                closed jobs moved by /nitm:factory archive (ignored by git)
    <NNN-slug>/           same layout as jobs/; never resumed
```

The main checkout holds a readable copy and reports in `factory/jobs/<id>/`, ignored by Git; closed jobs can move to `factory/archive/`. The authoritative job record is outside the repository in `<user config>/nitm/factory/<project key>/` (unless `--state` names another directory). Specs and plans live in feature folders.

The repository roadmap is `docs/roadmap.json` (authoritative), with `docs/roadmap.md` generated by the engine. It sits at the monorepo root, and one roadmap covers every app and package. Edit the JSON, never the Markdown. Engine state (pending reconciliation, the action journal and local analytics) lives outside the repository, in the user configuration directory under a key derived from the repository root, unless `--state` names another directory.

Stages, in order: `spec`, `awaiting-spec`, `plan`, `awaiting-plan`, `build`, `review`, `approve`, `awaiting-human`, `merged`, `needs-human`. `abandoned` closes a job from any open stage.

## Limitations

- **Write boundaries are conventions.** Each agent is told which files it writes. The engine checks what it can: evidence digests, transitions and grants. The gates are the spec and plan confirmations, the reviewer verdicts, the approver's checks, and the merge preconditions and test run.
- **Runtime hooks are inactive.** Formatting, notifications, shell environment preparation, skill tracking and context advice stay off until approved OpenCode 2.6.7 pilot evidence exists for each trigger. Native context compaction is never forced.
- **Harness behavior varies.** Parallel review and builder resume depend on the harness. If dispatch is background-only, the orchestrator polls for each file until a 15-minute default timeout (the request can set another). A timed-out agent is never re-dispatched: the job stops at `needs-human`. See Harness notes in the `factory` skill.
- **Local merge by default.** `local` never pushes. `push-mr` pushes only on approve, and only the `factory/<id>` branch. Force-push is never used.
- **One job at a time per checkout** is the tested path. An in-place job also holds the main checkout until it merges or is abandoned.
- **UI lenses need a browser.** Without one they cannot verify anything and the job escalates.
- **Tickets are best-effort.** Creation failures stop at the plan gate. Transition failures are recorded and reported.
- **Live status:** run `npx nitm-ai-assisted-dev-toolkit factory watch` (live) or `factory status` (one-shot). Both read `jobs/*/job.json` from disk and hide closed jobs unless `--all` is passed. `factory archive` moves closed jobs, and `factory prune` deletes them. Nothing else changes files.
## Operator authorization

Authority comes from the operator. It never comes from the project, its records, its CI inputs or a passing test.

- **Policy.** Operator policy sets the maximum authority. It lives in protected storage outside the repository, which agents cannot write. Project settings can only narrow it: a `restrict` list never widens policy.
- **Grants.** A grant comes from explicit operator action or from protected CI administration. It is bound to one action kind, repository, revision or artifact, destination, environment, expiry and revocation. A forged, expired, revoked, mismatched or escalated grant is refused.
- **Credentials.** Provider credentials come from a trusted CI secret store or an external broker. They never come from workflow records or repository files.
- **Checks at effect time.** Before each external effect the engine journals the intent, then reads current policy, grants, revocations and host protections again. An uncertain result is reconciled before any retry, so a lost acknowledgment never produces a second effect.
- **The standalone CLI has no authority.** `nitm` run without a protected host refuses every requested external action (`refused`, exit 4, `no_trusted_host`). Effects run only through `nitm host ci resume` or `nitm host tracker sync` on a protected runner the operator provisioned; see [CI continuation](#ci-continuation).
- **Consent is recorded from what you type.** Your agent records consent for publishing and merging from your command or your answer in chat. A program running as you could record it without you.
- **Acceptance and publication stay separate.** Operator acceptance does not authorize publication, and publication does not accept work. With current grants, an authorized PR → merge → approved deployment runs without extra prompts.

## Pending feature reconciliation

For a directly supplied feature with no initiative association, protected intake supplies `Facts.UnmatchedFeature`. The engine automatically requests a scoped pending write, without a new prompt or document. The stable feature ID and source reference survive job archival or removal. Replay records the entry once. If the host is unavailable or returns `recover_pending`, report that persistence is unconfirmed and keep the source for the next authorized sync. The standalone preview cannot record it.

A pending entry is neither an initiative association nor an operational classification, and it adds no roadmap status.

- It never blocks PR creation or an authorized deployment.
- Resolve it only with an approved initiative association or an explicit operational classification of genuinely non-product work. The engine never infers an association from a title, and product work is never classified as operational.
- After you record the approved link in `docs/roadmap.json`, run `nitm roadmap sync --root . --write`. It retires that entry once; a preview, an invalid or conflicting roadmap, or a missing link keeps it.
- Authorized synchronization revisits pending entries until they are resolved. An unavailable write permission is reported, never recorded as success.
- List them read-only with `nitm roadmap status --root .`. The `pending` and `pendingCount` fields show them.

## Engine commands

Every command prints one JSON outcome. Factory and the harness wrappers report that outcome and never infer approval, acceptance or publication from it.

| Command | Purpose | Writes |
| --- | --- | --- |
| `nitm workflow evaluate` | Route and readiness preview for recorded facts | Nothing. Preview only: supplied facts never authorize a transition |
| `nitm evidence ref --kind <kind> --ref <path> --revision <rev>` | Reference a repository file as evidence; the digest is read from stdin | Nothing |
| `nitm ci resume` | Reconcile one job from a JSON request on stdin. `command: validate` is read-only | Only under a protected host |
| `nitm roadmap validate --root .` | Check the roadmap pair and pending entries | Nothing |
| `nitm roadmap status --root .` | Show roadmap status and pending entries | Nothing |
| `nitm roadmap bootstrap` / `sync` | Create or safely refresh `docs/roadmap.json` and `docs/roadmap.md`; `sync` also retires pending entries the roadmap now links | Local files and private state, and only with `--write` |
| `nitm tracker preview` | Preview tracker associations and conflicts | Nothing |
| `nitm factory publish <job> [--yes <commit>]` | Push the approved job and open its request, once the user has agreed to that commit | Forge, and the job record. Without agreement it exits 3 and shows the commit, destination and base |
| `nitm factory merge <job> [--yes <commit>] [--anyway <commit>]` | Merge the approved commit on GitHub or GitLab, after its checks. Never on Bitbucket or through a merge queue | Forge, and the job record |
| `nitm factory auto-pr on \| off \| status` | Standing consent for the project's approved jobs | Private consent record |
| `nitm factory autonomous on \| off \| status` | Start, end or report an autonomous run from JSON on stdin | Private consent record |
| `nitm factory oracle` | Record Oracle's answer to an open decision, only during an active run | Job record |
| `nitm factory deploy-log` | Check, ask about and record deploys, from JSON on stdin | Private consent record |
| `nitm analytics record` / `summary` | Local analytics in the state directory | State directory only |

Exit codes:

| Exit | Outcome | Meaning |
| --- | --- | --- |
| 0 | `ok` | Reconciled or continuation permitted |
| 1 | `failure` | Execution, validation or integrity failure |
| 2 | `waiting` | Recoverable external prerequisite; retry later |
| 3 | `decision_required` | A person must decide or authorize |
| 4 | `refused` | Outside applicable authority; retrying cannot help |

Treat any other status, empty output or a crash as failure.

## CI continuation

`nitm ci resume` can reconcile a job in CI, but the standalone CLI never performs an external effect. In CI, exit 2 means retry later, exit 3 means escalate to a person, and exit 4 means escalate and never retry. The guide `docs/guides/ci-continuation.md` covers the trust boundary, the request format, replay and the example. The toolkit creates no CI workflow, and the example in the guide stays inactive until you review and register it.

## Project settings

Bootstrap fills these project-local settings. Factory stops and asks when any value is missing or unfilled; `null` within PREVIEW_MERGE is an intentional value.

| Setting | Value |
| --- | --- |
| DEFAULT_BRANCH | {{DEFAULT_BRANCH}} |
| FACTORY_PORT_BASE | {{FACTORY_PORT_BASE}} |
| APPROVAL_MODE | {{APPROVAL_MODE}} |
| FACTORY_REVIEW_LENSES | {{FACTORY_REVIEW_LENSES}} |
| FACTORY_FEATURE_PATHS | {{FACTORY_FEATURE_PATHS}} |
| MERGE_MODE | {{MERGE_MODE}} |
| RETRO | off |
| PREVIEW_MERGE | {{PREVIEW_MERGE}} |
