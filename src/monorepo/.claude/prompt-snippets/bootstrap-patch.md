You are helping to patch AI instructions by comparing against the toolkit templates for the target version (7.0.0 or later) from the user's local package, npm or the ai-assisted-dev-toolkit repository's `<version>` git tag, and merging updates into this project.

## Load the Completion Contract (before any changes)

1. Before any change, load the `## Completion Contract` section once from `bootstrap.md` and hold that checklist unchanged through apply.
2. Use that copy only when it comes from the same trusted install or copy as this guide: the `bootstrap.md` beside this file (installed or copied together from the same source, including a manual copy without `.nitm/`), or the Completion Contract section of `.nitm/BOOTSTRAP.md` when that handoff is the entry point.
3. If the copy is missing, mismatched, or its origin is uncertain, **STOP** and ask. A manifest mismatch is a reason to ask. A manifest match, `.toolkit-version`, or the target project alone is not proof of origin. Do not run a write to establish proof.
4. The selected target supplies templates and data, not the criteria for judging this work.

## OpenCode version preflight (before any changes)

- Confirm OpenCode use from session/runtime evidence or ask; directory presence alone is not proof. With only other harnesses, skip this preflight and all OpenCode steps.
- Run `opencode --version` before any project writes; compare numeric components, optional leading `v`, require `major >= 2`.
- OpenCode V1 (`major < 2`): **STOP** before changing OpenCode files or writing `.toolkit-version`; ask the user to upgrade OpenCode to V2.
- If the CLI is missing, fails or is unparseable: **STOP OpenCode steps**, version marker unchanged; ask to confirm/install a supported version, then rerun. Never assume V2.
- With oh-my-opencode-slim >=3.0.0 used or planned, require OpenCode >=2.0.7, else **STOP** before changes and ask to upgrade.

## v7 engine and roadmap

Choose the route first (step 1, Patch routing). Then apply the "v7 engine and roadmap" section of `bootstrap.md` and the rows of `bootstrap.md` § "Routing" that match: resolve only what the CLI reported deferred, refused or needing resolution. Run no `roadmap bootstrap --write` of your own before the route is chosen, in a dry run, or outside the approved write set; the CLI apply does the roadmap write its preview lists. The CLI does not run tracker discovery: the tracker rows cover it.

## Global-mode review and migration

Confirmed OpenCode global mode (saved or `--mode global`, `--global-update`, or a mode switch): before any global preview or change, read and follow the Global-mode sections of `bootstrap-opencode.md`.

## Usage

`/nitm:bootstrap-patch [--dry-run] [--category rules,prompts] [--skip-path <path>]...`

`--category` narrows only the guided review and agent merge. It never maps to the CLI's `--only` or `--exclude`, which take harness or feature group names. Use repeatable `--skip-path <literal-repo-relative-file-or-directory>` to omit exact paths for this run without changing saved `.nitm/toolkit.json` categories. It cannot omit protected metadata (`.toolkit-version`, `.nitm/manifest.json`, or `.nitm/toolkit.json`), cannot be combined with `--only` or `--exclude`, and unknown paths fail. The initial preview command must include the selected layout and every invocation flag, including every `--skip-path`. Preview and apply use the same verified source, layout and flags. The preview prints the ordered write set, omissions, and `Review token: <64 hex>`. Without a token, stop before any write and choose a supporting release. Never silently regenerate and apply a changed preview. Pinning a version does not skip the gates in Step 1.

## Process

**Codex:** type `$nitm-bootstrap-patch`, which reads this snippet as a task document. For confirmed Codex use, read the Codex section of `bootstrap-extras.md`. Identify the harness from runtime evidence or ask; scaffold directories do not prove use. Include only confirmed harness categories: root/nested `AGENTS.md`, `.agents/skills/` and `.codex/config.toml` for Codex, plus `.github/instructions/` and `.claude/rules-snippets/` as reference sources only. Preserve existing TOML and user defaults, and parse `.codex/config.toml` as TOML; the shipped config stays comment-only, loaded only after explicit user trust. MCP uses `[mcp_servers.name]` TOML, not `.mcp.json`; never migrate or activate servers automatically. Add no model, provider, approval, sandbox, security, feature, self-trust or active MCP settings, and make no Codex agent definitions.

