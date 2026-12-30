# AI-Assisted Development Toolkit

A comprehensive template repository providing AI instruction files, prompts, and rules for AI-assisted development workflows. This toolkit helps teams establish consistent AI coding practices across projects.

## Purpose

This repository serves as a **template source** for AI development instructions that can be copied into your projects. It provides:

- **Cursor IDE rules** (`.cursor/rules/`) for AI behavior configuration
- **Cursor commands** (`.cursor/commands/`) for custom AI workflows
- **GitHub Copilot instructions** (`.github/copilot-instructions.md`)
- **GitHub prompts** (`.github/prompts/`) for reusable prompt templates
- **AGENTS.md** files for AI agent context
- **Native Codex setup** using `AGENTS.md`, `.agents/skills/`, and an optional comment-only `.codex/config.toml`
- **Commands** in `.claude/commands/nitm/`, `.cursor/commands/nitm-*.md`, `.github/prompts/nitm-*.prompt.md` and `.codex/skills/nitm-*/`: typed `/nitm:<name>` in Claude Code, OpenCode and Copilot, `/nitm-<name>` in Cursor and `$nitm-<name>` in Codex
- **Agent Skills format guidance** and a trust gate for reviewing any skill before use

## Quick start: paste into your AI tool

Open your project in Claude Code, Codex, Replit, Lovable, Cursor, Copilot, OpenCode, or another AI coding tool and paste the prompt below. No toolkit slash command is needed.

```text
Install and configure the NITM AI-Assisted Development Toolkit in this project.
Read and follow the installation instructions at:
https://github.com/ninjasitm/ai-assisted-dev-toolkit/blob/main/INSTALL.md
If you cannot access that file, ask me to paste its contents before proceeding.
```

Full instructions, prerequisites, and hosted-tool limitations: [INSTALL.md](INSTALL.md).

