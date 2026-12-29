# Publishing as a pull or merge request

Used when `<MERGE_MODE>` is `push-mr`; never merge locally then. Push and requests happen **only** through the engine, never with `git push`, `gh`, `glab` or `bkt`:

```bash
nitm factory publish <job>
```

It needs the job's approval **and** the user's separate consent: `auto-pr` turned on for the project (the user asks for it once), or their yes in chat to the commit, destination and base that `publish` shows, then `publish <job> --yes <commit>`. Never pass `--yes` without that yes. With the approval recorded (the user's, or the approver's under `APPROVAL_MODE` `auto`) and `auto-pr` on (`nitm factory auto-pr status` prints `on` only when it covers this job), run `publish` yourself at once, without asking. If this same session already showed exactly this commit, destination and base, and the user then typed `/nitm:factory approve <id>`, that typed approve is their yes: run `publish <job> --yes <commit>`. Otherwise, or if anything changed since, or the approval came from the app or another session, show the user the commit, destination and base, and ask them in chat. Never run `auto-pr on` yourself, unless the user asks you to in chat; a `/nitm:autonomously` start turns it on as part of its own command. If the base moved: update the branch, test, review and approve again. If this `nitm` has no `factory publish`, stop and say so.

`publish` records `mr` (URL) and `pushedSha` and advances the revision. Before any subsequent update, resume to refresh the revision, verify the recorded publication, then set `awaiting-human`, and tell the user to merge on the forge, or to have you merge it with `nitm factory merge <id>` on their decision, and then run `/nitm:factory approve <id>`. Approval never merges, and this records no acceptance.

**Merging it yourself:** only on the user's yes to this PR (`nitm factory merge <job> --yes <commit>`) or in a `/nitm:autonomously` run that allows it. If merging deploys, they must have decided that too; see `DEPLOY.md` in the project root. Then record it below.

## Recording the forge merge (`/nitm:factory approve` with `mr` set)

`git fetch origin`, then read state, repositories, head, base and merge commit **in one call** (`gh pr view <mr> --json state,headRefOid,headRefName,headRepository,baseRefName,url,isCrossRepository,mergeCommit` or `glab mr view <mr> --output json`). The URL and repository must be this project's `origin`, not a fork, and the head branch `factory/<id>`; any mismatch or failed read stops. **Bitbucket Cloud** (`bkt`, see `bkt-cli`) replaces `gh` and `glab`: after the same `git fetch origin`, run `bkt pr view <mr> --json --jq '.'` in one call and check the same things: state, repositories (this project's `origin`, not a fork), source branch `factory/<id>`, source commit equal to `reviewedSha` and `pushedSha`, destination `<DEFAULT_BRANCH>`, and merge commit. Any mismatch, missing field or failed read stops.

- **Merged**: the source SHA must equal `reviewedSha` and `pushedSha` and the target `<DEFAULT_BRANCH>`; otherwise report "forge merged; verification does not match" and change nothing. Then `update` stage `merged` with `merge` `{"mode":"push-mr","state":"MERGED","mr":…,"commit":<merge commit or null>,"tested_commit":…}`, run [closeout](closeout.md) if opted in, remove the worktree (in place: switch to the default branch), and `git branch -D factory/<id>` only if the local tip also equals `pushedSha`. If the main checkout is clean on the default branch, set the doc copies aside ([merge](merge.md#local-merge) steps 2 and 3) and tell the user to pull. Ask for acceptance.
- **Open**: if the source SHA differs from `reviewedSha` after a rework, run `publish` again; never open a second request.
- **Closed**: report it; offer rework, reopening on the forge, or abandon.
