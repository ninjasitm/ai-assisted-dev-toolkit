# Intake: v6 global/project installation

## Original request

Let's explor how to upgrade this toolkit to setup universal cross project skills and settings for opencode and separate those from the project level impleentation. This should be provided as an install option or a plugin option to selet the installtion type. I epxect the following:

- In global installaton mode: The universal skills that do not need to be customized to the project are installed globally in the default opencode path and the project specfic skills which need customization are added and bootstrapped for the current project
- In project installation mode the current behavior is followed
- Operators/developers and switch between the modes at anytime and the flow would handle the setup
- In global setup, the toolkit takes care to not replace customized global skills and instead intelligently merges them and watches for contradictions and asks the user for clarity as needed

What would the plan for this look like?

## Subsequent user messages (verbatim, chronological)

> This would be  on a new version 6.x

> What skills are the candidate for global setup?

> What's stopping factory from becoming global? Let's add orient-to-recent-work to global after portability cleanup. Also will the recommended skill install follow project specific installation if global mode is selected/ I recommend project specific even in global mode

> Does gl-gli include project specific customization?

> Ok yeah, the gh-cli, glbab cli, bkt cli, jira, linear ,...etc. can become global if there are instructions to lookg for project level config such as issue-tracker or devops-config or AGENTS.md level config that would direcet the skill to the right location for the customized needs per project

> Ok let's go throgh the factory pattern for this upgrade

## Setup clarification

Question: How should we resolve the missing maintainer Factory setup before creating the v6 spec?

Answer: Minimal setup (Recommended)

Selected option description: Document applicable commands and Factory settings, then create the intake/spec. Keep implementation, commits, publishing and real global writes behind their approval gates.

## Spec route

## Checkpoint A scope decisions

User answers (verbatim):

> ## Global settings
> **Answer:** Portable configuration (Recommended)
> ## Multiple harnesses
> **Answer:** Preserve compatibility (Recommended)
> ## Global inventory
> **Answer:** Include them (Recommended)
> ## Project-mode compatibility
> **Answer:** Shared sources (Recommended)
> ## Excluded global skills
> **Answer:** Offer project deny (Recommended)

Selected option meanings, as presented:

- Portable configuration: Include reusable agents, commands and rules after portability cleanup, plus `lsp: true`. Keep project-specific configuration local; preserve custom global content. Preview and approval required; existing models, providers, credentials, MCP servers, plugins and permissions remain protected except the separately approved exclusion rule below.
- Preserve compatibility: Keep copies needed by other harnesses; make OpenCode use global universal skills while retaining customized project overrides. Verify root and nested-directory behavior.
- Include them: Target 37 global and 3 local skills (`issue-tracker`, `logging`, `project-documentation`). Factory settings and records stay local. Failed portability blocks release or returns for user decision, not silent holdback. Orientation and tracker CLI portability remain required; recommended extra skills remain local.
- Shared sources: Use one skill source with behavior checks for bootstrap, Factory, trackers and monorepos; safely migrate existing project settings.
- Offer project deny: Offer a separately approved project-level skill deny rule, preserving existing permission policy. This is a narrow exception to the permissions safeguard; reverse only toolkit-owned rules when appropriate.

These are scope decisions for spec revision, not human spec confirmation or permission to implement or write globals.

## Spec route (continued)

Full spec route: major-version, cross-project scope with migration and customization safety requirements. Spec and plan each require independent goal-fit checks and explicit human confirmation.

## Caller context (proposals, not user decisions)

- Existing CLI install option is the proposed simplest entry point; plugin and command spellings are not settled.
- Proposed global Factory engine/resources with local policy, settings and job artifacts; orientation needs portability cleanup.
- Proposed global skill inventory needs validation, not blind promotion of all skills.
- Global settings scope and safe contradiction-review mechanism must be explicit in the spec; do not silently narrow settings to skills or promise automatic semantic correctness.
- Preserve unrelated harnesses and shared project skill directories; recommended extra skills remain project-local.
- Preserve custom global content and unknown ownership; propose previews, approval and recoverable updates without automatic global writes during ordinary project upgrades.

## Deferred execution prerequisites

## Human spec confirmation

Checkpoint A returned PASS in reviewer session `ses_dcca6027fffe2e91HRA6c9ypeU` for the spec with 45 requirements and 58 acceptance criteria.

