# Install the AI-Assisted Development Toolkit

These instructions are a task document for any AI coding tool, including Claude Code, Codex, Replit, Lovable, Cursor, Copilot, and OpenCode. Follow them in the **target project's root**, not in a clone of the toolkit source.

Source: https://github.com/ninjasitm/ai-assisted-dev-toolkit

Package: `nitm-ai-assisted-dev-toolkit`

## Prerequisites and limitations

Automatic setup requires project file access, a terminal, Node.js 18+ with npm/npx, and access to npm. These instructions work through ordinary project access, not a tool-specific integration. Hosted tools may not expose these capabilities or automatically load the resulting instruction files. Report those limits rather than claim setup succeeded.

## Installation steps

1. Inspect this project's root, existing AI instructions, and working-tree
   changes. Preserve application code, secrets, and existing customizations.
   Identify the actual AI tool/runtime from session evidence; ask me if unclear.
   Do not infer active tools from configuration folders alone.

2. Check whether you can read/write project files and run shell commands,
   and whether Node.js 18+ and npm/npx are available. If anything is missing,
   stop and explain the limitation. Give me the exact manual steps to run
   the install command below in my project root, then return here for setup.
   Do not install system software or claim to have run commands you cannot run.

3. If I use OpenCode, run `opencode --version` before installing anything.
   Require OpenCode V2 (at least 2.0.7 when using oh-my-opencode-slim 3+).
   Stop if the version is missing, unparseable, or unsupported; ask me to
   upgrade OpenCode to V2. Do not write toolkit files or
   version markers until this check passes. For other tools, skip this check.

   In the project root, run:

   ```bash
   npx nitm-ai-assisted-dev-toolkit install
   ```

   Let the installer detect single-repo versus monorepo layout. Do not invent
   `--env` values for tools such as Replit or Lovable; the default includes all
   supported harnesses. If existing files conflict or the toolkit is already
   installed, stop and ask before patching, upgrading, or overwriting anything.
   Never use `--force` or delete existing configuration to bypass a conflict.

   For a project from any release before 7.0.0, or a global OpenCode install, use
   `npx nitm-ai-assisted-dev-toolkit@7.0.0 patch --dry-run` instead. Show the
   plan, then apply the same command with `--expect <token>` in place of
   `--dry-run` only after approval. Earlier releases upgrade directly.
   Customized files and old Factory jobs stay in place.

   For v7, keep the installer report for bootstrap. Setup places a verified
   engine under `~/.nitm/engines/` for project installs or
   `~/.config/opencode/nitm/engines/` for global OpenCode installs.
   The destination must support hard links. Use the reported absolute path
   and verify its SHA-256 before use. Leave `PATH` unchanged.

4. After a successful install, read and follow `.nitm/BOOTSTRAP.md` as a task
   document, including the files it tells you to read. Configure for this
   project and the tools I actually use. Skip steps the report confirms are
   complete. Ask only for values you cannot detect
   and approvals required by bootstrap. Do not assume `/nitm:bootstrap` is a native
   command or that your tool automatically loads these instruction files.

5. Run:

   ```bash
   npx nitm-ai-assisted-dev-toolkit doctor
   ```

   Report what was installed/configured, checks actually run, unresolved
   placeholders or warnings, and any manual activation steps or tool limits.
   Distinguish files being installed from instructions actually being loaded.
   Do not commit or push changes.

The optional setup plugin can be added directly (`opencode plugin add
nitm-ai-assisted-dev-toolkit@<version>`, or the Claude Code and Codex commands) or with
`--setup-plugin project|global|none` (`global` is for all your projects; it is not
`--mode global`). It registers the setup skill and runtime hooks. Prefer project
scope for Claude Code. Guided setup offers the plugin and hooks together, default
yes. Bootstrap asks only about choices the installer left open. Without a terminal
nothing is added unless `--setup-plugin` names it. OpenCode and Claude Code share the
project's hooks switch (`npx nitm-ai-assisted-dev-toolkit hooks on|off`). See [Setup plugin](README.md#setup-plugin-opencode-claude-code-codex).

To undo an install or upgrade, see [undo](README.md#toolkit-v7-engine-and-upgrade). For manual copying instead, see [Usage](README.md#usage). For installer options and existing installations, see [CLI (npx)](README.md#cli-npx).

## OpenChamber Factory panel (optional)

In an OpenChamber session, unless the installer already built or was refused the
Factory panel, ask me whether to add it, and say that OpenChamber will ask me to approve full account access. On yes, run `npx nitm-ai-assisted-dev-toolkit factory panel --link` and show me the link it prints. Delete the zip only after I say it is installed.
