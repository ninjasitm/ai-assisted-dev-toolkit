---
name: factory
description: "Maintainer-only Factory wrapper for the ai-assisted-dev-toolkit repository. Thin: it reads the shipped factory skill and states this repo's overrides. Use for /nitm:factory in this repo only."
---

# Factory (toolkit maintainer wrapper)

This file is a wrapper, not a copy. Before any `/nitm:factory` action in this repository, read and follow these files in full:

1. The shipped orchestrator: [src/repo/.agents/skills/factory/SKILL.md](../../../src/repo/.agents/skills/factory/SKILL.md)
2. The role brief for each role you dispatch, in [src/repo/.agents/skills/factory/roles/](../../../src/repo/.agents/skills/factory/roles/): `spec.md`, `build.md`, `review-code.md`, `review-security.md`, `approve.md`. Do not use `review-ux.md` or `review-ui.md` here (see override 3).
3. The goal-fit brief the shipped skill links: [fit-review](../../../src/repo/.claude/rules-snippets/fit-review.md)

The shipped files contain `{{...}}` placeholders that are not configured for this repo. The table below supplies their values for this repo only. Do not treat the shipped defaults as configured.

## Maintainer overrides

| Placeholder | Value in this repo | Shipped default |
| --- | --- | --- |
| DEFAULT_BRANCH | `dev` | `main` |
| FACTORY_PORT_BASE | Not applicable: no dev server | `5100` |
| APPROVAL_MODE | `human` | `human` |
| FACTORY_REVIEW_LENSES | `code, security, ux` (`ux` means override 3) | `code, security` |
| FACTORY_FEATURE_PATHS | `docs/features` | `docs/features` |
| MERGE_MODE | `push-mr`: publish approved jobs to `dev` | `local` |
| PREVIEW_MERGE | `{"enabled": false, "stack": null, "deployCommand": null, "deployAgent": null, "healthChecks": []}` | enabled, no stack |
| RETRO | `on` | `off` |

Additional rules that apply on top of the shipped skill:

1. **Commands.** Verification is `npm test` and `bash scripts/check-parity.sh`, plus `npm run skills:check` when shipped skill files change. There is no dev server, lint, or build step. Commands and prerequisites are in [AGENTS.md](../../../AGENTS.md#commands) and [factory/README.md](../../../factory/README.md).
2. **Review and approval.** Reviewers and the approver are fresh independent sessions. Spec and plan goal-fit checks run in every mode and are mandatory. Maintainer change loop step 4 adds a read-only requirements reviewer, which is not a configured lens. The approver follows the maintainer change loop step 6.
3. **`ux` lens (approved, OVERRIDE).** The shipped `review-ux.md` is a browser review of a dev server, which this repo lacks, so it is not dispatched. The approved `ux` brief is a read-only review of instruction clarity for operators and agents, covering four points: approval boundaries (what needs a human and what does not), mode-switch messages (whether the reader can tell which mode is active and how to leave it), recovery guidance (what to do after a failure or an interrupted run), and operator/agent wording. It is not browser testing: no browser, no dev server, no sign-in. The reviewer reads files only, changes nothing, and starts its reply with `VERDICT: PASS` or `VERDICT: CHANGES`, with each finding as `file:line`. Approved by the operator for job `001-global-project-install`.
4. **Worktree (approved for job `001-global-project-install`, OVERRIDE).** The build location is `/mnt/projects/nitm/ai-assisted-dev-toolkit-worktrees/001-global-project-install`, on branch `factory/001-global-project-install` created from `dev`. The shipped skill has no setting for an external path, so set `worktree_path` to this path and do not create `.worktrees/`. Creating the worktree must not commit, stash, reset, or change the main checkout's uncommitted files, which stay where they are. The worktree is created at build time only, not before. Any other job needs its own approval. Do not edit the root `.gitignore` to make `.worktrees/` work.
5. **Bootstrap (approved).** [factory/worktree-bootstrap.md](../../../factory/worktree-bootstrap.md) runs `npm install --no-save --no-package-lock --no-audit --no-fund` in the new worktree only, never in the main checkout, because `npm test` needs the `yaml` devDependency. Its SHA-256 is `0b77f59349b3d7497d044f812db94743363e73567e19aeeef4cb492fdf5c9949`. Stop if the file's digest differs. There is no lockfile, so never use `npm ci`.
6. **Feature folders.** Feature docs go in `docs/features/<KEY-or-slug>/`. This repo has no `*` root and no app folders.
7. **Git actions.** Standing approval permits a Factory job whose spec, plan and final approval the user gave to push its own feature branch and open its PR into `dev`; follow the shipped [push-mr reference](../../../src/repo/.agents/skills/factory/references/push-mr.md). All commits, merges, releases, publishes, deploys, GitHub replies and resolutions, and pushes or PRs outside that approved job need the user's explicit approval. Factory never touches `main`. The `dev` to `main` sync follows the maintainer policy in AGENTS.md.

Only the overrides listed above are approved. Any other override stops until the operator decides, and the shipped default is not used instead without asking. Approval records the decision, not execution: the runtime steps (worktree creation, bootstrap, the `ux` review) are still unverified.