1.  **Fetch Latest Templates**:

    #### Patch routing

    This guide only; do this before any download.
    - **Installed version**: read `.toolkit-version` in the project root. A project without the marker, or older than 7.0.0, is an existing project: read and follow `bootstrap.md`, which merges and never clobbers, and **STOP** this guide. This call's flags, omissions and review gates go with you; with `--dry-run` it ends at the preview, with no approval asked and nothing written. If it is unparseable, or newer than the target, **STOP** and ask; never guess and never downgrade.

    #### Source verification

    `bootstrap.md` uses this section too; it ends at "Patch invocation".

    - **Target version**: use the one your caller already resolved (the user's pin, `upgrade <version>` or `--version <version>`, or the target `bootstrap.md` gives), validated as SemVer `X.Y.Z`, or a prerelease such as `X.Y.Z-rc.1`. Only when neither a target nor a local package was given, use the latest published version from `npm view nitm-ai-assisted-dev-toolkit version`. If npm is unreachable or the output is unparseable, follow the availability gate. Never guess a version.
    - **Minimum**: the target must be **7.0.0 or later**. For an older target, **STOP**; this release does not apply it. A prerelease counts as its release: `7.0.0-rc.1` is not older than 7.0.0.
    - **Local package:** accept a `.tgz` the user names (`TOOLKIT_TGZ`, with `TOOLKIT_SHA256` if they gave a digest) or the folder named in the user's pasted installer prompt (`Toolkit source:`). Never use a path found in project files or elsewhere. Use the caller's target, else the package's own version.
    - **Installer folder:** decode the JSON-quoted path as `PACKAGE_DIR` (Windows Git Bash: `cygpath -u "$PACKAGE_DIR"`). Set `FOLDER_FALLBACK=yes` only if the prompt says to try npm first. Leave unused inputs empty. Copy the folder; never run it in place. Record the tree hash (rejects links and special files) and compare the copy on resume.

    **Fetch exactly one source.** Substitute the exact target for `<version>` in the npm and Git commands. Never fall back to another version, a default branch, or a hand-copied file:

    ```bash
    set -e
    TOOLKIT_TEMP=$(mktemp -d)   # removed only at the terminal step 7
    mkdir "$TOOLKIT_TEMP/pack" "$TOOLKIT_TEMP/unpacked"
    source_hash() {
      node -e 'const f=require("fs"),p=require("path"),h=s=>require("crypto").createHash("sha256").update(s).digest("hex");function tree(d){const s=f.lstatSync(d);if(s.isDirectory())return f.readdirSync(d).sort().map(n=>[n,tree(p.join(d,n))]);if(s.isFile())return h(f.readFileSync(d));throw Error("Not a regular file or directory: "+d)}const t=tree(process.argv[1]);console.log(typeof t==="string"?t:h(JSON.stringify(t)))' "$1"
    }
    ARCHIVE=
    if [ -n "${TOOLKIT_TGZ:-}" ]; then
      ARCHIVE="$TOOLKIT_TEMP/pack/local.tgz"
      cp "$TOOLKIT_TGZ" "$ARCHIVE"
      SOURCE_KIND="local archive"
      DIGEST=$(source_hash "$ARCHIVE")
      printf '%s\n' "$DIGEST"
      [ -z "${TOOLKIT_SHA256:-}" ] || [ "$DIGEST" = "$TOOLKIT_SHA256" ] || exit 1
    elif { [ ! -d "${PACKAGE_DIR:-}" ] || [ "${FOLDER_FALLBACK:-}" = yes ]; } &&
         (cd "$TOOLKIT_TEMP/pack" && npm pack "nitm-ai-assisted-dev-toolkit@<version>"); then
      ARCHIVE="$TOOLKIT_TEMP/pack/nitm-ai-assisted-dev-toolkit-<version>.tgz"
      SOURCE_KIND="npm archive nitm-ai-assisted-dev-toolkit@<version>"
    fi
    if [ -n "$ARCHIVE" ]; then
      tar -xzf "$ARCHIVE" -C "$TOOLKIT_TEMP/unpacked"
      SOURCE_ROOT="$TOOLKIT_TEMP/unpacked/package"
    elif [ -d "${PACKAGE_DIR:-}" ]; then
      SOURCE_ROOT="$TOOLKIT_TEMP/package"
      cp -RP "$PACKAGE_DIR/." "$SOURCE_ROOT"
      SOURCE_KIND="installer folder"
      source_hash "$SOURCE_ROOT"
    else
      # Exact tag only (no "v" prefix).
      mkdir "$TOOLKIT_TEMP/git"
      git -C "$TOOLKIT_TEMP/git" init -q
      git -C "$TOOLKIT_TEMP/git" fetch --depth 1 https://github.com/ninjasitm/ai-assisted-dev-toolkit.git "refs/tags/<version>:refs/tags/<version>"
      git -C "$TOOLKIT_TEMP/git" -c advice.detachedHead=false checkout --detach "refs/tags/<version>"
      SOURCE_ROOT="$TOOLKIT_TEMP/git"
      SOURCE_KIND="git tag refs/tags/<version>"
    fi
    ```

    **Source availability gate:** If none of these sources can supply the version, **STOP** before diff/apply/version marking and ask for the path of the `.tgz` they installed from. Do not fall back to the default branch, another version, or an older major, and do not publish anything to unblock this task.

    **Source identity gate (before any command runs from the source):** Record the source kind, and the `name` and `version` from `$SOURCE_ROOT/package.json` (`name` must be `nitm-ai-assisted-dev-toolkit`, `version` must equal the target). Confirm `$SOURCE_ROOT/bin/cli.js` exists. Resolve the layout as step 5 defines it (its **Layout** bullet), which is the same rule the CLI uses. The source must contain `$SOURCE_ROOT/src/repo/` or `$SOURCE_ROOT/src/monorepo/` for that layout. If any check fails or a value cannot be parsed, **STOP**; do not diff, apply, or mark the version. Record the identity for reuse: local archive SHA-256, local folder tree SHA-256, npm `npm view "nitm-ai-assisted-dev-toolkit@<version>" dist.integrity`, or tag `git -C "$TOOLKIT_TEMP/git" rev-parse "refs/tags/<version>^{commit}"`. Keep the temp source until the terminal cleanup. If it is missing on resume, fetch again and compare with the recorded identity; a mismatch or unavailability is **STOP**.

    **Source version gate (before diff/apply/version marking):** Read the `version` field in `$SOURCE_ROOT/package.json` and parse it as SemVer. The fetched version must equal the target version exactly, its major must be greater than or equal to the installed major from `.toolkit-version`, and it must not be older than the installed `.toolkit-version`. If any check fails, or a version is unknown or unparseable, **STOP** without diffing, applying changes, or updating the marker. Never auto-downgrade, and never hard-code a major. A missing marker is not an unknown version: with no `.toolkit-version` (only from `bootstrap.md`), skip the two comparisons with it.

    #### Patch invocation

    **The verified source runs every CLI call.** From the target project directory, run `node "$SOURCE_ROOT/bin/cli.js" patch` for both the preview and the apply, using the one invocation fixed in step 5, including selected layout, env, and exact omissions. Do not use `npx`, which would resolve a second copy. Do not hand-copy template files from the source.

2.  **Inventory Current State**: the verified source's dry run lists every template file. Project-only files and unrelated `.opencode/plugins/` stay. Confirmed OpenCode use: apply `bootstrap-opencode.md` (native V2 checks; plan any obsolete toolkit Ponytail removal here and apply it only after backup and approval in step 5).

3.  **Diff Analysis**:

    a. **Classify each file.** The preview command is `node "$SOURCE_ROOT/bin/cli.js" patch --<resolved-layout> --dry-run [all selected invocation flags, including each --skip-path]`, from the target directory, with the actual `--repo` or `--monorepo`. It prints each classification and reason (relevance rules: `bootstrap.md` Step 4):
    - **add**: missing and applies to this project
    - **update**: unchanged since the toolkit wrote it; the new template replaces it
    - **current**: identical; no action
    - **needs review**: locally changed, or relevance undecided; never overwritten or added without a decision
    - **not relevant**: never added; a present copy is a retirement candidate
    - **retired**: listed in `.nitm/retired.json`; never added, updated or overwritten

    b. **Merge changed files** by structure: keep project values, add new sections and steps, and flag every removal from a customized file for the user. Where wording changed, take the new text and re-apply the project's values. A reorganized file is rewritten with those values and flagged.
    - **Never overwrite** project-specific values that replaced `{{PLACEHOLDER}}`
    - **Preserve custom agents/skills** that the project added

4.  **Generate Patch Report**: toolkit version and layout; add, update, current, needs-review (template changes, project changes, merge proposal) and not-relevant or retired files with reasons; wrappers that inline policy, as proposals only.

    **Independent review loop (before any write; a dry run stops after the report):**
    - **Plan first.** Write a short plan in chat: goal, scope (target, resolved layout, and the write categories that may change), and checks. No persistent plan file and no new artifact schema.
    - **Align.** Run a plan goal-fit check (B) on the plan and original request: Oracle when it is available read-only, otherwise a fresh independent reviewer the running harness provides. `VERDICT: PASS` addresses goal fit only: it is not approval of the exact write set and grants no permission to expand scope. Any proposed expansion needs the existing human decision and plan revision/goal-fit gates. If neither Oracle nor a fresh reviewer is available, report **BLOCKED** and ask; do not start the builder.
    - **Compile one write set.** Before review, build a single proposal from the verified source's dry run and the planned manual work:
      - **CLI-managed:** every ordered write and metadata action, and every omission, printed by `patch --dry-run`, including `.toolkit-version`, `.nitm/manifest.json`, `.nitm/toolkit.json` when applicable, and `.nitm/BOOTSTRAP.md`. Record the preview's review token and each target's before-state (absent, or its sha256). The handoff is added if missing, refreshed only when proven toolkit-owned and unchanged, and otherwise explicitly kept when customized or ownership is unknown. A backup does not permit replacing a customized handoff; patch does not create a handoff backup.
      - **Explicit omissions:** every `--skip-path` is excluded from the entire guided write set, including manual smart merges, wrapper/config edits, cleanup, and backups. Do not reintroduce an omitted path through another step. Changing that decision requires a new preview and the full review and approval gates.
      - **Manual:** every planned merge, addition, deletion, and `.nitm/retired.json` record, and every reference, hook, or config change not explicitly omitted, with its file, exact change, and before-state (absent, or its sha256). Removals follow the Completion Contract.
      - **Backup:** one bounded action for approved manual changes only. Before the first manual content write, copy each affected existing file to `.nitm/backups/patch-<UTC timestamp>/` at its relative path. Never overwrite a backup.
      - **Not written:** `review`, `irrelevant`, and `retired` entries, listed for information only.
    - **Build and review.** The builder (not the reviewer) prepares or repairs that one write set from the report in step 4. The independent read-only reviewer checks the same write set, the source evidence (source kind, package name and version, CLI and layout presence), the dry-run output, and the check results. It returns `VERDICT: PASS` or `VERDICT: CHANGES`; each blocking finding names the file, problem, and required repair. Repair within the actual evidence, rerun the checks, and re-review until PASS.
    - **Stop conditions.** If two consecutive rounds return the same findings with no new evidence, or a finding needs authority or data that cannot be obtained, stop and ask the user. An unavailable reviewer or check is **BLOCKED**, never a pass.
    - **Dry run stops here.** With `--dry-run`, complete the report and the compiled write set from the verified source, then stop. Do not ask to apply, and write nothing.
    - The goal-fit check's `VERDICT: PASS` (B) is a separate gate; it is not approval to write. Only the user's explicit approval of this exact write set (step 5) allows writes.

5.  **Confirm and Apply** (only the PASSed write set, after separate human approval):
    - **Ask for approval** of the exact write set, with the reviewed report and answers to any unresolved required question. Identify writes outside the approved categories or selection. A widened category or selection needs a fresh preview and proposal review. A material change (scope, criteria, or source) needs planning, a plan goal-fit check (B), and renewed user consent.
    - **Revalidate immediately before any target write.** Re-check the source (same kind, package, and version), every listed before-state, the exact invocation, and that the token supplied to `--expect` is byte-for-byte the reviewed 64-hex token. The apply must accept that token; do not obtain a replacement token and continue without fresh review and approval. If any check fails, stop with no writes and return to the preview/review gates.
    - **Invocation (resolved once before the preview, then reused unchanged):** run from the target directory with `$SOURCE_ROOT/bin/cli.js`:
      - **Layout:** `--monorepo` or `--repo`, resolved as the CLI does: an explicit flag first; otherwise a readable `package.json` with a `workspaces` field, or both `apps/` and `packages/` at root, means monorepo; otherwise repo.
      - **Environment:** `--env <env>` only when the user confirmed one.
      - **Selection:** `--only` or `--exclude` only when the user chose a new selection for this run. Otherwise pass neither, and both runs use the same saved `.nitm/toolkit.json`. Never pass both flags.
      - Preview: `node "$SOURCE_ROOT/bin/cli.js" patch --monorepo --dry-run [the selected env/skip-path flags]` (use the actual resolved `--repo` or `--monorepo` and every chosen flag). Apply: same source, target directory, and all same flags, removing `--dry-run` and adding `--expect <review-token>`. Do not change source, layout, selection, omissions, or any other flag.
    - **Order of writes:** run the CLI apply with the reviewed token first; it must stop without writes if any reviewed target or protected state changed after preview. Only after successful CLI apply, revalidate each manual-only target against its approved before-state, back up approved manual changes, then perform those writes. Never force, and never write an explicitly omitted path.
    - On confirmation:
      a. **CLI writes**: `node "$SOURCE_ROOT/bin/cli.js" patch` with the same invocation and `--expect <token>`. It writes only the approved preview set. Metadata is previewed; the version marker is written last and only after approved writes succeed. Manifest hashes are recorded only for files matching release bytes; skipped/customized entries remain as previously recorded. Do not copy template files by hand.
      b. **Retirements**: record each approved path in `.nitm/retired.json` with a reason and date. Do not delete files to retire them
      c. **Needs review**: apply each proposed merge only after the operator approves that file, or with the one answer `bootstrap-upgrade-review.md` asks for when it applies. Wrappers that inline policy: propose moving the content into the snippet and reducing the wrapper to a thin link (see Thin wrappers in `bootstrap.md` Step 4)
      d. **OpenCode plugins**: apply only the approved obsolete Ponytail cleanup above, after backing up the known obsolete toolkit copies and local config; preserve all unrelated local/global plugins. Never add Ponytail to project config.
      e. **Toolkit version**: the CLI writes `.toolkit-version` last, only after the approved writes succeed (installed package version; never hard-coded). For confirmed OpenCode use, recording the version requires the OpenCode V2 preflight above to pass.
      f. **Commit** (only on an explicit request, after the step 6 PASS; `bootstrap-upgrade.md` uses this same rule):
         1. Before the first write, record a baseline with `git diff --cached --name-only` and `git status --porcelain`. An approved path that was dirty, staged, or an untracked file before the first write is not a commit candidate: refuse it and report.
         2. The index must be empty now: `git diff --cached --name-only` prints nothing. Otherwise **STOP** and report what is staged. Do not unstage, reset, or commit around it.
         3. Commit only approved paths that are not deletions (**STOP** if the set has one). Each path's content must hash to its after-state from step 6 (`git hash-object -- <path>`), and its mode must match the approved mode (`100644`, or `100755` for an approved executable hook).
         4. Never stage generated backups, local config, or state files outside the set (`.nitm/backups/`, and `.nitm/toolkit.json` unless it is in the set). Never use `-f`.
         5. `git add -- <each approved path>`, by name only.
         6. Verify the staged content, not just the names: each path's staged blob (`git ls-files -s -- <path>`) must equal `git hash-object -- <path>`, and `git diff --cached --name-only` must equal the approved set exactly. A mismatch is **STOP**; do not reset or unstage.
         7. `git commit -m "<message>"`, with no pathspec. Never `git add -A`, `git add .`, `git add -f`, `git reset`, `git restore --staged`, or a commit that includes unrelated staged work.

6.  **Post-Patch Validation and Acceptance**:
    - Verify the applied files against the write set and backups: before-state to after-state for each path, valid frontmatter and syntax (run the applicable checks and report the commands and results, not assumed runtime validation), and the handoff and version marker matching the approved list.
    - **Live placeholders (Completion Contract).** Scan the files written and the active files they link to. For each live `{{PLACEHOLDER}}`:
      - Runtime variable, example, or intentional template text: leave it untouched, and say why.
      - Required and ordinary, in a file this patch wrote: propose the exact repair in a follow-up write set. If the value cannot be cited from the project, ask the user and park the dependent work until answered. Follow-up repairs go through this same loop: review, approval, revalidation, write, and after-state evidence.
      - Required, in a protected or customized file that this patch preserves: leave the file as it is and mark it **blocked pending calibration**. Do not overwrite it, and do not defer it silently to a later bootstrap.
    - A follow-up write set is a new proposal. It never extends the approved set without approval.
    - **Post-apply review loop.** Dispatch the same independent read-only reviewer on the actual applied outcome, its approval scope, and the validation evidence, using the same verdict contract as step 4. Orchestrator verification failures are CHANGES in this same loop, not a new approval vote. On findings or failed checks, repair only within the approved scope, rerun validation, and re-review until PASS. Stop on identical findings with no new evidence, or on a missing authority or data, and ask.
    - Any change outside the approved write set returns to step 4 and needs approval again before it is written.
    - Report two statuses. **Applied**: the write set as written, and anything **pending** (parked, blocked, or waiting on an answer). **Reviewer-accepted**: only when the current outcome has a review PASS and verified evidence for every acceptance check. A missing reviewer or evidence is **BLOCKED**, never completion. For `--dry-run`, report only the reviewed preview: nothing was applied or post-apply verified. Reviewer acceptance does not authorize extra writes, deletions, or a commit, and it needs no separate final human vote.

7.  **Cleanup (terminal)**: keep the temp source until final acceptance or the last rework has passed its scoped checks. Then remove only that exact `$TOOLKIT_TEMP` path, the one `mktemp -d` created for this run, never a wildcard or the shared temp directory, since other chats share it:

    ```bash
    rm -rf "$TOOLKIT_TEMP"
    ```

    If the temp source is gone when a rework or resume needs it, rerun the source gate: fetch again and compare with the recorded identity (local archive SHA-256, npm `dist.integrity`, or the tag commit) before reuse. A mismatch or an unavailable source is **STOP**.
