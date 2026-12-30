---
name: gh-cli
description: Manage GitHub Issues and Pull Request review threads from the command line using the gh CLI. Use when the user asks about GitHub issues, labels, milestones, PR review comments, resolving review threads, or needs to manage project work items via the command line.
---

# GitHub Issues & PR Review CLI

Here `AGENTS.md`'s Maintainer Branch and Deployment Policy wins: base `dev`; standing approval covers an approved Factory job's own feature-branch push and PR into `dev`. Other pushes and PRs, commits, merges, releases, deploys, GitHub replies and resolutions need the user's own explicit approval, never Oracle's or another agent's.

## Project context

Before project-specific operations, read the applicable `AGENTS.md` files (including the affected app or package), the project's `issue-tracker` skill and any `devops-config` or equivalent file if present, linked or not. Repository host, issue tracker and CI are separate roles (e.g. GitHub repository, Jira issues); use the right tool for each. If sources disagree, ask; never silently take the nearest. With no project context, give generic help; act on a target the user names only as session permissions allow, otherwise ask for it. Never reuse another project's values.

Use `gh` when GitHub MCP tools are unavailable or failing, or for batch work. Check `gh auth status` (else `gh auth login`); `gh <command> --help` lists flags.

**Remote writes** need the user's explicit authorization for the action; the approved Factory job's push and PR are covered by the standing approval above and use `nitm factory publish <job>` only, never direct Git or forge commands. Reading does not need it.

## Issues

```bash
gh issue list --search "is:open no:label no:assignee sort:created-asc" --json number,title,labels --limit 50
gh search issues "authentication bug" --repo OWNER/REPO
gh issue view 123 --comments
gh issue create --title "..." --body-file body.md --label bug --assignee @me --milestone "v1.0"
gh issue edit 123 --add-label "a,b" --remove-label c --add-assignee @me
gh issue close 123 --comment "Fixed in #456"      # --reason "not planned"
gh issue comment 123 --body-file comment.md
gh label create "priority:high" --color FF0000    # label delete <name> --yes is destructive
gh api repos/OWNER/REPO/milestones -f title="v1.0" -f due_on="2027-06-01T00:00:00Z"   # no milestone command
```

Epics are a label convention: `--label epic`, with stories found by a reference in the body.

## PR review threads

Resolving threads needs GraphQL; REST cannot. Thread IDs start with `PRRT_`, comment IDs with `PRRC_`.

```bash
# Unresolved threads
gh api graphql -f query='{ repository(owner: "OWNER", name: "REPO") { pullRequest(number: 123) {
  reviewThreads(first: 50) { nodes { id isResolved comments(first: 1) { nodes { databaseId body path line } } } } } } }' \
  --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false)'

# Reply (REST; COMMENT_ID is the numeric databaseId)
gh api repos/OWNER/REPO/pulls/PR_NUMBER/comments/COMMENT_ID/replies -X POST -f body="Fixed in abc123."

# Resolve (or unresolveReviewThread)
gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: "PRRT_xxx"}) { thread { id isResolved } } }'

# Submit a review: event is COMMENT, APPROVE or REQUEST_CHANGES
gh api repos/OWNER/REPO/pulls/123/reviews -X POST -f event="COMMENT" -f body="..."
```

After fixes, obtain explicit user approval for the push unless it is covered by the Factory standing approval above, and separate approvals for each reply and resolution; address only threads whose concern the pushed change really fixed. Leave the others open and say why. A review submission follows the remote-write rule.

## Troubleshooting

- `FORBIDDEN` on thread resolution: often the wrong active account. Check `gh auth status`, fix with `gh auth switch -u <account>`; scopes `gh auth refresh -s repo,read:org`; write access shows in `gh api repos/OWNER/REPO --jq .permissions`. Check the active account before batch writes.
- `resolveReviewThread` returns `null` without an error: the thread ID is invalid or already resolved. Re-list.
- 403/429 in batches: check `gh api rate_limit --jq .rate.remaining` and add `sleep 0.5` between calls.
