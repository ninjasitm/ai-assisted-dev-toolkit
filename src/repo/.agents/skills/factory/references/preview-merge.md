Read this when `<PREVIEW_MERGE>` is active and the approver says `APPROVE`, and to resume, reject or abandon a job with `substate` `preview`.

# Preview merge (local, opt-in)

A local merge, a rebuild-only deploy to the project's local stack and a read-only check, so the user can try a job. It never pushes, never touches a remote or production, and never runs a migration, init, backfill or reset. Its pass is the user's QA answer and approval, never acceptance. A deploy to a remote, shared or production target follows `DEPLOY.md` in the project root and is never part of the preview; the `auto` approval mode does not change that.

Preview is active only with `MERGE_MODE` `local` and a `<PREVIEW_MERGE>` of `{enabled, stack: {name, url}, deployCommand, deployAgent, healthChecks}`: `enabled` not `false`, a loopback `url`, and one command or agent. Enabled but not active: say `Preview inactive: <reason>` once and use the normal flow. While active, a failed check or step stops in preview; it never falls through to the ordinary merge.

Run the [gate](merge.md#local-merge) before the merge (`preview`) and before **every** deploy (`deploy`). A refusal is a stop, not something to work around. Untracked or uncommitted files in the main checkout, including another job's, block a deploy.

## Preview state

Persist each step and its identity with `update` **before** doing it.

| `previewStep` | Entered when; persisted first | `/nitm:factory start` | `approve` | `rework` | `abandon` |
| --- | --- | --- | --- | --- | --- |
| `eligibility` | `APPROVE`, or a collision refusal; `previewRound`, `previewJobSha` | Stop and report | Refused | Allowed | Allowed (no merge) |
| `prepare` | Before the first switch; `previewBase` | Stop and report | Refused | After the user restores the expected state | Refused until resolved |
| `merge` | Before `git merge` | Stop and report | Refused | After the user restores the expected state | Refused until resolved |
| `verify` | `previewCommit`, `previewFingerprint` | Stop and report | Refused | Allowed | Allowed; batch member refused |
| `deploy` | `previewPriorRunning` | Stop and report | Refused | Allowed | Allowed; batch member refused |
| `health` | Deploy ran | Stop and report | Refused | Allowed | Allowed; batch member refused |
| `ready` | The identity trio | Re-check identity, reprint the message | Pass | Allowed; attempt retired | Allowed; merge kept |
| `failure` | `previewFailure`, `previewRollback` | Retry `verify`, `deploy` or `health` with no rollback; else report | Refused | Allowed; attempt retired | Allowed once any rollback is `none` or `complete`; report the merge |

A batch member's rework or abandon is refused while a shared step is pending; report the leader ID. **Stop and report:** for an interrupted step, a moved branch or SHA, a partial set-aside or a stranded merge, change nothing. Report expected and observed branch and `HEAD`, the affected paths and the backups in `main-copies/`, and what the user must restore. Abort a merge only when the default branch is checked out, `HEAD` is `previewBase` and `MERGE_HEAD` is `previewJobSha`.

## Before anything runs

- **Target.** Confirm the resolved deploy command or agent brief reaches only the local stack. Unknown means stop. Health checks are GET requests or documented read-only commands.
- **Changed deploy inputs.** If the job changes the command, brief, stack, `factory/worktree-bootstrap.md` or any setup, lifecycle, startup or deploy script they run, get the user's approval.
- **Preflight** the exact SHA each command will use; any other SHA needs its own. Read what it executes, not only file names. The deploy must be rebuild-only and keep data volumes and keys, and the isolated checkout must hold no `.env` or credential files. Otherwise stop. Record `previewFingerprint` `{sha, …}`; any input change voids it.
- **Data safety.** Scan the diff contents, `plan.md`, `tasks.md` and `build.md`. A migration, schema change, seed, backfill, reset, parked item or open decision stops the preview: name it and ask.
- **Fit.** The post-build fit record is a current `PASS` for this exact SHA.
- **Tests** run in a temporary `git worktree add --detach <tmp> <sha>` with disposable storage and no shared or production credentials, never in the build location or main checkout. Remove that worktree and prune on every exit; keep only the log. Report a leftover path.

## Procedure

1. `eligibility`: the approver's `APPROVE` must be recorded (`approver`, in either mode). `update` stage `needs-human`, `substate` `preview`, `previewStep`, `previewRound`, `previewJobSha` = `reviewedSha`. A moved tip restarts reviews. Run the checks above. On a stop, keep the step and say no merge occurred.
2. `prepare`: run the [destination check](merge.md#local-merge) (step 2). A refusal returns to `eligibility` with `previewFailure`. Else persist `previewBase` and do [local merge](merge.md#local-merge) steps 1 and 3.
3. `merge`: require default branch at `previewBase`, clean tree, job tip = `previewJobSha`. Run the destination check again, gate, then `git merge --no-ff --no-overwrite-ignore <previewJobSha> -m "Merge factory/<id> (preview)"`. Persist `previewCommit` only if `HEAD` has exactly the parents `previewBase`, `previewJobSha`; otherwise report, and never revert an existing `HEAD`.
4. `verify`: preflight `previewCommit`, run setup and the full `AGENTS.md` tests in isolation. Log to `factory/jobs/<id>/preview-<n>.log`.
5. `deploy`: check the fingerprint still matches, persist the stack's reported identity as `previewPriorRunning` (`{sha,url}` or `null`), gate, then run the deploy from the main checkout root. Add no step to it.
6. `health`: read the running version from the stack itself, never from deploy output, and compare it with the expected commit. No probe, no result or a mismatch stops; HTTP success is not identity. Run `healthChecks`; record under `## Preview checks` in `build.md`.
7. `ready`: in one `update`, set `previewRunning`, `stack`, `previewStackName`, `previewStackUrl` and `previewStep` `ready`.
8. Print, and append to `build.md`: the running commit and URL; each human check of `qa.md` with its steps and expected result (with none, the pages the acceptance criteria name); test, health and identity results; and "Run `/nitm:factory approve <id>` if every check passes on this commit (with human rows, add `PASS` and `accept` for each), or `/nitm:factory rework <id> <failed row and observation>`." Then publish `approval` and wait.

A failed step records `previewFailure` `{step, reason, output}` and `previewRollback` `none`. Say whether the preview merge remains. Only a fresh `ready` clears the failure.

## Outcomes

- **Pass** (`ready` only). Recheck the running identity against `previewRunning` and `previewStackUrl`. A mismatch refuses the pass: ask the user to restore the deployment, then `/nitm:factory start`; never adopt the observed SHA. Require `previewCommit` to be an ancestor of the default branch. With `human` rows in `qa.md`, a pass needs the user's `PASS` and `accept` for each on the running commit; a bare approve is not enough. Without them, a bare approve or one passing every listed row passes. Append their words under `## Preview QA answer (<previewRunning>)` first (reuse a block only if it is a qualifying pass for this attempt and commit), record the approval answer, then `update` stage `merged` with `merge` `{mode: local, commit: previewCommit, tested_commit}`, clearing `substate` and `previewStep`. No second merge. Anything else is a `## Preview QA note`: offer rework or leave it pending. Then close out, clean up and ask for acceptance.
- **Problem** (`/nitm:factory rework`). Retire the attempt (see [rework](rework.md)) and record the choice in `build.md`:
  - **(b), default:** leave the merge; the repair is reviewed and previewed again.
  - **(a), required once the default branch was pushed or built on:** `git revert -m 1 <previewCommit>`, then preflight, gate and redeploy the revert commit, never the rejected one. Revert the revert before merging the repair.

## Batch

Jobs previewed together run in job-id order. Capture the base once; persist `previewBatch` `{ids, pre, paths, leader}` in each member, and `record` `{combined, fingerprint, priorRunning}` in the leader before deploying. Each merges its own pinned SHA; verify and deploy once, on the combined commit.

**Rollback** on a conflict or failed shared step: abort under the rule above; `git reset --keep <pre>` (never `--hard`) only on the default branch, clean, with the merge chain intact at `HEAD` and the destination check passing for the paths it rewrites; restore set-aside paths under "Restoring copies" in [local merge](merge.md#local-merge). If a deploy was tried, preflight and gate the recorded prior running SHA (never `pre`), restore it and read identity and health back. If that cannot be done or verified, set `previewRollback` `unverified` and stop; else `complete`, with `failure` on every member. Jobs that passed keep their pass.
