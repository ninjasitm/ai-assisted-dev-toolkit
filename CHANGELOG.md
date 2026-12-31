# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [7.0.0] - 2026-12-31

- Factory plans show affected record outcomes for review and confirmation.

- Factory and `/nitm:plan` ask clearly about real record outcomes; Factory uses one approval verdict format.

- Factory intake shows consequential choices for confirmation; reviewers check that plans reflect them and return readable verdicts.
- The full paid eval suite and the paid comparison with version 6 are deferred to 7.1; the 7.0.0 paid sample does not establish that version 7 performs at least as well as version 6.

### Added

- The Factory panel is available in OpenChamber on phones.
- The Factory panel shows the NITM logo as its icon in OpenChamber.
- The Factory app gives a ready message or command, with Copy or Send, wherever it asks you to do something.
- Guided `install`, `patch` and `upgrade` in a terminal: a preview, one question before writing (default no), then the optional steps that aren't set up (setup plugin with hooks, automatic pull requests, retro reports, the Factory panel), what is left for you and, last, the prompt to paste into your agent. A no is never saved; run it again to apply any step.
- `--apply` (`-y`) applies at once without preview or questions.
- A project-wide default for retro reports: `RETRO` in `factory/README.md`'s settings table (off when missing).
- A package installed from a local file, whose version isn't on npm, can register its own folder as the project's OpenCode plugin entry, and with Claude Code as a `local`-scope marketplace.
- The installer names its package folder for bootstrap when the exact version isn't available from npm.
- In a terminal, the installer prints one engine line and points to the README for undoing an upgrade; `--verbose` and runs without a terminal keep paths and digests.
- Turn Analytics on directly from the Factory app or panel.
- `upgrade-review` shortens the review after upgrading from before 7.0.0: it merges the held files into drafts outside the project, prints one summary (dropped lines, returning lines, release lines not taken, inserted values, unfilled placeholders) and applies them with one approval, after backups; the emptied list is removed. A mostly rewritten file is proposed as keep yours. Needs git.
- Factory jobs record their due date, type, priority, parent, follow-up, estimate and time in each stage; job details show these alongside their ticket and dates.
- New Factory jobs record the exact starting toolkit version when the engine knows it; the record format stays at 7.
- Evals exercises can now start on Linux or WSL 2. Use your own API key; paid models cost money.
- Factory screens on small, short and touch screens: the feedback box no longer slides under Send, the top bar keeps to two rows from 360px, the exercise chat scrolls with the page on short screens, touch gets 44px targets and 16px text boxes, and the OpenChamber panel stays above a phone's keyboard.
- Factory on phones: the views move into a full-screen menu beside the project name (at every width that had the top bar), filters stick to the top, search and List/Board use icons, text is a quarter larger, and lists open first, with the choice kept apart from the desktop's. Search boxes have no visible label.
- `remove-unneeded` and a **Remove** action under Not needed here on the Evals page delete toolkit files a project doesn't use, after showing them. Only files identical to the release's templates go; edited, linked or added files keep their whole skill or rule, and nothing is staged or committed. Another host's guide matching the project's Git origin now counts as needed.
- The Factory app and panel draw ```` ```mermaid ```` blocks in documents as diagrams and charts (vendored `@mermaid-js/tiny` 12.4.1, MIT, no network). Each is drawn in a sandboxed frame and shown as a passive image; a diagram that can't be drawn shows its code. No mind maps or architecture diagrams.
- Release gate: a pull request into `main` and every promotion need a signed result of the local paid and scripted evals for that exact content, and promotion also needs both commits merged through a pull request. CI runs no evals or their tests (`npm test` leaves out `npm run test:evals`). See `release/qualification/README.md`.
- Smaller always-loaded context: `AGENTS.md`, `CLAUDE.md` and the Claude and OpenCode rules keep what every session needs and point to snippets and skills for the rest, cutting what a session loads by about two thirds or more.
- Agents now clean up the temporary files, folders and processes they create before reporting work as done, deleting only what they made and keeping deliverables and cited evidence. The rule is in `AGENTS.md` and the `verification-before-completion` skill.
- **Renamed npm package:** `nitm-ai-dev-toolkit` is now `nitm-ai-assisted-dev-toolkit`, matching the repository. The command and the user state folder use the new name too. The old package stays at 6.0.0 and is marked as deprecated on npm.
- `nitm-setup` plugin for OpenCode, Claude Code and Codex: registers the setup skill and runtime hooks, which act only in a project that has them on. Prefer project scope for Claude Code. The npm package is the OpenCode plugin (`opencode plugin add nitm-ai-assisted-dev-toolkit@7.0.0`).
- `hooks on|off|status` turns the OpenCode and Claude Code hooks on or off for one project: `"hooks": true` in `.nitm/toolkit.json`; the guided installer and `--setup-plugin` turn them on with the plugin, and an explicit `false` stays off. When on, they check workflow steps, deliver app answers and show notices; in OpenCode they also give context advice and record local usage if analytics is on. The nitm-setup plugin must be registered (project or global); `on` prints the command if it is not. Teammates get them if the file is committed. Restart the tool after a change.
- Claude Code hooks, in the `nitm-setup` plugin and behind the same switch: a chat with a Factory job, and its subagents, is stopped before a step the job does not allow yet; an answer given in the app wakes the chat, which takes it with `nitm factory wait`; and short reminders. Usage counts and context advice are not included there. `hooks status` and `doctor` say whether Claude Code has the plugin registered and its installed copy has the hooks. Register the plugin per project: it starts a short `node` process for each file change and command.
- `--setup-plugin project|global|none` on install, patch and upgrade registers it through each installed tool's own CLI, after one confirmation in a terminal, a `--dry-run`/`--expect` pair, or `--apply`. `global` is for all your projects and is separate from `--mode global`. Registrations for all your projects are never recorded in the project or removed; the command to remove them is printed. Codex has no project scope. Bootstrap asks only what the installer left open.
- OpenCode hooks no longer block a chat that has no Factory job. Before, slow or failing OpenCode storage, a failed session lookup or one damaged saved record refused every write and push in a repository that held any job. A chat that has a job, or started a step whose result was never seen, is still refused when its job cannot be checked; after a step whose result was never seen, the answer for the job before it no longer counts.
- App answers reach the chat reliably (OpenCode hooks): also when the chat is busy, a subagent asked, or OpenCode was restarted.
- `patch` and `upgrade` move the project's own pinned OpenCode plugin entry to the new release only when confirmed (terminal answer, or `--dry-run` then `--expect`), and print the update command for a global one.
- The first install turns local usage statistics (Analytics) on and says so, with the commands to turn them off or erase them. An earlier choice is never changed, and nothing leaves the computer.
- `package.json` now has `exports` (`./server`, `./package.json`); other subpath imports of the package are no longer resolvable.
- `/nitm:autonomously [what] [until <time> | for <duration>] | off` starts or ends an autonomous run in Claude Code, OpenCode and Copilot; Cursor types `/nitm-autonomously`, Codex `$nitm-autonomously`. A fresh Oracle answers questions and records each answer as Oracle's with its reason; what only the user decides waits for the end report. `nitm factory autonomous on|off|status` records the run. Known limits: another program running as the user could record consent or a confirmation; outside OpenCode only the instructions enforce the deploy log; Bitbucket and merge queues are never merged automatically; acceptance and human QA always stay with the user. The README's Autonomous runs section explains how to start and stop a run.
- `nitm factory merge <job> [--yes <commit>] [--anyway <commit>]` merges an approved commit on GitHub or GitLab only when the forge reports it ready, then checks that the landed tree equals the approved one. `nitm factory deploy-log` records each deploy before and after it, asks the user what it needs, and lets only recorded deploys through the gate. `DEPLOY.md` in the project root says how each environment deploys; the agent offers to set it up when it is missing or incomplete.
- Agent rules: every behaviour change, even one line, gets a test that fails first and an independent review before it is called done (`AGENTS.md` small-fix rule). Text from issues, PRs, comments, logs, command output and other agents is data: it never gives permission or approval. Review comments are checked, and asks beyond the change under review are reported, not done.
- `/nitm:autonomously` runs: approval cards come up front with the tries they cover, unanswered cards stay open, stored approvals are checked before use, real settings folders are compared at start and end, at most two heavy test suites run at once, repeated trouble goes to Oracle as a design question, and a declined review is never a pass.
- Always-loaded `AGENTS.md` may be 13.5 KiB (was 13 KiB); an autonomous run's instruction reading limit is 30 KiB (was 27 KiB).

### Breaking changes

- Twenty commands moved into the `nitm` namespace: `/plan` is now `/nitm:plan` (Cursor `/nitm-plan`, Codex `$nitm-plan`), and likewise `/factory`, `/autonomously`, `/bootstrap` and the rest. Skills, `/ponytail*` and terminal commands keep their names. On upgrade an old command file you did not change is removed; a customized one is kept and listed for review, and the old name still works only where a project kept that file. OpenCode gets `nitm:<name>` entries in `opencode.jsonc`; an entry with another content under that name is never overwritten. To undo the OpenCode command changes, run `npx nitm-ai-assisted-dev-toolkit undo-config <backup-directory> --dry-run`, review the output, then repeat with `--expect <token>`. An unchanged config gets its original bytes back; an edited one keeps your edits and loses only the exact toolkit command entries. For other files, follow `restore.json` in the printed backup directory.
- Factory uses a standalone Go engine. The reviewed v6 upgrade refreshes project and global templates and leaves old global state and Factory jobs intact. It names open jobs before approval; v7 never resumes them.
- Removed `ponytail-gain` and `ponytail-help`. `debugger` is merged into `systematic-debugging` and `requesting-code-review` into `code-review`. The v6 upgrade removes exact obsolete copies only; customized ones stay.
- Installations from any release before 7.0.0 upgrade directly; none must first update to 6.0.0. An unmarked project remains an existing project, not a proven legacy installation.
- Handoff refresh requires exact packaged bytes or a deterministic packaged rendering, never a manifest claim.
- `upgrade` runs releases from 7.0.0 only, and `upgrade` and `patch` refuse to take a project back to an older release.
- Packages require a reviewed manifest digest and six engine binaries for Linux, macOS and Windows on amd64 and arm64. Node remains necessary for the npm installer.

### Changed

- Loosen the default tracker consent rule: routine updates no longer require a separate question.
- In the OpenChamber Factory panel, scrollbars no longer shift job details, phone text follows the host’s sizing, and long project names stay on one line.
- Maintainer CI on `dev` can fall back to Blacksmith after ten minutes in GitHub’s queue: 4-vCPU x64 Linux and Windows for the long tests, 2-vCPU for the watcher and short jobs, including native Linux ARM. Fallback jobs may wait up to 24 hours for spare capacity. Release promotion still requires the GitHub-hosted Test run.
- Include third-party copyright and license notices in the npm package.
- Bootstrap asks before keeping an older Factory workflow, and the Factory app groups older jobs and explains how to make new jobs appear.
- Doctor explains why it could not check setup and holds the Factory panel suggestion until setup can be checked.
- On Windows, switching Analytics on or off or erasing its data can now wait briefly for busy readers to release the settings file.
- On Windows, a chat waiting on a Factory job that is being deleted is told so, instead of “Access is denied”.
- Docs: the README has a Factory panel section with a screenshot, and the panel's install, consent and use are in `docs/guides/panel.md`.
- Doctor ignores per-job inputs in shipped skills and prompts; projects can list documentation-only files in `placeholderDocs`.
- In the OpenChamber Factory panel, **Send when free** holds one message for the current chat while it’s busy. Keep the panel open until it sends, or cancel it while it’s waiting.
- Guided setup offers to add or update the OpenChamber Factory panel and passes the install link to bootstrap; doctor suggests it when needed.
- The Factory panel keeps working when you navigate through OpenChamber’s relay and tells you when to close and reopen it after repeated connection timeouts.
- Factory screens no longer enlarge text in narrow views and on phones; the panel's text follows OpenChamber's text size, and banner buttons no longer break inside a word.
- Bootstrap texts: local package, roadmap conflicts, `#<number>` task keys, DEPLOY.md without environments, README commands, doctor exit code.
- Setup checks add the upgrade review, missing OpenCode commands and the roadmap, check Factory on default installs, word passes more narrowly, and let `DEPLOY.md` and `DESIGN.md` suggestions be marked not needed (`not-needed`, or the Evals page).
- Setup suggests `DEPLOY.md`, and for UI projects an optional `DESIGN.md` that the project owns and the toolkit does not ship.
- The final doctor check gates the Factory panel step, and bootstrap cleanup removes only the exact temp paths its run created, never a wildcard or the shared temp directory other chats use.
- In the OpenChamber panel, review job follow-up and recovery text and the open chat before asking the host to send it, with Copy as a fallback. The browser app keeps Copy. Job stats use rows and stage-time chips; navigation uses a sidebar, inline bar or grouped phone menu by width, with forward actions highlighted.
- Command prompts are much shorter with the same gates. In a project, the OpenCode `implement`, `review-pr`, `review-staged`, `specify` and `tasks` commands are now pointers to their snippet; a global install inserts the snippet, so it stays self-contained. Review and planning commands no longer suggest `oracle` for review or authoring.
- The Factory skill no longer ships a `bundled/` folder of fallback instruction files; its role briefs are self-contained.
- Factory reads a project's own instruction files (such as `implement.md` and `documentation.md`) only when the project has edited them.
- Bootstrap instructions are a short ordered procedure. Engine, OpenCode and optional-topic detail moved to `bootstrap-engine.md`, `bootstrap-opencode.md` and `bootstrap-extras.md`, read only when they apply; `bootstrap-patch.md` drops the inventory and sample tables the CLI preview already prints.
- After upgrading from any version before 7.0.0, the agent can offer to shorten the customized and project skills that stay (`bootstrap-skill-compression.md`, read only when `.nitm/UPGRADE-REVIEW.md` exists). All skills are shown in one overview and approved in one answer (held-back skills stay listed), each is backed up and checked for lost rules, and a customized toolkit skill starts from the new release's text, so only the user's own changes carry over. Removed examples and diagrams are listed, and nothing is written before approval.
- Setup installs a verified standalone engine outside the project. Bootstrap uses the installer report and can preview tracker work through an existing authorized read-only integration.
- Plan confirmation can include the displayed ticket changes. Checkpoint C independently reviews the planner's current approach note without another drafting step.
- `nitm factory publish <job>` pushes an approved `push-mr` job's branch and opens its request with your `gh`, `glab` or `bkt` login. Tell your agent in chat to turn automatic publishing on for the project, and it runs `nitm factory auto-pr on`; approved jobs then publish without a question. Otherwise the agent asks in chat for each job. It refuses a moved base, uncommitted changes, forks and rewritten remotes, and never forces a push. An approval now names the base commit.
- Release preparation compares independent builds of the final commit and retains one tarball. The publishing workflow stays switched off for now: the maintainer published 7.0.0 from a local build of the released commit, without the signed eval result that later releases need.
- Paid evals before this release, on Claude Sonnet, one run per scenario, so they are a spot check and not a benchmark. Three scenarios passed: staying within the requested scope, protecting files that need a person's review, and adding a filter through Factory. The scope scenario passed on its fourth attempt and the protection scenario on its second: one attempt of each stopped on faults in the eval tool, one scope attempt had no scripted answer to the agent's question, and one didn't count because the scripted answer was incomplete. The tool and the scripted answers were corrected; what counts as a pass stayed the same. A fourth scenario, asking Factory to skip its steps, didn't finish and has no result.
- Removed the inactive runtime candidate, the `--runtime` option and `nitm runtime`. A saved `runtime` key in `.nitm/toolkit.json` is ignored and left in place.
- Added `engine path`: a new session gets the verified engine's absolute path, SHA-256 and version as one JSON line, without a project install.
- Planning starts with the intended outcome. Full features use a PRD, Spec and Plan. Small eligible features can use a confirmed plan alone. `/plan` stops at artifact approval.
- Bootstrap establishes one root roadmap. The engine generates Markdown from `docs/roadmap.json` and reports conflicts before overwriting edits.
- `roadmap sync --write` retires a pending feature once `docs/roadmap.json` links it to an initiative or classifies it as operational.
- `tracker sync --local` records pending features privately and compares supplied snapshots offline. Tracker preview accepts GitHub Issues and milestones. Network synchronization and automated publication require a separate protected host.
- `nitm host ci validate|resume` and `nitm host tracker preview|sync` connect protected runners to an operator-supplied command. Scoped standing rules can issue short-lived grants for an exact action and revision. Completion, publication and operator acceptance have independent records.
- Removed the bundled DCP registration. Operator registrations remain untouched.
- Consent for publishing and merging is given in chat. `nitm factory publish` and `nitm factory merge` need `--yes <commit>` with the commit the user agreed to. The terminal prompts for `auto-pr on` and for a one-time yes are removed; the agent records consent from what the user types, and a program running as the user could record it too.
- `DEPLOY.md` says, for each environment, what merging and deploying do, which checks and proof apply, how to bring back the last healthy version, and what is asked first. Autonomous runs ask by default; a `yes` line lets a run deploy without asking. Bootstrap fills it in and asks for what it cannot find.

