# Bootstrap: roadmap

npm path: only if the CLI reported the roadmap deferred or needing resolution. Manual copy: always. Run `"$NITM" roadmap validate --root .`; if the pair is missing or stale, run `"$NITM" roadmap bootstrap --root . --write`. That writes local files only and grants no approval or publication authority.

Run `--write` only while bootstrapping, after the install path is settled: never while only choosing a route, never in a dry run, and in a guided patch only as part of its approved write set.

On a conflict (handwritten or edited `docs/roadmap.md`, invalid `docs/roadmap.json`), keep both files, report the `requiredActions` and ask. Never edit `docs/roadmap.md` by hand.
