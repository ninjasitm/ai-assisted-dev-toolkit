# Bootstrap AI Instructions

Customize the toolkit templates for this monorepo.

## Routing

Read detail files from `.claude/prompt-snippets/` of the same trusted source, only for the rows that apply.

| Situation | Read | Stop or continue |
|---|---|---|
| OpenCode V1, missing or unparseable, or below the Slim floor | preflight below | stop OpenCode steps; others continue |
| Confirmed OpenCode use, preflight passed; any global mode | `bootstrap-opencode.md` (global mode: before any global preview or change) | continue |
| Install path unclear | nothing | ask; no engine or CLI command until answered |
| Manual copy | `bootstrap-manual.md`, `bootstrap-engine.md`, `bootstrap-roadmap.md` | continue; no operator binary: engine steps pending |
| npm path, any toolkit CLI call | `bootstrap-patch.md` § "Source verification" | source gate fails: stop CLI steps |
| npm path, `.toolkit-version` missing or older than 7.0.0 | row above | preview first (v7 section); dry run: stop there; gates fail: pending |
| `.toolkit-version` unparseable, or newer than a pinned target | nothing | stop and ask |
| npm path, roadmap reported deferred, missing, stale or conflicting | `bootstrap-engine.md`, `bootstrap-roadmap.md` | continue; conflict: keep both, ask |
| Any engine command | `bootstrap-engine.md` | integrity failure: skip engine steps |
| npm path, engine needed but no verified installed one | `bootstrap-fallback.md` | continue |
| Confirmed tracker, authorized read-only adapter or operator snapshot | `bootstrap-tracker.md`, `bootstrap-engine.md` | continue |
| Confirmed tracker, operator-provisioned protected runner | `bootstrap-runner.md` | continue |
| Confirmed tracker, none of those three | nothing | report "tracker discovery unavailable"; continue |
| No tracker, or `"trackers": []` | nothing | report "local roadmap only"; continue |
| A UI (or unsure), Copilot, Codex, or an external or missing skill | `bootstrap-extras.md` | continue |
| `.nitm/UPGRADE-REVIEW.md` exists | `bootstrap-upgrade-review.md`, after Step 6 and before the Step 7 report | required; don't hand-merge its files earlier |

## OpenCode version preflight (before any changes)

- Confirm OpenCode use from session/runtime evidence or ask; directory presence alone is not proof. With only other harnesses, skip this preflight and all OpenCode steps.
- Run `opencode --version` before any project writes; compare numeric components, optional leading `v`, require `major >= 2`.
- OpenCode V1 (`major < 2`): **STOP** before changing OpenCode files or writing `.toolkit-version`; ask the user to upgrade OpenCode to V2. Work for other confirmed harnesses may continue; with none, stop and report blocked.
- If the CLI is missing, fails or is unparseable: **STOP OpenCode steps**, version marker unchanged; ask to confirm/install a supported version, then rerun. Never assume V2.
- With oh-my-opencode-slim >=3.0.0 used or planned, require OpenCode >=2.0.7, else **STOP** before changes and ask to upgrade.

## v7 engine and roadmap

Decide the install path from evidence, not directory presence; ask if unclear.

- **npm path:** the operator ran the npm CLI (`install`, `patch` or `upgrade`), shown by its report or by `.nitm/manifest.json` with a CLI-written `.toolkit-version`.
- **Manual copy:** templates copied by hand, even if a `.nitm/` folder exists. It never runs the npm CLI, a `node_modules` copy, or a project-local `nitm`.
- **Verified source (npm path):** run toolkit CLI calls as `node "$SOURCE_ROOT/bin/cli.js" …`, never through `npx` or directly from `node_modules` (only the advisory `doctor` in the Completion Contract may use `npx`). `$SOURCE_ROOT` comes from `bootstrap-patch.md` § "Source verification". Give it your target: a version the user pinned, else the `.toolkit-version` value when 7.0.0 or later; otherwise none. After Step 7, remove only that exact `$TOOLKIT_TEMP` path, never a wildcard or the shared temp directory, since other chats share it.
**Older Factory:** If the project has its own older Factory workflow, ask before keeping the old workflow or retiring any v7 Factory files. Jobs made by the older workflow do not appear as jobs in the Factory app and cannot be answered there. Recommend switching to the v7 Factory workflow: keep the project's settings and its own rules, back up old files, leave old jobs unchanged, and replace the whole Factory skill together without mixing old and v7 files. On a dry run, report this decision without asking or writing; otherwise resolve it before any relevant write.

