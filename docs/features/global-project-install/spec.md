# Feature Specification: Global and project installation modes (v6)

**Status:** Approved (reduced scope, R-1 to R-11 confirmed by the operator; see `intake.md`). Implemented and approved in maintainer review; not yet committed. The items it removes or weakens are listed under Assumptions.

## Summary

Toolkit 6.0 adds an installation mode to the existing CLI. In **global mode**, the 37 bundled skills that need no per-project customization, and the portable OpenCode agents, commands, and rules, are installed once in `~/.config/opencode`. The current project receives the three skills that need customization, its project settings, and the bootstrap handoff. In **project mode**, everything is installed in the project, as in 5.x. An operator can switch a project between modes at any time. Global writes never replace customized or unowned content: the toolkit previews every change, keeps what the operator edited, and hands edited items to the agent, which proposes a merge and asks about contradictions. Which copy OpenCode loads is always decided by OpenCode's own rules.

Two consequences the operator should expect:

- By default a project serves all harnesses, so it keeps the skill copies the other harnesses need. Global mode then removes little from such a project. The project shrinks to the three local skills only when its saved selection is OpenCode only.
- Local copies are kept as they are. With the shipped config, OpenCode uses a project copy at the project root and may use the global copy when started in a nested directory. That is OpenCode's normal behavior and the toolkit does not change it.

## Background

### Problem

Every project carries its own copy of all 40 bundled skills and of the OpenCode agents, commands, and rules. Content that is the same everywhere is duplicated, drifts between projects, and is upgraded project by project. There is no way to install it once per machine, and no safe way to update a global copy the operator has edited.

### Current behavior

- The CLI writes only inside the current working directory. [bin/cli.js](../../../bin/cli.js) has no home-directory lookup. `SHARED_DIRS` puts `.agents/skills` in every install, for every harness.
- Install state lives in the project: `.toolkit-version`, `.nitm/toolkit.json` (saved `--exclude`/`--only` selection; `configText` writes only those two fields), `.nitm/manifest.json` (hashes of files the toolkit wrote), `.nitm/backups/`.
- `patch` classifies each file against the manifest: unchanged files update, edited files are kept and listed. `--dry-run` prints a Review token and `--expect <token>` applies only the reviewed plan. `install` refuses `--expect` today. `upgrade` runs a pinned release and refuses pins that predate a feature the project depends on.
- Tracker CLI skills are chosen per project from the git `origin` host or the `trackers` list in `.nitm/retired.json` ([bin/relevance.js](../../../bin/relevance.js)).
- `doctor` treats `ISSUE_ID`, `ISSUE_KEY`, `FEATURE_NAME`, and `NAME` as runtime placeholders. Every other `{{NAME}}` is reported as an unfilled bootstrap value.
- The project OpenCode config ([src/repo/.opencode/opencode.jsonc](../../../src/repo/.opencode/opencode.jsonc), and the monorepo copy) lists `.agents/skills` and `.claude/skills` under `skills`, lists `.agents/skills/orient-to-recent-work/SKILL.md` under `instructions`, and sets `lsp: true`.
- The bootstrap brief ([src/repo/.claude/prompt-snippets/bootstrap.md](../../../src/repo/.claude/prompt-snippets/bootstrap.md), and the monorepo copy) forbids touching global config and files, and fills the Factory settings and the `gh-cli` values as placeholders inside the skill files.
- [bin/skill-integrity.js](../../../bin/skill-integrity.js) checks packaged skill bytes before `install` and `patch`. It covers skill paths only.
- Each template ships `factory/README.md` in the project.

### OpenCode behavior

OpenCode's own documentation is the authority for how skills and settings are found and combined: [skills](https://opencode.ai/docs/skills), [config](https://opencode.ai/docs/config), [agents](https://opencode.ai/docs/agents), [commands](https://opencode.ai/docs/commands), [instructions](https://opencode.ai/docs/instructions). This spec keeps no precedence table of its own. The facts it uses:

- The global directory is `~/.config/opencode`, with `opencode.json(c)`, `agents/`, `commands/`, and `skills/`. There is no global `rules/` folder: rules load through `instructions` or `AGENTS.md`.
- A `permissions` rule with action `skill` and effect `deny` rejects a skill.

Isolated runs on OpenCode v2.4.3, recorded in the job's `feasibility.md`, read through the runtime's API: skill content by source, agent merging, command definitions, and permission decisions. `lsp: true` was accepted as configuration, and LSP appeared inactive. A global `instructions` entry was accepted as a config source. Whether rules loaded that way reach the model was not shown, and the operator deferred that probe.

### Inventory, from both template trees

40 skills exist in each of `src/repo/.agents/skills` and `src/monorepo/.agents/skills`. A skill can appear in more than one row.

| Finding | Skills |
| --- | --- |
| Bootstrap placeholders | `issue-tracker`, `logging`, `project-documentation`, `factory` (seven settings), `gh-cli` (`{{REPO_OWNER}}`, `{{PROJECT_NAME}}`) |
| Different bytes in the two trees (seven skills) | `factory` (six files), `brainstorming`, `requesting-code-review`, `subagent-driven-development`, `writing-plans`, `logging`, `project-documentation` |
| `{{APP_NAME}}` in the monorepo tree only, not in the runtime list | `brainstorming`, `requesting-code-review`, `subagent-driven-development`, `writing-plans`, `project-documentation` |
| Links to toolkit files outside the skills folder (`.claude/rules-snippets`, `.claude/prompt-snippets`, `templates/`, `factory/README.md`) | `factory`, `autonomous-mode`, `dispatching-parallel-agents`, `subagent-driven-development` |
| Links to sibling skills | `factory` (to 12 siblings, including the project-local `issue-tracker`), `autonomous-mode` (to `grill-me`), `learn` (to `retro`) |
| Project-path references to other skills in code spans | `retro` (to `factory`), and the three local skills |
| Assumes a project layout | `orient-to-recent-work` (`CHANGELOG.md`) |
| Chosen per project today | `gh-cli`, `glab-cli`, `bkt-cli`, `acli`, `linear-cli` |

