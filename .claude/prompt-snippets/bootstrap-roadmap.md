# Bootstrap: roadmap

npm path: only if the CLI reported the roadmap deferred or needing resolution. Manual copy: always. Run `"$NITM" roadmap validate --root .`; if the pair is missing or stale, run `"$NITM" roadmap bootstrap --root . --write`. That writes local files only and grants no approval or publication authority.

Run `--write` only while bootstrapping, after the install path is settled: never while only choosing a route, never in a dry run, and in a guided patch only as part of its approved write set.

On a conflict, change nothing and report the `findings`. For a handwritten or edited `docs/roadmap.md`, show the items you would enter in `docs/roadmap.json` (only what the text says; ask for unclear statuses) and offer to move the text unchanged to `docs/roadmap-notes.md`, never over an existing file. On a yes: move it, run `roadmap bootstrap --write`, enter the approved items, then `roadmap sync --write` and `roadmap validate`. On a no, or with invalid JSON: keep both files, roadmap pending. Never edit `docs/roadmap.md` by hand.

An initiative needs `id` (`I-<n>`), `title` and `status` (`planned`, `active`, `deferred`, `delivered` or `archived`); `prds`, `dependsOn` and `phases` (each with `id` `P-<n>`) are optional.
