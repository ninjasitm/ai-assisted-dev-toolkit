# Approval, merge, acceptance

With `<MERGE_MODE>` `push-mr`, do approval here and publish with [push-mr](push-mr.md) instead of merging. A merge request on the forge is the user's step, unless they decided beforehand that `nitm factory merge` runs it. A remote, shared or production deploy follows `DEPLOY.md` in the project root.

## Approval

`/nitm:factory approve` on a `merged` job merges, cleans and approves nothing again: finish tickets and a pending [learn](closeout.md), report any leftover worktree or branch.

Rule for `auto` mode: with no human QA row, the recorded approver `APPROVE` is enough. Otherwise, in any mode (pending human rows are normal here), `update` stage `awaiting-human` and print: the approver's reason, anything not verified, the `qa.md` results, its human checks if any, and its untested items (marked optional). Publish `approval` and wait.

- **Human QA rows** need the user's `PASS` and explicit `accept` for the tested commit, on top of Approve. Append their answer verbatim to `build.md` under `## Human QA answer (<commit>)`. `FAIL` or `reject` is rework; no answer stays waiting.
- `/nitm:factory approve` answers the pending `approval` (publish it first if none; if they have not seen what they approve, show it and ask). Refuse it while `build.md` is not READY, a lens or D is missing, stale or blocked, an automated QA row fails (other than one reproduced on untouched base code), is unrun or stale, or `merge-conflict.md` exists. On a stopped job it first needs Try again.

## Local merge

Never push. In the main checkout. **Anything unexpected below: change nothing more, report the paths, and ask.** Never `clean`, `reset --hard` or `stash`.

`P` is the doc paths the branch carries: the job's `feature_dir` (and its old name if renamed); on plan-only just its own `plan.md` and `tasks.md`; plus the PRD and `docs/roadmap.*` only if this job changed them. Read every `-z` list by NUL; never parse quoted paths.

1. It must be on `<DEFAULT_BRANCH>` (an [in-place](in-place.md) job switches there first) with no tracked changes outside the feature folders, the branch tip must equal `reviewedSha`, and no other in-place job may hold the checkout. Otherwise stop.
2. **Destination check** (`--no-overwrite-ignore` does not protect ignored files). Destinations are the paths the merge changes, `git diff-tree -r -z --no-renames --name-only <DEFAULT_BRANCH> T` with `T` the tree printed by `git merge-tree --write-tree <DEFAULT_BRANCH> <reviewedSha>` (Git ≥2.38), and the files step 3 may rewrite, `git --literal-pathspecs ls-tree -r -z --name-only <DEFAULT_BRANCH> -- <P>`. List ignored files with `git ls-files -z --others --ignored --exclude-standard`. Stop if any ignored file is, contains, or sits under a destination (ignoring case on a case-folding filesystem), if a destination is a directory or symlink on disk or has a symlink above it, or if the check cannot complete.
3. **Set the doc copies aside** (Git will not merge over them): `git --literal-pathspecs status --porcelain -z --untracked-files=all -- <P>`.
   - Stop unless every entry is ` M` or `??` and a regular file (nothing staged, deleted, retyped, linked or nested), and each PRD or roadmap copy still matches the digest or `HEAD` noted in `build.md`.
   - Copy each listed file to `factory/jobs/<id>/main-copies/`, same path. Create each copy exclusively; if a backup already exists, stop and ask the user: it may be the only one of earlier work. Compare every copy byte for byte with its original.
   - Then, one listed file at a time and only if it still equals its copy: delete a `??` file, or `git --literal-pathspecs checkout -- <file>` for ` M`. Touch no other file.
4. Run the gate; continue only on `"decision":"allow"`:

   ```bash
   nitm factory gate <<'JSON'
   {"schemaVersion":1,"sessionID":"<session id>","job":"<id>","incarnation":"<i>","action":"merge","paths":[],"target":"<DEFAULT_BRANCH>","revision":"<reviewedSha>"}
   JSON
   ```

   The same gate takes `action` `preview` (preview merge) and `deploy` (`target`: the exact `deployCommand`, or `agent:<name>`). Otherwise do what its `next` says.
5. Record `mergeParent` (HEAD) and `mergeJobTip`, **run step 2 again**, then `git merge --no-ff --no-overwrite-ignore <reviewedSha> -m "Merge factory/<id>"`. If it fails (conflict or refusal) and `MERGE_HEAD` exists, `git merge --abort` only right after your own failed merge, in the same uninterrupted step: after an interruption or any edit, leave the merge as it is for the user. Abort only when `git branch --show-current` is `<DEFAULT_BRANCH>`, `git rev-parse HEAD` is `mergeParent`, `git rev-parse -q --verify MERGE_HEAD` is `mergeJobTip` and step 2 still passes; otherwise leave it. After a clean abort, or a refusal, restore the copies. Write `merge-conflict.md`, stuck.
6. Run the project's tests on the result. If they fail, reset only when the checkout is on `<DEFAULT_BRANCH>`, `git rev-list --parents -n1 HEAD` shows exactly `mergeParent` and `mergeJobTip` as parents, no tracked file is changed, no Git operation is pending, and step 2's test passes for the paths of `git diff-tree -r -z --no-renames --name-only HEAD <mergeParent>`: `git reset --keep <mergeParent>`, then restore the copies. Otherwise keep the merge. Report and stick.

   **Restoring copies:** first check every one: its destination is absent or holds what `mergeParent` has there, and neither it nor any folder above it is a symlink. If any fails, copy none; report it and keep `main-copies/`.
7. `update` stage `merged` with `merge` `{"mode":"local","commit":"<HEAD>","tested_commit":"<sha|null>"}`, then [closeout](closeout.md) if opted in, then `git worktree remove <path>` and `git branch -d factory/<id>`. Never force; report what stays. Move tracked tickets to Done (the rule for `auto` mode: after the merge, when the user says `/nitm:factory approve`).

## Acceptance

Publish `acceptance` and wait. It is the user's judgement of the delivered commit; approval, tests, a QA `accept` and publication never imply it. A "not yet" leaves the job merged.