That is 18 distinct skills: the three project-local skills and 15 of the 37 global-set skills. The other 22 show none of these findings; the portability gate still applies to them.

OpenCode settings in `src/repo/.opencode`: 14 agents, 25 commands, and 17 rules, each a thin wrapper around a snippet in `.claude/`. All 14 agents carry `permissions` frontmatter written by the toolkit. Six settings files differ between the two trees: commands `bootstrap`, `review`, and `review-pr`, and rules `agent-conduct`, `logging`, and `project-context`.

## Requirements

Terms: a **unit** is one global skill folder or one global settings file. **B** is the stored baseline (pristine toolkit bytes), **N** is the incoming toolkit version, **M** is a merged result. **Global content** is the global skill set and the global settings files.

### Modes

- **FR-1:** The existing CLI shall accept `--mode <project|global>` on `install`, `patch`, and `upgrade`. No plugin is added. The mode is saved in `.nitm/toolkit.json`, and every other saved field is preserved when that file is rewritten. Later runs without the option use the saved mode. A project with no saved mode is in project mode.
- **FR-2:** In project mode the CLI shall install the same file set, in the same locations, with the same commands and flags as 5.x, and shall write nothing outside the project.
- **FR-3:** In global mode the CLI shall install all 37 global-set skills and every global settings file (FR-33) globally. That set is always complete: the project's selection, retirement list, and relevance never filter it. In the project it shall install or keep:
  1. the three project-local skills (FR-7), the project-only settings, the project rule copies (FR-33), the other non-skill project files, and the bootstrap handoff, which bootstraps only project-local content;
  2. when the project's harness scope (FR-5) includes any harness other than OpenCode, every shared `.agents/skills` copy that project mode would install for the selection, retirement list, and relevance.
- **FR-4:** The global root is `~/.config/opencode` and nothing else. If `XDG_CONFIG_HOME` points OpenCode's config anywhere else, the CLI refuses global mode and writes nothing. The CLI also stops before any write when `opencode --version` is missing or reports a version below 2.
- **FR-5:** The harness scope is the set of harnesses the saved selection keeps. An empty selection means all harnesses. `--env` is not saved, so it never narrows the scope. Global mode requires `opencode` to be in scope.

### Skill inventory and portable sources

- **FR-6:** The global set is the 37 bundled skills other than those in FR-7, including `factory`, `orient-to-recent-work`, and the five tracker CLI skills. Every one shall pass the portability gate (FR-8). A failure blocks the release or returns to the operator. No skill is held back silently.
- **FR-7:** `issue-tracker`, `logging`, and `project-documentation` are project-local in both modes. Skills approved through the bootstrap candidate step (user-nominated external skills) are installed in the project in both modes and across switches, under the existing source-review and approval gates, and are never installed globally.
- **FR-8:** Portability gate. Each global-set skill shall have:
  1. no bootstrap placeholder. The allowed runtime names are one closed list shared with `doctor`. `{{APP_NAME}}` is a task-time value: the shared source states it as an instruction, or the name joins the list;
  2. no link, code-span path, or read instruction that depends on where the skill is installed. Files in its own folder and links to other global-set skills are allowed. A project-local or optional skill is named by ID, with an instruction for when it is absent;
  3. for each toolkit rule or template it relies on, this instruction: use the project's snippet or template when that file exists, otherwise the copy bundled in the skill's folder;
  4. identical bytes in both template trees;
  5. where it needs project facts, an instruction to read them from the project.
- **FR-9:** One skill source serves both modes. Bootstrap, Factory, tracker, and monorepo workflows shall behave as in 5.x in both modes. The monorepo behaviors now carried by tree differences are preserved as conditional instructions: per-app feature folders, each affected app's or package's `AGENTS.md`, scoped test commands, and naming affected apps and packages.
- **FR-10:** The project-local skills, template `AGENTS.md`, `.opencode/commands/factory.md`, the `implement`, `plan`, `specify`, and `review` prompts, and every other shipped consumer shall refer to a global-set skill by skill ID, not by a project path.
- **FR-11:** Tracker CLI skills (`gh-cli`, `glab-cli`, `bkt-cli`, `acli`, `linear-cli`) shall:
  1. find project facts in the applicable `AGENTS.md` files, the project's `issue-tracker` skill, and an existing `devops-config` or equivalent project file, with no link from `AGENTS.md` and no new file required;
  2. treat issue tracker, repository host, and CI as separate roles, so Jira with GitHub and Linear with GitLab both work;
  3. ask the operator when two applicable sources disagree, and never pick one silently;
  4. with no project context: give generic command help; act on a target the user names, subject to the session's permissions; otherwise ask. They never reuse another project's values;
  5. carry no `{{REPO_OWNER}}` or `{{PROJECT_NAME}}`.
