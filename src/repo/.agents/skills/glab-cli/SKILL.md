---
name: glab-cli
description: Manage GitLab merge requests, issues, and pipelines from the command line using the glab CLI. Use when the user asks about GitLab MRs, issues, pipelines, labels, milestones, or needs to manage project work items via the command line.
---

# GitLab CLI (glab)

## Project context

Before project-specific operations, read the applicable `AGENTS.md` files (including the affected app or package), the project's `issue-tracker` skill and any `devops-config` or equivalent file if present, linked or not. Repository host, issue tracker and CI are separate roles (e.g. GitLab repository, Linear issues); use the right tool for each. If sources disagree, ask; never silently take the nearest. With no project context, give generic help; act on a target the user names only as session permissions allow, otherwise ask for it. Never reuse another project's values.

Use `glab` when GitLab MCP tools are unavailable or failing, or for batch work. `glab <command> --help` lists flags; flags differ from `gh`. `-R group/project` picks another project.

**Remote writes** (create, edit, comment, resolve, transition, merge, close, delete, push, run) need a user request or an accepted step that covers them; reading does not.

## Authentication

```bash
glab auth status
glab auth login --hostname gitlab.company.com            # self-hosted
glab auth login --hostname gitlab.com --stdin < token.txt # never pass the token as an argument
```

`GITLAB_TOKEN` in the environment also authenticates.

## Merge requests

```bash
glab mr list -F json -P 50          # open by default; -M merged, -c closed, -A all; -a @me
glab mr view 42 -F json             # --comments, --unresolved
glab mr create --fill --yes -b main --reviewer user1 --draft   # --fill pushes unless --push=false
glab mr update 42 -l "a" -u "b" --reviewer +user2 --ready      # without +/-, assignees and reviewers are replaced
glab mr checkout 42
glab mr approve 42 --sha <sha>      # undo: glab mr revoke 42
glab mr merge 42 --sha <sha> --squash -d --auto-merge=false
glab mr close 42                    # no comment flag: add a note first
```

`mr merge` defaults to `--auto-merge=true`, which can schedule the merge for when checks pass. `--sha` merges only the reviewed commit; `-d` removes the source branch.

Review threads:

```bash
glab mr note list 42 --state unresolved -F json
glab mr note create 42 -m "..."            # --reply <discussion-id>, or --file src/main.ts --line 42
glab mr note resolve 42 <discussion-id>    # also reopen; only threads addressed and verified
```

## Issues

```bash
glab issue list -O json -P 50 --search "text"   # JSON is -O here, not -F; -c closed, -A all
glab issue view 123 --comments -F json
glab issue create -t "..." --description-file d.md -l bug -a user -m "v1.0" -w 3 --yes
glab issue update 123 -l "priority::high" -u needs-triage
glab issue note 123 -m "..."
glab issue close 123                             # no comment flag; also reopen
```

## CI/CD (`glab ci`; `glab pipeline` is deprecated)

```bash
glab ci status --wait              # -b <branch>
glab ci list -F json
glab ci trace <job-id|name>
glab ci retry <job-id|name>
glab ci run -b main --variables ENV:staging
glab ci cancel pipeline <id> --dry-run    # drop --dry-run to cancel
glab ci artifact <ref> <job>
glab ci lint
```

## Releases and labels

```bash
glab release create v1.0.0 -n "Version 1.0.0" -F notes.md
glab release delete v1.0.0          # destructive; --with-tag also deletes the tag
glab label create --name "priority:high" --color "#FF0000"
glab label edit --label-id <id> --new-name "..."   # id from: glab label list -F json
glab label delete <name>            # destructive
```

`release create` updates an existing release (stop with `--no-update`) and closes its milestones (`--no-close-milestone`).