Question: Approve this spec and proceed to the implementation plan? The plan will have its own review and approval gate; this does not authorize implementation, commits or global writes.

User answer (verbatim): Approve spec

Planning is authorized. Implementation and global writes remain gated.

## Deferred execution prerequisites (continued)

Before build, resolve external worktree path rule, approve bootstrap command/digest, and define the maintainer instruction-clarity review brief. These do not block spec authoring. No commits, publication, or real global writes are approved.

## Human plan confirmation

Checkpoint B returned PASS in reviewer session `ses_dcc9269feffeDEErdbwYGNSVpX`.

Question: Checkpoint B passed. Approve docs/features/global-project-install/plan.md and tasks.md? This authorizes implementation and isolated T1 probes only after the worktree, bootstrap and review-brief prerequisites are settled. It does not authorize real-home changes, credentials, commits, pushes, merges or releases. Runtime behavior is still unverified.

User answer (verbatim): Approve plan

Plan approved; execution remains blocked on the recorded build prerequisites and separate maintainer setup reconciliation. No runtime probes have run.

## Execution prerequisites approval

Question: Approve these execution prerequisites together? Worktree: /mnt/projects/nitm/ai-assisted-dev-toolkit-worktrees/001-global-project-install, branch factory/001-global-project-install from dev, preserving the current uncommitted setup/docs without committing. Bootstrap in that worktree: npm install --no-save --no-package-lock --no-audit --no-fund (factory/worktree-bootstrap.md SHA-256: 0b77f59349b3d7497d044f812db94743363e73567e19aeeef4cb492fdf5c9949). UX brief: read-only review of operator/agent instruction clarity, approval boundaries, mode-switch messages and recovery guidance—not browser testing. The separate maintainer setup/test conflict must still be reconciled before build.

User answer (verbatim): Approve prerequisites.

Recorded approval, not execution. No worktree has been created, no bootstrap has run, and no UX review has run. Runtime behavior is still unverified.

## Decisions after plan approval (verbatim, as received)

Recorded in the order received. These are the user's own messages.

1. User: Leave the configuration

2. User: This is fine and how things should work. If a local skill in the project is different from teh global skill then use the local skill. I don't see the conflcit here?

3. User: The "win" should follow the normal resolution rules of opencode. Do not introduce new logic to override that please.

YOu're introducing scope and edge cases that are not necesary. THe skill resolution should be left to open code. Please follow the original intent of this session

4. User: Continue

## Structured decisions (recorded from the question prompts)

### Decision: `lsp` setting in OpenCode 2.4.3

Question: How should v6 handle the apparently inactive `lsp` setting in OpenCode 2.4.3? Any requirement change will go through revised spec/plan review and your approval.

User answer (verbatim): Preserve setting, disclose limit

Option chosen (recorded from the question's option list; the orchestrator's summary, not a user quote): retain `lsp: true`, test config precedence, make no claim of functioning LSP support in this runtime, and revise the behavioral AC.

### Decision: fake-provider probe

Question: Authorize a bounded, loopback-only fake-provider probe? This exercises model-request paths without a real model, external network or provider credentials.

User answer (verbatim): Defer probe

## Caller interpretation (not user decisions)

- Native OpenCode resolution, including root and nested differences, is not treated as a blocker. No enforced precedence, copied places, or sync workaround is introduced.
- The configuration and the folder are preserved as they are.
- The revision of the spec and plan is authorized. Implementation, a review waiver, and global writes are not authorized by this record.

### Decision: amended spec and plan (reduced scope)

Question: Confirm the amended spec/plan (39 FR, 42 AC, tasks T1–T12) and proposals R-1–R-11?

User answer (verbatim): Approve reduced scope

Scope approved: default root `~/.config/opencode` only; per-unit merge plus one `global resolve`; one exclusive lock with manual recovery; the CLI never edits config; edited 5.x files treated as customized, no download; project snippets take priority; no `--confirm-scope`, accepted gaps, exit 2, restore, downgrade, `global status`, `global remove` or customized-global copy; token-only settings integrity (security lens to review); no live-model release checks; four global rules plus optional loader, project rule copies kept, untested items disclosed. Expectations shown: little de-duplication with the default all-harness selection; OpenCode decides which copy loads (a nested session may use the global copy).

This authorizes implementation per tasks.md. It does not authorize commits, push, PR, merge, release, or writes to the real home or global config.