- **FR-12:** `factory` shall split into a reusable engine (orchestrator and role briefs, in the global set) and project content. The seven Factory settings live in the project's existing `factory/README.md`. Feature-folder paths and all job records stay in the project. The engine reads the settings from the project, and stops and asks when they are missing or unfilled.
- **FR-13:** `orient-to-recent-work` shall work in a project without `CHANGELOG.md`. Its proactive trigger is carried by the project `AGENTS.md`, by skill ID.
- **FR-14:** Migration from 5.x is an agent step, with no download and no CLI classification of old values. A 5.x skill file that differs from what the toolkit wrote is a customized copy: the CLI keeps it and lists it. The handoff instructs the agent to propose moving bootstrapped Factory and `gh-cli` values into the project's local settings, and to apply that only after a backup and the operator's approval. Before a project skill folder is removed, the agent checks the remaining project files for references to it and proposes fixes.

### Resolution

- **FR-15:** Resolution belongs to OpenCode. Which copy of a skill, agent, command, or rule OpenCode uses is decided by OpenCode's normal rules, in every mode and directory. The toolkit shall add no logic, config entry, or file placement to change that. It shall leave the project `skills` and `instructions` entries and the `.agents/skills` folder as they are in both modes and across switches. A project skill that differs from the global one is kept in the project. The README links OpenCode's documentation for the order.
- **FR-16:** The toolkit shall check only its own write targets. It shall not scan other skill sources for the same ID, ask about copies elsewhere, or state which copy OpenCode loads.

### Global ownership and merge

- **FR-17:** The toolkit shall keep its global state in one fixed, private folder outside every OpenCode discovery root and outside any repository. It stores, per unit, the toolkit version and the baseline bytes and hashes. The folder and its entries are checked with the CLI's existing symlink and path guards, and are readable by the owner only.
- **FR-18:** The CLI shall classify each unit and act as shown. A unit is **edited** when any toolkit-written file in it differs from its baseline or is missing. A unit has a **path collision** when N adds a file at a path where a file the toolkit did not write already exists; this is checked whether or not the unit is edited. Files the operator added to a unit are always preserved. The first matching row applies, so the rows are ordered: unsafe and unowned targets, then units removed upstream, then a wholly missing unit, then a path collision, then the general edited and unedited cases.

  | State of the unit | Action |
  | --- | --- |
  | A target path is a symlink, not a regular file or folder, or unreadable | Stop before any write |
  | Present, not owned by the toolkit | Preserve and report. Never adopt, merge, or overwrite |
  | Owned, removed upstream, whole unit missing | Stop tracking it. Nothing is restored or written |
  | Owned, removed upstream, not edited | Remove after preview and backup |
  | Owned, removed upstream, edited | Keep, and stop tracking it |
  | Owned, still upstream, whole unit missing | Restore only in a previewed global update, never silently |
  | Owned, with a path collision, edited or not | Hold the whole unit. The operator's file is preserved and no file in the unit is written before an approved resolution. Listed for merge review |
  | Owned, not edited | Update to N, after preview and backup |
  | Owned, edited, and N changes nothing in this unit | Preserve. Nothing to review |
  | Owned, edited, and N changes anything in this unit (a changed, added, or removed file) | Hold the whole unit. No file in it is written. Listed for merge review |
  | Not present, new in N | Add |

- **FR-19:** Merge review is an agent step in the handoff. For each held unit the agent compares the operator's version with the incoming one, and also reads the full incoming plan and the related skills, to find places where the operator's text and the incoming text give different instructions for the same situation. It proposes a merge, asks the operator about each unresolved contradiction, and applies nothing before the operator approves that unit. The handoff states that this review reduces missed contradictions and does not guarantee finding all of them.
- **FR-20:** `global resolve <item>` applies the outcome of a review for one unit: the approved merge, or "keep mine". It is bound to a Review token, rechecks the unit's state immediately before writing, and backs up first. Afterwards the unit's baseline is N. The baseline is never M, so the operator's customization is still recognized at the next update.
- **FR-21:** `patch` and `upgrade` in a global-mode project shall not write global content unless run with `--global-update`. Without it they update the project and report whether the global content is older, newer, or the same. The CLI refuses to replace global content with an older version.
- **FR-22:** The toolkit shall never copy customized global content into a project, a tracked file, or a hosted service.
- **FR-23:** The existing skill integrity check runs before any global write. Global settings bytes are not added to the integrity manifest: they are bound by the Review token, so what was previewed is what is written.

### Approval, locking, and recovery

- **FR-24:** Every run that would write or remove global content, or remove project content for a switch, is previewed first. The Review token binds the operation, the modes before and after, the global root, the toolkit release and CLI logic, the selection, the state of the affected files in both scopes, the bytes of the global state, and every planned write and removal. A real run applies only that plan. `install` accepts `--expect`, and `--force` does not bypass any of this. Each global preview states that the change affects every OpenCode project of this user.
- **FR-25:** A global run takes one exclusive lock. If the lock exists, the run stops, writes nothing, and tells the operator how to check for and clear a stale lock by hand. There is no automatic takeover.
- **FR-26:** Before its first write, a run records the pending plan with before and after hashes and the staged bytes. Files are replaced atomically. The order is: global content ready first, project copies backed up before they are deleted, mode saved last. After an interruption, the same operation finishes only under a new preview and token, and only if every file matches its recorded before or after state. Otherwise it stops and points to the backups.
- **FR-27:** Editors and other tools do not honor the lock. The toolkit relies on the recheck before each write and on backups, and does not promise atomic updates. The README and handoff say so.

### Switching modes