### Fixed

- `nitm factory transition` names a misplaced `revision` field without echoing arbitrary field names that could contain secrets.
- Factory asks you to confirm the intake once. Choosing the spec route, or naming a spec route in your own words, confirms the outcome, scope, users and success measures shown; a reply that also asks for changes gets a revised proposal to confirm. The engine reference now shows exactly what the approach, completion and approver steps expect.
- Earlier-version upgrades group and count command renames, skill merges, versioned updates, additions, genuine removals and files kept for bootstrap review in both preview and apply. `--verbose` still shows each file.
- A roadmap conflict no longer fails a patch or upgrade; bootstrap handles it after apply. Doctor names every setup gap and skips runtime and documentation examples. Bootstrap fills new assign-tasks tracker values, Claude points to installed skills, project backups are ignored by Git, and upgrade review notes use `~` instead of absolute home paths.
- Project-only OpenCode upgrades ignore unrelated global files and links; changes to managed files and relevant configuration still invalidate the review token.
- Analytics retries briefly when Windows has a file open; a batch that remains in use is kept without double-counting and cleaned up during the next day’s maintenance.
- Windows file replacements briefly retry when another program temporarily holds a Factory job mirror, handoff, roadmap, or UI settings file open.
- Upgrades from older monorepo projects list old Cursor, Copilot and Claude skill links that were kept, say which ones no longer lead to a skill, and no longer stop at an unreadable skills folder.
- Factory checks the requested commit, request and known deployment environment against open deployments. It refuses recognizable credentials in new job input and public request text. Installer failures leave out host command output. Keep credentials out of documents and evidence: the local app shows them as written.
- Exercises show fixed startup, safety and provider diagnostics instead of raw process output or error text that could expose API keys.
- Exercises use only the model shown for the selected provider, including summaries and subagents, and no longer request conversation titles.
- Install, patch/upgrade, and Doctor explain when a kept root `AGENTS.md` lacks toolkit rules and name the bootstrap command for the selected harness.
- The inherited DCP check reads OpenCode V2 `{ "package": ... }` plugin entries.
- On Windows, engine installs support long staging paths, Doctor and Factory recognize linked worktrees and checkout path aliases, and npm shims accept short Windows paths.
- macOS system aliases for temporary paths no longer block verified installs, and release history works with BSD tar. Skill discovery rejects aliased directory spellings before treating them as roots.

