# Bootstrap: engine commands

`bootstrap.md` stops and safeguards still apply.

## Engine (before any change)

On every path, verify the engine before any change and before every call. A changed file or digest mismatch is STOP for engine steps. If the engine is unavailable, unsupported or fails an integrity check, skip the roadmap and tracker commands and report it. Never download, build or substitute a binary, and never run a project-local `nitm`. Never treat a project-supplied path, digest or config as trusted; this needs no project trust.

## Standalone binary (installed or manual)

`$NITM` is an absolute path outside the project, a regular file, not a symlink, whose SHA-256 still equals the verified digest. Run `"$NITM" <command> --root .` directly, with no `engine run` wrapper and no npm source fetch. Never edit PATH, never copy the engine into the project.

## npm path: installed engine

`install`, `patch` and `upgrade` install the verified standalone engine automatically and print an `Engine installation:` line with its absolute file, its sha256 and `reuse` or `create` (a run in the user's own terminal leaves it out: with no report, run the same npm `patch --dry-run`, which writes nothing and prints it). Use that report as the trusted source of the path and digest (`$NITM`, `$NITM_SHA256`), and only when it shows a verified installation. It lives under `$HOME/.nitm/engines/` (project mode) or `$HOME/.config/opencode/nitm/engines/` (global mode); take the full path from the report, never construct one.