- **FR-28:** Project to global. A clean project copy of a global-set skill or global settings file is removed only when all of these hold: the toolkit wrote it and it is unedited; no other harness in scope needs it; the toolkit-owned global counterpart is present with no pending merge review (a customized global unit that is not held counts as present); and the removal is in the reviewed plan, after backup. Otherwise the project copy is kept, or installed if it is missing, and the output explains why.
- **FR-29:** Global to project. The CLI restores the project copies project mode would install for this project's selection, retirement list, and relevance. Existing project edits and custom local items are preserved. All global content stays in place, and customized global units are listed. Nothing global is removed or copied by a switch.
- **FR-30:** A run exits 0 or 1. On success it exits 0 and lists any items waiting for merge review or approval, each with its next action. If content the project needs would be absent from both scopes, or an error occurs, it exits 1 and the saved mode is unchanged.

### Project exclusions

- **FR-31:** A per-project `--exclude`/`--only` group, a `.nitm/retired.json` entry, or project relevance never removes global content. In global mode the CLI honors them for project files, reports each excluded or retired skill that is installed globally, and the handoff offers a project-level skill deny rule for it. When Factory is excluded, the CLI also reports that the global Factory command and settings stay available, which a skill deny rule does not hide.
- **FR-32:** The deny rule is one `skill` deny rule per excluded skill ID in the project OpenCode config, written by the agent after the operator approves it, with existing rules and policies preserved. The proposal states that a later rule can override it, and that its effect is OpenCode's: the permission decision was observed on v2.4.3, and hiding from the model was not verified. The toolkit records only the rules it added, in `.nitm/toolkit.json`. It offers to remove a recorded, unchanged rule when the skill is no longer excluded or no global copy remains.

### Global settings

- **FR-33:** The global settings are the portable OpenCode agents, commands, and rules, and the `lsp: true` setting. The expected split is:

  | Kind | Global | Project only, with the project value or workflow that keeps it local |
  | --- | --- | --- |
  | Agents (14) | `api-specialist`, `documenter`, `feature-builder`, `green`, `implementer`, `planner`, `red`, `refactor`, `researcher`, `reviewer`, `tdd` (11) | `admin-portal`, `backend-architect`, `frontend-developer`: framework, language, and admin tooling (3) |
  | Commands (25) | `factory`, `implement`, `specify`, `tasks`, `review-pr`, `review-staged`, `ponytail`, `ponytail-audit`, `ponytail-debt`, `ponytail-gain`, `ponytail-help`, `ponytail-review` (12) | `bootstrap`, `bootstrap-patch`, `bootstrap-upgrade`: must match the project's installed toolkit version and handoff. `assign-tasks`, `release-notes`: tracker, project key, assignee. `commit-push`, `implement-feature`, `implement-fixes`: default branch and source layout. `plan`, `review`, `create-skill`, `constitution`: stack, source layout, and project description. `playwright-test`: app URL and test folder, installed only for Playwright projects (13) |
  | Rules (17) | `agent-conduct`, `logging-comments`, `ponytail`, `subagent-workflow` (4) | `api-server`, `coding-standards`, `component-structure`, `core-libraries`, `environment-tooling`, `logging`, `project-context`, `server-client-separation`, `testing-quality`, `version-control`, `what-to-avoid`: stack and project conventions. `prisma-migrations`, `ui-accessibility`: installed only for projects that use Prisma or have a UI (13) |

  Each global item uses the project's snippet when present and its own content otherwise (FR-8, item 3), and has identical bytes in both template trees, with monorepo behavior kept as conditions. An item on the global list that cannot be made portable blocks the release or returns to the operator. In global mode the project keeps the project-only items and its copies of the four global rules; clean project copies of the global agents and commands are not installed.
- **FR-34:** Global settings files are units and follow FR-17 to FR-30. An operator's own agent or command file at a global target path is not owned by the toolkit and is never replaced. Toolkit agent files keep their own `permissions` frontmatter when installed globally. A project agent whose permissions bootstrap calibrated is a customized project copy and stays in the project.
- **FR-35:** The CLI edits no OpenCode config file, global or project. The handoff proposes global config changes one key at a time: `lsp: true`, and the optional `instructions` entry that loads the four global rules. Each is written by the agent only after the operator approves that key, with a backup and a hash recheck immediately before the write. The proposals, the README, and the handoff state:
  - `lsp: true` is kept as configuration, with no claim that LSP functions (it appeared inactive on v2.4.3);
  - OpenCode accepts the rules entry as configuration, delivery of those rules to the model has not been tested live, and because the project rule copies stay, a project may then receive the same guidance twice.
- **FR-36:** Apart from the approved changes in FR-32 and FR-35, the toolkit shall not change or move the operator's existing models, providers, credentials, MCP servers, plugins, policies, or permission rules, in either scope. Existing project bootstrap behavior continues: approved permission calibration of project agents, and the approved, pinned Slim and plugin registration. Approval for those in a project is not approval for any global change.
- **FR-37:** The bootstrap brief in both shipped templates shall gain an exception, scoped to global mode, that permits exactly the global actions this spec defines. The existing prohibition stays in force for project mode and for everything else.

### Diagnostics and compatibility

- **FR-38:** `doctor` shall stay read-only and report: the saved mode and harness scope; the global root; the version difference between global content and the project; each global unit as missing, intact, customized, unowned, or held for review; project-local items that are missing; excluded or retired skills that are installed globally; toolkit-added deny rules; and an unfinished run.
- **FR-39:** `upgrade` shall refuse a pin older than 6.0.0 when global mode is requested or saved, before the pinned release runs, and shall pass `--mode` and `--global-update` through to the pinned run.