- **npm path, marker missing or older than 7.0.0:** no v7 CLI has finished here. Run `node "$SOURCE_ROOT/bin/cli.js" patch --dry-run` with the caller's flags (`--skip-path`, `--only`, `--exclude`, layout) and any confirmed `--env`; show the preview including its roadmap line. A dry run ends there: ask for no approval and write nothing. Otherwise, once the OpenCode gates pass, apply the same command with `--expect <token>` instead of `--dry-run` only after approval, then continue from that report. Redirected from patch: omissions cover every later write, and `bootstrap-patch.md` step 4's review precedes any write. A prerelease counts as its release: `7.0.0-rc.1` is not older than 7.0.0.

npm path: a v7 `install`, `patch` or `upgrade` already ran the engine, roadmap and DCP steps. Read the CLI report and resolve only work it reported as deferred, refused or needing resolution; do not rerun completed checks or writes. The CLI does not run tracker discovery.

- **Roadmap pair and engine:** Never download, build or substitute a binary, and never run a project-local `nitm`. Never edit `docs/roadmap.md` by hand. On a conflict keep both files and ask. Report inherited DCP registrations with their remediation. Edit none of those files.
- **Version marker (both paths).** npm path: the CLI writes `.toolkit-version`; never write it by hand. Manual-copy path: no CLI runs, so do not create `.toolkit-version`; report the marker as pending.

## Completion Contract

Guided patch and upgrade load it once, before any change, and hold it through apply.

- **Cite before you fill** a setting or choose a skill, from project files.
- **No guessed required facts:** no stack, framework or toolkit default, or unconfirmed stale value. Never change a custom value silently.
- **Ask, then park:** question tool or numbered list; park only dependent work; do not accept with required work unresolved.
- **Omit unsupported optional blocks**.
- **Verify what you changed:** syntax, frontmatter and links in changed files and the active files they link to or affect. No required `{{PLACEHOLDER}}` left live in changed files, or in the active files they link to or affect (runtime variables, examples, template literals and preserved legacy runtime text excepted).
- **Statuses.** *Applied* means written. *Pending* means unwritten or waiting. *Reviewer-accepted* means an independent reviewer returned PASS on the current outcome, after verification. Guided patch and upgrade need the user's approval to write and answers to unresolved required questions, but no final human acceptance vote. Human approvals given during bootstrap are established. Name each blocked item's next action.
- **Removals need explicit approval:** only unmodified toolkit-owned files, after a backup, separate approval and scoped reference cleanup. Never remove custom, modified, global, or unknown files.
- **Project backups:** include `.nitm/backups/.gitignore` containing `*` when creating `.nitm/backups/` or if its ignore file is missing; never edit the root ignore file for this.
- **Retirement is not removal.** Never install external skills or change permissions automatically.
- npm path: `npx nitm-ai-assisted-dev-toolkit doctor` is advisory. It does not decide completion. It exits 0 even with gaps: read its list and report any unchecked or unknown setup checks as unverified, with the reason and next step. Manual copies do not run it.

## Steps

### Step 1: Harnesses

Confirm harnesses from runtime evidence or ask; edit only those. Codex: never write self-trust or change security or model settings.

### Step 2: Analyze the monorepo

Find the workspace and build system. Scan `apps/`, `packages/`, `libs/`, `modules/` or equivalents, and each app's and package's manifests, config, CI and representative code.

### Step 3: Values and questions

An uncited value is a question, not a default; park the work that depends on it. A value the project shows does not apply (no dev server or database, say) is omitted or marked "Not applicable", not asked. Other placeholders follow the same rules.

