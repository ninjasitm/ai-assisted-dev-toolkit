---
name: linear-cli
description: Manage Linear issues from the command line using the linear CLI. This skill allows automating Linear issue management including creating, updating, querying, and commenting on issues.
---

# Linear CLI

## Project context

Before project-specific operations, read the applicable `AGENTS.md` files (including the affected app or package), the project's `issue-tracker` skill and any `devops-config` or equivalent file if present, linked or not. Repository host, issue tracker and CI are separate roles (e.g. Linear issues, GitLab repository); use the right tool for each. If sources disagree, ask; never silently take the nearest. With no project context, give generic help; act on a target the user names only as session permissions allow, otherwise ask for it. Never reuse another project's values.

Use when Linear MCP tools are unavailable or failing, or for batch work. Commands below are for linear-cli 4.x; on another version, check `--help`.

**Remote writes** (create, edit, comment, resolve, transition, merge, close, delete, push, run) need a user request or an accepted step that covers them; reading does not.

## Install and authentication

Check `linear --version`. If it is missing, stop and report that the CLI must be provisioned and independently reviewed through the project's approved process. Do not use an unpinned `npx` fallback or fetch/execute a package to inspect a skill. Installation guidance: the project's verified local documentation, or https://github.com/schpet/linear-cli?tab=readme-ov-file#install.

Use the CLI's interactive or credential-store authentication (`linear auth login`). Never run `linear auth token`, and never retrieve, print or interpolate a token, or pass credentials as shell arguments, including to `curl`.

## Commands

`linear <group> <command> --help` shows flags.

- `auth`: login, logout, list, default, whoami, migrate
- `issue`: id, mine, query, title, view, history, url, describe, create, update, start, complete, cancel, delete, archive, unarchive, attach, link; `git start`, `jj start`, `gh pull-request`
- `issue comment`: add, list, update, delete, resolve, unresolve; `issue relation`: add, list, delete
- `team`: list, id, members, autolinks, create, delete
- `project`: list, view, create, update, delete; `project-update` and `initiative-update`: create, list
- `cycle`: list, view; `milestone`: list, view, create, update, delete
- `initiative`: list, view, create, update, archive, unarchive, delete, add-project, remove-project
- `label`: list, create, delete; `document`: list, view, create, update, delete
- `config`, `schema`, `api`

```bash
linear issue mine                      # your issues
linear issue query --assignee @me      # filter and search; also --unassigned, --state
linear issue create --title "..." --team ENG --description-file /tmp/desc.md
linear issue start ENG-123             # status only; `issue git start` also creates the branch
linear issue update ENG-123 --state "In Progress"
linear issue comment add ENG-123 --body-file /tmp/comment.md
```

- Markdown and multi-line text go in `--description-file` (issue create/update) or `--body-file` (comment add/update); inline `--description`/`--body` only for one line, or literal `\n` and broken formatting result.
## GraphQL API

Only for what the CLI does not cover. A mutation is a remote write.

```bash
linear schema -o "${TMPDIR:-/tmp}/linear-schema.graphql"     # then grep it for types and fields
linear api '{ viewer { id name } }'
# Queries containing "!" go through a heredoc to avoid shell escaping
linear api --variable term=onboarding <<'GRAPHQL'
query($term: String!) { searchIssues(term: $term, first: 20) { nodes { identifier title state { name } } } }
GRAPHQL
```

Responses are JSON under `.data`.
