# Bootstrap Upgrade to toolkit <version>

Upgrade to toolkit <version> (the installed package version). This guide only picks the route; the guided patch does the work. Only modify confirmed harness targets; preserve unrelated harness/Codex behavior.

## OpenCode version preflight (before any changes)

- Confirm OpenCode use from session/runtime evidence or ask; directory presence alone is not proof. With only other harnesses, skip this preflight and all OpenCode steps.
- Run `opencode --version` before any project writes; compare numeric components, optional leading `v`, require `major >= 2`.
- OpenCode V1 (`major < 2`): **STOP** before changing OpenCode files or writing `.toolkit-version`; ask the user to upgrade OpenCode to V2.
- If the CLI is missing, fails or is unparseable: **STOP OpenCode steps**, version marker unchanged; ask to confirm/install a supported version, then rerun. Never assume V2.
- With oh-my-opencode-slim >=3.0.0 used or planned, require OpenCode >=2.0.7, else **STOP** before changes and ask to upgrade.

## v7 engine and roadmap

This guide only picks the route below: run no engine or CLI command that writes, `roadmap bootstrap --write` included, in a dry run or otherwise. The chosen guide handles engine, roadmap and tracker.

## Toolkit version routing

If `.nitm/UPGRADE-REVIEW.md` exists after an applied upgrade, follow `bootstrap.md` through Step 7 instead.

Read `.toolkit-version` before dispatching agents or changing files:

- **7.0.0 up to the target**: read and follow `bootstrap-patch.md`, including its Global-mode review section, and **STOP** this guide. A prerelease counts as its release: `7.0.0-rc.1` is not older than 7.0.0.
- **Older, or no marker**: this is an existing project. Read and follow `bootstrap.md`, which merges into existing files and never clobbers them, and **STOP** this guide. Where the installer's `upgrade` already ran, bootstrap.md resolves only the items its report deferred and does not repeat the merge by hand.
- **Newer than the target, or unparseable**: **STOP** and ask; never guess a route or downgrade.

Both routes use the `## Completion Contract` from `bootstrap.md`, loaded once before any change.

## Usage

```
/nitm:bootstrap-upgrade
/nitm:bootstrap-upgrade --dry-run
```

`--dry-run`: report the route and stop without writing files.
