# Factory (toolkit maintainer setup)

Maintainer-only setup for running the Factory pipeline on this repository. It is not shipped: `package.json` `files` lists only the shipped set (`bin`, `src`, `plugins/nitm-setup`, `extensions/factory`, `internal/factoryui/web/vendor`, `scripts/v7-dist.js`, and the root `README.md`, `CHANGELOG.md`, `LICENSE`), so this folder and the root factory wrapper are not published.

- Orchestrator wrapper: [.agents/skills/factory/SKILL.md](../.agents/skills/factory/SKILL.md). It reads the shipped skill in `src/repo/.agents/skills/factory/` and states the maintainer overrides. Read it before any `/nitm:factory` action here.
- Job state (`factory/jobs/`, `factory/archive/`) is ignored by [.gitignore](.gitignore).
- Build-step setup: [worktree-bootstrap.md](worktree-bootstrap.md).

## Settings

The values are in the wrapper's table, which the orchestrator must apply. Summary: base `dev`, approval `human`, review lenses `code, security, ux` (`ux` = instruction clarity), spec and plan gates mandatory, merge `push-mr`, preview merge disabled, feature folders under `docs/features`. The user's standing approval covers only an approved Factory job's feature-branch push and PR into `dev`; merging still needs explicit user approval. The operator records the engine's standing consent after setup is merged. The engine reads the settings table from the main checkout, including when invoked in a linked worktree.

## Project settings

| Setting | Value |
| --- | --- |
| DEFAULT_BRANCH | dev |
| MERGE_MODE | push-mr |
| APPROVAL_MODE | human |
| FACTORY_REVIEW_LENSES | code, security, ux |
| PREVIEW_MERGE | {"enabled": false, "stack": null, "deployCommand": null, "deployAgent": null, "healthChecks": []} |
| RETRO | off |

## Commands

Commands come from `package.json` scripts. Run them from the repository root.

| Step | Command | Prerequisite | Status |
| --- | --- | --- | --- |
| Setup, only for `npm test` | `npm install --no-save --no-package-lock --no-audit --no-fund` | Node >=18 (`engines`). Not run during setup. No lockfile is committed, so never `npm ci` | Not run |
| Test | `npm test` (`node --test`) | Setup first. Without it `test/skill-yaml.test.js` fails with `Cannot find module 'yaml'` | Not run in full (doc-only change). The focused `test/skill-yaml.test.js` run failed for that reason in this checkout |
| Parity | `bash scripts/check-parity.sh` | none | Exit 0 |
| Skill integrity | `npm run skills:check` | none | Exit 0 (142 files match the manifest) |
| Dev server, dev port | none | no app | Not applicable |
| Lint, build | none | no `lint` or `build` script in `package.json` | Not applicable |

Each job's verify step is `npm test` plus `bash scripts/check-parity.sh`. Add `npm run skills:check` when shipped skill files change.

## Approvals

Recorded in the job's `intake.md` (`Execution prerequisites approval`). These are approvals, not execution.

- **External worktree**, for job `001-global-project-install` only: `/mnt/projects/nitm/ai-assisted-dev-toolkit-worktrees/001-global-project-install`, branch `factory/001-global-project-install` from `dev`. The shipped skill has no setting for this, so it is an override. Created at build time only.
- **Bootstrap**: `npm install --no-save --no-package-lock --no-audit --no-fund` in that worktree only. [worktree-bootstrap.md](worktree-bootstrap.md) has SHA-256 `0b77f59349b3d7497d044f812db94743363e73567e19aeeef4cb492fdf5c9949`.
- **`ux` brief**: a read-only instruction-clarity review (approval boundaries, mode-switch messages, recovery guidance). Not browser testing. The wrapper states the brief.

Plan approved. Runtime remains unverified: no worktree, bootstrap, or `ux` review has run.

## Open items

1. **Uncommitted setup and worktree base.** The worktree is created from `dev`, so it does not contain the uncommitted setup in this checkout (`factory/`, the wrapper, and the `AGENTS.md` change). The orchestrator must confirm how it reads the bootstrap and wrapper from the main checkout before the build.
2. **Requirements reviewer.** Maintainer policy step 4 adds a read-only requirements reviewer. The shipped Factory has no such lens, so the orchestrator dispatches it separately.
3. **`node_modules/` is ignored** at the root, but builders must still stage explicit paths.

## Not created by this setup

No `factory/jobs/` content beyond the job's own record, no `docs/features/` content beyond what the coordinator authored, no worktree, no install in this checkout, and no commit.