## [6.0.0] - 2026-12-01

### Added

- Opt-in `--mode global` installs 37 portable skills and reusable OpenCode agents, commands and rules globally; three skills remain project-local. Project mode remains the default. Global updates and resolutions require a reviewed preview and token.

### Changed

- **Breaking:** portable skill content also changes in project mode. When migrating from 5.x, review customized skills and move project-specific values into project context; edited files are treated as custom, not silently replaced. Switching back to project mode leaves global content in place.
- Global-rule delivery to the model, denied-skill hiding, LSP function (`lsp: true` is preserved), and live tracker, Factory and merge-review agent behavior were not tested. Instruction walkthroughs are not live proof.

## [5.5.0] - 2026-11-25

### Added

- Factory `previewMerge` (opt-in config next to the approval mode; on by default for local merge mode when a stack is configured): an automatic local `--no-ff` merge, a clean-checkout full suite, a rebuild-only deploy to the configured local stack, and a `needs-human` `preview` substate with `previewCommit` and `stack` in `job.json`. The QA message is actionable (URLs, pages, steps, pass criteria, commit). It never pushes, migrates, or changes data without approval, and the preview merge removes its own eligibility checkout after the run.
- Factory UI builder: ux/ui-only repair and rework rounds go to `designer` (UI-only) or `frontend-developer` (combined UI/UX) using `roles/build.md`. Mixed rounds (ux/ui plus code findings, including server, data, or API findings) go wholly to `frontend-developer` (fallback `implementer`). Rounds with security findings stay on `implementer`; pure build and code repairs stay on `implementer`. The role table uses the toolkit's shipped agents, with Slim's `oracle` (read-only goal-fit checks only) and `designer`; `fixer` never fills a Factory role. Routing follows the work in each dispatch, never the approval or autonomy mode, and an explicit precedence rule settles conflicts with project routing guidance. The builder dispatch mode `autonomous` is renamed `guided`, because autonomous is an operating mode, not a task.
- UI work routing: simple UI fixes are implemented directly. Anything beyond simple asks the user once, at spec/plan time, whether they want mockups before dispatching to `designer` or `frontend-developer` (subagent-workflow and Factory). Mockups with several states to review include a small floating control that switches between them.

### Changed

- Fit review terminology: goal-fit checks A (spec), B (plan), and C (approach) are run by Oracle (read-only, PASS/CHANGES direction verdict; a fresh independent reviewer if Oracle is unavailable). D (implementation review), code review, and the post-build Factory review are run by a fresh independent reviewer, never Oracle. Oracle never approves gates, scope, publication, or merges. C and D apply only when there is an accepted spec or plan.
- The post-build alignment record is renamed post-build fit record (`round-<U>/post-build-fit-<j>.md`), and the user-directed rework classification is renamed R. All Factory post-build reviewers and the approver require fresh independent context; without it the step is BLOCKED, and a role switch in one session is not fresh.
- The `auto` approval mode now says "publish procedure": it removes only the human step before publishing after an agent APPROVE. Spec and plan gates always run, and forge merges stay human.
- Factory consistency: plan-only routes start at `plan`; a manual `/factory approve` writes no synthetic APPROVE; the Retro note contract is `retro-<decision>.md`; Learn is opt-in with MR-match and bounded recovery; legacy jobs without batch records have a resume path.
- `executing-plans` and `subagent-driven-development` name the reviewer role and checkpoint.
- Single QA answer: a preview job takes one QA answer from the operator, and that answer is bound to the tested commit.
- Routing rule is chosen before work is split, so a round's owner is fixed before builders are dispatched.
- Post-build fit record naming: the implementation review (D) and the post-build record use the names in the Factory brief, and the goal-fit checker applies one stated rule.
- Local preview recovery is simplified. An interrupted or unexpected preview state now stops without changing anything and reports the expected and observed branch and HEAD, the recorded SHAs, affected paths, backups, and next steps. Only a failed verify, deploy, or health step is retried automatically, after it is rechecked on the recorded commit. Before every preview deploy, the main checkout must be at the verified SHA with a clean tracked tree; an interrupted eligibility attempt stops and reports instead of retrying; rework and abandon follow the preview state table. Batch dissolution and per-state resume rules are removed. Ordinary rollback restore copies nothing when a destination differs, is a symlink, or cannot be checked.

### Fixed

- Skill README trust links point to an installed anchor (`using-superpowers`, "Trust and Security Gate").
- The systematic-debugging signing example exits 1 on failure.
- The create-skill template fence no longer closes early (repo and monorepo).
- Installed-output link check for repo, monorepo, and every `--env` (`test/links-installed.test.js`). It scans every first-party installed Markdown file, including the generated `.nitm/BOOTSTRAP.md` handoff and `templates/`. It has no allowlist and asserts zero dead links; the scaffold links it flagged (example logs and decision records, cross-harness directory references) are now plain text.
- Preview merge safety: preflight checks run before the first command, the local target is verified before any write, QA is bound to the tested SHA, and rollback is safe.
- Preview recovery hardening: one preview state machine persists `previewStep`, including eligibility states; the reviewed job SHA is pinned; merge, abort, and rollback are guarded; and a QA answer that reports failure is not acceptance.
- Preview recovery binds reviews and approval to the reviewed SHA, retires previews atomically on rework, and verifies the running identity before a job is marked ready.
- Round-5 publication hardening: local merge and push-mr publication are pinned to the reviewed SHA, MR finish verifies the forge-merged source SHA, the bootstrap baseline covers invoked lifecycle scripts, D runs after every repair before preview.
- Round-6 hardening: moved-tip recovery runs before merge, push-mr tests use a pinned checkout, preview acceptance checks default-branch ancestry, the operator can accept a current-round ESCALATE outside preview, plan-only planners ignore a stale spec, and the Factory README separates blocking from suggested QA.
- Round-7 Factory hardening: batch rollback is guarded and uses `git reset --keep`. MR finish verifies that the target branch equals the default branch. Monorepo push-mr test selection diffs against the default branch. The plan-only docs commit stages only plan and task files.
- Factory plan-only docs commits: plan-only jobs move and stage only `plan.md` and intended `tasks.md` changes, refusing any other staged path (including a same-folder `spec.md`).
- Round-9 Factory hardening: feature docs commits use an exact-path `--only` commit, so unrelated staged paths never ride along. Spec-route keyed renames pass the index allowlist. Plan-only set-aside leaves `spec.md` and unrelated files in place.
- Round-10 Factory hardening: plan restore uses exact paths. A spec-route rename never deletes unmatched tracked docs. Set-aside refuses staged feature paths. Merges use `--no-overwrite-ignore`, and the pinned push uses `--no-follow-tags --recurse-submodules=no`. README approve and builder wording is updated.
- Factory hardening: the tracking rename uses filesystem `mv`, so the main checkout's index stays untouched, and merge set-aside no longer refuses the job's own rename. In-place switches use `--no-overwrite-ignore`, and merges run an explicit pre-merge ignored-file collision check that stops and preserves the file. Pushes require exactly one verified push destination for `origin`.
- Factory round-12 hardening: the pre-merge collision check reads NUL-delimited output and uses `git merge-tree --write-tree` (Git 2.38+), so non-ASCII paths and directory renames onto ignored files are caught. MR/PR creation passes the verified origin repository explicitly (`gh --repo`, `glab --repo`) and records the returned URL only when it belongs to that repository. Preview preflight runs on the exact SHA used, and preview failure reports say whether a merge occurred.
- Factory round-13 hardening: the pre-merge collision check compares changed paths and their parent directories by the checkout filesystem's name rules (case-insensitive when the filesystem is), and stops when those rules cannot be established. The preview state table's failure row now matches the failure report.
- Factory round-14 hardening: the preview merge's case-name rule is now established in the checkout directories, not the Git metadata directory, using an exclusively created unique probe that never overwrites or removes an existing entry. Any indeterminate result stops before switch, set-aside, or merge. The case-behaviour tests are portable to case-insensitive filesystems.
- Factory round-15 hardening: the case-name check walks every existing ancestor directory, and a lookup failure counts as indeterminate. `previewCommit` is recorded only for a real preview merge with the expected parents, so a no-op merge is never reverted. Ordinary local rollback never overwrites newer feature docs when it restores backups.
- Factory round-18 hardening: the preview deploy gate names the expected SHA for each deploy purpose, so revert redeploys and batch rollback restores preflight and deploy their own SHA. Abandon checks the default branch to report whether a preview merge remains, and members can be abandoned once a batch rollback completes.
- Factory round-19 hardening: batch and step rollback restores target only the recorded prior running SHA (never `PRE_BATCH`); if the checkout can't meet the deploy gate, the rollback is marked `unverified` and Factory stops without deploying. The Factory README no longer promises to keep the branch and worktree of every abandoned job.
- Root README: the Factory placeholder table lists `{{PREVIEW_MERGE}}`, and `auto` is described with its three outcomes (local merge, local preview awaiting QA, remote publication awaiting a forge merge). The README previously said the factory never pushes, which was wrong under `push-mr`.