For manual copying instead, see [Usage](#usage). For installer options and existing installations, see [CLI (npx)](#cli-npx).

## Toolkit v7: engine and upgrade

The npm installer requires Node 18 or newer. The standalone `nitm` engine runs without Node or Go. Release packages contain Linux, macOS (13 or newer) and Windows (10 or newer, Server 2016 or newer) builds for amd64 and arm64; WSL needs version 2. Native validation is pending outside Linux amd64.

On Windows, `nitm tracker sync --local` and the protected host policy don't work yet: the engine refuses them because it can't check who may read or change their files. Factory and Analytics files have the same permissions as the folder they're in, normally your user profile. The in-app exercises need Linux or WSL 2.

Install, patch and upgrade place the verified engine outside the project and print its absolute path and SHA-256. Project installs use `~/.nitm/engines/`; global OpenCode installs use `~/.config/opencode/nitm/engines/`. Each version, target and digest has its own directory. In the examples, substitute that verified path for `nitm` (`nitm.exe` on Windows). Setup leaves `PATH` unchanged.

Automatic installation requires hard links so setup can publish a verified executable without overwriting an existing file. On Linux and macOS, your home and the directories down to the engine must belong to you and deny group and public writes. For a fresh global install, use a private umask such as `077` before running OpenCode or the installer. If setup reports an unsafe path or digest mismatch, inspect the reported location before retrying. Setup leaves conflicting files and permissions intact.

`nitm-ai-assisted-dev-toolkit engine verify` reports the packaged artifact and digest. Use `engine run -- roadmap validate` for a single invocation or `engine extract --dest /absolute/operator/bin` for an additional standalone copy. Choose an existing operator-controlled directory outside the project. Extraction refuses to overwrite files. Verify the reported digest before reuse.

In a terminal, `npx nitm-ai-assisted-dev-toolkit upgrade 7.0.0` is all you need: it previews, asks, and then offers the optional steps (see [Guided setup](#guided-setup)). To review without a terminal, preview `npx nitm-ai-assisted-dev-toolkit upgrade 7.0.0 --dry-run`, then apply with `npx nitm-ai-assisted-dev-toolkit upgrade 7.0.0 --expect '<review-token>'` (`--expect` needs the exact version). It works from any release before 7.0.0 and never takes a project back to an older one.

To upgrade a project from any release before 7.0.0, or a global OpenCode install (global installs exist from 6.0.0), back up custom settings and run `npx nitm-ai-assisted-dev-toolkit@7.0.0 patch --dry-run` from the project root (or from a clean directory for a global-only upgrade). Read the plan, then run the same command with `--expect <token>` in place of `--dry-run`. It updates or removes exact copies from published releases before 7.0.0, keeps customized files, and leaves `~/.local/state/nitm-ai-dev-toolkit` untouched. If interrupted, use the same flags to get a fresh recovery token. Earlier releases upgrade directly.

Old Factory jobs aren't converted or resumed; they stay in `factory/jobs/` and `factory/archive/`. Your agent then runs `upgrade-review`, which merges the kept files into drafts outside the project and prints one short summary; nothing is written before your one approval (git required). If `.nitm/UPGRADE-REVIEW.md` lists skills that stayed, your agent can offer shorter versions using the packaged `.claude/prompt-snippets/bootstrap-skill-compression.md`. Rewriting still needs your approval per skill. To undo OpenCode command changes, run `npx nitm-ai-assisted-dev-toolkit undo-config <backup-directory> --dry-run`, review the output, then repeat with `--expect <token>`. An unchanged config gets its original bytes back; an edited one keeps your edits and loses only the exact toolkit command entries. For other files, follow `restore.json` in the printed backup directory. Reconcile external actions with their provider before retrying.

For manual copies, obtain the matching release bundle and its independently reviewed manifest SHA-256. Verify `bin/nitm-engine/manifest.json` against that digest, then check the selected file's SHA-256 against its manifest entry. Install that verified file as `nitm` (`nitm.exe` on Windows) in an operator-controlled directory. Use its absolute path. Stop if verification fails or the file changes. Never trust a digest supplied by the target project.

The installer sets up one root roadmap for the whole repository. Bootstrap resolves outstanding steps from the installer report. Edit `docs/roadmap.json`; writable sessions refresh missing or verifiably stale `docs/roadmap.md` automatically. Preserve conflicting Markdown for review. `nitm roadmap validate` checks without writing. Use `nitm roadmap status` to see pending work. Bootstrap can read through a configured, authorized CLI or MCP adapter; `nitm tracker preview` compares the resulting snapshot offline. The tracker owns native hierarchy and operational status. The roadmap owns initiative links. Keep unmatched supplied features pending for later reconciliation without holding up authorized delivery.

Use `nitm tracker sync --local` to save pending features in private state and compare a supplied snapshot offline. It leaves the roadmap, tracker and unresolved associations unchanged. See [tracker input examples](internal/engine/tracker.md#local-sync-and-preview-inputs) for the JSON format and GitHub Issues and milestones support.

Standalone `nitm tracker sync` refuses with exit 4. In protected CI, `nitm host tracker preview` discovers work read-only and `nitm host tracker sync` reconciles authorized changes. `nitm host ci validate` checks a continuation request and `nitm host ci resume` runs authorized actions. The operator supplies a checksum-pinned external command, protected records and private persistent state. The package includes the adapter only.

See [target CI continuation](src/repo/docs/guides/ci-continuation.md) for protected hosts, retries and exit codes. The standalone CLI never approves work; it publishes an approved job only with the consent described under Remote publication in Factory. Keep native compaction enabled.

## Repository Structure

```
/
├── src/
│   ├── repo/           # Templates for single repositories
│   │   ├── .codex/     # Optional native Codex config (comment-only)
│   │   ├── .cursor/    # Cursor IDE configuration
│   │   │   ├── agents/ # Custom agent templates (subagents)
│   │   │   ├── rules/  # IDE behavior rules
│   │   │   ├── commands/ # Custom AI commands
│   │   │   ├── skills/ # Additional skills (README placeholder)
│   │   │   └── mcp.json # MCP server configuration template
│   │   ├── .github/    # GitHub Copilot instructions
│   │   │   ├── agents/ # Custom agent templates (subagents)
│   │   │   ├── instructions/ # Context instructions
│   │   │   ├── prompts/ # Reusable prompts
│   │   │   └── skills/ # Additional skills (README placeholder)
│   │   ├── .agents/    # Pre-installed universal skills
│   │   │   ├── rules/  # Agent behavior rules (ponytail, etc.)
│   │   │   └── skills/ # Bundled skills (TDD, debugging, etc.)
│   │   ├── docs/       # Documentation structure templates
│   │   ├── factory/    # Opt-in factory pipeline (README, .gitignore)
│   │   ├── templates/  # Reusable document templates
│   │   ├── AGENTS.md   # AI agent context template
│   │   └── README.md   # Project README template
│   │
│   └── monorepo/       # Templates for monorepos
│       ├── .codex/     # Optional native Codex config (comment-only)
│       ├── .cursor/    # Root-level Cursor config
│       │   ├── agents/ # Custom agent templates (subagents)
│       │   ├── rules/  # IDE behavior rules
│       │   ├── commands/ # Custom AI commands
│       │   ├── skills/ # Additional skills (README placeholder)
│       │   └── mcp.json # MCP server configuration template
│       ├── .github/    # Root-level GitHub config
│       │   ├── agents/ # Custom agent templates (subagents)
│       │   ├── instructions/ # Context instructions
│       │   ├── prompts/ # Reusable prompts
│       │   └── skills/ # Additional skills (README placeholder)
│       ├── .agents/    # Pre-installed universal skills
│       │   ├── rules/  # Agent behavior rules (ponytail, etc.)
│       │   └── skills/ # Bundled skills (TDD, debugging, etc.)
│       ├── apps/       # App-specific templates
│       ├── packages/   # Package-specific templates
│       ├── docs/       # Documentation structure templates
│       ├── factory/    # Opt-in factory pipeline (README, .gitignore)
│       ├── templates/  # Reusable document templates
│       └── AGENTS.md   # Monorepo agent context
│
├── .cursor/            # This toolkit's own Cursor config
├── .github/            # This toolkit's own GitHub config
├── .opencode/          # This toolkit's own OpenCode config
│   └── plugins/        # Other local OpenCode plugins (Ponytail is installed globally)
├── hooks/              # Claude Code / Copilot activation hooks (ponytail, etc.)
└── AGENTS.md           # This toolkit's agent context
```

## Usage

### For Single Repositories

**Step 1: Copy the templates**

```bash
cp -r src/repo/.cursor /path/to/your/project/
cp -r src/repo/.github /path/to/your/project/
cp -r src/repo/.agents /path/to/your/project/
cp -r src/repo/.claude /path/to/your/project/ # Shared snippet sources
cp -r src/repo/.codex /path/to/your/project/  # Optional Codex config
cp src/repo/AGENTS.md /path/to/your/project/
```

The `.agents/skills/` folder contains pre-installed universal skills that are ready to use immediately (see [Bundled Universal Skills](#bundled-universal-skills)).

**Step 2: Run the Bootstrap Command**

Open your project in Cursor IDE or VS Code with GitHub Copilot, then run:

- **Cursor IDE**: Use the `/nitm-bootstrap` command
- **GitHub Copilot**: Use the `nitm-bootstrap.prompt.md` prompt (`/nitm:bootstrap`)
- **Codex**: Ask it to read and follow `.claude/prompt-snippets/bootstrap.md` as a task document (manual copies have no `.nitm/BOOTSTRAP.md`). In Codex you can also type `$nitm-bootstrap`.

The bootstrap process will:

1. Analyze your project's structure, dependencies, and configuration files
2. Infer template variables (framework, language, package manager, etc.)
3. Prompt you for any values it couldn't detect
4. Automatically update all `{{PLACEHOLDER}}` values in your AI instruction files

`bootstrap.md` is a short procedure. Its routing table says which other `bootstrap-*.md` file to read and when, so keep the complete set of `bootstrap*.md` files from the same release together.

**Step 3: Review and Customize**

After bootstrapping, review the generated files and add any project-specific patterns to `AGENTS.md`.

### For Monorepos

**Step 1: Copy the templates**

```bash
cp -r src/monorepo/.cursor /path/to/your/project/
cp -r src/monorepo/.github /path/to/your/project/
cp -r src/monorepo/.agents /path/to/your/project/
cp -r src/monorepo/.claude /path/to/your/project/ # Shared snippet sources
cp -r src/monorepo/.codex /path/to/your/project/  # Optional Codex config
cp src/monorepo/AGENTS.md /path/to/your/project/
# Optionally copy app/package templates
cp -r src/monorepo/apps/app-template /path/to/your/project/apps/
cp -r src/monorepo/packages/package-template /path/to/your/project/packages/
```

The `.agents/skills/` folder contains pre-installed universal skills that are ready to use immediately (see [Bundled Universal Skills](#bundled-universal-skills)).

**Step 2: Run the Bootstrap Command**

Open your project in Cursor IDE or VS Code with GitHub Copilot, then run:

- **Cursor IDE**: Use the `/nitm-bootstrap` command
- **GitHub Copilot**: Use the `nitm-bootstrap.prompt.md` prompt (`/nitm:bootstrap`)
- **Codex**: Ask it to read and follow `.claude/prompt-snippets/bootstrap.md` as a task document (manual copies have no `.nitm/BOOTSTRAP.md`). In Codex you can also type `$nitm-bootstrap`.

The bootstrap process will:

1. Analyze your monorepo workspace, including all apps and packages
2. Detect frameworks, ports, and deployment platforms for each app
3. Infer package scopes and descriptions
4. Prompt you for any missing information
5. Create `AGENTS.md` files for each app with framework-specific patterns
6. Update all `{{PLACEHOLDER}}` values throughout the monorepo

**Step 3: Review and Customize**

After bootstrapping:

- Review root `AGENTS.md` for overall project context
- Check each `apps/*/AGENTS.md` for app-specific patterns
- Add any custom conventions or patterns unique to your project

## CLI (npx)

Scaffold AI agent config into any repo, then hand off to your AI agent to finish setup (replace `{{PLACEHOLDER}}`s, calibrate native instructions). The CLI scaffolds config for **all** supported harnesses (Claude Code, GitHub Copilot, Cursor, OpenCode, Codex) by default, so you normally don't need `--env`. Scaffolding does not prove a harness is installed or active: bootstrap uses actual runtime information or asks which harnesses you use. `install` aborts if files already exist — use `--force` to overwrite, or `patch` to add missing files and update files you never changed.

```bash
# Scaffold AI config into the current repo (auto-detects repo vs monorepo)
# Aborts if files already exist — use --force to overwrite, or `patch` to add missing
npx nitm-ai-assisted-dev-toolkit install

# Force a template type
npx nitm-ai-assisted-dev-toolkit install --monorepo
npx nitm-ai-assisted-dev-toolkit install --repo

# Optional: scaffold only one harness (e.g. you only use Cursor)
npx nitm-ai-assisted-dev-toolkit install --env cursor
npx nitm-ai-assisted-dev-toolkit install --env codex

# Print the relevance plan, then add files that apply and update unchanged ones (edited files are kept)
npx nitm-ai-assisted-dev-toolkit patch

# Remove toolkit files this project doesn't need: preview, then confirm (or name topics, such as prisma)
npx nitm-ai-assisted-dev-toolkit remove-unneeded --dry-run
npx nitm-ai-assisted-dev-toolkit remove-unneeded

# Inspect the install (read-only): missing files, retired paths, files that do not apply, placeholders
npx nitm-ai-assisted-dev-toolkit doctor

# Upgrade to the latest published version: applies the same plan as patch, keeps your edits
npx nitm-ai-assisted-dev-toolkit upgrade

# Also runs `install --force`, which overwrites locally changed files with the latest templates.
# `patch` keeps customized or ownership-unknown files, including `.nitm/BOOTSTRAP.md`; it adds a missing handoff and refreshes only a toolkit-owned, unchanged one.
npx nitm-ai-assisted-dev-toolkit upgrade --force

# Preview install/patch/upgrade without writing (exits 1 on conflicts)
npx nitm-ai-assisted-dev-toolkit patch --dry-run

# Pin one release for an exact-path preview and apply (7.0.0 is illustrative)
npx nitm-ai-assisted-dev-toolkit@7.0.0 patch --monorepo --skip-path .nitm/BOOTSTRAP.md --dry-run
# After reviewing the printed write set, use its token; same release, layout, and omissions:
npx nitm-ai-assisted-dev-toolkit@7.0.0 patch --monorepo --skip-path .nitm/BOOTSTRAP.md --expect '<paste-64-hex-review-token-here>'

# Limit to some harnesses or features (saved to .nitm/toolkit.json; --exclude "" clears it)
npx nitm-ai-assisted-dev-toolkit patch --exclude copilot,cursor
npx nitm-ai-assisted-dev-toolkit patch --only claude,gh-cli

# Pin an exact version (resolved and printed before anything runs)
npx nitm-ai-assisted-dev-toolkit upgrade 7.0.0
npx nitm-ai-assisted-dev-toolkit upgrade nitm-ai-assisted-dev-toolkit@7.0.0
npx nitm-ai-assisted-dev-toolkit upgrade --version 7.0.0 --dry-run

# Scaffold the oh-my-opencode-slim starter (delegates to `npx nitm-opencode-starter install`)
npx nitm-ai-assisted-dev-toolkit omo-slim-starter install
```

- **`--dry-run`** (install, patch, upgrade) lists the proposed writes, omissions, conflicts, and metadata writes, and writes nothing. Patch also prints a review token. Plain patch detects all conflicts before writing. Apply with the same pinned source and flags, removing `--dry-run` and adding `--expect <token>`. A changed target or protected state stops apply without writes and requires a fresh preview and review. `upgrade --dry-run` uses the pinned release's own dry run.
- **Roadmap conflicts:** `patch` (also used by normal `upgrade`) leaves the roadmap untouched and exits 0 on an otherwise successful preview or apply. Apply the reviewed patch with `--expect <token>`, then run bootstrap to decide what to keep. Failed writes, other roadmap errors and refused tokens still exit non-zero. The standalone `roadmap` command still exits 3 on a conflict.
- **`remove-unneeded [topic…] [--dry-run | --expect <token>]`** deletes toolkit files for things this project doesn't use (Prisma, Playwright, another issue tracker and so on). Only files identical to this release's templates go; an edited, linked or added file keeps its whole skill or rule. It asks first, needs `--expect <token>` without a terminal, and stages and commits nothing. Close files you're editing before removing them: a save at the very moment of deletion can be lost.
- **`--skip-path <literal-repo-relative-file-or-directory>`** (patch) may be repeated to omit exact files/directories for this run without changing saved category preferences. Review-token flags (`--skip-path` and `--expect`) require an exact target-version pin; unknown paths fail; protected metadata cannot be omitted, and `--skip-path` cannot be combined with `--only` or `--exclude`.
- **`--exclude` / `--only`** take comma-separated groups. Harnesses: `claude`, `codex`, `copilot`, `cursor`, `opencode`. Features: `factory`, `prisma`, `bkt-cli`, `gh-cli`, `glab-cli`, `acli`, `linear-cli`. Shared files (AGENTS.md, `docs/`, `hooks/`, shared skills and snippets) are never excluded. The selection is saved to `.nitm/toolkit.json` and used by later install, patch and doctor runs; `--exclude ""` clears it.
- **`upgrade <version>`**, **`upgrade nitm-ai-assisted-dev-toolkit@<version>`** and **`--version <version>`** pin an exact version. `latest`, dist-tags and version ranges are refused. Without a version, the latest published release is used. `upgrade` needs 7.0.0 or later and never takes a project back to an older release.
- **State files:** install, patch and upgrade write `.toolkit-version` (the installed package version), `.nitm/manifest.json` (release hashes for matching files), and `.nitm/BOOTSTRAP.md` (the handoff). When the target supports reviewed patch behavior, normal `upgrade` follows it: adds a missing handoff, refreshes a proven toolkit-owned unchanged handoff, and keeps customized or ownership-unknown handoffs. The CLI writes the version marker last among its writes after successful approved writes; skipped/customized manifest entries are preserved. A new `--only` or `--exclude` selection is saved to `.nitm/toolkit.json`; `--skip-path` does not change saved preferences.
- **Install handoff:** install generates or refreshes `.nitm/BOOTSTRAP.md`; if an existing handoff differs, install backs up that handoff under `.nitm/backups/` before replacing it. This is not a general backup of forced template writes. `upgrade --force` uses `install --force`, so it overwrites existing files; only the existing handoff has the handoff-specific backup behavior.
- **Project backups** under `.nitm/backups/` are ignored by Git using a `.gitignore` inside that directory. If older backups were already tracked, the ignore file does not untrack them. Upgrade review notes use `~` for paths in your home directory.

Project installs end with a bootstrap prompt; it asks the agent to read and follow `.nitm/BOOTSTRAP.md`. Each harness can also run the toolkit bootstrap command: `/nitm:bootstrap` in Claude Code, OpenCode and Copilot, `/nitm-bootstrap` in Cursor, `$nitm-bootstrap` in Codex. Use `doctor` to verify the result.

### Guided setup

In a terminal, `install`, `patch` and `upgrade` guide you:

1. They show what would change and ask `Apply these changes? [y/N]`. A no writes nothing. If files change while you decide, nothing is written.
2. They offer the steps that aren't set up yet, one question each:

| Question | Default | Yes does |
| --- | --- | --- |
| Setup plugin, and hooks where they work (OpenCode) | yes | registers the plugin for OpenCode and Claude Code in this project (answer `all` for all your projects) and sets `"hooks": true`; `hooks off` turns them off. Saved `"hooks": false` stays off. Codex has no project scope and is asked separately (default no) |
| Automatic pull requests (Factory, with a GitHub, GitLab or Bitbucket Cloud remote) | no | sets `MERGE_MODE` to `push-mr` and records your `factory auto-pr on` consent, or says what is still missing. Nothing is pushed or merged |
| Retro reports (Factory) | no | sets `RETRO` to `on` in `factory/README.md` |
| Factory panel (missing or out of date in OpenChamber) | yes | builds the zip; use the link in OpenChamber chat or add the zip under Settings > Extensions |

3. They list what is left for you. Project installs end with a bootstrap prompt.

In a terminal the engine and backup lines are short; `--verbose` adds paths, digests and restore steps. Runs without a terminal print them as before.

A no is never saved: run the command again to apply any step. Closed input or Ctrl+C is never a yes, and a failed step does not undo the others.

`--apply` (or `-y`) applies at once without preview or questions; so does a run without a terminal. Neither adds an optional step unless you name it with its flag. `--dry-run` and `--expect <token>` work as before.

If the version you are running is not on npm (a package installed from a local file), the installer offers that folder instead: as the project's OpenCode plugin entry (don't commit it), and to Claude Code as a marketplace at `local` scope (`.claude/settings.local.json`), loaded straight from the folder. Both work only on your computer while the folder stays; `patch --setup-plugin none` removes what the installer added.

### Undoing an upgrade

An upgrade prints the path of its restorable backup. The backup is kept until you delete it. With `--verbose`, the upgrade prints these steps too.

With no installer running, use `restore.json` in the backup folder:

- For entries with `"commands"`, run `npx nitm-ai-assisted-dev-toolkit undo-config <backup-directory>` to preview, then repeat it with `--expect <token>`. Do not copy over an edited config.
- For other files and `state.json`, leave entries already matching `"before"` alone.
- For entries matching `"after"`, copy the saved `project/`, `global/` or `state.json` bytes to the recorded destination. Remove an addition only if `"before"` is null.
- For every restored or already matching file, restore its recorded `beforeMode` (ignored on Windows).
- Stop if anything matches neither hash.

Originals of files replaced by a later review or skill shortening are in the project's `.nitm/backups/`.

### Setup plugin (OpenCode, Claude Code, Codex)

The setup plugin registers a setup skill, `nitm-project-setup`, and runtime hooks, which act only in a project that has them on (see Hooks below). Prefer project scope for Claude Code. After adding it, say "Use nitm-project-setup here". Workflow skills are installed in each project. Add it with the tool's own command:

```bash
opencode plugin add nitm-ai-assisted-dev-toolkit@7.0.0

claude plugin marketplace add ninjasitm/ai-assisted-dev-toolkit
claude plugin install nitm-setup@nitm-tools

codex plugin marketplace add ninjasitm/ai-assisted-dev-toolkit
codex plugin add nitm-setup@nitm-tools
```

Or let the installer do it: `install`, `patch` and `upgrade` take `--setup-plugin project|global|none`. `global` registers it for all your projects; it is not `--mode global`, which installs the workflow content globally. In a terminal the choice is part of the preview and the one confirmation. Elsewhere, preview first and apply with the token, or add `--apply`. Adding the plugin also turns hooks on, unless the project saved them off. The token covers the whole run (release, layout, flags, target and reviewed files), not only the plugin step:

```bash
npx nitm-ai-assisted-dev-toolkit@7.0.0 patch --setup-plugin global --dry-run
npx nitm-ai-assisted-dev-toolkit@7.0.0 patch --setup-plugin global --expect '<review-token>'
```

| Tool | `global` | `project` |
| --- | --- | --- |
| OpenCode 2+ | `opencode plugin add` with the installer's exact version | the same entry in the project's OpenCode config |
| Claude Code | the two commands above, user scope | the same commands with `--scope project` |
| Codex | the two commands above | skipped: Codex installs plugins per user only; the global command is printed |

- It applies to each selected tool whose CLI is installed, and reports each one. One failing does not undo setup or the others.
- Project registrations are shared with teammates if the files are committed. It also gives them the hooks, if the project has those on.
- `.nitm/toolkit.json` may be committed, so it records only the project choice and project registrations. A registration for all your projects is read from the tool itself. The toolkit never removes it: `none` and a switch to `project` report it and print the command to run.
- `none` removes only what this project added. A switch from `project` to `global` removes the project registration first. Marketplaces stay configured. Without the flag nothing is registered or removed; `doctor` reports the current state.
- `patch` and `upgrade` move the project's own recorded OpenCode entry to the new version only when you confirm it: answer yes in a terminal, or apply the `--dry-run` token with `--expect`. Otherwise the rest of the run goes ahead and the pin stays. For an entry for all your projects they print the `opencode plugin add` command to run.
- Each file a step would write, to add or to remove, is part of the review. A symlinked global config is followed for every tool: the preview shows the real file, and a change to the link, the content or the file's existence stops the run. Hard-linked config files, and project config that is a link, are refused. `--skip-path` cannot be combined with a plugin step that would write the skipped file.
- A plugin step never writes a file listed in `.nitm/retired.json`, and `project` stops while the global OpenCode config cannot be read. Both stop before any write.

**Not needed:** `npx nitm-ai-assisted-dev-toolkit not-needed deploy.guide` or `design.guide` (undo with `--undo`), or the button on the Evals page, stops that setup suggestion for the project; it is saved in `.nitm/toolkit.json`.

**Placeholder examples:** Set `placeholderDocs` in `.nitm/toolkit.json` to an array of up to 100 exact project-relative file paths whose placeholders are only examples (no globs or directories); doctor lists the excluded paths.

**Hooks** (OpenCode and Claude Code) act only in a project whose `.nitm/toolkit.json` says `"hooks": true`; an explicit `false` stays off. The guided installer offers them with the plugin (default yes), and `--setup-plugin` turns them on too. `npx nitm-ai-assisted-dev-toolkit hooks on` and `hooks off` set it. `hooks status` shows it and, when hooks are on, whether the plugin is registered in Claude Code and its installed copy has the hooks; when they are off it doesn't look. To see that Claude Code really loaded them, restart it and open `/hooks`. One switch covers both tools, and both can be open on the same project. The setup plugin must be registered for them; `hooks on` prints the command if it is not. Teammates get them if `.nitm/toolkit.json` is committed. Restart the tool after a change.

| With hooks on | OpenCode | Claude Code |
| --- | --- | --- |
| A chat with a Factory job is stopped before a step its job does not allow yet: file changes, push, pull request, publish, deploy. Its subagents too | yes | yes |
| An answer given in the app reaches an idle, open chat at once | sent into the chat | the chat is woken and takes it with `nitm factory wait`; until then the app shows it as not picked up. Not in `claude -p` |
| Reminders: the job at the start of a session, docs after a commit, approvals after a Spec or Plan change | yes | yes |
| Local usage counts (only if Analytics is on) and context advice | yes | not included |

- A chat without a job is never stopped because the engine is missing, slow or broken. A chat with a job is, for those steps only. If a job step ended before its result was seen (Esc, a time-out, or No to its permission prompt), it is unclear which job the chat works on: file changes, pushes, publishing and deploys wait until `/nitm:factory start <job>`, other commands still work, and a new chat starts without a job.
- If Factory loses track of your job because two switches overlap or a second OpenCode window repeats an earlier switch for the same chat, run `/nitm:factory start <job>` again.
- The gate prevents mistakes; it is not a security boundary. It sees file tools and plainly written commands, not files a shell command writes, what a script does, or every PowerShell spelling. On Windows, the installed engine is checked by its digest only: its owner and permissions are not, so the user profile's own protection is what keeps others out.
- The hooks need the engine of the project's toolkit version, which `install` and `patch` set up for your user. In Claude Code, `nitm factory transition` must run in the foreground.
- Claude Code needs `node` on its PATH; without it each hook shows an error and nothing is checked. It starts a short `node` process for each file change, command and subagent in every project where the plugin is registered (about 25 ms with hooks off, 40 ms with hooks on), so register it per project rather than for all projects. Commands a skill runs while it loads are not checked.
- A Claude Code chat waits up to 12 hours for an answer. Pressing Esc can end the waiting: it begins again after Claude's next reply, and the next session start names a waiting answer.
- In Claude Code a call over 32 MB cannot be checked: a chat with a job is refused, any other is let through.
- If a tool's second command fails, the report lists what completed, what did not, and how to retry or undo it.
- OpenCode downloads the whole package (about 22 MB), runs only the plugin entry and never updates an exact version by itself. Claude Code and Codex install from the GitHub default branch, so their plugin version can differ from the installer's.
- Before OpenCode rewrites its global config, a private copy is kept under `~/.local/state/nitm-ai-assisted-dev-toolkit/plugin-backups/`.

### Project and global install modes

Project mode is the default; the selected `--mode project|global` is saved for later runs. Global mode requires OpenCode 2+ and OpenCode in the saved harness selection. Its only global root is `~/.config/opencode`: a different `XDG_CONFIG_HOME` is refused. It installs 33 portable skills (of 36; the other 3 are project-only) plus reusable OpenCode agents, commands and rules globally. `issue-tracker`, `logging`, and `project-documentation` stay project-local, as do project-specific settings, project rule copies and the bootstrap handoff. If the saved scope includes another harness, shared skill copies remain in the project for that harness. The default all-harness selection therefore yields little de-duplication. `--env` does not change the saved scope.

For a new global install, or to switch an existing project in either direction, preview and review first, then apply the same command and flags with its token (pin the toolkit release):

```bash
npx nitm-ai-assisted-dev-toolkit@7.0.0 install --mode global --dry-run
npx nitm-ai-assisted-dev-toolkit@7.0.0 install --mode global --expect '<review-token>'
# Existing project: use patch (or upgrade) for both preview and apply.
npx nitm-ai-assisted-dev-toolkit@7.0.0 patch --mode project --dry-run
npx nitm-ai-assisted-dev-toolkit@7.0.0 patch --mode project --expect '<review-token>'
```

Switching back leaves global content in place; there is no global remove command. Remove unwanted global content manually after review. Outside an upgrade from before 7.0.0, global-mode `patch` or `upgrade` updates global content only with `--global-update`; preview it and apply the same flags with `--expect`. Edited skills are treated as customized: review them and move project values into project context rather than replacing them silently.

When a global skill uses a project snippet or template, that project copy takes priority over its bundled input even if the project copy is older; update the project copy to use the newer guidance.

When an item is held for review, compare your edits with the incoming version and related incoming plan. Resolve contradictions with the user before applying. Use `global resolve <item> --merge <path>` with a complete approved skill directory or a settings file, or `global resolve <item> --keep-mine`. First add `--dry-run`, review the plan and token, then repeat the same choice with `--expect <token>`. Never copy customized global content into a project or hosted service.

Global writes use an exclusive lock. The toolkit rechecks against the preview before each write and keeps backups, but updates are not atomic against concurrent editors or other tools, which do not honor the lock. If interrupted, check for a running toolkit process and inspect the recovery state and backups under `~/.local/state/nitm-ai-assisted-dev-toolkit`; only when no process is running remove a stale lock manually. Run a fresh preview and review its recovery plan and new token before resuming; do not reuse the old token.

OpenCode controls resolution: see its [skills documentation](https://opencode.ai/docs/skills/) and [configuration documentation](https://opencode.ai/docs/config/). Nested sessions may use the global copy. The optional global rules loader must be approved and added by the agent; it can duplicate guidance from retained project rule copies. Delivery of global rules to the model was not live-tested; accepting the config entry does **not** prove delivery. Denied-skill hiding from the model, LSP function (the existing `lsp: true` is preserved), and live tracker, Factory and merge-review agent behavior have not been tested. Scenario walkthroughs are instruction review, not live behavior proof.

### Relevance, retirement and thin wrappers

`patch` and `upgrade` do not copy the whole template. They classify each template file against the project, print the plan with a reason for every entry, then write only what applies:

| Class          | Meaning                                                                                              | Written?                |
| -------------- | ---------------------------------------------------------------------------------------------------- | ----------------------- |
| add            | Missing, and it applies to this project                                                              | yes                     |
| update         | You never changed it since the toolkit wrote it, and the template changed                            | yes                     |
| current        | Identical to the template                                                                            | no change               |
| needs review   | Locally changed, or missing while its relevance is undecided                                         | no; never overwritten   |
| not relevant   | Does not apply: another tracker, no Playwright or Prisma setup, an empty MCP template               | no                      |
| retired        | Listed in `.nitm/retired.json`                                                                       | no                      |

Relevance comes from the project. The git `origin` host (`github.com`, `gitlab.com`, `bitbucket.org`) names the tracker, and tracker CLI skills follow it (`gh-cli`, `glab-cli`, `bkt-cli`, `acli`, `linear-cli`). A `trackers` list in `.nitm/retired.json` overrides detection (use `[]` for none, for example Linear issues on a GitHub repository). Playwright, Prisma and UI files follow the dependencies in `package.json` at the root and in `apps/*` and `packages/*`. When the tracker cannot be detected, tracker skills are held for review and not guessed.

Retire what a project does not use by recording it in `.nitm/retired.json`. Write the file by hand, after agreeing the reason:

```json
{
  "trackers": ["github"],
  "retired": [
    { "path": ".agents/skills/linear-cli", "reason": "GitHub Issues is the tracker", "date": "2026-10-27" }
  ]
}
```

A directory path retires every file under it. `install` and `patch` never re-add a retired path. Neither does `upgrade`, which runs releases from 7.0.0 only and never takes a project back to an older one. `doctor` lists a retired path as retired rather than missing. Matching is exact and case-sensitive (`AGENTS.md` is not `agents.md`). `./`, doubled and inner `/` are normalised, and paths must stay inside the project (`..` and absolute paths are refused). The CLI never writes this file. A malformed file stops the command before anything is written.

Harness wrappers (`.claude/`, `.cursor/`, `.github/`, `.opencode/`) are thin: frontmatter, a title, a link to the snippet in `.claude/*-snippets/`, at most five key points, and optionally one short summary line. Agent-dispatch tables are activation metadata. Policy lives only in the snippets. `doctor` and `patch` list wrappers that inline policy or diverge from their snippet, and propose moving the content into the snippet. They never change those wrappers.

Limits: classification uses file paths and project files only. It does not check whether a skill restates a snippet's policy, and it does not judge the wording inside a wrapper. A pinned `upgrade <version>` runs that version's `patch`, so these rules apply once that version is published.

### Native OpenCode V2

The toolkit requires **OpenCode V2 (major >=2)** for OpenCode use; **oh-my-opencode-slim >=3.0.0** requires **OpenCode >=2.0.7**. All repo/monorepo bootstrap, patch, and upgrade flows run `opencode --version` before changes, accepting an optional leading `v`. V1 must stop before OpenCode customization/migration or writing the version marker: upgrade OpenCode to V2. A missing CLI or unparseable version stops OpenCode steps and version marking until the user confirms/installs a supported version. Confirm harness use from runtime evidence or ask; scaffold directories are not proof. Other-harness-only setup is unaffected.

The external `nitm-opencode-starter` is a separate package, not automatically upgraded. Custom agents you define in oh-my-opencode-slim must set `description` as well as `orchestratorPrompt`: the orchestrator picks a specialist from its description.

With user approval, merge this reproducible registration without replacing user/global plugins:

```jsonc
{ "plugins": ["oh-my-opencode-slim@3.0.0"] }
```

The toolkit root deliberately omits `plugins` to inherit user/global registrations. Target templates leave `plugins` empty. Report inherited DCP registrations to the operator and leave them untouched. `opentmux` remains commented as V1-only. The OpenCode Ponytail plugin (`@dietrichgebert/ponytail`) is installed globally by the operator; neither the toolkit root nor the templates register it. The local `ponytail.mjs` files are removed from the toolkit root and both templates; no local API port or bridge replaces them.

For existing targets, back up and obtain approval before removing only known obsolete toolkit `.opencode/plugins/ponytail.js`, `.mjs`, or `.ts` copies. Preserve unrelated local plugins. Never add the Ponytail plugin to project config; if it is not installed globally, tell the operator to install it globally, without editing or overwriting global plugins. Native local plugins are discovered automatically. Slim's separate strict schema keeps its own `prompt`, `permission`, and `variant`: do not host-migrate plugin-owned fields. The root's no-`plugins` policy is specific to this toolkit repository, not target templates.

| Setting | Native V2 form |
| --- | --- |
| Agents | `agents`, JSON `system` (Markdown body for file agents), model `provider/model#variant` |
| Permissions | Ordered `permissions` with `action`, `resource`, `effect`; `shell`/`subagent` actions; last match wins |
| Commands | `commands`; delegated commands use `subagent` |
| Plugins | `plugins`; options use `{ "package": "…", "options": {} }` |
| Skills | Directory-path array, e.g. `[".agents/skills"]`, not Markdown globs |
| MCP | `mcp.servers`; `disabled` inverts legacy `enabled`; `timeout.catalog`/`timeout.execution` |

Follow official V2 [migration](https://opencode.ai/v2/docs/migrate-v1), [config](https://opencode.ai/v2/docs/config), [agents](https://opencode.ai/v2/docs/agents), and [plugins](https://opencode.ai/v2/docs/build/plugins) docs. The published `https://opencode.ai/config.json` schema may describe V1; it is not native V2 validation authority.

**Runtime limits:** Ambient `AGENTS.md` works. Config `instructions` entries load only when the runtime injects them (OpenChamber does; other hosts may not), so do not rely on them: write explicit "Read and follow" wrappers regardless. `@refs` are ordinary text, not automatic attachments: agents must read referenced snippets explicitly. Do not set a temperature; the current runner does not send one. Plugin/runtime integration has not been tested. Preserve `lsp: true`, but V2 currently exposes no LSP tools or diagnostics: use project lint/typecheck/compiler commands.

`--env opencode` includes minimal shared references for wrappers and AGENTS-linked standards without activating other harnesses. Merge, don't clobber: back up V1, preserve models/providers and user/global plugins, and ask before changes. Native-converted files are **incompatible with V1**. Activate on the next run/restart, then check behavior with the installed V2 runtime. `doctor` checks scaffold files/placeholders, not runtime behavior; do not substitute a V1 API/schema fetch or claim checks that were not run.

### Native Codex

- `--env codex` includes `.codex/`, `.agents/`, and shared context, plus `.github/instructions/` solely to supply the standards linked from `AGENTS.md`. The shared `.claude/rules-snippets/` standards are installed in every scope, so those standards' wrapper source content is present too. It does not install other harness command, agent, or config directories. These reference files neither establish Copilot/Claude use nor load automatically as Codex rules; other harness scopes are unchanged.
- Codex reads `AGENTS.md` and discovers `.agents/skills/*/SKILL.md` natively. Monorepos can use more-specific nested `AGENTS.md` files for app/package guidance. Linked standards are references to read as needed, not automatically loaded Claude/Copilot rules.
- The optional `.codex/config.toml` is deliberately comment-only: it preserves the user's inherited defaults. Codex loads project config only after the user explicitly trusts the project; the toolkit does not grant trust or set model/provider, approval, sandbox, security, or feature overrides.
- For manual copies without `.nitm/`, provide `.claude/prompt-snippets/bootstrap.md` to Codex directly. For incremental AI-guided merges, provide `.claude/prompt-snippets/bootstrap-patch.md` as a task document, with the complete set of `bootstrap*.md` files from the same release beside it (`bootstrap.md`'s routing table says which to read) (the guide stops if the `bootstrap.md` checklist is missing). The CLI adds missing files, update unchanged toolkit-owned files, and preserve customized or ownership-unknown handoffs and templates.
- Codex MCP configuration uses native `[mcp_servers.name]` TOML in Codex config, **not `.mcp.json`**. No MCP servers are activated by the Codex template. Configure only user-approved servers using the native docs; do not copy credentials or activate other harness hooks automatically.
- Existing `.claude/agents/`, `.github/agents/`, and `.opencode/agents/` formats are tool-specific, not Codex custom agents. This toolkit does not translate their frontmatter or permissions into Codex configuration. Use only delegation capabilities actually available in your running harness.

Official Codex docs: [basic configuration](https://learn.chatgpt.com/docs/config-file/config-basic) · [configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference) · [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) · [skills](https://learn.chatgpt.com/docs/build-skills) · [MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

## Placeholder Reference

Templates use `{{PLACEHOLDER}}` syntax for values you need to customize. The bootstrap command will automatically detect and fill most of these values.

### Common Placeholders

| Placeholder               | Description               | Example                                                               |
| ------------------------- | ------------------------- | --------------------------------------------------------------------- |
| `{{PROJECT_NAME}}`        | Your project name         | `my-awesome-app`                                                      |
| `{{PROJECT_DESCRIPTION}}` | Brief project description | `A web app for...`                                                    |
| `{{LANGUAGE}}`            | Primary language          | `TypeScript`, `PHP`, `C#`, `Python`, `Ruby`, `Go`, `Rust`, `Java`     |
| `{{FRAMEWORK}}`           | Primary framework         | `Next.js`, `Laravel`, `Blazor`, `Django`, `Rails`, `Spring Boot`      |
| `{{PACKAGE_MANAGER}}`     | Package manager           | `npm`, `composer`, `dotnet`, `pip`, `bundler`, `go`, `cargo`, `maven` |
| `{{FILE_EXTENSION}}`      | File extension            | `ts`, `php`, `cs`, `py`, `rb`, `go`, `rs`, `java`                     |
| `{{DEV_PORT}}`            | Development server port   | `3000`, `8000`, `5000`                                                |
| `{{DEV_PORT_FLAG}}`       | Flag or env var that sets the dev port | `--port 3000`, `PORT=3000`                                |
| `{{DEPLOY_PLATFORM}}`     | Deployment target         | `Vercel`, `AWS`, `Azure`, `Heroku`                                    |
| `{{DATABASE}}`            | Database/ORM              | `Prisma`, `Eloquent`, `EF Core`, `SQLAlchemy`, `ActiveRecord`         |
| `{{TEST_FRAMEWORK}}`      | Testing framework         | `Vitest`, `PHPUnit`, `xUnit`, `pytest`, `RSpec`, `JUnit`              |
| `{{ISSUE_TRACKER}}`       | Issue tracking system     | `Jira`, `Linear`, `GitHub Issues`                                     |
| `{{PM_URL}}`              | Issue tracker base URL    | `https://yourorg.atlassian.net`, `https://linear.app/myteam`          |
| `{{PROJECT_KEY}}`         | Project/team key          | `PROJ`, `ENG`                                                         |
| `{{PM_ISSUE_KEY}}`        | Issue key format          | `PROJ-###`, `#42`, `ENG-###`                                          |
| `{{DEFAULT_BRANCH}}`      | Default git branch        | `main`, `master`                                                      |
| `{{RUNTIME_VERSION}}`     | Runtime version           | `Node 20`, `PHP 8.3`, `.NET 8`, `Python 3.12`                         |
| `{{REPO_URL}}`            | Repository URL            | `https://github.com/org/repo`                                         |
| `{{SRC_DIR}}`             | Source directory          | `src`, `app`, `lib`                                                   |
| `{{TEST_DIR}}`            | Test directory            | `tests`, `test`, `spec`                                               |
| `{{STYLING}}`             | Styling solution          | `Tailwind`, `CSS Modules`, `SCSS`                                     |
| `{{NODE_VERSION}}`        | Node.js version           | `20`, `22`                                                            |
| `{{LICENSE_TYPE}}`        | License identifier        | `MIT`, `Apache-2.0`, `ISC`                                            |
| `{{SRC_STRUCTURE}}`       | Source folder structure   | `components/`, `lib/`, `utils/`                                       |

### Command Placeholders

| Placeholder           | Description          | Example                                             |
| --------------------- | -------------------- | --------------------------------------------------- |
| `{{INSTALL_COMMAND}}` | Install dependencies | `npm install`, `composer install`, `dotnet restore` |
| `{{SETUP_COMMAND}}`   | Install command      | `npm install`, `composer install`, `dotnet restore` |
| `{{DEV_COMMAND}}`     | Run dev server       | `npm run dev`, `php artisan serve`, `dotnet watch`  |
| `{{BUILD_COMMAND}}`   | Build for production | `npm run build`, `dotnet publish`                   |
| `{{TEST_COMMAND}}`    | Run tests            | `npm test`, `./vendor/bin/phpunit`, `dotnet test`   |
| `{{LINT_COMMAND}}`    | Run linting          | `npm run lint`, `./vendor/bin/pint`                 |
| `{{FORMAT_COMMAND}}`  | Format code          | `npm run format`, `./vendor/bin/pint`               |
| `{{CHECK_TYPES_COMMAND}}` | Type check       | `npm run type-check`, `vendor/bin/phpstan analyse`  |
| `{{TEST_COVERAGE_COMMAND}}` | Tests with coverage | `npm run test:coverage`, `dotnet test --collect`    |
| `{{E2E_COMMAND}}`     | End-to-end tests     | `npx playwright test`, `npm run test:e2e`           |

### Monorepo-Specific Placeholders

| Placeholder                 | Description                | Example                                                 |
| --------------------------- | -------------------------- | ------------------------------------------------------- |
| `{{APP_NAME_1}}`            | First app name             | `web`, `frontend`                                       |
| `{{APP_NAME_2}}`            | Second app name            | `api`, `server`                                         |
| `{{APP_1_DESCRIPTION}}`     | First app description      | `Web frontend`                                          |
| `{{APP_2_DESCRIPTION}}`     | Second app description     | `API server`                                            |
| `{{APP_1_FRAMEWORK}}`       | First app framework        | `Next.js`, `Vue`                                        |
| `{{APP_2_FRAMEWORK}}`       | Second app framework       | `Express`, `Hono`                                       |
| `{{APP_1_DEV_PORT}}`        | First app dev port         | `3000`                                                  |
| `{{APP_2_DEV_PORT}}`        | Second app dev port        | `8787`                                                  |
| `{{PACKAGE_NAME_1}}`        | First package name         | `ui`, `shared`                                          |
| `{{PACKAGE_NAME_2}}`        | Second package name        | `utils`, `types`                                        |
| `{{PACKAGE_1_DESCRIPTION}}` | First package description  | `Shared UI components`                                  |
| `{{PACKAGE_2_DESCRIPTION}}` | Second package description | `Utility functions`                                     |
| `{{BUILD_SYSTEM}}`          | Monorepo build tool        | `Turborepo`, `Nx`, `MSBuild`, `Gradle`, `Cargo`         |
| `{{MONOREPO_CONFIG}}`       | Config file name           | `turbo.json`, `nx.json`, `*.sln`, `settings.gradle.kts` |
| `{{APP_DIR}}`               | Apps directory             | `apps`, `src`, `services`, `Modules`                    |
| `{{PACKAGES_DIR}}`          | Packages directory         | `packages`, `libs`, `internal`, `pkg`                   |
| `{{PACKAGE_SCOPE}}`         | Package scope/namespace    | `@my-org`, `MyCompany`, `my_package`                    |
| `{{DOCS_APP}}`              | Docs app name              | `docs`, `documentation`, `storybook`                    |
| `{{DOCS_CONTENT_DIR}}`      | Docs app content path      | `content/docs/`, `pages/`, `src/content/`               |
| `{{APP_3}}`                 | Third app name             | `web`, `marketing`, `landing`                           |
| `{{PROJECT_STRUCTURE}}`     | Full project structure     | (Generated tree diagram)                                |

### Factory Placeholders

Used by the opt-in factory (`.agents/skills/factory/SKILL.md` and `.agents/skills/factory/roles/*.md`).

| Placeholder                 | Description                                                                                 | Example                  |
| --------------------------- | ------------------------------------------------------------------------------------------- | ------------------------ |
| `{{DEFAULT_BRANCH}}`        | Branch factory jobs start from and merge into                                               | `main`, `master`         |
| `{{FACTORY_PORT_BASE}}`     | Base dev-server port. Job `n` uses `base + 10n` for the builder, `+1` for ux, and `+2` for ui | `5100`                   |
| `{{APPROVAL_MODE}}`         | `human` stops at `awaiting-human`; `auto` requests publication within existing grants | `human`, `auto`          |
| `{{FACTORY_REVIEW_LENSES}}` | Review lenses to run. `ux` and `ui` need browser tooling                                    | `code, security`         |
| `{{FACTORY_FEATURE_PATHS}}` | Comma-separated feature documentation paths; repo default is `docs/features`, monorepo default is `apps/*/docs/features, docs/features` | `docs/features` |
| `{{MERGE_MODE}}`            | `local` merges locally (default); `push-mr` pushes and opens a merge request                | `local`, `push-mr`       |
| `{{PREVIEW_MERGE}}`         | Local preview settings (JSON): `enabled`, `stack`, `deployCommand`, `deployAgent`, `healthChecks`. `stack` is `null` or `{name, url}`; locality is validated against `url`. Toolkit default `enabled: true` with `stack: null` stays inactive until a local `stack` and a `deployCommand` or `deployAgent` are set. Active only under `local`; off under `push-mr` | `{"enabled": true, "stack": {"name": "dev", "url": "http://localhost:3000"}, "deployCommand": "make deploy-local", "deployAgent": null, "healthChecks": []}` |

## Supported Ecosystems

The bootstrap command supports the following language ecosystems:

| Ecosystem                 | Config Files                         | Frameworks                                                | Monorepo Build Systems          |
| ------------------------- | ------------------------------------ | --------------------------------------------------------- | ------------------------------- |
| **JavaScript/TypeScript** | `package.json`, `tsconfig.json`      | Next.js, Nuxt, React, Vue, Angular, Express, Hono, NestJS | Turborepo, Nx, Lerna, Yarn/pnpm |
| **PHP**                   | `composer.json`, `artisan`           | Laravel, Symfony, CodeIgniter, Slim                       | Laravel Modules, Symfony Flex   |
| **.NET (C#/F#)**          | `*.csproj`, `*.sln`                  | Blazor, ASP.NET Core, MAUI, WPF                           | MSBuild, dotnet CLI             |
| **Python**                | `pyproject.toml`, `requirements.txt` | Django, Flask, FastAPI, Starlette                         | uv, Poetry, Hatch, PDM          |
| **Ruby**                  | `Gemfile`, `*.gemspec`               | Rails, Sinatra, Hanami                                    | Packwerk (Shopify)              |
| **Go**                    | `go.mod`, `go.work`                  | Gin, Echo, Fiber, Chi                                     | Go Workspaces                   |
| **Rust**                  | `Cargo.toml`                         | Actix, Axum, Rocket, Warp                                 | Cargo Workspaces                |
| **Java/Kotlin**           | `pom.xml`, `build.gradle.kts`        | Spring Boot, Quarkus, Micronaut                           | Gradle multi-project, Maven     |

## File Descriptions

| Path (in `src/repo/` and `src/monorepo/`) | Contents |
| --- | --- |
| `AGENTS.md` | Primary agent context: overview, structure, standards, patterns, testing |
| `.cursor/rules/*.mdc`, `.github/instructions/*.instructions.md` | Behavior rules: conduct, coding standards, testing, logging, version control, subagent workflow, documentation and more |
| `.claude/commands/nitm/*.md`, `.cursor/commands/nitm-*.md`, `.github/prompts/nitm-*.prompt.md`, `.codex/skills/nitm-*/` | Workflows: `/nitm:bootstrap` (**start here**; Cursor `/nitm-bootstrap`, Codex `$nitm-bootstrap`), specify, plan, tasks, implement, review, commit, release notes and more |
| `.github/agents/`, `.cursor/agents/`, `.claude/agents/`, `.opencode/agents/` | [Custom agents](#custom-agents--subagents) |
| `docs/` | `features/` (spec and plan per feature), `fixes/` (monthly logs, folders for complex fixes), `architecture/` (ADRs), `api/` |
| `templates/` | Documentation templates |
| `DEPLOY.md` | How the project deploys, per environment: what merging deploys, the approvals, and proof of a deploy. Agents read it before any deploy. If it is missing or incomplete, they offer to set it up, and you decide whether to deploy without it. |
| `DESIGN.md` | Optional design notes for a project with a UI. It belongs to the project and is not shipped; bootstrap can offer to write one from existing docs. |

Simple fixes go in the monthly log `docs/fixes/{YYYY-MM}.md`; complex (multi-file or architectural) fixes get a folder with `spec.md` and `plan.md`. In monorepos, app-specific docs live in `apps/{app}/docs/` and root `docs/` holds only monorepo-wide concerns. See [documentation.instructions.md](src/repo/.github/instructions/documentation.instructions.md) ([monorepo](src/monorepo/.github/instructions/documentation.instructions.md)).

## Custom Agents & Subagents

A coordinator agent delegates subtasks to worker agents, each with isolated context and its own tools. Describe the task ("Use the Feature Builder to implement user authentication") and the coordinator decides when to delegate. Docs: [VS Code Subagents](https://code.visualstudio.com/docs/copilot/agents/subagents) · [Cursor Subagents](https://cursor.com/docs/subagents)

### Included Agents

| Agent | Type | Purpose |
| --- | --- | --- |
| **Feature Builder** | Coordinator | Research → plan → implement → review → document → verify |
| **TDD** | Coordinator | Red → Green → Refactor |
| **Planner** | Worker | Break features into tasks |
| **Implementer** | Worker | Write production code with TDD |
| **Reviewer** | Worker | Correctness, quality, security, architecture and test review |
| **Researcher** | Worker | Read-only codebase analysis |
| **Red**, **Green**, **Refactor** | Workers | Write failing tests; minimal passing code; improve while green |
| **Admin Portal** | Domain | Admin portals, RBAC, dashboards, reporting |
| **API Specialist** | Domain | API architecture and documentation |
| **Backend Architect** | Domain | APIs, databases, server architecture |
| **Documenter** | Domain | Codebase analysis and documentation |
| **Frontend Developer** | Domain | UI components and frontend performance |

Coordinators delegate substantial work by default and dispatch ready, independent tasks in parallel batches with exclusive writer scopes (unknown write scopes run serially). They reconcile results before dependent work and report complete, waiting or blocked with the next action. Edits invalidate affected checks and review evidence; acceptance needs current evidence, independent approval and project-defined checks on the final tree. These gates are instructions, not runtime enforcement. Background continuation depends on the host and cannot recover a crashed session.

### Creating Custom Agents

Each role's instructions live in `.claude/agents-snippets/<name>.md`; the per-tool agent files point to them. For your own agent, add a file such as `.github/agents/doc-writer.agent.md`:

```markdown
---
name: Doc Writer # required
description: "Write and update project documentation." # required; how the agent is discovered
tools: ["read", "search", "edit"] # default: all
agents: [] # which subagents it may invoke; default: any
user-invocable: true # show in the agents dropdown; false = subagent only
---

Instructions...
```

Optional keys: `disable-model-invocation` (block use as a subagent) and `model`. Nested subagents are off in VS Code unless `chat.subagents.allowInvocationsFromSubagents` is set; Cursor allows them to a maximum depth.

## Factory (opt-in, v7)

An opt-in pipeline for feature-sized work: intake → spec → plan → build → review → approve → merge. It runs alongside Feature Builder and TDD, nothing runs until you invoke `/nitm:factory`, and quick fixes stay direct. Codex runs the role briefs in `.agents/skills/factory/roles/` directly; the other harnesses use the native `planner`, builder and `reviewer` agents.

The installer copies `factory/` into your project. The **[Factory README](src/repo/factory/README.md)** (monorepo copy in `src/monorepo/factory/`) is the reference for setup, commands, routing, settings, merge modes, local preview, QA and publication.

Job details show the due date, type, priority, parent and follow-up when present, ticket, estimate, dates, and time in each stage. The estimate includes waits; time taken runs from job start to finish.

| Command | What it does |
| --- | --- |
| `/nitm:factory <feature request>` | Assess the outcome, resolve blocking uncertainty and confirm the route |
| `/nitm:factory start <KEY \| slug \| job-id>` | Start or resume a feature's job; `--in-place` for a new job |
| `/nitm:factory approve`, `rework`, `status`, `watch`, `archive`, `prune` | See [Invocations](src/repo/factory/README.md#invocations) |

What it guarantees:

- **Gates.** Spec (on the spec route) and plan need your confirmation in every mode. A small, clearly defined new job may take the [plan-only route](src/repo/factory/README.md#spec-route). Supplied-only tasks and bounded fixes leave Factory at intake.
- **Goal-fit checks and reviews.** An independent read-only Oracle or reviewer checks the spec (**A**) and plan (**B**) before approval; Plan goal-fit check (B) covers a written execution plan or a multi-task plan. A reviewer checks the proposed approach before implementation (**C**) and the result after the build (**D**); **R** classifies rework notes. Only an explicit `PASS` releases the next step, a reviewer finding alone never adds scope, and a single session switching roles cannot satisfy independent review.
- **Optional reports.** `--retro` runs only after the operator's explicit acceptance is recorded, never after an approver decision; `--learn` runs after a verified merge and proposes a memory entry, a small diff or no change, applied only with approval. `nitm analytics summary` reports review rounds, recurring findings, verification failures and rework (`--job <id>` to narrow); keep prompts, source and credentials out of analytics.

**Completion means implemented and tested.** Acceptance requires your explicit confirmation. A protected host may publish completed work under current scoped grants without asking again. This includes PRs, merges and deployments when authorized. Repository preferences can only narrow those grants. The following settings describe local and request-opening preferences:

- **Local merge** (`{{MERGE_MODE}}` `local`, no preview): the job merges into `{{DEFAULT_BRANCH}}` locally. Nothing is pushed.
- **Local preview** (`{{PREVIEW_MERGE}}` active): the job merges with `--no-ff` locally, is verified in a clean checkout, and is deployed to your local stack. It waits in `needs-human` (`preview`) until you answer the one QA prompt, showing the URLs, pages, steps, pass criteria, and commit. Nothing is pushed, migrated, or changed in data.
- **Remote publication** (`push-mr`): push the job branch and open a merge or pull request. A forge merge requires its own authorization and provider checks.

Under `local`, the engine refuses to push or open a request. In an interactive `push-mr` session, Factory first shows the repository, reviewed commit SHA, job branch, base and proposed actions. Type `/nitm:factory approve <id>` in that session to let the agent use your existing login for one non-force push of that SHA to that branch and one pull or merge request. Factory checks for an existing request before creating one. After rework it can push a newly approved revision to the same branch.

This permission relies on harness controls and instructions. It lapses on a scope change, withdrawal, interruption or session end. A stored approval, `auto` mode or CI run cannot reuse it. It never covers a forge merge, deployment, tracker write or acceptance. If you prefer to run the commands yourself, Factory can prepare them and verify the result when you resume.

For unattended `push-mr` runs, say so in chat: your agent then runs `nitm factory auto-pr on` for the project, and approved jobs of this project are published without asking again. The agent turns it on only when you ask it to, or when you start an autonomous run.

The same job commands work from a terminal; they read `factory/jobs/*/job.json` and never touch open jobs or `docs/features/`. `archive` and `prune` act only on jobs the toolkit 7 engine recorded and name every other folder. They leave a job in place when it is, holds or sits inside another Git checkout, a link or a mounted folder. `prune` permanently deletes closed jobs, after you confirm. Close programs that have a job's files open first: what such a program writes while the file is being deleted is lost.

Files inside Factory's private store are trusted to be Factory's own; another program running as you that swaps them during an interrupted delete can have its replacement removed.

```bash
npx nitm-ai-assisted-dev-toolkit factory status [--all]        # one-shot table of open jobs (--all: closed too)
npx nitm-ai-assisted-dev-toolkit factory panel           # OpenChamber panel as a zip to add in Settings > Extensions
npx nitm-ai-assisted-dev-toolkit factory watch [--all]         # live view: ↑/↓ to select, Enter to open, q to quit
npx nitm-ai-assisted-dev-toolkit factory archive [--all] [--dry-run]   # move closed jobs to factory/archive/
npx nitm-ai-assisted-dev-toolkit factory prune [--all] [--abandoned] [--dry-run]   # list merged jobs to delete; add --yes to delete them
```

The factory's placeholders are listed under [Factory Placeholders](#factory-placeholders).

`factory panel` builds a zip on the computer running the [OpenChamber](https://openchamber.dev) server. The guided installer offers to build it when it is missing or out of date; `--apply` never builds it. Use the install link in OpenChamber chat (`--link` prints one), or add the zip in Settings > Extensions > Add. Choose Reinstall for an update. OpenChamber asks you to approve full account access; undo by removing the panel under Settings > Extensions. OpenChamber keeps its own copy, so delete the zip afterwards. The panel is available on desktop and phones.

### Autonomous runs: `/nitm:autonomously`

`/nitm:autonomously` lets your agent keep working while you are away. Its instructions are in [run.md](src/repo/.agents/skills/autonomous-mode/run.md) (monorepo copy in `src/monorepo/`).

**Start a run.** Type the command with what to work on and when to stop:

- `/nitm:autonomously finish 012 and 014 until the morning`: those two jobs, until the next 08:00 local time.
- `/nitm:autonomously work for 2 hours`: default work, for two hours.
- `/nitm:autonomously`: default work, until nothing is left, 24 hours at most.

**Before you start:** a run also turns on automatic PRs where the project publishes them. They stay on after the run, for every approved job of this project. `nitm factory auto-pr off` turns them off; stopping the run does not.

The agent says the exact end time in its first message. The engine accepts only an exact time, at most seven days ahead. Typing the command is your consent for that run. A new chat does not continue a run: type the command again.

Default work, in this order: work already under way in this chat with its to-do list, open Factory jobs you did not leave stopped, then unticked tasks of plans you confirmed. It takes nothing from the tracker, the roadmap, code TODOs or review findings unless you name that source.

**Stop a run.** Type `/nitm:autonomously off`. The run ends at once, the agent removes its wake-up and reports. The run also ends by itself at its end time. `nitm factory autonomous status` shows the state at any time. Automatic PRs stay on; `nitm factory auto-pr off` turns them off.

**What it does by itself**

- Answers questions with a fresh Oracle: a separate, read-only agent that did not write the work. Each answer is recorded as Oracle's, with its reason, and shows in the app and in the end report. If Oracle says the answer needs you, the question stays open under Needs you with Oracle's advice, and other work goes on.
- Runs the normal checks, reviews and approver. No agent judges its own work.
- Opens pull requests for approved jobs, with automatic PRs turned on for the project.
- Merges an approved job's pull request when it is ready, and deploys only where you decided beforehand (see below). Merges use your existing `gh` or `glab` sign-in, with whatever that login may do; the toolkit does not narrow it. For less, sign in with a token limited to the project. Right after a merge, GitHub can take up to a minute to connect the commit to its request; the engine reports that as waiting, and the agent tries again.
- Repairs a failed deploy within limits: at most three more deploys without asking, and restoring the last healthy version first when users are affected.

**What stays yours**

- Acceptance of any work, and every human QA check ("I looked and it's right"). Oracle never answers these. Under `push-mr` the PR still opens, with those checks listed as not done.
- Merging or deploying, unless your command names it or the project's `DEPLOY.md` says `yes` for it.
- Real data, spending, accounts and secrets, releases or messages outside the tracker, and any change to your goals or scope.

**What it asks you first**

- A deploy whose environment is not set up in `DEPLOY.md`: set it up, or deploy this time without it.
- A merge or deploy you did not name, or an environment marked `never`.
- A database change that could delete data or can't be undone, a change to how an environment deploys, and another person's unreleased work reaching production.

Questions arrive in your first message or under Needs you. Answer them there. Answers given in the app reach the agent during a run: in an idle, open OpenCode or Claude Code chat with hooks on at once (see Setup plugin), elsewhere at the next check.

**Known limits**

- Consent is recorded by your agent from what you type, so another program running as you, or outside text, could record consent or a confirmation without you; branch protection on the forge is the stronger guard.
- Outside OpenCode, only the instructions enforce the deploy log. Nothing stops a deploy that skips it except the platform.
- The engine can't check which environment a command really reaches. A wrong "Starts when" line can deploy to the wrong place. Protect production on the platform: separate logins and environment approvals.
- Merging on Bitbucket is not automatic, and nothing merges through a merge queue or merge train. Those jobs open their PR, and you merge them yourself.
- The run needs this computer and its agent to stay awake. If the computer or host stops, nothing reports; `nitm factory autonomous status` shows the state later.

## Using the Factory app

The Factory app shows the feature work your agent does here. Each piece of feature work is a **job**. A job goes through these steps: Spec (what to build), Plan (how), review the approach, build, review the result, final check, and merge. At some steps it waits for you.

**Open the app.** In a terminal in your project, run `npx nitm-ai-assisted-dev-toolkit factory ui`. It prints a link that works only on this computer. No browser opens, so paste the link into one, and keep the terminal open. In OpenChamber, use the panel from `factory panel` (see above).

The app has four tabs. Analytics and Evals appear only when the server offers them.

| Tab | What it shows |
| --- | --- |
| Needs you | Decisions waiting for you |
| Jobs | Every job and its current step |
| Analytics | Counts and timings for a period |
| Evals | Setup checks, practice exercises and results |

### Needs you

Each card is one decision: a question, a Spec or Plan to confirm, work to approve, or a stopped job. Picking an option doesn't send it. Press **Send**.

The app saves your answer, and the agent picks it up on its next run. If a card says "Saved. Not picked up yet", copy `/nitm:factory start <job-id>` into your agent. In the OpenChamber panel, you can instead review the text and open chat before asking OpenChamber to send it. The host chooses the open chat when it sends; Copy remains available if no chat is open or sending fails.

**Approve** under `local` allows one thing: the agent merges that exact work into the base branch on this computer. Nothing is pushed, published or deployed. Under `push-mr`, Approve can also lead to a push and a request, but only where consent already stands (`auto-pr` on, or `/nitm:factory approve` in chat); the card says which. Neither covers a forge merge or a deploy. If the work changes while you read it, your choice is cleared.

### Jobs

Closed jobs (merged or abandoned) stay hidden until you choose **Show closed** (the eye button on a phone). Search by title or job name.

A stopped job offers two choices:

- **Try again**: the agent picks up where it stopped. No approval is skipped.
- **Leave it stopped**: nothing runs. The work and files are kept.

The **Actions** menu, beside the Jobs title, handles closed jobs:

| Action | Effect |
| --- | --- |
| Archive closed jobs | Moves them to the archive. Nothing is deleted. |
| Delete closed jobs | Permanently deletes them and their records. Can't be undone. Code and branches stay. |

Both show the list first. Skipped jobs are listed with a reason. A stopped delete is finished by running it again. It removes only entries whose path, kind and content (for folders, identity) match the confirmed list; a file replaced by a byte-identical one counts as the confirmed file. If Git doesn't answer in time, archive and delete stop and ask you to try again.

### Analytics

Analytics counts steps reached, merges, stops, answers, review rounds, findings, failed checks and rework. Records hold counts, timings and short names, not free text. It all stays on this computer.

- **When it's on:** the first install in a project turns it on and says so. Later installs, `patch` and `upgrade` never change your choice. The choice is per project, so a new project starts with it on even if you turned it off elsewhere.
- **How much it keeps:** two years, with a 64 MiB storage budget per repository. A batch that doesn't fit is dropped and its days are marked partial. Maintenance makes room by dropping the oldest days first; the report gives the first day with complete data. Two days after a day ends, token, cost and skill records are added up per job, and the exact time of each step is no longer kept.
- **Turn it off:** `npx nitm-ai-assisted-dev-toolkit engine run -- analytics off`. Nothing is counted until you select **Turn on** in Analytics or run the same command with `on`.
- **Erase it:** `npx nitm-ai-assisted-dev-toolkit engine run -- analytics erase`. This turns counting off and starts a fresh record, so earlier history no longer appears. Use **Turn on** in Analytics or the `on` command to resume. If something in the folder isn't an Analytics file, it stays: the command fails and lists it under `left`. Look at it, then erase again.

### Evals

| Tab | What it's for |
| --- | --- |
| Status | Setup checks. They read your files and change nothing. Under Not needed here, **Remove** deletes unedited toolkit files you don't need, after asking. |
| Exercises | Practice tasks by level on Linux or WSL 2. Use your own API key. The chosen paid model costs money. |
| Results | Earlier setup checks and exercise runs. |

A setup check shows whether your files look set up correctly. It doesn't test whether your agent follows the rules. You can copy a fix prompt, or review and send it to a chat from the panel; your agent proposes the change for you to review.

**Problems?** Report them at https://github.com/ninjasitm/ai-assisted-dev-toolkit/issues

## AI Agent Skills

Skills use the [Agent Skills](https://agentskills.io/home) format: a folder with `SKILL.md` (plus optional `scripts/`, `references/`, `assets/`). Agents see each skill's name and description and load the rest only when a task matches.

### Skill Trust and Integrity

External skills are source candidates, not vetted recommendations or certified-safe content. Before use, inspect the exact revision of `SKILL.md` and every referenced/helper/resource file as inert data. Look for prompt injection, unsafe commands or code, credential access/disclosure, outbound data, hidden content, and safeguard bypasses. Never execute an unreviewed skill. Reject suspicious or unreviewable content, get an independent review, and obtain explicit approval before adding the exact reviewed bytes. Re-review after any change. A trusted local review can be reused only for identical bytes. Preserve existing user skills; do not install dependencies or set up worktrees while inspecting untrusted skill content.

The toolkit-bundled skills and external source candidates are distinct, but bundling or an integrity match does not certify safety or provenance. `npm run skills:check` detects drift against the reviewed inventory; it does not judge content.

Maintainers updating bundled skills should review the skill contents first, then generate and inspect a candidate inventory:

```bash
candidate="/tmp/skill-integrity-candidate-$(date +%s)-$$.json"
node bin/skill-integrity.js snapshot "$candidate"
node bin/skill-integrity.js diff "$candidate"
```

`diff` exits nonzero when it finds unapproved inventory changes. It lists added, modified, or missing file paths, not source content: inspect the actual skill-file diff (for example, `git diff -- src/repo/.agents/skills src/monorepo/.agents/skills`) and review the complete candidate inventory before approval. Copy the candidate into `bin/skill-integrity.manifest.json` only after approving the exact file changes. On initial manifest creation, there is no reviewed manifest to diff against; review the candidate contents and full inventory manually before approval. Package prepack and CLI `install`/`patch` check the packaged skill inventory automatically. Manual copies bypass those checks; run `npm run skills:check` yourself.

### Bundled Universal Skills

This toolkit includes **36 pre-installed universal skills** in the `.agents/skills/` folder. These skills are copied automatically when you set up your project and require **no additional installation**.

| Skill                              | Description                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **test-driven-development**        | TDD practices with red-green-refactor workflow. Write failing test first, then minimal code to pass. |
| **systematic-debugging**           | Structured debugging methodology and debug dispatch. Find root cause before attempting fixes—no guessing.               |
| **verification-before-completion** | Quality checks before claiming work is done. Evidence before assertions, always.                     |
| **writing-plans**                  | Creating clear implementation plans before coding.                                                   |
| **executing-plans**                | Following through on implementation plans systematically.                                            |
| **factory**                        | Opt-in spec-to-merge feature pipeline with review lenses and an approval gate.                       |
| **receiving-code-review**          | Responding constructively to review feedback.                                                        |
| **brainstorming**                  | Structured ideation and problem-solving sessions.                                                    |
| **writing-skills**                 | Creating effective SKILL.md files for custom skills.                                                 |
| **using-superpowers**              | Meta-skill for leveraging the full skill system.                                                     |
| **using-git-worktrees**            | Git worktree workflows for parallel development.                                                     |
| **dispatching-parallel-agents**    | Coordinating multiple AI agents on related tasks.                                                    |
| **subagent-driven-development**    | Breaking complex tasks into subagent-manageable chunks.                                              |
| **finishing-a-development-branch** | Completing and merging development branches cleanly.                                                 |
| **logging**                        | Structured logging standards, log levels, and observability patterns.                                |
| **project-documentation**          | README files, code comments, ADRs, and changelog best practices.                                     |
| **ponytail**                       | Forces the laziest solution that actually works — YAGNI, stdlib, native, one-line, minimum.          |
| **ponytail-audit**                 | Whole-repo audit for over-engineering. Scans entire codebase for what to delete, simplify, replace.  |
| **ponytail-debt**                  | Harvests `ponytail:` comments into a tracked debt ledger so shortcuts don't rot into neglect.        |
| **ponytail-review**                | Code review focused exclusively on over-engineering: finds what to delete in a diff.                 |
| **orient-to-recent-work**          | Build a compact mental model of recent project activity (CHANGELOG, recent commits) before any non-trivial task. Auto-loaded at session start. |
| **acli**                           | Atlassian CLI wrapper for Jira and Confluence operations from the terminal.                                               |
| **code-simplifier**                | Simplifies code for clarity without changing behavior. Use for readability and maintainability.                            |
| **autonomous-mode**                | After an approved plan, progress unblocked work and reserve human-only items for the developer.                              |
| **code-review**                    | Requests and does reviews of local changes, ranges, or PRs against requirements and project standards.                                             |
| **design-system**                  | UI-only guidance to find and follow authoritative project/app UI patterns; relevant patching and UI setup are conditional.      |
| **gh-cli**                         | GitHub CLI reference for issues, PRs, repos, and workflow management.                                                     |
| **issue-tracker**                  | Issue tracker integration patterns for Jira, Linear, and GitHub Issues.                                                   |
| **learn**                          | Opt-in post-verified-merge improvement proposals for project memory, docs/skills, or no change.                            |
| **linear-cli**                     | Linear CLI reference for issue management and project tracking.                                                           |
| **security-reviewer**              | Security-focused code review patterns for finding vulnerabilities.                                                        |
| **bkt-cli**                        | Bitbucket CLI (`bkt`) command reference for repo and monorepo templates.                                                  |
| **glab-cli**                       | GitLab CLI (`glab`) command reference for repo and monorepo templates.                                                    |
| **grill-me**                       | Clarifies blocking uncertainty before an existing approval; adds no approval gate.                                             |
| **retro**                           | Optional Factory acceptance-decision retrospective; advisory, not a gate.                                                     |
| **improve-codebase-architecture**   | Opt-in architecture scan with recommendations reported in chat; writes no files.                                               |

The toolkit-bundled skills are present after copying the templates; this does not certify safety or integrity beyond the inventory check. External candidates are separate and must pass the review and approval gate above. No mutable installer commands are needed.

The generic initial template copy may include `design-system` even in a non-UI project; relevance-based patching and UI setup are conditional on an app having a UI. The skill follows existing project and app patterns rather than introducing a root coding-standards or style-guide file. `autonomous-mode` applies after a proper plan and tasks are approved: it can continue unblocked work and seek read-only Oracle input on technical blockers, while reserving genuinely human-only work for the developer and preserving mandatory approvals.

Both Factory skills are artifact-based and advisory, with different timing: `--retro` runs only after the operator's explicit acceptance is recorded, never after an approver decision; `--learn` runs after verified merge and proposes project-local memory, a narrow documentation/skills change, or no change. Learn reads job artifacts, not raw transcripts or global memory; it requires explicit approval before edits, and later relevant jobs consult only approved project memory.

The **ponytail** skill bundle is an integrated optional skill set from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) that adds YAGNI/stdlib/native/one-line/minimum discipline to your AI agents. It includes 4 skills, 4 commands, 7 activation hooks, and ambient agent rules. OpenCode uses the author's upstream `@dietrichgebert/ponytail` package, installed globally by the operator, not a bundled local plugin. See [native setup](#native-opencode-v2); scaffolding alone does not establish activation. The Claude Code hooks in `hooks/*.json` use `${CLAUDE_PLUGIN_ROOT}` and are plugin-only: they fire only when installed through the Ponytail plugin, not from project settings.

### Adapted from Matt Pocock's skills

The following skills and patterns are adapted from [Matt Pocock's skills](https://github.com/mattpocock/skills) ([AI Hero catalog](https://www.aihero.dev/skills)), licensed under [MIT](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/LICENSE), at commit [`d653911`](https://github.com/mattpocock/skills/tree/d65391149dbb5fe76478e76fa8d5122b2aa5a70e). The existing project license is unchanged.

**Adapted skills**

- [`retro`](src/repo/.agents/skills/retro/SKILL.md) ← [engineering/retro](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/retro/SKILL.md)
- [`grill-me`](src/repo/.agents/skills/grill-me/SKILL.md) ← [productivity/grilling](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/productivity/grilling/SKILL.md)
- [`improve-codebase-architecture`](src/repo/.agents/skills/improve-codebase-architecture/SKILL.md) ← [engineering/improve-codebase-architecture](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/improve-codebase-architecture/SKILL.md) and [engineering/codebase-design](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/codebase-design/SKILL.md)

**Adapted patterns**

- [`code-review`](src/repo/.agents/skills/code-review/SKILL.md) — [engineering/code-review](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/code-review/SKILL.md) review lenses.
- [`.claude/prompt-snippets/specify.md`](src/repo/.claude/prompt-snippets/specify.md) — [engineering/to-spec](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/to-spec/SKILL.md) interface rule.
- [`.claude/prompt-snippets/assign-tasks.md`](src/repo/.claude/prompt-snippets/assign-tasks.md) — [engineering/to-tickets](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/to-tickets/SKILL.md) preview pattern.
- [`.agents/skills/factory/SKILL.md`](src/repo/.agents/skills/factory/SKILL.md): [engineering/pr](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/pr/SKILL.md) informs Factory PR template priority, evidence, blast radius, and rollback guidance.
- [Factory](#factory-opt-in-v7), [specify](src/repo/.claude/prompt-snippets/specify.md), and [plan](src/repo/.claude/prompt-snippets/plan.md): [engineering/prototype](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/prototype/SKILL.md) supports a disposable prototype only when a runnable question blocks the spec or plan.
- [Factory](#factory-opt-in-v7), [specify](src/repo/.claude/prompt-snippets/specify.md), and [plan](src/repo/.claude/prompt-snippets/plan.md): [engineering/domain-modeling](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/domain-modeling/SKILL.md) helps when domain terms block requirements.
- [Factory](#factory-opt-in-v7): [productivity/handoff](https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/productivity/handoff/SKILL.md) informs real cross-person or cross-tool transfer, not routine resume.

### Adding Skills to Your Project

For an external skill, identify the source repository and exact revision as a candidate, then follow [Skill Trust and Integrity](#skill-trust-and-integrity). Do not use mutable installer commands as approval. Create custom skills in private staging and place only exact reviewed bytes into a discoverable directory after approval.

Bundled skills live in `.agents/skills/`; harness-specific ones you approve go in that harness's directory (such as `.cursor/skills/` or `.github/skills/`), one folder per skill. Only use directories for harnesses you run, without extra copies or symlinks. A harness may discover a skill once it is there; discovery is not approval to invoke it.

### Creating Custom Skills

See the [specification](https://agentskills.io/specification) and [authoring practices](https://agentskills.io/what-are-skills). `SKILL.md` needs only `name` and `description` frontmatter, then instructions.

## Contributing

For v7 checks, use Node ≥18 and Go 1.27.5 on `PATH`. Install test prerequisites with `npm install --no-save --no-package-lock --no-audit --no-fund`. Run `npm test`, `npm run skills:check`, `bash scripts/check-parity.sh`, `go test ./...`, `go test -race ./...` on supported runners and `go vet ./...`.

Finalize the package version and changelog before testing the release commit. Two isolated CI jobs build the same revision and compare manifests. `npm pack` checks `bin/nitm-engine.sha256`, the manifest and all six artifacts. Retain the verified tarball for qualification and promotion. A new revision requires a fresh build. Publication remains disabled pending authenticated runtime qualification. Keep generated artifacts out of source control.

1. Fork this repository
2. Create a feature branch
3. Make your changes
4. Submit a pull request

## License

MIT License - See [LICENSE](LICENSE) for details.
