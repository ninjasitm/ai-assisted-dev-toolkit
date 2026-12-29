# Plan: Global and project installation modes (v6)

**Size:** large — a new CLI mode with machine-level state, portability changes to 15 skills and 27 settings files in two template trees, and handoff changes in both templates.

This plan follows the reduced draft spec. It is a draft until that spec is confirmed.

## Approach

Two lanes run side by side, because they touch different folders: the content lane makes skills and settings portable, and the CLI lane adds the mode. Handoff text, the smoke check, and release files follow.

### What is already known

Isolated runs on OpenCode v2.4.3 are recorded in `factory/jobs/001-global-project-install/feasibility.md`. The earlier gates G1 to G5 are superseded, not passed: the operator decided that resolution belongs to OpenCode, so nothing depends on them. The diagnostic matrix exited 1 with 39 checks passed and 2 failed; both failures were this plan's earlier assumptions about which skill copy wins, not OpenCode faults. What the plan uses from those runs: the runtime's API lists skills, agents, and commands and reports config sources without a model call. No further probe is needed before build.

### What the toolkit does not do

- It edits no OpenCode config file, global or project.
- It does not move, copy, or re-place skills to change what OpenCode loads, and reports no winner.
- It does not scan other skill sources, and does not test OpenCode's resolution rules.

### CLI design

Two new files, Node standard library only. `bin/global.js` is added to `REVIEW_LOGIC_FILES`, so the Review token covers its bytes.

| File | Holds |
| --- | --- |
| `bin/global-inventory.json` | The closed lists: 37 global skills, 3 local skills, global and project-only settings (FR-33), and the runtime placeholder names shared with `doctor` |
| `bin/global.js` | Global root check, state folder, lock, unit classification, plan, apply, recovery, and `resolve` |

Three controls are added: `--mode <project|global>`, `--global-update`, and `global resolve <item> --merge <file>|--keep-mine --expect <token>`. `doctor` is extended. Exit codes stay 0 and 1.

**Global root (FR-4).** `~/.config/opencode`. If `XDG_CONFIG_HOME` is set and resolves elsewhere, refuse. `opencode --version` must parse to major 2 or higher, using the parser bootstrap already documents.

**State folder (FR-17).** `~/.local/state/nitm-ai-assisted-dev-toolkit/` (the `%LOCALAPPDATA%` equivalent on Windows), fixed, mode 0700 with 0600 files. It reuses the path and symlink guards already in `bin/cli.js` (`pathState`, `guardLinks`).

| Entry | Content |
| --- | --- |
| `state.json` | Per unit: toolkit version and the baseline hash of each file. Replaced atomically (temporary file, then rename) |
| `blobs/<sha256>` | Baseline bytes, staged incoming bytes, and backups, written before `state.json` refers to them |
| `pending.json` | The plan of the run in progress: each file's before and after hash and its staged blob. Written before the first write, removed at the end |
| `lock` | Created exclusively (`wx`). If it exists the run stops and prints how to check and clear it by hand |

**Classification (FR-18).** Per unit, from `state.json`, the files on disk, and the incoming files. No cross-unit groups. The checks run in the order of the FR-18 table, first match wins: unsafe target, unowned, removed upstream (missing, then unedited, then edited), wholly missing, path collision, unedited, edited. So a removal is never treated as an update, a missing unit is never treated as an edit, and a unit whose baseline files are all unchanged is still held, with no writes, when an incoming path meets a file the operator added.

**Review token (FR-24).** The existing `--dry-run` and `--expect` path (`buildPatchReview`, `digestOf`, `logicIdentity`) is extended with the operation, modes before and after, the global root, the selection, the hashes of the affected files in both scopes, a digest of the actual `state.json` bytes, the hash of every incoming global file (which is how settings bytes are bound, FR-23), and every planned write and removal. `main` stops refusing `install --expect`. In global mode `install --force` and `upgrade --force` go through the same check.

**Apply and recovery (FR-26).** Take the lock; write `pending.json`; write global files (temporary name, then rename, each rehashed just before); update `state.json`; back up and remove project copies; save the mode last; remove `pending.json`; release the lock. If `pending.json` exists at the start of a run, the run requires a fresh preview and token, then finishes only when every listed file matches its before or after hash; otherwise it stops and names the backups.

**`global resolve` (FR-20).** Rechecks the unit against the token, backs up, writes the merge or keeps the operator's files, and sets the unit's baseline to the incoming version. A skill merge is a directory containing the complete approved toolkit-owned portion, while a settings merge is a file; absent operator-added files are preserved.