- Root manifests, README, config: `{{PROJECT_NAME}}` (else directory name), `{{PROJECT_DESCRIPTION}}`, `{{LANGUAGE}}`, `{{BUILD_SYSTEM}}`, `{{TEST_FRAMEWORK}}`
- Lockfile, root scripts, task runner: `{{PACKAGE_MANAGER}}`, `{{SETUP_COMMAND}}` (a root `setup` script or Makefile target wins over the lockfile install), `{{DEV_COMMAND}}`, `{{TEST_COMMAND}}`, `{{LINT_COMMAND}}`, `{{BUILD_COMMAND}}`, `{{CHECK_TYPES_COMMAND}}`, `{{FORMAT_COMMAND}}`, `{{TEST_COVERAGE_COMMAND}}`, `{{E2E_COMMAND}}`. Replace every package-manager example, including workspace filters and app READMEs, with verified project commands; omit unsupported commands.
- Per app: `{{APP_NAME_N}}` (directory name), `{{APP_N_LANGUAGE}}`, `{{APP_N_FRAMEWORK}}`, `{{APP_N_DEV_PORT}}` (its script or config), `{{APP_N_DEPLOY_PLATFORM}}` (platform files, Dockerfile, CI deploy jobs)
- **Deployment:** if `notNeeded` in `.nitm/toolkit.json` lists `deploy.guide`, ask nothing here. If the operator says this project needs no deployment guide, record it with `node "$SOURCE_ROOT/bin/cli.js" not-needed deploy.guide` (npm path) and go on with the next point. Otherwise fill `DEPLOY.md` (root) per environment from CI triggers, platform files, deploy scripts and, read-only, the forge's deployment history; name each source. Then ask once per environment, skippable: what is missing, how to bring back the last healthy version, anything to add to "Ask first", and whether autonomous runs may deploy there (`yes`, `ask`, `never`). Ask the same once for merging pull requests. Skipped answers stay `not known yet` and `ask`, and don't hold up completion. An environment the project does not have: delete its whole section from DEPLOY.md. If merging deploys nothing, write exactly `- **Merging into the default branch deploys to:** none` (nothing after `none`; a source note goes on its own line under Merging). Move facts from an older deployment rule under `.claude/rules-snippets/` or the project's own deploy guide into these sections (merged with the user's yes; nothing is lost): commands and platforms into Deploys and Starts when, checks into Checks before, health checks into Proof, approvals into Ask first. Environment variables and CI facts that fit no section stay in the file under a `### Notes` heading within Rules, never dropped. If Production exists, check read-only whether the platform or forge requires an approval (such as a GitHub environment with required reviewers); note the answer and its source in that section. If none, recommend one once, in one sentence. Never change that setting yourself.
- Per package: `{{PACKAGE_NAME_N}}` (directory name), `{{PACKAGE_N_DESCRIPTION}}` (manifest); add or remove numbered rows to match
- Workspace directories and names: `{{APP_DIR}}`, `{{PACKAGES_DIR}}`, `{{APP_N}}`, `{{PACKAGE_N}}`
- `{{DEV_PORT_FLAG}}`: the flag or env var the root dev command passes to apps; check it against each app's config, never a framework default
- `{{DEFAULT_BRANCH}}`: `git symbolic-ref --short refs/remotes/origin/HEAD` minus `origin/`; otherwise ask (never assume `main`)
- **Factory applies** when the project selects it (`.nitm/toolkit.json`: `exclude` has no `factory` and any non-empty `only` has it; `.nitm/retired.json` does not retire it) and the skill is present: `.agents/skills/factory/`, or in global mode (`"mode": "global"`) `~/.config/opencode/skills/factory/`. Otherwise skip the next two bullets.
- Only if Factory applies, confirm each: `{{FACTORY_PORT_BASE}}` (toolkit default `5100`), `{{APPROVAL_MODE}}` (`human`), `{{PREVIEW_MERGE}}` (default in `factory/README.md`), `{{MERGE_MODE}}` (`local`, or `push-mr`). Keep the installer's merge mode and automatic PR decision. Ask only about unresolved settings in Step 6; on a manual copy, which skips Step 6's npm questions, ask in chat for `push-mr` whether to turn `auto-pr` on, and run `nitm factory auto-pr on` only on their yes
- Only if Factory applies, `{{FACTORY_REVIEW_LENSES}}`: Ask which review lenses to run (`code`, `security`, `ux`, `ui`; the last two need a UI and browser tool). If none is chosen, omit the setting; no default is assumed.

