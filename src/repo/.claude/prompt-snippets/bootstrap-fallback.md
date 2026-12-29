# Bootstrap: npm source fallback

Only on the npm path, when the CLI report is missing or shows no verified engine installation. This replaces the standalone-binary rules; the every-path engine rules still apply.

With the verified npm source (`$SOURCE_ROOT`), run `node "$SOURCE_ROOT/bin/cli.js" engine verify` from the project directory before the first use. It checks all six platform binaries against the packaged pin and downloads nothing. Wherever a guide says `"$NITM" <command> --root .`, run `node "$SOURCE_ROOT/bin/cli.js" engine run -- <command> --root .`; each run verifies the bundled binary again, and a failure is STOP. Never use `npx` or a copy under the project's `node_modules` for engine commands. The package source gate still applies to every CLI operation (install, patch and upgrade).