**Saved fields (FR-1, FR-32).** `configText` is changed to preserve every field in `.nitm/toolkit.json`: `mode` and the list of toolkit-added deny rules, besides `exclude` and `only`.

**Upgrade (FR-39).** `upgradeArgs` forwards `--mode` and `--global-update`. The 6.0.0 minimum applies when global mode is requested or saved.

**Wrapper audit.** `auditWrapper` in `bin/relevance.js` reports wrappers that inline policy. The 27 global settings items become self-contained on purpose, so they get an exemption scoped to the inventory list.

**Integrity (FR-23).** `bin/skill-integrity.js` is not changed. Its manifest is regenerated for the changed skill files after the skill diff is reviewed. The security review is asked to assess the token-only binding of settings bytes.

### Content design

- One skill source for both trees. `scripts/check-parity.sh` and `test/skill-portability.test.js` enforce identical bytes for the 37.
- A skill or global settings item that needs a toolkit rule or template carries a copy and the instruction "use the project's file when present, otherwise this copy" (FR-8).
- The seven Factory settings move from placeholders in the skill to the project's existing `factory/README.md`, which bootstrap fills.
- The project `issue-tracker` template gains separate fields for repository host, issue tracker, and CI. Tracker skills ask when applicable sources disagree.
- The orientation trigger is carried by template `AGENTS.md`, by skill ID. `opencode.jsonc` is left as it is.
- Global agents, commands, and rules become self-contained files. Project-only items keep their wrapper and snippet form.

### Write ownership

| Task | Owns |
| --- | --- |
| T1 | `bin/global-inventory.json`, `bin/relevance.js`, `test/skill-portability.test.js`, `test/settings-portability.test.js`, `test/relevance.test.js` |
| T2 | `src/*/.agents/skills/` for `orient-to-recent-work`, `autonomous-mode`, `dispatching-parallel-agents`, `subagent-driven-development`, `brainstorming`, `requesting-code-review`, `writing-plans`, `retro`, `learn`, `logging`, `project-documentation` |
| T3 | `src/*/.agents/skills/factory/`, `src/*/factory/` |
| T4 | `src/*/.agents/skills/` for the five tracker skills and `issue-tracker` |
| T5 | `src/*/.opencode/agents/`, `commands/`, `rules/`; `src/*/.claude/` except `bootstrap*.md` |
| T6 | `src/*/AGENTS.md`, `src/*/CLAUDE.md`, other harness wrappers, `scripts/check-parity.sh`, `bin/skill-integrity.manifest.json`, and the existing shared tests the content change affects |
| T7 | `bin/global.js`, `test/global-install.test.js` |
| T8, T9 | `bin/cli.js`, `test/cli.test.js`, `test/global-install.test.js`, `test/skill-integrity-install.test.js`, `test/opencode-config.test.js`, `test/links-installed.test.js` (global-mode cases), and the existing CLI tests the change affects, including `test/patch-skip-review.test.js` |
| T10 | `src/*/.claude/prompt-snippets/bootstrap*.md`, `test/bootstrap-patch-review.test.js`, `test/opencode-bootstrap.test.js` |
| T11 | `test/runtime-smoke.test.js`, `README.md`, `CHANGELOG.md`, `package.json`, root `AGENTS.md`, `test/release-version.test.js`, the scenario walkthrough sheet |

T2 and T3 bundle rules and templates from the inputs as they are before T5 starts. T6 compares those copies with T5's result and returns a meaningful difference to the same owner. `skillIntegrity.assertIntact` stops `install` as soon as skill bytes change, so T6 regenerates the manifest before it runs any installed-output test, and a later task that changes a skill repeats that.

### Status of prerequisites

- The worktree exists at `/mnt/projects/nitm/ai-assisted-dev-toolkit-worktrees/001-global-project-install`, on branch `factory/001-global-project-install` from `dev`. The approved bootstrap has run there.
- The instruction-clarity review brief is approved.
- The uncommitted maintainer setup in the worktree (`AGENTS.md`, `.agents/skills/factory/`, `factory/`, and an edit to `test/fit-review.test.js`) is separate from this plan and gets its own review before any commit.
- Build waits for a fresh review of the draft spec and this plan, and for the operator's confirmation of R-1 to R-11.

## Steps