## Acceptance Criteria

Kinds of check:

- **Unit:** `node --test`, with a temporary home and a stub `opencode`. Never touches the real home.
- **Contract:** a unit test that the shipped instruction text says what this spec requires. It shows the instruction exists. It is not proof of how a live agent behaves.
- **Walkthrough:** the instruction-clarity reviewer steps through a written scenario against the shipped text and records the result. Also not live proof.
- **Smoke:** one optional run of the real `opencode`, with a temporary home and no model call.

No check in this spec uses a model, credentials, or the operator's real home.

### Modes

- **AC-1:** Given a clean project and no mode option, when `install` runs, then the installed paths equal the template file list for that selection (the 5.x set, including all 40 skills), no mode `global` is saved, and the temporary home is unchanged. (verify: unit, `test/cli.test.js`)
- **AC-2:** Given global mode, an empty global root, and a saved OpenCode-only selection (tested by excluding the other four harnesses and by `--only opencode`), when the preview and the token-bound run complete, then exactly the 37 global-set skills and every global settings file are under the temporary home's `.config/opencode`, the project's `.agents/skills` holds exactly the three local skills, the project rule copies are present, the saved mode is `global`, and the exit is 0. Repeated with a retired skill, an excluded feature group, and a project where the tracker skills and `design-system` are not relevant: the global content is the same. (verify: unit, new `test/global-install.test.js`)
- **AC-3:** Given global mode with the default empty selection, and again with OpenCode plus one other harness, then the global content is installed and the project's `.agents/skills` holds every skill project mode would install. Given only `--env opencode`, the result is the same as the default. (verify: unit, `test/global-install.test.js`)
- **AC-4:** Given global mode, when `install`, `install --force`, `patch`, or `upgrade` would write or remove global content, or remove project content, without a matching `--expect`, then the CLI exits 1 and writes nothing in either scope. (verify: unit, `test/global-install.test.js`)
- **AC-5:** Given `XDG_CONFIG_HOME` set to another location, or `opencode` missing, or a version below 2, when a global run starts, then it exits 1 naming the cause and writes nothing. Given `opencode` is not in the harness scope, the same. (verify: unit, `test/global-install.test.js`)
- **AC-6:** Rewriting `.nitm/toolkit.json` keeps the saved mode, the selection, and the toolkit-added deny rules. (verify: unit, `test/cli.test.js`)

### Inventory and portable sources

- **AC-7:** The global set is exactly the 37 named skills, and each passes the FR-8 gate: no placeholder outside the shared runtime list; no link, code-span path, or read instruction to a toolkit path outside its own folder, except links to global-set siblings and the "project file if present, otherwise bundled" form; identical bytes in both trees. The test fails, and does not shrink the set, when any skill fails. `doctor` reads the same placeholder list. (verify: unit, new `test/skill-portability.test.js`; `bash scripts/check-parity.sh`)
- **AC-8:** Given the complete 37-skill set installed together in an empty directory with no project files, there is no dead link, and every reference to a non-global or optional skill is by ID with an absent-case instruction. (verify: unit, `test/links-installed.test.js`, `test/skill-portability.test.js`)
- **AC-9:** Given a project that has its own snippet or template for an input a global skill bundles, the skill's instruction names the project file as the one to use. The README states the trade-off: an older project copy takes precedence over a newer bundled one until the project copy is updated. (verify: contract, `test/skill-portability.test.js`; unit, `test/global-install.test.js` for the README text)
- **AC-10:** The shared sources keep the monorepo behaviors as conditions in `factory`, `brainstorming`, `requesting-code-review`, `subagent-driven-development`, and `writing-plans`, and in the global `specify` and `tasks` commands. (verify: contract, `test/skill-portability.test.js`, `test/factory.test.js`)
- **AC-11:** No shipped consumer refers to a global-set skill by project path. Installed links resolve for repo and monorepo, in project mode and in global mode, for every allowed selection. (verify: unit, `test/links-installed.test.js`, `test/opencode-wrappers.test.js`, `test/agent-dispatch.test.js`)
- **AC-12:** The template `AGENTS.md` in both trees carries the orientation trigger by skill ID, and the skill states what to do without `CHANGELOG.md`. (verify: contract, `test/orchestration-guidance.test.js`)
- **AC-13:** Each tracker CLI skill contains the lookup sources, the three separate roles, the instruction to ask when sources disagree, and the no-context rule, and `gh-cli` has no `{{REPO_OWNER}}` or `{{PROJECT_NAME}}`. (verify: contract, `test/skill-portability.test.js`)
- **AC-14:** The global `factory` files contain none of the seven settings placeholders and instruct the agent to read the settings from the project's `factory/README.md` and to stop and ask when they are missing. `factory/jobs` and feature folders are created only in the project. (verify: contract, `test/factory.test.js`, `test/factory-traces.test.js`)
- **AC-15:** Given a 5.x project whose Factory or `gh-cli` skill files hold bootstrapped values, when it moves to 6.0 in either mode, then those files are byte-identical afterwards and listed as customized, the CLI downloads nothing, and the handoff contains the value-migration step (propose, back up, apply on approval) and the reference check before a folder removal. (verify: unit, `test/global-install.test.js`; contract, `test/bootstrap-patch-review.test.js`)
- **AC-16:** Given an approved external skill in the project, when the project is installed in either mode and switched in each direction, then the skill stays in the project and is never written to the global root. Both bootstrap briefs keep the source-review and approval gates. (verify: unit, `test/global-install.test.js`; contract, `test/opencode-bootstrap.test.js`)

