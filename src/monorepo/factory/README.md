# Factory (opt-in)

A file-driven pipeline for feature-sized work. One orchestrator session runs a feature through intake → spec → plan → build → review → approve → merge. Agents get their context only from files, and each agent writes only its own file. Feature docs live in feature folders (see Feature folders), and job state lives here in `factory/jobs/`.

The factory is **opt-in**. It sits alongside Feature Builder and TDD and changes nothing they do. Nothing runs until you invoke `/factory`. Quick fixes stay direct.

Orchestrator: the `factory` skill. It runs on the native `planner`, `implementer`, and `reviewer` agents, using the role briefs bundled with that skill. See [Harnesses](#harnesses).

## Install

1. **Install it.** The toolkit installer copies this folder into your project root as `factory/`.
2. **Document your commands in `AGENTS.md`.** Agents read setup, dev, test, lint, and build commands from there, and the dev command must document how to pass a port (a flag or an env var). In a monorepo, document the root commands and the filtered form for each app and package, for example `--filter=<app>`. Without them the factory stops and asks you. Edit `factory/worktree-bootstrap.md` for the setup each new worktree needs (see Build location).
3. **Fill the Factory settings** in this project's `factory/README.md`. Bootstrap does this when it runs.
4. **Commit** `factory/README.md` and `factory/.gitignore`, along with any project-local factory skill copy. Runtime state is ignored (see Layout). Feature docs in the feature folders are committed with the code.
5. **Run it** from your harness: `/factory <feature request>` to start from a request, or `/factory start <KEY | slug | job-id>` to pick up an existing feature. See [Harnesses](#harnesses) for each entry point.

## Placeholders

| Placeholder | Meaning | Default |
| --- | --- | --- |
| DEFAULT_BRANCH | Branch jobs start from and merge into | `main` |
| FACTORY_PORT_BASE | Base dev-server port. Job `n` uses builder `base + 10n`, ux `+1`, ui `+2` | `5100` |
| APPROVAL_MODE | `human`: stop at `awaiting-human` for `/factory approve`. `auto`: run the publish procedure on an agent `APPROVE` (local merge, or push and open an MR under `push-mr`; the forge merge stays human). Spec and plan gates run in every mode | `human` |
| FACTORY_REVIEW_LENSES | Comma list from `code, security, ux, ui` | `code, security` |
| FACTORY_FEATURE_PATHS | Feature-folder roots, comma list, relative to the repo root. `*` matches one folder name. Search covers every root. New folders go to the first root without `*`, or to a `*` root when the request's code sits in one app | monorepo: `apps/*/docs/features, docs/features`; repo: `docs/features` |
| MERGE_MODE | `local`: `--no-ff` merge here, never pushed. `push-mr`: push and open a merge or pull request (see Merge modes). Any other value is `local` | `local` |
| PREVIEW_MERGE | Local preview settings, a JSON object: `enabled`, `stack`, `deployCommand`, `deployAgent`, `healthChecks`. Active only for `local` with `enabled` true, a local `stack`, and a deploy command or agent. See the Preview merge section of SKILL.md | `{"enabled": true, "stack": null, "deployCommand": null, "deployAgent": null, "healthChecks": []}` |

`ux` and `ui` need browser tooling to verify anything. Without it they report every check as `Not verified`, and the job goes straight to `needs-human`. Enable them only when your agents can drive a browser.

## Invocations

| Command | What it does |
| --- | --- |
| `/factory <request>` | Intake: the orchestrator reads the project and the features it touches, asks only the glaring questions, then asks you to continue or change the answers. Nothing is created before that |
| `/factory start <request \| KEY \| slug \| job-id>` | Find or create the feature folder, then start a job, or resume the open job for it (for example one waiting at a gate) |
| `/factory approve <job-id> [QA answer]` | At preview `ready`, use only after testing the displayed commit: the bare command means every listed check passed. It accepts the existing merge; it does not merge again. Outside preview, publish an eligible job (merge locally, or push and open an MR under `push-mr`); after the forge merges the MR, run it again to finish. On a `merged` job, reconcile its tickets to Done. |
| `/factory rework <job-id> <note>` | Start a fresh builder with your note and a fresh retry budget |
| `/factory abandon <job-id>` | Close a job that will not continue. Nothing is merged. Removes its worktree and branch only when the branch has no unmerged commits. Tickets stay as they are |
| `/factory status [--all]` | Summarize open jobs from their `job.json` files. Closed jobs are hidden unless `--all` |
| `/factory watch [--all]` | Show the status table, then print the command for the live view to run in a terminal (read-only). Closed jobs are hidden unless `--all` |
| `/factory archive [--all] [--dry-run]` | Move closed jobs to `factory/archive/`. Open jobs never move. See [Archive](#archive) |
| `/factory prune [--all] [--abandoned] [--dry-run]` | Permanently delete closed jobs from `factory/jobs/` and `factory/archive/`, after one confirmation. Open jobs and feature folders are never touched. See [Prune](#prune) |

`--in-place` can follow either form (`/factory --in-place <request>`, `/factory start --in-place <...>`). It builds in the main checkout instead of a worktree. See [In-place builds](#in-place-builds). `--retro` works the same way: it turns on the advisory retro report for a new job (see [Retro](#retro)). `--learn` works the same way for the Learn report (see [Closeout and learn](#closeout-and-learn)).

There is no queue. Start each feature with a request, a ticket key, or a slug.

## Harnesses

The orchestrator and agents are the same in every harness. Each harness has its own entry point. Every role runs on a native agent: `planner` for the spec writer, the builder agent named by the routing rule (`implementer`, `designer`, or `frontend-developer`), and `reviewer` for each review lens and the approver, with the lens or approval mode named in the dispatch. The role briefs bundled with the `factory` skill hold the Factory rules.

| Harness | Entry point | Native agents |
| --- | --- | --- |
| Claude Code | `/factory` (`.claude/commands/factory.md`) | `.claude/agents/` |
| GitHub Copilot | `/factory` prompt (`.github/prompts/factory.prompt.md`) | `.github/agents/` |
| Cursor | `/factory` (`.cursor/commands/factory.md`) | `.cursor/agents/` |
| OpenCode | `/factory` (`.opencode/commands/factory.md`) | `.opencode/agents/` |
| Codex | The `factory` skill | No native agent definitions. Role briefs run directly; spec and plan acceptance requires an independent review session. Single-session role switching cannot satisfy that gate (see Harness notes in the skill). |

In OpenCode with the Slim plugin, `oracle` runs only the read-only goal-fit checks (spec A, plan B) and never reviews or approves. Read-only blocker consultation in the autonomous pass stays allowed and never authorizes anything. `designer` can be a UI builder for UI-only fixes, or an optional ux/ui reviewer when configured edit-denied. Every other role uses the native agents; see Subagent dispatch in SKILL.md.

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

### Spec route

When the configured Factory workflow supports the plan-only route, intake may propose it; it skips `spec.md` and the spec gate, only for a small, well-defined job: its requirements and acceptance criteria are clear, it has no open product decision, and the total working context it needs (instructions, files, and expected tool results) stays confidently below 100,000 tokens with a reasonable margin. Near or unknown means the spec route. The estimate is judgment, not a tokenizer, and the limit is not enforced across harnesses. A new feature only: an existing feature folder, spec, plan, or job always takes the spec route. Intake shows the route and its basis; you confirm the skip there, or choose the spec route. Anything else takes the spec route, and so does a job with no recorded route. Plan-only still needs the plan goal-fit check (B) and your plan confirmation. If its plan turns out larger or unclear, or broader than the request, the job returns to the spec route and its spec gate. Jobs created before this route existed keep the spec route.

## Autonomous build

After plan confirmation, a build follows the `autonomous-mode` skill. It finishes every unblocked approved item first. Technical blockers go to a read-only Oracle, once for each unchanged input, and its advice is guidance, not approval. Work that still needs a person is parked and listed as exact next steps, in `build.md` under `## Needs you`. The job stops at `needs-human` only after that. A parked item keeps the job from READY, so it is never reviewed as finished or approved. Plan-only jobs have no `tasks.md`: their units are the approved plan steps. No new stage or setting is involved. An interrupted build reruns the builder. A finished BLOCKED build with valid parked records re-enters the pass on `/factory start`, without a builder rerun. Oracle's answers are saved in `build.md` under `## Oracle advice`, one line per key, so a re-dispatch never asks again.

## Retro

`--retro` (or `"retro": true` in `job.json`) turns on an advisory retro report for each acceptance decision. It runs once, after the approver's valid `decision.md` is saved and before the job routes on, for both `APPROVE` and `ESCALATE`. A job without it, and every legacy job, has no retro. The report is `round-<round>/retro-<decision>.md` in the job folder. Each round has one decision, and a repeat for the same decision and round is skipped. A superseding decision gets its own report.
## Closeout and learn

`--learn` (or `"learn": true` in `job.json`) turns on an advisory Learn step for a job that finished. It runs once, after the merge is verified and recorded in `job.json` (`merge`), and before cleanup removes the branch or worktree: after a local merge's tests pass, or after the forge reports a `push-mr` request merged. It runs only for an approved decision. It never runs for an escalated, abandoned, or unmerged job, and `/factory approve` only recovers a missing report, with no repeat of the merge, cleanup, or approval. It writes one short `factory/jobs/<id>/learn.md`, which proposes no change, one memory entry, or one small diff. Nothing is applied: an approved entry or diff is a separate later step. A later job reads `docs/agent-memory.md` (or the memory file an `AGENTS.md` pointer names) at intake, only for entries that match its request, as advice that never widens scope. Learn is off by default, and it is independent of Retro.

## Gates

Every job stops at the plan gate, in every approval mode, before anything is ticketed or built. A spec-route job stops at the spec gate first:

Before any confirmation, an independent read-only Oracle, or reviewer when Oracle is unavailable, checks goal fit. Revisions and resumed gates are reviewed again. Missing independent review blocks acceptance, including single-session Codex use; it does not block discussing unresolved decisions. If the original requirements cannot be recovered, the operator must confirm the recovered baseline rather than treating an agent-written summary as the original request.

1. **Spec gate** (`awaiting-spec`, spec route only). You read the spec summary, the acceptance criteria count, each open `[PRODUCT DECISION]` item, and open questions. Answer every open decision before you confirm: answers go in your change request, are saved as `spec-<k>.md`, and the spec writer records each one as `[DECIDED]`.
2. **Plan gate** (`awaiting-plan`). You read the plan, the tasks, the size, the tracking proposal, and the build mode. Confirm, request changes (saved as `plan-<k>.md`), or change size, tracking, or build mode. Requests that touch the spec go back through the spec gate.

Session ended at a gate? `/factory start <job-id | slug | KEY>` shows that gate again. A job whose build has started resumes without the prompt. A job that stopped before its build because a spec or plan step failed reruns that step with `/factory start <job-id>`.

## Approval modes

When local preview is active and eligible, both modes merge and deploy locally first, then wait at `needs-human` with `substate` `preview` for your QA answer. The job never enters stage `merged` without that pass. Use `/factory approve <id>` to pass the displayed checks, or `/factory rework <id> <failed row and observation>` to report a problem. The `awaiting-human` instructions below apply only outside preview.

- **`human`** (default). An approved job stops at `awaiting-human`. Read the branch and the QA handoff in `qa.md`, answer any pending human check, then run `/factory approve <job-id>`.
- **`auto`**. After an agent `APPROVE`, the job runs the publish procedure without the human step before publishing: a local merge, a preview on the local stack (which still waits for your QA pass), or a forge request under `push-mr` (the forge merge stays yours). The approver still escalates anything touching auth, payments, data security, deployment, migrations, email, production data, new dependencies, or unresolved product decisions. A job with a human QA check still stops at `awaiting-human`, because that check is required validation. Its tickets stay In Review until you run `/factory approve <job-id>`, which then moves them to Done.

Any value other than exactly `auto` is treated as `human`.

## Build location

By default each job builds in its own git worktree on branch `factory/<id>`, so the main checkout stays free. A job's `job.json` records this in `worktree` (`true`) and the worktree path in `worktree_path`. Worktrees live in `.worktrees/<id>/` at the git root; the factory adds `.worktrees/` to `.gitignore` if it is missing.

Tools that do not honor `.gitignore` (Jest/Vitest test discovery, ESLint, `tsc`, workspace globs) should exclude `.worktrees/`. The local merge runs tests in the main checkout while other job worktrees may still exist.

### Worktree bootstrap

Before the builder starts in a new worktree, the factory runs the steps listed in `factory/worktree-bootstrap.md`: one shell command per line, in order, from the worktree root. Typical steps install dependencies or vendored packages, copy `.env` from the main checkout, and create or migrate a database for the job. The file ships with no active steps, so edit it for your project. Each step receives `FACTORY_JOB_ID`, `FACTORY_PORT_BUILDER`, `FACTORY_WORKTREE`, and `FACTORY_MAIN_CHECKOUT`.

Steps must be safe to run again, because rework reruns them. A failing step stops the build and writes `bootstrap.md` in the job folder. Fix the cause, then run `/factory rework <job-id>`. In-place builds skip the bootstrap.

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
- **`push-mr`**. Approve pushes `factory/<id>` after a local test run, then opens a merge request (GitLab, `glab mr create`) or a pull request (GitHub, `gh pr create`). The job waits in `awaiting-human` with the request's URL. Review and merge it on the forge, then run `/factory approve <job-id>` again. That run removes the worktree and branch and moves tickets to Done. It needs the matching CLI, authenticated. The request opens in the one verified push repository, passed with `--repo`; a request URL outside that repository is not recorded.

`push-mr` suits forge-reviewed setups, where required reviews or CI gates sit on the forge after your approval. It never force-pushes and never merges locally. Under `auto`, approve opens the request without a pause, but the forge merge and the second `/factory approve` stay yours.

## Functional QA (`qa.md`)

The builder writes the QA plan into `qa.md` in the feature folder, on the job's branch, before it writes code. After the final code commit it records each check: the command, the expected result, the observed result, and `pass`, `fail`, `not run` (with the reason), or `NA`. Acceptance criteria that need a person are marked `human`, and their handoff lists the numbered steps, the expected results, and the response template.

- **Automated checks** run for every criterion on the job's tree. A failed check goes back to the builder. A check that could not run because a credential, data, or environment is missing stops the job for you, as a `Not verified` item.
- **Human checks** are added only where a person must judge: a new flow, or a judgement no safe automated check settles. They supplement the automated checks. The job waits at `awaiting-human`, even in `auto`. Answer the handoff with `PASS` and `accept`. `/factory approve` saves your answer in `build.md` and merges only when every human check reads `PASS` with `accept`. A failure or rejection means `/factory rework <job-id> <note>`.
- **Optional checks** are listed as limitations. They never block.

The approver reads the functional QA record and escalates on a failed, missing, or stale check. Automated evidence is required, and any designated human checks must pass before acceptance. Only the suggested checks are optional. In local preview, the displayed per-job QA answer covers the required human rows on the running commit, and a missing `qa.md` is only noted when the job has no `local` or `human` criteria. Outside preview, the orchestrator prints blocking `Not verified` items and failed, not-run, or stale automated checks first. Only `## Not covered by automated tests` items appear under `Suggested checks before /factory approve — not a gate`. At preview `ready`, use the per-job handoff instead.

## Tickets

When a job is tracked, its tickets follow it:

| Job event | Tickets |
| --- | --- |
| Build starts | In Progress |
| Review starts | In Review |
| The merge completes: the local merge, or a `push-mr` request merged and finished with approve | Done |
| Job abandoned | Left as they are |

The parent and every sub-task move together. The orchestrator uses the project's status names, and asks once for them if it does not know them. A failed ticket update is recorded in the job and reported. It never blocks the pipeline.

## How a job runs

1. **Intake.** For `/factory <request>`, the orchestrator reads the project and asks only the glaring questions. You answer them, then choose to continue or change the answers. Nothing is created before you continue.
2. **Spec** (spec route only). `planner` (spec mode) inspects the code and writes `spec.md` with numbered acceptance criteria.
3. **Spec gate** (spec route only). You confirm the spec, or request changes.
4. **Plan.** `planner` in plan mode writes `plan.md` (with the size) and `tasks.md` for large work.
5. **Plan gate.** You confirm the plan, or request changes. Nothing is ticketed or built before you confirm.
6. **Tickets and build location.** If tracked, the parent and sub-tasks are created and their keys are written into `tasks.md`. The folder is renamed to carry the key. Then a builder gets its own git worktree on branch `factory/<id>` (bootstrapped first, see Build location), or the in-place branch. The job's feature docs are committed on that branch.
7. **Build.** The builder follows TDD, ticks `tasks.md` as it completes tasks, writes `build.md`, and writes `qa.md` (its functional QA plan before the code, and its results after).
8. **Review.** Every configured lens reviews the branch, and each reviewer's report is saved as `round-N/review-<lens>.md` with `VERDICT: PASS` or `VERDICT: CHANGES`.
9. **Repair.** Any `CHANGES` sends the builder back to fix it. Two repairs at most, so three review rounds. Then the job escalates to you.
10. **Approve.** `reviewer` in approval mode (fresh context) returns `APPROVE` or `ESCALATE`, and the orchestrator writes it to `decision.md`.
11. **Merge.** `local` mode: local only, never pushed. `push-mr` mode: push and open the request, then finish on the second approve (see Merge modes). `--no-ff` merge, the test commands for the affected apps and packages, then the worktree (if any) and branch are removed. Feature docs in the main checkout are set aside first (copies in `main-copies/`), so the merge brings in the branch's committed copies.

Jobs that escalate (`needs-human`) keep their branch and worktree so you can inspect them. Use `/factory rework` or `/factory approve` to continue.

## Abandon

`/factory abandon <job-id>` closes a job that will not continue. It merges nothing. The worktree and branch are removed only when the branch has no unmerged commits. Tickets stay where they are, and the report lists their keys. A `push-mr` request stays open on the forge; the report gives its URL for the operator to close. An abandoned job cannot be resumed: `/factory start <slug or KEY>` starts a new one.

## Archive

`/factory archive [--all] [--dry-run]` moves closed jobs (`merged` or `abandoned`) from `factory/jobs/` to `factory/archive/`. Open jobs never move. `npx nitm-ai-dev-toolkit factory archive` makes the same moves on its own. `/factory archive` runs it, then handles branches.

- By default, only jobs last updated more than 7 days ago move. `--all` moves every closed job.
- `--dry-run` lists what would move and moves nothing.
- Archived jobs cannot be resumed. `/factory start <archived-id>` says the job is closed. Their ids still count, so new job ids never repeat until a prune removes them.
- For each archived abandoned job whose branch still exists, the orchestrator asks once whether to delete the branch and its worktree. Nothing is deleted without your yes. Branches of merged jobs are only listed.

## Prune

`/factory prune [--all] [--abandoned] [--dry-run]` permanently deletes closed jobs from `factory/jobs/` and `factory/archive/`. By default only `merged` jobs are deleted; `--abandoned` also deletes `abandoned` jobs. The age rule is the same as archive: jobs last updated more than 7 days ago, and `--all` drops the age limit. The list comes first, and nothing is deleted until you confirm once in chat. A pruned job cannot be recovered. Open jobs and feature folders are never touched.

Without `--abandoned`, abandoned jobs are kept and counted, and the flow offers to rerun with it. When abandoned jobs are pruned, each one whose branch still exists gets the same per-branch question as archive. Merged branches are only listed. `npx nitm-ai-dev-toolkit factory prune` lists by default; add `--yes` to delete (and `--abandoned` to include abandoned jobs).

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
  archive/                closed jobs moved by /factory archive (ignored by git)
    <NNN-slug>/           same layout as jobs/; never resumed
```

Job folders are ignored by git. They are working state, not history. Copy one out if you want an audit trail.

Stages, in order: `spec`, `awaiting-spec`, `plan`, `awaiting-plan`, `build`, `review`, `approve`, `awaiting-human`, `merged`, `needs-human`. `abandoned` closes a job from any open stage.

## Limitations

- **Write boundaries are conventions.** Each agent is told which files it writes, but nothing enforces that. The real gates are the spec and plan gates, the reviewer verdicts, the approver's checks, and the merge preconditions and test run.
- **Harness behavior varies.** Parallel review and builder resume depend on the harness. If dispatch is background-only, the orchestrator polls for each file until a 15-minute default timeout (the request can set another). A timed-out agent is never re-dispatched: the job stops at `needs-human`. See Harness notes in the `factory` skill.
- **Local merge by default.** `local` never pushes. `push-mr` pushes only on approve, and only the `factory/<id>` branch. Force-push is never used.
- **One job at a time per checkout** is the tested path. An in-place job also holds the main checkout until it merges or is abandoned.
- **UI lenses need a browser.** Without one they cannot verify anything and the job escalates.
- **Tickets are best-effort.** Creation failures stop at the plan gate. Transition failures are recorded and reported.
- **Live status:** run `npx nitm-ai-dev-toolkit factory watch` (live) or `factory status` (one-shot). Both read `jobs/*/job.json` from disk and hide closed jobs unless `--all` is passed. `factory archive` moves closed jobs, and `factory prune` deletes them. Nothing else changes files.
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
| PREVIEW_MERGE | {{PREVIEW_MERGE}} |