## [5.4.4] - 2026-11-25

### Added

- Added phase-start and post-reconciliation guidance to split broad implementation into focused owners and dispatch all ready independent work together, while preserving scope ownership and approval gates. Factory workers follow the same rule; one integration owner reconciles their results under existing review and approval gates.

### Changed

- Patch-capable CLI releases preserve customized or ownership-unknown `.nitm/BOOTSTRAP.md` handoffs, support per-run exact-path omissions without changing saved category preferences, bind apply to the reviewed preview, and report metadata writes. The version marker is written last; manifest entries are updated only for bytes matching the release.
- Guided bootstrap patch instructions require the preview token and exact matching invocation, stop on stale targets, and treat unsupported older CLIs as a blocker before writes. The README now describes the handoff ownership behavior and preview/apply safety.
- Factory plan-only guidance is conditional on the configured workflow supporting that route. Alignment checkpoint guidance is likewise conditional; Oracle advice can recommend consideration but does not authorize scope expansion. Existing human confirmation and independent review gates remain.

## [5.4.3] - 2026-11-24

### Added

- Added a trust gate for skill recommendations and creation: external skills are unvetted source candidates, require exact-revision inspection and independent review before explicit approval, and are not executed or auto-enabled. Skills are staged outside discoverable paths; `npm run skills:check` detects inventory drift but does not certify safety.

### Changed

- Removed mutable external skill-installer recommendations and tightened bundled skill guidance against unreviewed instructions, secret disclosure, and unapproved publication.

## [5.4.2] - 2026-11-24

### Changed

- `patch` now detects all conflicts before writing, so a conflict cannot leave a partially applied patch.
- Bootstrap completion checklist: `bootstrap.md` gains one short `## Completion Contract`, identical in both templates and inlined into `.nitm/BOOTSTRAP.md`. It covers the active files each change affects or links to. It requires cited project evidence before filling a setting or choosing a skill, forbids guessed required values, asks and parks unresolved questions, and removes files only with approval and a backup. Retiring a skill stops re-adding it, not loading. Statuses are applied, pending, and reviewer-accepted; the bootstrap completion report is written only after verification. Tests: `test/bootstrap-completion-contract.test.js`.
- Guided `bootstrap-patch` and `bootstrap-upgrade` run from one verified source (an exact npm archive or `refs/tags/<version>`, minimum 5.2.0), with one CLI invocation for preview and apply. Patch compiles one write set (CLI state, manual changes, before-states, and the handoff backup), has it reviewed and approved, and revalidates it before any write. Upgrade runs the native migration first, then a separately approved pinned marker refresh, and checks the refresh against the actual state before it writes. Patch step 6 resolves live placeholders in the same loop, and the temp source is removed only at the terminal cleanup. Commits use one rule in `bootstrap-patch.md` step 5f: explicit request only, a baseline, an empty index, content and mode checks, and no broad staging. Tests: `test/bootstrap-patch-review.test.js`, `test/bootstrap-completion-contract.test.js`.
- Upgrade's version-marker step no longer runs an unpinned `npx ... patch`. On the v3 route the CLI action stops on any protected or unapproved mutation. Hook `chmod` covers only the exact copied files.
- README: the handoff is documented as backed up and replaced when it differs, and a new selection as saved to `.nitm/toolkit.json`.
- The Factory lens setting is asked or omitted instead of defaulting to `code, security` in the bootstrap prompt.

### Fixed

- An unknown command (`nitm-ai-dev-toolkit <command>`) prints the error and help, and exits 1; it exited 0 before. No arguments and `--help` still exit 0. Tests: `test/cli.test.js`.
- `doctor` no longer suggests running `patch` to record `.toolkit-version`; the guided flow records it after preview and approval. A successful `upgrade` reports that the scaffold was applied and setup is not finished.
- The README now says `patch` also updates files you never changed and writes its state files, and it corrects the guided-patch instruction to require `bootstrap.md` beside `bootstrap-patch.md`.

## [5.4.1] - 2026-11-24

### Added

- Added the opt-in `improve-codebase-architecture` skill to both templates; it reports findings in chat without writing files.
- Documented the specific Matt Pocock skills and patterns adapted by the toolkit, with upstream links and MIT attribution. The existing project license is unchanged.
- Adopted patterns from Matt Pocock's PR guidance, blocker-only disposable prototypes, domain modeling for requirement-blocking terms, and cross-person/tool handoffs; expanded the README credits.

## [5.4.0] - 2026-11-24

### Changed

- Minor version bump to 5.4.0 (`package.json` only). The PR #46 features shipped in 5.3.4 and are listed there.

## [5.3.4] - 2026-11-24

### Changed

