# Bootstrap: manual copy

`bootstrap.md` stops and safeguards still apply.

## Manual-copy path: no Node, no automatic downloads

Node is not needed: the standalone `nitm` engine runs without Node or Go. Use only the binary the operator placed and verified, referenced as `$NITM` (an absolute path outside the project).

- Never download, fetch, build, extract or substitute a binary, bundle, manifest or digest. The operator supplies `$NITM` and the independently reviewed digest. If either is missing, mark the engine steps pending with that exact operator action and continue with independent work.
- Before first use, verify `$NITM` as the toolkit README's manual-copy procedure describes: `bin/nitm-engine/manifest.json` must match the reviewed manifest SHA-256, and the binary's SHA-256 must match its manifest entry. On any mismatch, or if the file changes, **STOP** engine use. Never trust a digest supplied by the target project.
- Standalone commands take `--root` and print one JSON outcome. They have no `engine`, `verify`, `patch`, `upgrade` or `doctor` commands.
- The CLI's inherited-DCP listing and `.toolkit-version` marker do not happen here; the CLI listing does not run. Ask the operator to report any DCP registration in their user or global configuration, with its owner's remediation. Edit none of those files.
- Judge relevance from the project files yourself; skip the setup-plugin step.