### Resolution

- **AC-17:** After an install in each mode, a switch in each direction, and a global update, for repo and monorepo templates: the project `opencode.jsonc` is byte-identical to before, `.agents/skills` is still the project's skill folder, a customized project skill is byte-identical, and the toolkit created no other copy of any skill. No CLI or `doctor` output states which copy OpenCode loads. The README links OpenCode's documentation for the order. (verify: unit, `test/global-install.test.js`, `test/opencode-config.test.js`)
- **AC-18:** Given a skill folder or settings file at a global target path that the toolkit does not own, including one byte-identical to a release, when a global run completes, then it is unchanged and reported. Given the same skill ID in `~/.agents/skills` or `~/.claude/skills`, the run neither asks about it nor changes it. (verify: unit, `test/global-install.test.js`)

### Ownership and merge

- **AC-19:** Each row of the FR-18 table has a test: an unsafe target stops the run before any write; an unedited unit updates after backup; an edited unit with no incoming change is untouched and not listed; an edited unit with any incoming change (changed, added, or removed file) has no file written and is listed; path collision fixture: every baseline file is unchanged, the operator has added one file, and the new release introduces a file at that same path, then the whole unit is held with zero writes, the operator's file is byte-identical, and the unit is listed for review; a file the operator added survives an update; a missing unit is restored only by a previewed global update; an upstream removal deletes an unedited unit after backup, stops tracking an edited one without writing it, and stops tracking a wholly missing one without restoring it; a new unit is added. (verify: unit, `test/global-install.test.js`)
- **AC-20:** The global state folder is outside `~/.config/opencode`, `~/.agents`, `~/.claude`, and the project; a symlinked state folder or entry stops the run; entries are owner-only; and each owned unit has its baseline bytes, hash, and version. (verify: unit, `test/global-install.test.js`)
- **AC-21:** Sequence test: install B; edit; update to N1 (unit held); `global resolve` with an approved merge M; update to N2. Then after the resolve the stored baseline is N1 and not M, and the N2 update holds the unit again with the customization intact. A second run uses "keep mine": the file is unchanged and the baseline is N1. Given the unit changes after the token is issued, `global resolve` writes nothing. Without a matching token it writes nothing. (verify: unit, `test/global-install.test.js`)
- **AC-22:** The global-mode handoff instructs the agent to: compare each held unit with the incoming version; read the full incoming plan and related skills for contradictions; ask about each unresolved one; apply nothing before per-unit approval; and use `global resolve`. It contains the no-guarantee statement. (verify: contract, `test/bootstrap-patch-review.test.js`)
- **AC-23:** Given a global-mode project with older global content, when `patch` runs without `--global-update`, then project files update, no global file changes, and the output states the difference. Given newer global content, a global update exits 1 and writes nothing. (verify: unit, `test/global-install.test.js`)
- **AC-24:** A tampered packaged skill stops a global run before any global write. A packaged settings file changed after the preview makes the token mismatch, and nothing is written. (verify: unit, `test/skill-integrity-install.test.js`, `test/global-install.test.js`)

### Approval, locking, and recovery

- **AC-25:** Given a valid Review token, when any one of these changes before the real run, then the run exits 1 and writes nothing: a global file; a project file planned for removal; the global state bytes; the selection; the mode; the toolkit release. Every global preview prints the all-projects statement. (verify: unit, `test/global-install.test.js`)
- **AC-26:** Given the lock exists, a global run exits 1, writes nothing, and prints the manual check. Given two runs started together against one temporary home, one completes and the other stops, and no file or state entry is mixed or lost. (verify: unit with two child processes, `test/global-install.test.js`)
- **AC-27:** With a failure injected after the first global file, between a later file and the state update, and during a project removal: a rerun without a new token writes nothing; a rerun with a new preview and token completes when every file matches its before or after state; and when a file matches neither, it stops and names the backups. In every case the mode is saved only at the end, and no content is lost. (verify: unit, `test/global-install.test.js`)
- **AC-28:** The README and handoff state that the toolkit rechecks before writing and keeps backups, and does not promise atomic updates against editors and other tools. (verify: contract, `test/global-install.test.js`, `test/bootstrap-patch-review.test.js`)

### Switching

- **AC-29:** Given a project-mode install with a saved OpenCode-only selection and one customized skill, when it switches to global, then clean global-set copies are removed after backup, the customized one remains and is listed, and the saved mode is `global`. Given another harness in scope, the `.agents/skills` copies all stay. Given a global counterpart that is missing, unowned, or held for review, that project copy stays and the output says why. Given a counterpart that is customized but not held, the clean project copy is removed. (verify: unit, `test/global-install.test.js`)
- **AC-30:** Given a global-mode project with `--exclude gh-cli`, a retired skill, a project edit, and a custom local skill, when it switches to project mode, then the restored set equals what project mode installs for that selection, excluded and retired items are not restored, the edit and the custom skill are byte-identical, every global file is byte-identical, customized global units are listed, nothing global was copied into the project, and the saved mode is `project`. (verify: unit, `test/global-install.test.js`)
- **AC-31:** A successful run with units held for review exits 0 and lists each with its next action. Given a skill the project needs that would be in neither scope, the run exits 1 and the saved mode is unchanged. (verify: unit, `test/global-install.test.js`)

### Exclusions and settings

