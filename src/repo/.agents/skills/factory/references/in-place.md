# Building in place

Only on `--in-place` or the user's request. The job builds on `factory/<id>` in the main checkout: no worktree, copies or bootstrap (run bootstrap steps by hand if the checkout lacks them), `worktree` `false`, `worktree_path` `null`.

Start only if: the checkout is on `<DEFAULT_BRANCH>`; `git status --porcelain --untracked-files=no` shows nothing outside the feature folders; no other in-place job is open; and no worktree job has a build in progress. Otherwise say which failed and wait.

`git switch --no-overwrite-ignore -c factory/<id> <DEFAULT_BRANCH>`, commit the feature docs, then `update` `branch` and stage `build`. The checkout stays on the branch while the job is open (say so when you stop); before rework or resume, switch back to it only from a clean tree. 

To merge: start on `factory/<id>` with everything the job changed committed, no tracked changes outside the feature folders and no **other** in-place job holding the checkout; `git switch --no-overwrite-ignore <DEFAULT_BRANCH>`; then do [local merge](merge.md#local-merge) as written (off the job's branch, the engine reads its documents and evidence from the approved commit). Skip the worktree removal at cleanup.