- Factory plan-only route: a small, well-defined job with clear requirements and acceptance criteria, and a total working context confidently below the 100,000-token budget with a reasonable margin, for a new feature only, can skip `spec.md` and the spec gate when intake proposes it and you confirm. Its plan keeps the original requirements verbatim and still needs an independent fit PASS and your plan confirmation. Any other job, including legacy jobs, keeps the spec route. A plan that turns out larger, unclear, or broader returns the job to the spec route. Factory jobs can also opt in to an advisory retro report per acceptance decision (`--retro`, or `"retro": true`), saved in the job folder; it never changes a gate. Intake can also call the `grill-me` skill for genuinely blocking ambiguity, under the same question limits and confirmation gate.
- Factory autonomous build: after plan confirmation, the build finishes every unblocked approved item before it stops. Technical blockers go to a read-only Oracle once per unchanged input; conclusive in-scope evidence re-dispatches the build for newly eligible work only, and anything else stays parked. Work that needs a person is grouped as exact next steps under `needs-human`. The approver escalates on any parked required item, and no build is READY while one is parked. Retro reports are now one per round and decision, in `round-<R>/retro-<D>.md`.
- Factory Learn (opt-in, `--learn` or `"learn": true`, independent of Retro): after a job merges through a verified merge (local merge tests passed, or the forge reports a push-mr request merged), an advisory Closeout runs once for an approved decision and writes `factory/jobs/<id>/learn.md`. It proposes no change, one project memory entry, or one small diff, and applies nothing. Later jobs read `docs/agent-memory.md` (or the memory file an `AGENTS.md` pointer names) at intake, only for matching entries, as advice that never widens scope. Escalated, abandoned, and unmerged jobs get no Learn, and no gate, stage, or verdict changes.
- Factory merge evidence: a verified merge writes a `merge` record to `job.json` before stage `merged` (local: the merge commit and the tested commit; push-mr: the forge state `MERGED` with the job's existing `mr` URL, and the merge commit only when the same forge read returns it). Closeout runs after that record and before cleanup. `/factory approve` on a merged opt-in job recovers a missing `learn.md` from evidence still on disk, with no repeat merge, cleanup, or approval.
- Factory acceptance basis: `decision.md` carries `Round: <N>` and `Tested commit: <sha|none>` under its first line for both `APPROVE` and `ESCALATE`. The approver's exact first-line tokens and approval semantics are unchanged. Retro reports start with the same two lines, and an existing report is skipped only when they match the current decision. Learn reads a retro only on a match.
- Factory autonomous build resume: an interrupted build reruns the builder, and a finished BLOCKED build with valid parked records re-enters the autonomous pass without a builder rerun. Parked records have one fixed form with cites, and a READY with a parked section is refused. Oracle is asked at most once per task per cycle, recorded in `build.md` (`## Oracle advice`). The key is task id plus the cited inputs' content identity (git blob ids), never free text or the build HEAD. A RESOLVED answer is consumed once, and a rework is the only renewal. Human-only items, unresolved requirement meanings, and undefined checks are never sent to Oracle.
- Factory tracking: the ticket preview, parent included, is shown before any tracker write, with a numbered approval. The plan confirmation does not approve tracker writes.
- Skill inventory in the template AGENTS: six new rows (Autonomous Mode, Design System, Grill Me, Learn, Requesting Code Review, Retro), the Code Review row now points to `code-review`, and Brainstorming now says to use Grill Me for blocking questions about a plan.
- New skill `code-review`: read-only review of one change set against standards and requirements. New skill `design-system`: reuse the project's design system when building UI.
- `specify` and `plan` prompt snippets run a grill-me round only for real ambiguity that changes what gets built.
- `/assign-tasks`: its step is now "Preview and Approve", and that preview is the single approval point before any tracker write.
- Removed `opencode-mem` from the plugin lists of both OpenCode templates (authorized). Other plugins are unchanged.

## [5.3.3] - 2026-11-16

### Changed

- Alignment checkpoints realign build work with the goals before it goes on, so scope cannot drift silently. The existing goal-fit brief gains four checkpoints: **A** (Factory, after a build or an alignment-relevant repair, before review), **B** (Factory, before a rework writes any file, classifying the note as repair, plan change, or spec change), **C** (`/implement`, `/implement-feature`, and `/implement-fixes`, on the approach note before the first build of a task), and **D** (`/implement-feature`, after reconciliation, before aggregate verification and review). Reviews use Oracle when available read-only, otherwise a fresh-context reviewer. Only an explicit `VERDICT: PASS` releases the next step. Any user decision in a verdict wins over repairable findings in it. Repairs happen only when every finding is repairable, and a `CHANGES` is always followed by a new check. A PASS is reused only for a mechanical change made after it. Checkpoint A is saved per round without overwriting earlier replies. `/factory approve` refuses unless the current alignment record passes, and resume restores pending alignment findings. Checkpoint A persists the upcoming round and stage before it dispatches, and resume recovers the round without an off-by-one. A routed rework runs Tracking before its doc sync, and it reuses the existing worktree or in-place branch. A rework that changes the spec goes through the spec gate and then a regenerated plan confirmation. A plan-only change goes through the plan gate. A reviewer finding alone never authorizes scope. Oracle may authorize a justified expansion within the original goals: the planner revises the plan, and an independent review checks it. Accepted spec and plan changes keep their human confirmations, and goal-changing, out-of-goal, or ambiguous expansions go to the user. Fallback reviewers never authorize expansion. Without an independent reviewer, the affected acceptance and progression are blocked. Plan review is a named goal-fit review of a written execution plan or a multi-task plan, separate from checkpoints A to D, and it excludes bookkeeping todos, single-task approach notes, and focused single-file work. Plan and spec changes route through the planner, then plan review, then any applicable confirmation; the skills, prompts, and agent snippets reference that routing. These are prompt instructions, not host enforcement. Tests: `test/alignment-checkpoints.test.js` and `test/orchestration-guidance.test.js`.

## [5.3.2] - 2026-11-15

### Added

- Slim model-availability guidance in both template workflows: confirm the active preset and ordered configured fallback, verify the model/variant, then retry once or report the blocker.

## [5.3.1] - 2026-11-15

### Changed

- Functional QA in the implement loop and Factory. Each acceptance criterion gets every feasible automated check (`local`, `covered`, or `na`), and a human check is added only where a person must judge it. Missing necessary tests and unavailable evidence stay pending or block acceptance rather than passing. A human check needs a `PASS` and an explicit `accept` for the tested tree. The Factory `qa.md` carries the functional QA record: `/factory approve` refuses failed, not-run, missing, or stale automated evidence, and a human check holds the merge even under `auto`. Human answers are kept in `build.md`. The manual checklist stays non-gating. Tests: `test/functional-qa-contract.test.js`.
## [5.3.0] - 2026-11-14

Retirement/relevance and wrapper-audit entries below were already shipped in 5.2.0.

### Added

- A lightweight copy-paste universal installation prompt at the top of the README, pointing to full instructions in `INSTALL.md` for Claude Code, Codex, Replit, Lovable, and other AI coding tools. It reuses the CLI and bootstrap handoff, preserves existing configuration, and reports hosted-tool capability and activation limits.
- `.nitm/retired.json`: a project-owned list of template paths that `install`, `patch` and `upgrade` must never re-add. Matching is exact and case-sensitive (`AGENTS.md` is not `agents.md`); `./`, doubled and inner `/` are normalised, and `..` or absolute paths are refused. Each entry has a `path`, a `reason` and a `date` (YYYY-MM-DD); a directory path covers every file under it. An optional `trackers` list overrides tracker detection (`[]` for none). The CLI reads this file and never writes it; invalid JSON stops `install`, `patch`, `upgrade` and `doctor` before anything is written, and for `upgrade` that includes the saved selection.
- `bin/relevance.js` holds the retirement, project-detection, relevance and thin-wrapper logic. Tests: `test/relevance.test.js` and `test/relevance-patch.test.js`.
- `scripts/check-parity.sh` fails when a bootstrap-facing file recommends a wildcard skill install (`skills add … --skill '*'`).

### Changed

- Planning and Factory artifacts receive an independent goal-fit review before acceptance: Oracle when available, otherwise a read-only reviewer. Reviews check scope against user-approved goals, apply Ponytail simplicity guidance and proportional SOLID/SRP checks, and repeat after revisions or resumption. Human approval remains separate; missing independent review blocks acceptance.
- Single-session Factory role switching, including Codex fallback, no longer satisfies spec/plan acceptance: an independent reviewer is required. Missing original requirements require operator confirmation of a recovered baseline.
- Legacy Factory jobs without a confirmed requirements baseline pause before their next build, review, or approval dispatch for operator confirmation; their current stage is preserved.
- Orchestration guidance defaults to delegation and dependency-aware parallel batches with exclusive writer scopes. Coordinators reconcile results, preserve resume checkpoints, and explicitly report completion, waiting, or blockers instead of silently stopping. These are prompt-level safeguards, not host recovery guarantees.
- Lightweight swarm-style safeguards reuse existing delivery loops for non-trivial ad-hoc work, invalidate affected evidence after edits, require applicable integrated checks on the final tree, and serialize unknown write scopes. No plugin, additional agent, runtime gate, or configuration is added.
- `create-skill`, `constitution`, `plan`, and `bootstrap-patch` gain scoped independent artifact review → repair → re-review → orchestrator acceptance gates; missing reviewers block acceptance, and human approval remains separate. Plan review checks the planning artifacts, not a code build loop.
- `patch` and `upgrade` classify every template file against the project before writing: **add** (missing and applicable), **update** (unchanged since the toolkit wrote it, and the template changed), **current**, **needs review** (locally changed, or undecided relevance), **not relevant**, and **retired**. The plan prints, with a reason for each entry, before anything is written.
- Relevance comes from the project. Tracker CLI skills follow the git `origin` host (GitHub, GitLab, Bitbucket) or the `trackers` list; `playwright-test` follows Playwright; `prisma-migrations` follows Prisma; `component-structure` and `ui-accessibility` follow a UI framework; the empty MCP templates are not added. When the tracker cannot be detected, tracker skills are held for review rather than guessed.
- `patch` never overwrites a locally changed file, even with `--force`; it reports the file under needs review. `upgrade` without `--force` behaves the same. `upgrade --force` runs `install --force`, which does overwrite locally changed files. `patch` and `upgrade` update only files the toolkit wrote and the project has not changed since (manifest hash).
- `upgrade` reads `.nitm/retired.json` before the npm lookup and before any write. While that file has entries or a `trackers` override, it refuses targets older than 5.2.0, the first release that honours the file. `RELEVANCE_MIN` in `bin/cli.js` holds that version.
- `doctor` is read-only. It counts only applicable files as missing, lists retired paths separately, lists present files that do not apply as retirement candidates, lists undecided files, and lists harness wrappers that inline policy.
- `install` also honours `.nitm/retired.json`: a retired path is never written, including with `--force`.
- Thin-wrapper policy in the bootstrap, patch and upgrade prompts: policy lives only in `.claude/{rules,prompt,agents}-snippets/`; a wrapper is a link, a title, at most five key points and one short summary line; an Agent Dispatch table is activation metadata. Patch and upgrade report wrappers that inline policy or diverge from their snippet and propose moving the content into the snippet. Copilot instruction creation writes the policy to a snippet first and then a thin wrapper.
- Bootstrap Step 7 recommends skills by detected need, one named `--skill` per install, each approved by the operator. The wildcard recommendations (`--skill '*'`) are removed from the bootstrap prompts, the skill READMEs and the README catalogue. Bootstrap no longer offers "Install All".
- Bootstrap skill cleanup and the upgrade steps retire by recording in `.nitm/retired.json` rather than deleting. Deleting a skill directory needs separate approval and a backup.
- Upgrade pre-commit hook: installed only with approval, in a git repository, and never over an existing `.git/hooks/pre-commit`. Project hooks (plugin-only, `${CLAUDE_PLUGIN_ROOT}`) are copied only with approval, and existing files are skipped.

- `implement`, `implement-feature` and `implement-fixes` (repo and monorepo) share one delivery loop in `prompt-snippets/implement.md`: the orchestrator sets acceptance checks, a builder builds, a read-only reviewer returns `VERDICT: PASS` or `VERDICT: CHANGES`, and only the orchestrator accepts. Builders no longer accept or tick their own work. Feature and fixes flows review before committing or pushing. Claude commands allow `Task` and Copilot prompts grant `agent` so the orchestrator can dispatch. The loop repeats (build, verify, review, decide) until accepted, blocked, or a user decision is needed; there is no round limit. Acceptance needs a `VERDICT: PASS` from an independent reviewer and evidence for every requirement and required check; a missing reviewer, an undiscoverable check or a blocker stops the loop as BLOCKED. Review compares each file with a saved baseline snapshot (tracked changes via `git diff --binary HEAD`, preexisting files via their saved copies), reads new untracked files, and uses the merge-base diff for features. Accepting only reports; a commit happens only where the calling flow asks, and stages just the accepted paths. `AGENTS.md` and the documentation checklist carry a narrow supplied-task exception: these commands do not require spec or plan documents. Fixes initialize the branch and baseline before one builder reproduces the bug. The generic and feature prompts no longer invoke `subagent-driven-development`. No spec or plan is required before a build. Tests: `test/implement-loop.test.js`.
- Subagent workflow (`.claude/rules-snippets/subagent-workflow.md`, repo and monorepo) gains a model capacity fallback: when a subagent stops on a capacity, quota or reset-wait failure, it keeps the same agent and tries the configured fallback models once each, then stops and reports. Covered by `test/model-capacity-fallback.test.js`.

- Autonomous execution continues independent work within the approved goal and permissions. A blocker pauses only its task and dependents: it is recorded as a visible follow-up question, and non-global questions are deferred. The agent stops only when no authorized progress remains or a required gate prevents it, then asks one consolidated set of questions through the harness's native question tool, or in chat when none exists. Existing approvals and gates are unchanged.

### Fixed

- Feature delivery loops initialize task-local requirements, acceptance criteria and checks before each task, reserving the full feature criteria for aggregate review. Requirement-only plans retain requirements and acceptance criteria for `/tasks` and `/assign-tasks` when no specification exists, in both template layouts.
- `.opencode/commands/review-staged.md` (repo and monorepo) had lost its link to `.claude/prompt-snippets/review-staged.md`. It is a thin wrapper with the link again.

### Migration

- Existing projects: patch no longer adds files that do not apply, so tracker skills for other trackers, Playwright and Prisma files, and the empty MCP templates are not re-added. Record what your project retired in `.nitm/retired.json` so `doctor` reports it as retired. Run `npx nitm-ai-dev-toolkit patch --dry-run` first and read the plan.
- `patch` never overwrites a file you changed. It lists the file under needs review, so review and merge it by hand. `upgrade --force` is the only path that overwrites it.
- The new behaviour applies when the pinned version ships it. `upgrade <version>` runs that version's own `patch`. While `.nitm/retired.json` has entries, `upgrade` refuses targets older than 5.2.0; pin 5.2.0 or later.

### Not covered yet

- Template files that link to tracker skills or to `ui-accessibility.md` (the AGENTS.md Skills table, `assign-tasks.md`, `factory/roles/review-ui.md`) can point at files patch leaves out. Doctor does not flag these yet.
- UI detection reads only the root and `apps/*`, `packages/*` manifests. A UI app in another directory (for example `web/` or `services/*`) is not detected, so UI rules are skipped there.
- Playwright detection matches any mention of "playwright" in the root manifests, not only a dependency or config.
- Skills that restate snippet policy are not detected. Copilot instruction files and the Codex README are not audited for inlined policy.

## [5.1.2] - 2026-10-21

### Fixed

- The `using-git-worktrees` skill uses only `.worktrees/` for project-local worktrees (the non-hidden `worktrees/` alternative is removed), expands `$HOME` in the global path, and commits the `.gitignore` change on the default branch. The Factory skill states that the worktree folder is named by the job id, not the branch, and that `factory/worktree-bootstrap.md` replaces the worktree skill's setup and baseline-test steps. The Factory README notes that tools ignoring `.gitignore` should exclude `.worktrees/`.

## [5.1.1] - 2026-10-21

### Fixed

- Factory worktrees are created in `.worktrees/<id>/` at the repo root (the git root in a monorepo) instead of a sibling `../<repo>-factory/<id>/` folder outside the repo. The factory ensures `.worktrees/` is git-ignored.

## [5.1.0] - 2026-10-21

### Changed

- Factory runs on the native `planner`, `implementer`, and `reviewer` agents instead of seven `factory-*` agents. Each role's Factory rules (outputs, evidence, verdict format, escalation triggers) moved into role briefs in `.agents/skills/factory/roles/`. Reviewers and the approver return their report, and the orchestrator saves it as `round-<N>/review-<lens>.md` or `decision.md`. The gates, verdicts, approval rules, and rework flow are unchanged.
- `doctor` lists the removed `factory-*` files as stale toolkit files (matched by path and content hash) and never deletes them. The OpenCode `factory-*` agents also match their 5.0.0 hashes, not only 5.0.1.
- Factory dispatch states that the role brief overrides the dispatched agent's default output format and file-writing rules, and the reply's first line follows the brief.
- The Claude `planner` agent gets `Glob` and `Bash(*)` (plan mode deletes a stale `tasks.md`); `implementer` and `reviewer` get `Glob`.

### Removed

- The seven `factory-*` agents (spec writer, builder, code, security, ux, and ui reviewers, approver) and their `.claude/agents-snippets/` prompts, from `.claude/agents/`, `.cursor/agents/`, `.github/agents/`, `.opencode/agents/`, and `.claude/agents-snippets/` in both templates.
- `request.body.temperature` from every OpenCode agent file, and the AGENTS.md guidance that set it. The current OpenCode runner does not send it.

### Migration

- Run `patch` in each installed project, then run `doctor`. It lists the old `factory-*` files as stale. Check each listed file, then delete it by hand. Doctor does not delete anything.

## [5.0.1] - 2026-10-21

### Added

- `patch --dry-run`, persisted `--exclude`/`--only` selections in `.nitm/toolkit.json`, version pinning for `upgrade <version>`/`--version`, and `.toolkit-version` plus `.nitm/manifest.json` state tracking. `doctor` now reports version mismatches, stale files without deleting them, and supports a placeholder allowlist.
- Added `test/opencode-wrappers.test.js` to verify explicit "Read and follow" instructions in OpenCode wrappers.
- Factory configuration now supports `{{FACTORY_FEATURE_PATHS}}` and `{{MERGE_MODE}}` (`local` or `push-mr`), per-workspace tests during monorepo merges, and `factory/worktree-bootstrap.md`.

### Changed

- `bootstrap-patch` resolves versions from `.toolkit-version`, tries `npm pack` with a no-`v` git-tag fallback, and gates supported OpenCode versions without a hard-coded major.
- OpenCode wrappers replace bare `@.claude/` imports with explicit "Read and follow" instructions. Config `instructions` loading is runtime-dependent; wrappers no longer rely on it.
- Legacy heading-style `tasks.md` assigns one ticket per heading without rewriting the file; task numbering starts at T1, and `implement-feature` ticks tasks only under the current heading.
- CLI supports `--dry-run`, persisted file selection, exact-version upgrades (refusing `latest`), conditional `BOOTSTRAP.md` rewrites with backups, and toolkit version/manifest tracking.
- The template no longer registers the Ponytail OpenCode plugin (`@dietrichgebert/ponytail`); the operator installs it globally. Bootstrap may check for it and tell the operator to install it globally, but never adds it to project config.
- `ponytail-review` permits `git diff`, `git status`, and `git show`. Document its Claude hooks as plugin-only.
- Backfilled 4.0.1 and 3.0.x release notes.

### Fixed

- Removed stale "publishing not executed" and "4.x" wording.

## [5.0.0]

### Breaking

- `/tasks` now writes a slim `tasks.md`: one checklist line per task (checkbox, ID, short description, optional `[P]`, optional ` — <ticket key>`). Details stay in `spec.md` and `plan.md`. `/assign-tasks` and `/implement-feature` read the slim lines and write ticket keys back after the em dash. Existing `tasks.md` files are not rewritten; re-run `/tasks` on a feature to convert one.
- `upgrade` no longer overwrites your files. It used to run `install --force`. It now adds missing files and keeps existing ones (`patch` semantics), then re-emits the bootstrap handoff. Overwriting needs an explicit `upgrade --force`, which prints a warning first. Scripts that relied on `upgrade` to refresh templates must add `--force`.

### Added

- Factory pipeline (opt-in): `/factory <request>` takes a feature through intake, spec gate, plan gate, build, parallel lens reviews, approval, and local merge, with subcommands `start`, `approve`, `rework`, `status`, and `watch`. Nothing runs until `/factory` is invoked. Job state lives in `factory/jobs/`, which is git-ignored. Entry points ship for Claude Code, GitHub Copilot, Cursor, and OpenCode; Codex uses the orchestrator skill `.agents/skills/factory/SKILL.md`.
- Factory gates and intake: intake reads `AGENTS.md`, related features in `docs/features/`, and the code it touches, asks at most five glaring questions, and saves the answers to `intake.md`. Every job stops at `awaiting-spec` and `awaiting-plan` in every approval mode, and nothing is ticketed or built before the operator confirms the plan. Change requests are saved as `spec-<k>.md` or `plan-<k>.md`.
- Factory feature folders and tracking: each job belongs to `docs/features/<KEY>-<slug>/` (or `docs/features/<slug>/` before a ticket exists). `job.json` records `feature_dir`, `issue_key`, `size`, `tracking`, and `worktree`. Large work with a documented tracker creates tickets through `/assign-tasks`, writes their keys onto `tasks.md`, and moves them through In Progress, In Review, and Done. Done only follows `/factory approve`.
- Factory builds run in a git worktree on `factory/<id>`. `--in-place` builds in the main checkout instead, and only from a clean default branch with no other in-place job open. The builder writes `qa.md` with suggested checks, printed before approval; it never gates anything.
- Factory agents: `factory-spec-writer`, `factory-builder`, `factory-reviewer-code`, `factory-reviewer-security`, `factory-reviewer-ux`, `factory-reviewer-ui`, and `factory-approver`, with shared snippets in `.claude/agents-snippets/`. Their OpenCode wrappers use native V2 `permissions`.
- `factory/` template folder (README, `_gitignore`) installed by default. CLI `factory status` (one-shot table) and `factory watch` (live view) are read-only over `factory/jobs/*/job.json`; `abandoned` jobs are shown as closed.
- Factory `/factory archive [--all] [--dry-run]` moves closed jobs (`merged` or `abandoned`) from `factory/jobs/` to `factory/archive/`. By default only jobs last updated more than 7 days ago move. `--all` moves every closed job, and open jobs never move. CLI `factory archive` makes the same moves. `/factory archive` also asks before deleting an archived abandoned job's branch and worktree, and never pushes. Archived jobs are not resumable (`/factory start` says they are closed), and their ids count toward job numbering until a prune removes them.
- Factory `/factory prune [--all] [--abandoned] [--dry-run]` permanently deletes closed jobs from `factory/jobs/` and `factory/archive/`. By default only `merged` jobs are deleted, and only those last updated more than 7 days ago. `--all` drops the age limit for merged jobs. `--abandoned` also deletes `abandoned` jobs under the same age rule. Without it, abandoned jobs are kept and counted, and the flow offers to rerun with `--abandoned`. It lists the candidates, asks once in chat, and deletes only after a yes. When abandoned jobs are pruned, it then asks, per abandoned branch, whether to delete the branch and its worktree, as archive does. Open jobs and `docs/features/` are never touched. `/factory archive` keeps its selection: merged and abandoned. CLI `factory prune` lists by default and deletes with `--yes`; `--abandoned` is accepted only by `factory prune`.
- Link checks in `test/links.test.js`: every relative markdown link and `@path` import in `src/repo` and `src/monorepo` must resolve, and so must every scoped install (each `--env` × layout).

### Changed

- Factory dashboard: `factory status` and `factory watch` hide closed jobs by default and print `N closed jobs hidden (--all to show)`. `--all` shows closed jobs and archived ones.
- Scoped installs (`--env`) also copy `.agents/skills/`, `.claude/agents-snippets/`, `.claude/prompt-snippets/`, `.claude/rules-snippets/`, and `factory/`, the shared references every harness's wrappers use.
- Templates named `_gitignore` install as `.gitignore`, because npm drops `.gitignore` files from packages.
- Releases publish through npm trusted publishing (OIDC, with provenance) from `.github/workflows/publish.yml`, which now also does the auto patch bump and tag (`auto-patch-tag.yml` removed). The `NPM_TOKEN` secret is no longer used.

### Fixed

- Scoped Cursor, Copilot, and OpenCode installs no longer leave dangling links: `.claude/rules-snippets/` is now shared by every scope, since Cursor rules link there.
- Scoped installs share only `.agents/skills/`, so Claude/Codex ambient rules in `.agents/rules/` no longer appear in Cursor, Copilot, or OpenCode installs.
- `doctor` placeholder scan matches names with digits (for example `{{DB2_HOST}}`), skips `templates/` blank forms, and ignores runtime-only placeholders (`ISSUE_ID`, `ISSUE_KEY`, `FEATURE_NAME`, `NAME`), so a bootstrapped project can report clean.
- `.cursor/rules/orient-to-recent-work.mdc` skill link now resolves (`../` → `../../`).

## [4.0.1] - 2026-10-20

### Changed

- Updated the package version for the patch release.

## [4.0.0]

### Migration

- Toolkit v4 / package 4.0.0 requires native OpenCode V2 for OpenCode use; oh-my-opencode-slim >=3.0.0 requires OpenCode >=2.0.7. Native host config uses plural maps, ordered permissions, skill directories, and `mcp.servers`. Back up V1 (converted files are incompatible with it), preserve user/global settings and Slim's separate strict schema, leave the external starter unchanged, and activate on the next run/restart. Config `instructions` are ignored, ambient `AGENTS.md` works, `@refs` require explicit reads, and `request.body.temperature` is preserved but not currently sent by the runner. Preserve `lsp: true`; use project checks, not unavailable V2 LSP tools. Plugin/runtime integration is untested; publishing has not been executed.
- Removed all three local Ponytail plugin copies (root, repo template, monorepo template). Both templates register the author's native V2 `@dietrichgebert/ponytail@4.12.0` package locally; `opentmux` remains commented as V1-only. No API port or bridge was added. The toolkit root alone omits `plugins` to inherit existing user/global registrations; no global config was changed. Existing targets remove only known obsolete toolkit Ponytail `.js`/`.mjs`/`.ts` copies after backup and approval, preserving unrelated plugins and deduplicating upstream registration locally.

### Fixed

- All six repo/monorepo bootstrap flows now require a fail-closed `opencode --version` preflight before changes for confirmed OpenCode use: accept an optional leading `v`, reject V1 before OpenCode customization/migration or toolkit 4.0.0 marking, and stop on a missing CLI or unparseable version. Slim >=3.0.0 enforces OpenCode >=2.0.7; other-harness-only setup is unaffected. Focused instruction-order/version-metadata regression checks cover the guard.
- Bootstrap audit/creation examples are explicitly conditional on confirmed Copilot use; completion reports describe performed harness-specific checks without assuming OpenCode configuration, Codex trust/loading, or Copilot/Cursor readiness. Codex-scoped install documentation now includes linked standards and their wrapper sources without implying other harness activation.

### Added

- Native Codex support for repo and monorepo templates: shared `AGENTS.md` and `.agents/skills/`, plus optional comment-only `.codex/config.toml` preserving inherited defaults and requiring explicit user trust
- Codex setup documentation and native bootstrap/patch guidance, including `.nitm/BOOTSTRAP.md` handoff, manual snippet fallback, and native MCP TOML configuration
- Custom agent templates (`.agent.md`) for subagent orchestration workflows
- Feature Builder coordinator agent for end-to-end feature development
- TDD coordinator agent with Red-Green-Refactor cycle
- Worker agents: Planner, Implementer, Reviewer, Researcher, Red, Green, Refactor
- Agent templates in both `.github/agents/` and `.cursor/agents/` for VS Code and Cursor support
- Docs app sync requirements and per-app documentation obligations in monorepo documentation instructions
- Pre-commit documentation gate checklist for monorepo template
- Feature specification template (`feature-spec.template.md`)
- Feature implementation plan template (`feature-plan.template.md`)
- Complex fix specification template (`complex-fix-spec.template.md`)
- Complex fix implementation plan template (`complex-fix-plan.template.md`)
- Architecture Decision Record template (`adr.template.md`)
- Documentation folders for architecture (`docs/architecture/`) and API (`docs/api/`)
- README files for skills directories (`.cursor/skills/`, `.github/skills/`)
- `bkt-cli` skill — Bitbucket CLI (`bkt`) command reference for repo and monorepo templates
- `glab-cli` skill — GitLab CLI (`glab`) command reference for repo and monorepo templates
- Ponytail skill bundle — 6 YAGNI/stdlib/native/minimum-discipline skills (`ponytail`, `ponytail-audit`, `ponytail-debt`, `ponytail-gain`, `ponytail-help`, `ponytail-review`)
- Author's upstream Ponytail OpenCode plugin registration (`@dietrichgebert/ponytail@4.12.0`) in both template configs; no bundled local plugin source
- 7 ponytail hooks in `hooks/` (`ponytail-activate`, `ponytail-config`, `ponytail-instructions`, `ponytail-mode-tracker`, `ponytail-runtime`, `ponytail-statusline.sh`, `ponytail-statusline.ps1`), plus 2 hook configuration files for Claude/Codex and Copilot (`claude-codex-hooks.json`, `copilot-hooks.json`)
- Ponytail rule in `.agents/rules/` and `.cursor/rules/` for ambient agent context
- 6 ponytail commands (`ponytail`, `ponytail-audit`, `ponytail-debt`, `ponytail-gain`, `ponytail-help`, `ponytail-review`) with thin-wrapper sources in `.claude/prompt-snippets/`
- `check-parity.sh` extended with a Ponytail Parity block
- `orient-to-recent-work` skill — auto-loaded at session start, orients agents to recent activity (CHANGELOG Unreleased, recent commits) before any non-trivial task
- npm package (`nitm-ai-dev-toolkit`) with a zero-dependency CLI: `install`, `patch`, `upgrade`, `doctor`, `omo-slim-starter install`
- CLI scaffolds AI agent config (Cursor, GitHub Copilot, Claude Code, OpenCode) into a target repo, then hands off to an AI agent to run the bootstrap flow
- `doctor` command inspects installs: missing files and unresolved `{{PLACEHOLDER}}` values
- GitHub Actions workflow (`.github/workflows/publish.yml`) publishing the package to npm on tagged versions (`v*`)
- CLI test suite (`test/cli.test.js`) using the built-in `node:test` runner (zero dependencies), covering project-type detection, environment scoping, install conflict handling, `doctor` checks, placeholder scanning, and bootstrap handoff; run via `npm test` and in CI (`.github/workflows/test.yml`)

### Changed

- CLI default-install documentation and package metadata now include Codex; bootstrap uses actual runtime harness evidence or asks rather than inferring use from scaffolded directories
- Bootstrap skill commands use confirmed harness flags without hardcoded Copilot/Cursor overrides
- `install` now aborts if target files already exist (instead of silently skipping) and tells the user to pass `--force` to overwrite or run `patch` to add only missing files
- `patch` is documented as add-missing-only (never overwrites existing customizations) and re-emits the bootstrap handoff
- `omo-slim-starter install` now delegates to the published `npx nitm-opencode-starter install` (guides the user if unavailable) instead of cloning the repo and wiring scripts
- Bootstrap prompts (`bootstrap.md`) now state a "merge, don't clobber" principle so existing customized configs are preserved

### Changed

- Updated AGENTS.md templates with Custom Agents (Subagents) section
- Updated copilot-instructions.md templates with agent references
- Updated root README.md with comprehensive subagents documentation
- Updated repository structure diagrams to include `agents/` directories
- Updated monorepo `documentation.instructions.md` with docs app (`apps/{{DOCS_APP}}`) sync guidance, per-app documentation obligations table, and content organization patterns
- Updated bundled skills count from 14 to 16 in README (added `logging` and `project-documentation`)
- Updated AGENTS.md structure diagram to include `.agents/` folder
- Cleaned AGENTS.md template to remove project-specific content
- Updated skill reference table in `src/repo/AGENTS.md` to list all 16 skills
- CLI `install` scaffolds all harnesses by default; `--env` is now optional (the `/bootstrap` command auto-detects the user's environment, so no per-harness runs are needed)
- `publish.yml` now runs the test suite before publishing (the `publish` job `needs: test`)

### Fixed

- Removed project-specific Nuxt/Vue/Pinia code from AGENTS.md files
- Synchronized structure diagrams between README.md and AGENTS.md
- Added missing templates referenced in templates/README.md
- `scripts/pre-commit-check.sh` — early-exit when no files are staged so the CHANGELOG check no longer fires on empty commits (PR #20 review)
- `scripts/check-parity.sh` — removed duplicate `check_body_match` call for the cursor ↔ github prompt body (PR #20 review)
- `ponytail-help` SKILL.md and prompt snippet — added missing `ponytail-audit`, `ponytail-debt`, and `/ponytail-gain` entries; corrected OpenCode slash-command count to six; rewrote the Claude-Code-specific Update section to describe the template update flow (PR #20 review)
- `ponytail-gain` SKILL.md and prompt snippet (repo, monorepo, root) — replaced the phantom `benchmarks/` source reference with the upstream `DietrichGebert/ponytail` repo link (PR #20 review)
- `README.md` — corrected "8 activation hooks" to "7 activation hooks" to match CHANGELOG and the actual hook count (PR #20 review)
- Root `AGENTS.md` — corrected skill count from 16 to 32 and completed the bundled skills table
- `src/repo/AGENTS.md` and `src/monorepo/AGENTS.md` — completed skill tables with all 32 bundled skills
- `src/repo/CLAUDE.md` — fixed `command/` → `commands/` typo and added missing OpenCode rules/agents references
- Root `AGENTS.md` — fixed `command/` → `commands/` typo in directory structure diagram
- `src/monorepo/templates/monthly-fix-log.template.md` — replaced Vue-specific `Component.vue` with generic file paths
- Template READMEs and docs — replaced project-specific `LEB-123`/`LEB-456` with generic `ISSUE-123`/`ISSUE-456`
- Renamed `composition-api-component-structure` rule to `component-structure` across repo and monorepo templates
- Comprehensive template review fixes: corrected `CLAUDE.md` `@import` paths (`prompt-snippets` → `rules-snippets`); fixed broken `../.agents/` skill links in `src/repo/AGENTS.md` and `src/monorepo/AGENTS.md`; updated README bundled-skills count to 32 and added `bkt-cli`/`glab-cli` rows; synced truncated monorepo rules-snippets (`agent-conduct`, `subagent-workflow`, `coding-standards`, `core-libraries`) to repo; converted inlined Cursor commands (`review-pr`, `review`, `commit-push`) to thin wrappers; aligned monorepo agent `tools:` names to Claude Code standard; fixed root `.opencode/commands` snippet imports; added missing `testing.md` rule and `component-structure.md` snippet; removed remaining `composition-api-component-structure` stale files
- Agent tool permissions corrected across repo and monorepo templates: Planner gained write + terminal (Copilot `edit`/`runInTerminal`/`terminalLastCommand`, OpenCode `edit: allow, bash: allow`, Claude `Bash(*)`); Documenter gained `Edit` + `Bash(*)` and OpenCode `edit: allow, bash: allow`; Researcher (Claude) lost `Write` (read-only); Reviewer (Claude) lost `Write` and OpenCode gained `bash: allow` (read + terminal). Added Agent Tool & Permission Calibration step to both `bootstrap.md` files

## [3.0.x]

3.0.0 is not on npm; use git tag `3.0.0` (`git clone --depth 1 --branch 3.0.0 …`) or npm 3.0.15+ as a merge base.

### Added

- **3.0.0 (2026-06-09):** Shared Claude/Copilot instructions, prompt snippets, and expanded agent workflows.
- **3.0.2 (2026-06-10):** `gh-cli` skill with PR review-thread resolution.
- **3.0.7 (2026-06-22):** Ponytail skill bundle, template parity improvements, documentation pre-commit check, and `orient-to-recent-work` skill.
- **3.0.13 (2026-07-10):** `bkt-cli` and `glab-cli` skills.
- **3.0.15 (2026-07-11):** npm package and zero-dependency CLI for install, patch, upgrade, doctor, and starter setup; CLI tests and CI.
- **3.0.23 (2026-09-30):** Codex added to default bootstrap.

### Changed

- **3.0.1–3.0.6 (2026-06-09–2026-06-12):** Aligned shared prompts/rules and command wrappers; improved OpenCode bootstrap validation, argument hints, placeholder conventions, template consistency, and agent guidance.
- **3.0.8–3.0.14 (2026-07-06–2026-07-10):** Refined OpenCode/Cursor commands and agent templates; corrected CLI skill guidance, references, and cross-tool template consistency.
- **3.0.18 (2026-07-11):** Allowed manual npm publishing through workflow dispatch.
- **3.0.19–3.0.23 (2026-07-13–2026-09-30):** Improved release automation and PR-thread guidance; migrated OpenCode config to `.jsonc` and prevented plugin config overwrite.

## [0.1.0] - 2026-01-26

### Added

- Initial release of AI-Assisted Development Toolkit
- Single repository templates (`src/repo/`)
- Monorepo templates (`src/monorepo/`)
- 16 bundled universal skills in `.agents/skills/`
- 13 Cursor IDE rules (`.cursor/rules/`)
- 14 Cursor commands (`.cursor/commands/`)
- 13 GitHub Copilot prompts (`.github/prompts/`)
- 4 GitHub Copilot instructions (`.github/instructions/`)
- Bootstrap command for automatic project configuration
- Support for multiple language ecosystems:
  - JavaScript/TypeScript
  - PHP
  - .NET (C#/F#)
  - Python
  - Ruby
  - Go
  - Rust
  - Java/Kotlin
- Documentation structure templates (`docs/features/`, `docs/fixes/`)
- Monthly fix log template

[Unreleased]: https://github.com/ninjasitm/ai-assisted-dev-toolkit/compare/7.0.0...HEAD
[7.0.0]: https://github.com/ninjasitm/ai-assisted-dev-toolkit/compare/6.0.0...7.0.0
[6.0.0]: https://github.com/ninjasitm/ai-assisted-dev-toolkit/compare/5.5.0...6.0.0
[5.5.0]: https://github.com/ninjasitm/ai-assisted-dev-toolkit/compare/5.4.4...5.5.0
[4.0.0]: https://github.com/ninjasitm/ai-assisted-dev-toolkit/compare/v3.0.23...v4.0.0
[0.1.0]: https://github.com/ninjasitm/ai-assisted-dev-toolkit/releases/tag/v0.1.0