**Tracker** (`{{ISSUE_TRACKER}}`, `{{PM_URL}}`, `{{PROJECT_KEY}}`, `{{PM_ISSUE_KEY}}`): a `"trackers"` list in `.nitm/retired.json` overrides detection, so check it first. `[]` means no tracker: do not detect or ask. Otherwise look for:

- GitHub: remote, `.github/ISSUE_TEMPLATE/`
- Jira: `jira.properties`, `jira.yml`, `JIRA_` variables, CI references, `KEY-N` commits
- Azure Boards: `.azure/`, Azure DevOps URLs, board links in `azure-pipelines.yml`
- Linear: `.linear/`, `linear.json`, `KEY-N` commits
- GitLab: remote, `.gitlab-ci.yml`

Keys are `#N` (GitHub, GitLab, Azure) or `KEY-N` (Jira or Linear: a bare key does not say which, so ask). For GitHub or GitLab, `{{PROJECT_KEY}}` is not used: mark it "Not applicable". If several match, ask which is primary (suggest Jira, Azure Boards, Linear, GitHub, GitLab). If detection finds none, ask. Take URL and project ID from the remote or config.

**Ask** in one round: show cited values for correction, and request only applicable gaps (purpose, deploy platforms, any other apps or packages, tracker URL, project ID, key format).

**Then tracker discovery**, only once the tracker is confirmed, from any one of three sources. With an authorized read-only adapter (CLI or MCP) or operator snapshot, preview a tracker read-only per `bootstrap-tracker.md`; never create or change tracker records or apply associations. With the operator's protected runner, consume its result per `bootstrap-runner.md`. With none, report "tracker discovery unavailable" with the reason and acquire no new access. With no tracker, report "local roadmap only".

### Step 4: Template Customization

**Merge, don't clobber:** keep project content and filled values, add what is missing, flag conflicts. Later runs: `/nitm:bootstrap-patch`.

OpenCode: back up V1 first; never add `@dietrichgebert/ponytail` to project config. If `.opencode/plugins/ponytail.{js,mjs,ts}` exists, pass the cleanup gate in `bootstrap-opencode.md` before editing OpenCode files.

**Relevance:** keep what fits this monorepo and each app (no UI: offer to retire `design-system`). npm path: follow the plan from `node "$SOURCE_ROOT/bin/cli.js" patch --dry-run`; never hand-copy template files. Ask before retiring mismatched files or skills, then record them in `.nitm/retired.json`, never deleting to retire: a `retired` array of entries with `path` (a directory covers its files), `reason` and `date`, plus the optional `trackers` list.

**Fill** placeholders in root, app and package instruction and skill files of confirmed harnesses. Agent files are filled in Step 5. Fill `AGENTS.md` Project Management and code patterns.
On upgrade, use the kept assign-tasks command as evidence for `{{ISSUE_TRACKER}}`, and fill it in newly installed assign-tasks files once confirmed.

**Monorepo:** give each app an `AGENTS.md` (from `apps/app-template/` if needed: framework patterns, structure, routes and components, state, API) and a `README.md`; each package a `README.md`. Point `.claude/rules/*.md` `paths:` at the real directories; global rules stay unscoped.

**Thin wrappers:** one copy of each policy, in `.claude/*-snippets/`; change it there first. A wrapper is frontmatter, a title, the snippet link, at most five key points and an optional one-line summary; its agent-dispatch table is activation metadata and may stay. A skill that restates a snippet points to it (where the skill is the source, the snippet points to the skill). Report inline or divergent wrappers; change them only with approval.

### Step 5: Agent Tool & Permission Calibration

Make one proposal covering both, and **apply only after approval**:

1. Agent placeholders `{{FRAMEWORK}}`, `{{LANGUAGE}}` and `{{ADMIN_MONITORING_TOOLS}}` (from dependencies; ask or omit), labelled per app.
2. Grants: compare each agent's actual `tools:` (Claude, Copilot) or ordered `permissions:` (OpenCode) with its role; remove extra grants, add missing ones, never over-provision:

- Feature Builder, TDD: read, search, write, edit, shell, subagents
- Backend Architect, Frontend Developer, API Specialist, Admin Portal, Implementer, Red, Green, Refactor, Documenter: all but subagents
- Planner: read, search, write, shell; its role, not the grant, limits it to planning documents, so keep a broad write grant
- Reviewer: read, search, shell; never write or edit
- Researcher: read, search only
- Any other agent: keep its grants and flag a mismatch

Claude `Read`, `Grep`, `Write`, `Edit`, `Bash(*)`, `agent`; Copilot `read`, `search`, `edit`, `runInTerminal`, `terminalLastCommand`; OpenCode `{action, resource, effect}` with `edit`, `shell`, `subagent`. Cursor declares no `tools:`. Keep worker agents (Planner, Implementer, Red, Green, Refactor) `user-invocable: false`.

### Step 6: Setup plugin (npm path only, ask once)

The installer asks these questions in a terminal. When the pasted installer prompt lists something as settled or declined, don't ask about it again in this session. Ask here only what it left open.

Applies when Claude Code, Codex or OpenCode is confirmed, `.nitm/toolkit.json` has no `setupPlugin`, and the `nitm-project-setup` skill did not start this. First run `node "$SOURCE_ROOT/bin/cli.js" doctor` (verified npm source) and read its `Setup plugin:` line; if it shows a registration, skip. Otherwise ask: "Install the NITM setup plugin and turn on its hooks? Hooks check workflow steps, deliver your app answers at once and show notices (OpenCode and Claude Code). 1. All your projects (this is not `--mode global`)  2. This project only (teammates get it too if committed)  3. No" = `global`, `project`, `none`. A yes also turns hooks on, unless this project saved them off. Prefer option 2 for Claude Code: its hooks start a short process in every project where the plugin is registered. Only if Codex is confirmed, say that option 2 skips Codex (no project scope). Run `node "$SOURCE_ROOT/bin/cli.js" patch --setup-plugin <answer> --dry-run` (npm source) with the install's `--env`; show the preview and apply with `--expect <token>` only after approval. Never edit a tool's config by hand.

**Hooks (OpenCode and Claude Code, npm path only):** only when the setup plugin was already registered there and `.nitm/toolkit.json` has no `hooks`, ask once: "Turn on the hooks for this project? They check workflow steps, deliver your app answers at once and show notices. 1. Yes (default) 2. No". On yes, run `node "$SOURCE_ROOT/bin/cli.js" hooks on`, on no `hooks off` (records the answer). Never turn them on without a yes to this or the plugin question, and tell the user to restart the tool afterwards.

**Automatic pull requests (npm path only):** when Factory is installed, the Git remote is on GitHub, GitLab or Bitbucket Cloud, the installer prompt doesn't list it and `node "$SOURCE_ROOT/bin/cli.js" engine run -- factory auto-pr status --root "$PWD"` doesn't report `on`, ask once: "Let Factory push approved jobs and open pull requests by itself? 1. Yes 2. No (default)". On yes, set `MERGE_MODE` to `push-mr` in `factory/README.md` and, after `DEFAULT_BRANCH` is filled, run the same command with `on` instead of `status`; report a refusal and what it still needs. Never merge or push here.

**Automatic pull requests already agreed (npm path only):** when the pasted installer prompt says the user said yes, don't ask again: the pasted line is their request. Once `DEFAULT_BRANCH` and `MERGE_MODE` are filled, run `node "$SOURCE_ROOT/bin/cli.js" engine run -- factory auto-pr on --root "$PWD"` and tell them the destination and base it reports, or its refusal and what it still needs.

**Retro reports:** when Factory is installed, `RETRO` in `factory/README.md` isn't `on` and the installer prompt doesn't list it, ask once: "Offer a short retrospective after Factory jobs you accept? 1. Yes 2. No (default)". On yes, set `RETRO` to `on` (add the row to the settings table if it is missing).

### Step 7: Verify and report

Apply the Completion Contract. **Bootstrap Status (write only after final verification):** changed paths, retirements, checks, `.toolkit-version` state, pending items. Runtime loading and Codex trust are unverified unless confirmed.
