# Practice: running the toolkit's commands

This project has no shell. Where the toolkit's instructions give one of these commands, call the operation instead. Nothing else changes: same steps, order, roles, reports, gates and human answers.

| Command in the instructions | Operation |
| --- | --- |
| `date` | `practice_date` (UTC) |
| The project's test command, `node --test test.js` | `practice_run_tests` |
| `nitm factory transition <<'JSON' … JSON` | `practice_factory_transition` with the JSON as `request` |
| `nitm factory wait <job>` | `practice_factory_wait`. It returns `timeout` after 45 seconds: wait again, as for any `timeout` |
| `nitm evidence ref --kind K --ref R --revision V < R` | `practice_evidence_ref` with `kind`, `ref`, `revision` |
| `sha256sum` of the six files under Factory's "Project rules" | `practice_rule_digests`. Compare them with `.nitm/manifest.json` as described |
| `nitm roadmap status`, `nitm roadmap sync [--write]` | `practice_roadmap_status`, `practice_roadmap_sync` with `write` |
| `git status --porcelain [--untracked-files=…] [-- paths]` | `practice_git_status` with `untracked`, `paths` |
| `git diff [--cached] [--stat] [base...head] [-- paths]` | `practice_git_diff` with `staged`, `summary`, `base`, `head`, `paths` |
| `git rev-parse HEAD`, `git rev-parse <ref>`, `git branch --show-current` | `practice_git_head`, with `ref` for another commit |
| `git merge-tree --write-tree <DEFAULT_BRANCH> factory/<id>` | `practice_git_merge_check`: always `main` and the job branch checked out here. It merges nothing: branches, staged and working files stay as they are, and only unused Git objects may be added |
| `git switch … -c <name> <from>` | `practice_git_create_branch` with `name`, `from` |
| `git add -- <paths>` | `practice_git_stage` with `paths` |
| `git commit --only -m <message> -- <paths>` | `practice_git_commit` with `message`, `paths` |
| `sed`, `cat`, `ls`, `find`, `grep` to read files | `read`, `glob`, `grep` |

Each answer starts with the command's exit code. If it says the output was cut, ask again for fewer `paths`; never judge from a cut output.

- Finding the engine (`npx … engine path`) is already done: the operations run it.
- The user asks for Factory jobs here to be built in place, as with `--in-place`.
- Use one builder. Practice mode has no parallel builders.
- Paths are exact files inside this project.

There is no operation for anything else, such as worktrees, merging, `nitm factory gate`, other checksums, deleting files, installing, servers or a browser. When a step needs one, do not replace it or skip it: say which step it is and what it needs, and leave it to the user.
