---
name: acli
description: Interact with Jira from the command line using the official Atlassian CLI (acli) to create, search, view, edit, and transition work items, manage sprints and boards, and perform common Jira workflows. Use when the user asks about Jira tasks, tickets, issues, sprints, or needs to manage project work items.
---

# Atlassian CLI (ACLI)

## Project context

Before project-specific operations, read the applicable `AGENTS.md` files (including the affected app or package), the project's `issue-tracker` skill and any `devops-config` or equivalent file if present, linked or not. Repository host, issue tracker and CI are separate roles (e.g. Jira issues, GitHub repository); use the right tool for each. If sources disagree, ask; never silently take the nearest. With no project context, give generic help; act on a target the user names only as session permissions allow, otherwise ask for it. Never reuse another project's values.

Run `acli jira <command> --help` for other flags. [Command reference](https://developer.atlassian.com/cloud/acli/reference/commands/), [install guide](https://developer.atlassian.com/cloud/acli/guides/install-acli/).

**Remote writes** (create, edit, comment, resolve, transition, merge, close, delete, push, run) need a user request or an accepted step that covers them; reading does not.

## Authentication

```bash
acli jira auth login --web
# API token: read from stdin, never put it in arguments
acli jira auth login --site "mysite.atlassian.net" --email "user@example.com" --token < token.txt
acli jira auth status
acli jira auth switch --site "mysite.atlassian.net" --email "user@example.com"
```

Switch whenever the active site or account is not the one the project declares or the user named.

## Work items

```bash
acli jira workitem search --jql "project = PROJ AND assignee = currentUser()" --fields "key,summary,status" --json
acli jira workitem view PROJ-123 --fields "*all"          # also "*navigable,-comment"
acli jira workitem create --project PROJ --type Bug --summary "..." --assignee "@me" --parent PROJ-100
acli jira workitem edit --key "PROJ-123,PROJ-456" --labels "a,b" --remove-labels "old"
acli jira workitem transition --key "PROJ-123" --status "In Progress"
acli jira workitem assign --key "PROJ-123" --assignee "@me"   # or an email, "default", --remove-assignee
acli jira workitem comment create --key "PROJ-123" --body-file comment.txt   # --edit-last replaces your last one
acli jira workitem comment list --key "PROJ-123"
acli jira workitem link create --out PROJ-123 --in PROJ-456 --type Blocks
acli jira workitem clone --key "PROJ-123" --to-project TEAM
```

- Labels: `create --label`, `edit --labels`. Descriptions and comment bodies are plain text or ADF, not Markdown.
- Search also takes `--csv`, `--count`, `--limit`, `--paginate` (all pages), `--filter <id>`.
- `edit`, `transition`, `assign` and `comment create` also take `--jql` or `--filter` and then change every match. Run the same query with `search` first. `--yes` skips the confirmation (`comment create` has no `--yes`); `--ignore-errors` continues a batch past failures.
- Destructive: `workitem delete` (also by `--jql`/`--filter`), `workitem archive`, `workitem comment delete --key K --id N`, `workitem link delete --id N`.

## Boards, sprints, projects

```bash
acli jira board search --project PROJ            # sprint commands need the board ID
acli jira board list-sprints --id 123 --state active,closed
acli jira sprint list-workitems --sprint 1 --board 6 --jql "assignee = currentUser()"
acli jira project list                           # also view, create, update
```

Designed for Jira Cloud; Server/Data Center support may vary.