- **AC-32:** Given global mode and `--exclude gh-cli`, then no `gh-cli` file is written in the project, the output reports that `gh-cli` is installed globally, and the handoff offers the deny rule. Given `--exclude factory`, the output also names the global Factory command and settings. (verify: unit, `test/global-install.test.js`)
- **AC-33:** The handoff's deny step requires approval, preserves existing rules and policies, carries the override and effect statements of FR-32, and records the added rule. `doctor` lists the recorded rule. Given the skill is still excluded and still installed globally after a switch back, removal is not offered; given the exclusion ends, removal of the unchanged rule is offered. (verify: contract, `test/bootstrap-patch-review.test.js`; unit, `test/cli.test.js`)
- **AC-34:** The shipped global and project-only settings lists equal the FR-33 table: 11, 12, and 4 global; 3, 13, and 13 project only. Each global file has no bootstrap placeholder and identical bytes in both trees. The test fails, and no list is edited to make it pass, when a global item is not portable. (verify: unit, new `test/settings-portability.test.js`; `bash scripts/check-parity.sh`)
- **AC-35:** Given global mode, then the listed agents and commands are installed under the global root as owned units, no clean project copy of them is installed, the project keeps its rule copies, and AC-19 holds for them. An operator's own agent or command file at a target path is unchanged and reported. A toolkit agent installed globally has the same `permissions` frontmatter as its shipped source. A project agent with calibrated permissions stays in the project. (verify: unit, `test/global-install.test.js`)
- **AC-36:** Given global and project `opencode.json(c)` files that hold models, providers, credentials, MCP servers, plugins, policies, and permission rules, when `install`, `patch`, `upgrade`, a global update, `global resolve`, and a switch in each direction run, then both files are byte-identical afterwards. (verify: unit, `test/global-install.test.js`)
- **AC-37:** The handoff proposes `lsp` and the rules entry one key at a time, each needing approval, a backup, and a hash recheck immediately before the write, and carries both FR-35 statements. The README carries them too. The project-mode handoff still contains the approved agent permission calibration and the pinned Slim and plugin step, and the global-mode handoff applies neither globally. (verify: contract, `test/bootstrap-patch-review.test.js`, `test/opencode-bootstrap.test.js`, `test/global-install.test.js`)
- **AC-38:** Both shipped bootstrap briefs contain the same global-mode exception and still contain the original prohibition. (verify: contract, `test/opencode-bootstrap.test.js`; `bash scripts/check-parity.sh`)

### Diagnostics, release, and limits

- **AC-39:** `doctor` in a global-mode project prints every item in FR-38 and changes no file. Given saved or requested global mode, `upgrade 5.5.0` exits 1 before the pinned release runs and names 6.0.0, and `upgrade` passes `--mode` and `--global-update` to the pinned run. (verify: unit, `test/cli.test.js`)
- **AC-40:** `package.json` is 6.0.0. The CHANGELOG has a 6.0.0 entry covering the mode option, the 37 and 3 split, global settings, the changed skill content in project mode, and the migration step. The README documents both modes, switching, what stays in a mixed-scope project, the link to OpenCode's resolution documentation, recovery, and the limits in AC-42. `npm test`, `bash scripts/check-parity.sh`, and `npm run skills:check` exit 0. (verify: those three commands; `test/release-version.test.js`)
- **AC-41:** When the `opencode` binary is available, a run with a temporary home and no model call shows, through the runtime's API, one installed global skill, one global agent, and one global command, and shows the rules entry as a config source. This shows that OpenCode found what the toolkit installed and accepted the entry. It does not show that rules reach the model. When the binary is unavailable the check is recorded as not run. (verify: smoke, new `test/runtime-smoke.test.js`, skipped under plain `npm test`)
- **AC-42:** The README and release notes state what was not tested live: delivery of global rules to the model, hiding of a denied skill from the model, LSP function, and agent behavior for the tracker, Factory, and merge-review instructions. The instruction-clarity review walks through these scenarios against the shipped text and records the result as a walkthrough, not as live proof: tracker lookup with an unlinked config, Jira with GitHub, disagreeing sources, and no project context; Factory with missing settings; a merge review where the operator's edit and an incoming change in another file of the same skill contradict each other. (verify: contract, `test/global-install.test.js` for the text; walkthrough, recorded in `qa.md`)

## Affected Code

- `bin/cli.js`: `--mode`, `--global-update`, `global resolve`; saved fields preserved; token binding; switching; exit rules; `doctor`; `upgrade` guard and option forwarding; `install --expect`; shared placeholder list; usage text.
- New `bin/global.js` and `bin/global-inventory.json`: global root check, state folder, lock, classification, plan, apply, recovery, and the closed lists.
- `bin/relevance.js`: tracker skills in global mode; wrapper audit exemption for the global settings items.
- `bin/skill-integrity.manifest.json`: refreshed for changed skill files. The checker itself is unchanged.
- `scripts/check-parity.sh`: skill and settings pairs that become byte-identical.
- `src/repo/.agents/skills/` and `src/monorepo/.agents/skills/`: `factory`, `orient-to-recent-work`, the five tracker CLI skills, `autonomous-mode`, `dispatching-parallel-agents`, `subagent-driven-development`, `brainstorming`, `requesting-code-review`, `writing-plans`, `retro`, `learn`, `issue-tracker`, and the skill references inside `logging` and `project-documentation`.
- `src/*/factory/README.md`: the local Factory settings.
- `src/*/.claude/prompt-snippets/`: `bootstrap.md`, `bootstrap-patch.md`, `bootstrap-upgrade.md` (global exception, merge review, config proposals, deny rule, migration step); other snippets that name skill paths.
- `src/*/.opencode/agents/`, `commands/`, `rules/`: portability of the global items. `opencode.jsonc` is not changed.
- `src/*/AGENTS.md`, `src/*/CLAUDE.md`, and the other harnesses' wrappers that name skill paths.
- `README.md`, `CHANGELOG.md`, `package.json`, root `AGENTS.md`.
- `test/`: the files named above, including new `global-install`, `skill-portability`, `settings-portability`, and `runtime-smoke` tests.