1. Confirm the draft spec and this plan (reviews, then the operator).
2. T1: inventory, shared placeholder list, wrapper-audit exemption, and the data-driven portability tests. They fail until the content lane finishes.
3. In parallel: T2, T3, T4, T5 (content) and T7 (global module).
4. T6: sweep consumers, compare bundled copies, review the skill diff, regenerate the manifest, repair the shared tests, and run project-mode installed-link checks.
5. T8, then T9: CLI wiring, then switching, recovery, exclusions, and `doctor`.
6. T10: handoff briefs in both trees.
7. T11: smoke check, release files, and the walkthrough sheet.
8. T12: verification on the settled tree, with evidence captured.
9. Review round: fresh, independent code, security, instruction-clarity, and requirements reviewers, then a fresh approver. The instruction-clarity reviewer performs the AC-42 walkthroughs. Repair and repeat as the maintainer loop requires, then rerun T12.
10. Report at Accept. Commit, merge, and release each wait for their own approval.

## Checks

Commands, run from the worktree root on the settled tree. Each command, its exit code, and the tail of its output go into `qa.md`.

```
npm test
bash scripts/check-parity.sh
npm run skills:check
NITM_RUNTIME_SMOKE=1 node --test test/runtime-smoke.test.js
```

Kinds of proof:

- **Unit:** `npm test`, temporary home, stub `opencode`.
- **Contract:** unit tests on shipped instruction text. They show the instruction exists, not how a live agent behaves.
- **Walkthrough:** the instruction-clarity reviewer steps through the AC-42 scenarios and records the result in `qa.md`. Not live proof.
- **Smoke:** `test/runtime-smoke.test.js` is skipped under plain `npm test`. With `NITM_RUNTIME_SMOKE=1` it starts the real `opencode` with a temporary home and no model call. If the binary is missing it is recorded as not run, never as passed.

No check uses a model, credentials, or the real home.

| AC | Proof | Kind |
| --- | --- | --- |
| AC-1, AC-6 | `test/cli.test.js` | Unit |
| AC-2 to AC-5 | `test/global-install.test.js`: 37 and 3; mixed scope; no write without `--expect`; root, version, and scope refusals | Unit |
| AC-7, AC-8 | `test/skill-portability.test.js`, `test/links-installed.test.js`, `bash scripts/check-parity.sh` | Unit |
| AC-9, AC-10 | `test/skill-portability.test.js`, `test/factory.test.js`; README text in `test/global-install.test.js` | Contract |
| AC-11 | `test/links-installed.test.js` (project mode from T6, global mode from T9), `test/opencode-wrappers.test.js`, `test/agent-dispatch.test.js` | Unit |
| AC-12, AC-13, AC-14 | `test/orchestration-guidance.test.js`, `test/skill-portability.test.js`, `test/factory.test.js`, `test/factory-traces.test.js` | Contract |
| AC-15, AC-16 | `test/global-install.test.js`; handoff text in `test/bootstrap-patch-review.test.js`, `test/opencode-bootstrap.test.js` | Unit, plus contract |
| AC-17, AC-18 | `test/global-install.test.js`, `test/opencode-config.test.js`: config and custom locals unchanged; unowned targets preserved | Unit |
| AC-19 to AC-21 | `test/global-install.test.js`: each classification row, including the path collision fixture (unchanged baseline files, an operator-added file, and a release that adds the same path: whole unit held, zero writes); state folder; the resolve sequence | Unit |
| AC-22 | `test/bootstrap-patch-review.test.js` | Contract |
| AC-23, AC-24 | `test/global-install.test.js`, `test/skill-integrity-install.test.js` | Unit |
| AC-25 to AC-27 | `test/global-install.test.js`: stale-token cases; lock with two child processes; injected failures | Unit |
| AC-28 | `test/global-install.test.js`, `test/bootstrap-patch-review.test.js` | Contract |
| AC-29 to AC-32 | `test/global-install.test.js`: both switch directions, exit rules, exclusions | Unit |
| AC-33 | `test/bootstrap-patch-review.test.js`; `test/cli.test.js` | Contract, plus unit |
| AC-34 | `test/settings-portability.test.js`, `bash scripts/check-parity.sh` | Unit |
| AC-35, AC-36 | `test/global-install.test.js` | Unit |
| AC-37, AC-38 | `test/bootstrap-patch-review.test.js`, `test/opencode-bootstrap.test.js`, `test/global-install.test.js`, `bash scripts/check-parity.sh` | Contract |
| AC-39 | `test/cli.test.js` | Unit |
| AC-40 | `npm test`, `bash scripts/check-parity.sh`, `npm run skills:check`; `test/release-version.test.js` | Unit |
| AC-41 | `NITM_RUNTIME_SMOKE=1 node --test test/runtime-smoke.test.js` | Smoke |
| AC-42 | README and release-note text in `test/global-install.test.js`; scenario walkthroughs in `qa.md` | Contract, plus walkthrough |
