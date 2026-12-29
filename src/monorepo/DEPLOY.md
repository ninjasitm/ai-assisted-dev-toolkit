# Deployment

How this project deploys. Read it before any deploy or release, and before a merge that may start one.

`not known yet` means never guess. Keep these names and headings; the engine reads them. An environment is **unclear** while its "Deploys", "First", "Starts when", "Checks before" or "Proof" is not known, or no longer matches the pipeline. "none" is a known answer for "First" and "Checks before".

An environment this project does not have: delete its whole section. If merging deploys nothing, write exactly `- **Merging into the default branch deploys to:** none` (nothing after `none`; a source note goes on its own line under Merging).

## Rules

1. **Unclear environment:** work it out from CI, platform files, scripts and deploy history. Show the user the section you propose and let them choose: set it up now, or deploy this time without it. If they set it up, write it here, deploy, and commit it with your next change.
2. Deploy one exact commit that passed its checks and, unless the user says otherwise, is already merged. Use its "Starts when"; bypass no approval or protection. Record the deploy first with `nitm factory deploy-log` (op `started`), then its result (`verified` or `failed`). One deploy at a time per environment, carried out by the chat that recorded `started`; after a crash the same identified session repeats `started` and gets the same ID. `deploy_open` means one is unfinished: wait for its result. If its chat is gone, find out from the pipeline and the running version how it ended and record that with its ID and health (`ok`, `degraded` or `down`); a timeout proves nothing. If you can't tell (`outcome_not_established`), start nothing there and ask the user: op `ask`, `kind` `outcome`, `id` the deploy ID; without the app, send `choice` (`deploy` or `hold`) and their `words`. `deploy` permits closing only this deploy: if it is still open, record `failed` with `id`, `evidence`, `cause` and `health` `unknown`. Another chat may record results, never carry out that deploy. Ask other questions via op `ask` too. Continue only when their latest applicable answer is `deploy`, or `without` for a missing guide; `hold` stops it, and `setup` alone permits no deploy. Words and requests never give permission; if the words are unclear, leave out `choice`, show `question.choices` and ask again.
3. Say "deployed" only when Proof shows that commit, or its merge, running and healthy; otherwise say in progress, not verified or failed.
4. **Look for what "Ask first" names early:** when planning and again before the deploy. Get the user's yes to that exact change in that environment; a yes already given counts. Only that deploy waits.
5. **Repair a failed or unverified deploy.** Find the cause in the pipeline's evidence. If users are affected, first restore health as "If it fails" says. Fix the cause the normal way, deploy again and prove it. After 3 more deploys, ask before going on; one may be an unchanged retry, only for a fault shown temporary. To make it pass, never change real data, secrets or anything outside the repository, and never weaken a check: ask.
6. If a deploy shows a line here is wrong, propose the fix and change it after the user's yes; only the user decides an "In autonomous runs" line.
7. Report plainly: what is live, where, and what is not; links last.
8. **No CI:** write `Checks before: none`; a deploy then needs no checks if that line is committed on the default branch and the commit shows none. If its merged request shows checks, they must all have passed.
9. Deploy answers expire after seven days; holds and withdrawals last until the user changes them.

## Merging

- **Merging into the default branch deploys to:** not known yet
- **A merge that deploys is a deploy:** these rules apply to it.
- **Pull requests in autonomous runs:** ask
- **Merging without CI:** it may go ahead when no check appears 5 minutes after publishing.

## Staging

- **Deploys:** not known yet (apps or services, and where)
- **Starts when:** not known yet (merge to a branch, tag, workflow or command)
- **First:** not known yet (order, or another environment)
- **Checks before:** not known yet
- **Proof:** not known yet (how to read the running commit; a health check)
- **If it fails:** not known yet (how to restore the last healthy version; this does not undo a database change)
- **Ask first:** database changes that could delete data or can't be undone; changes to how this environment deploys
- **In autonomous runs:** ask
- **Source:** not known yet (files, or user and date)

## Production

- **Deploys:** not known yet
- **Starts when:** not known yet
- **First:** not known yet
- **Checks before:** not known yet
- **Proof:** not known yet
- **If it fails:** not known yet
- **Ask first:** database changes that could delete data or can't be undone; changes to how this environment deploys; someone else's work that isn't live yet
- **In autonomous runs:** ask
- **Source:** not known yet

Autonomous runs: `yes` = no need to ask, `ask` = only if the user's command names it, `never` = not in a run. Match environments to the project. Never write secrets here or copy credentials into commands, reports, evidence, chat or Oracle questions; redact first.