## Out of Scope

- An OpenCode plugin as the entry point.
- Changing, enforcing, or testing OpenCode's resolution rules.
- Any global root other than `~/.config/opencode`, the system directory, and managed settings.
- Global installs for Claude Code, Codex, Cursor, or Copilot.
- A registry of projects; a report of duplicate copies; commands to list or remove global content; copying customized global content into a project.
- Automatic contradiction detection by the CLI, a semantic merge engine, or a package manager.
- Downgrading global content.
- Checks that need a model, credentials, or the operator's real home.
- A new Jira skill (`acli` covers Jira) and a new required project config file.

## Assumptions

Decisions already made by the operator:

- **[DECIDED]** Global settings: portable configuration. Reusable agents, commands, and rules after portability cleanup, plus `lsp: true`; project-specific configuration stays local; custom global content is preserved; preview and approval are required; models, providers, credentials, MCP servers, plugins, and permissions stay protected, except the exclusion rule.
- **[DECIDED]** Multiple harnesses: preserve compatibility. Copies other harnesses need are kept, and customized project copies are retained.
- **[DECIDED]** Global inventory: 37 global and 3 local (`issue-tracker`, `logging`, `project-documentation`); Factory settings and records stay local; a portability failure blocks the release or returns to the operator; recommended extra skills stay local.
- **[DECIDED]** Project-mode compatibility: shared sources, with existing project settings migrated safely.
- **[DECIDED]** Excluded global skills: offer a separately approved project-level skill deny rule that preserves existing permission policy.
- **[DECIDED]** Resolution: leave the configuration; if a local skill in the project differs from the global skill, the local skill is used; "the 'win' should follow the normal resolution rules of opencode", with no new logic to override them.
- **[DECIDED]** LSP: preserve the setting and disclose the limit.
- **[DECIDED]** Loopback fake-provider probe: deferred.

Proposed reductions from the previously approved spec. Each removes or weakens something that was approved, so each needs the operator's confirmation. None is approved yet.

- **[PRODUCT DECISION]** R-1, global root: only `~/.config/opencode`; a different `XDG_CONFIG_HOME` is refused. Removed: custom-root support and its probe. (options: confirm; keep custom roots)
- **[PRODUCT DECISION]** R-2, merge model: classification per skill folder or settings file, with one `global resolve` step. Removed: review groups across skills, group outcome records, per-file states inside a unit, and automatic restore of single deleted files. Cross-skill contradictions are covered by the agent's read of the incoming plan, not by a CLI hold. (options: confirm; keep cross-unit holds)
- **[PRODUCT DECISION]** R-3, locking and recovery: one exclusive lock with manual recovery, and resume only under a new preview. Removed: automatic takeover of a dead lock, resume from the original token, and recovery across checkouts. (options: confirm; keep automatic recovery)
- **[PRODUCT DECISION]** R-4, config changes: the CLI edits no config; the agent applies approved keys with backup and recheck. Removed: reservations, saved declines, and tracking of global config entries. A declined key may be proposed again at a later bootstrap. (options: confirm; keep reservations)
- **[PRODUCT DECISION]** R-5, 5.x migration: any edited 5.x skill file is customized, and the agent proposes the value move. Removed: download and verification of the original 5.x source, and automatic replacement of values-only files. (options: confirm; keep verified migration)
- **[PRODUCT DECISION]** R-6, inputs: portable items use the project's snippet or template when present. Removed: the CLI's detection of customized inputs and its hold before updates. Trade-off: an old project copy keeps precedence over a newer bundled one. (options: confirm; keep CLI detection)
- **[PRODUCT DECISION]** R-7, controls: `--mode`, `--global-update`, and `global resolve` only. Removed: `--confirm-scope` (scope comes from the saved selection), accepted gaps, exit code 2, restore of single items, and global downgrade. (options: confirm; name controls to keep)
- **[PRODUCT DECISION]** R-8, commands and reports: removed `global status`, `global remove`, the offer to copy a customized global file into a project, and duplicate reporting. Global content is removed by hand. (options: confirm; name items to keep)
- **[PRODUCT DECISION]** R-9, settings integrity: global settings bytes are bound by the Review token and are not in the integrity manifest. This protects against change between preview and apply, not against a package tampered before preview. The security review must assess this. (options: confirm; extend the manifest to settings)
- **[PRODUCT DECISION]** R-10, no live-model release checks: tracker, Factory, and merge-review instructions are covered by contract tests and reviewer walkthroughs, which are not live behavior proof. The real-home check is also removed. (options: confirm; require credentialed agent runs before release)
- **[PRODUCT DECISION]** R-11, global rules without live delivery proof: 6.0 ships the four global rules and the optional loader entry with the limit disclosed, although delivery to the model has not been tested. Deferring the probe did not by itself waive that proof. Project rule copies stay because the loader is optional; they do not prove delivery in other projects. (options: confirm; hold global rules until delivery is shown)

Technical assumptions:

- The CLI stays Node standard library only.
- "jira" in the request refers to the bundled `acli` skill.
- The project's existing `factory/README.md` can hold the seven Factory settings without changing how Factory behaves.

## Open Questions

None beyond R-1 to R-11.
