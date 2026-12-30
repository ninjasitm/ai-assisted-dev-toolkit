# The engine (`nitm`)

`nitm` alone writes the job record, checks gates and stores the user's answers. `factory/jobs/<id>/job.json` is its mirror: read it, never write it.
`toolkit: 7` identifies the record format. Optional `toolkitVersion` names the exact toolkit release that started the job; it stays unchanged on upgrade.

Create requires `dueDate` (real `YYYY-MM-DD`), `type` (`feature`, `fix`, `improvement`, `upkeep`) and `priority` (`high`, `normal`, `low`). Optional `parent` has `kind` (`feature`, `epic`, `story`), `ref` (at most 256 bytes), `title` (at most 200), each one line, and optional HTTPS `url`; `followsUp` names an earlier job. `estimateMinutes` (whole number, 1–525600) runs from build start to finish, waits included. Set it before plan confirmation; if an adopted job is past that, in the update that starts the build. `abandonReason` is one line, at most 200 bytes. `startedAt`, `buildStartedAt`, `finishedAt`, `originalEstimateMinutes`, `howItRan`, `stageSeconds` and `stageSince` are engine-set.

## Find it, once per session

`<version>` is `version` in `~/.local/state/nitm-ai-assisted-dev-toolkit/state.json` if `.nitm/toolkit.json` `mode` is `global` or the project has no `.toolkit-version`; otherwise the content of `.toolkit-version`. Run `npx nitm-ai-assisted-dev-toolkit@<version> engine path`, check that the SHA-256 of `path` equals `sha256`, and use that path as `nitm`. If this fails, report why and do only what needs no engine; never fake a result or take a binary from the project or `PATH`.

## Transitions

From the main checkout, one JSON request on stdin, **alone**: no pipe, chaining or command substitution.

```bash
nitm factory transition <<'JSON'
{"schemaVersion":1,"job":"001-demo","op":"update","incarnation":"…","expectedRevision":"…","set":{"stage":"review"}}
JSON
```

Exit `0` ok, `1` fix the input it names, `2` retry, `3` ask the user, `4` refused: do what `error` says, never work around it. Take `incarnation` and `expectedRevision` (strings) from the last reply's `job`; `create`, `adopt` and `resume` need neither.

| `op` | Other fields |
| --- | --- |
| `create` | `record` |
| `resume` | optional `decisionID`. Returns saved answers (`userInput`) and `nextAction` |
| `update` | `set`, `unset` |
| `approach` | `evidence`: `[ref]` of the approach check, made with `--kind review --revision <contentDigest>` of the plan confirmation (`job.json` `decisions`) |
| `completion` | `evidence`: `[ref]`, made with `--kind verification --revision <full HEAD SHA of the build location>`; `documentation`: `{"status":"updated"}` or `{"status":"not_applicable","reason":…}` |
| `approver` | `verdict` `APPROVE` \| `ESCALATE`; with `APPROVE` also `decision`: `{"kind":"approval","prompt":…}` |
| `publish` | `decision`: asks the user |
| `answer` | `replyID`, `decisionID`, `viewedDigest`, `answer`: records the user's chat reply |
| `respond` | `decisionID`, `response`: your reply to a change request |

`ref` is the whole object, not its `id`, printed by `nitm evidence ref --root <checkout holding the file> --kind <kind> --ref <repo path> --revision <rev> < <file>`.

`nitm factory oracle` takes only `answer`, and only in an active `/nitm:autonomously` run; see the `autonomous-mode` skill's `run.md`.

## Asking the user

Publish only from the top-level session. `decision` is `{"kind":K}` with:

| `kind` | Also |
| --- | --- |
| `spec_confirmation`, `plan_confirmation`, `acceptance` | nothing |
| `approval` | `prompt`: your summary of the change (≤4096 bytes), shown to the user |
| `stuck` | `prompt`: why |
| `question` | `subjectID`, `prompt`, `selection` `one`\|`many`, `choices` `[{id,label}]` (≤16), optional `path` |

Show the reply's `display` (if absent, the files in `decision.inputs` and `choiceBlock`) and any `priorRequests`. Then make `nitm factory wait <job>` the **last command** of the turn; the user may answer in chat or in the app.

| `wait` result | Do |
| --- | --- |
| `answered`, `already_picked_up` | `resume`, follow `nextAction` |
| `delivered_elsewhere` | The asking session got it; `resume` shows it. Do not duplicate that session's work |
| `timeout`, `interrupted`, `pending`, `claim_failed` | Wait again, or end WAITING: the answer is kept for `/nitm:factory start <job>` |
| `superseded` | The subject changed: publish again |

A `userInput` entry of kind `repair`: the user can't answer the published decision. Do what it says, then publish that decision again; nothing was approved.

An answer given in chat: `answer` with a new `replyID`, the `decisionID`, `viewedDigest` = `contentDigest`, and `{"selected":["<choice id>"],"feedback":"<their words>"}`. Without a selection it is feedback and approves nothing; `respond`, revise, publish again.

**Never answer, approve or open the app for the user**: record only what they said about what you showed. Never run `nitm factory ui` or `unbind`. Run `auto-pr on` only when the user asked for it, and `oracle` only in a `/nitm:autonomously` run.

## Stuck

When a job cannot go on, `update` stage `needs-human` with `failed_stage` (`spec`, `plan`, `review`, `approve` or `null`), publish `stuck`, wait. **Try again**: redo the failed stage with the user's guidance, keeping all gates and results. **Leave it stopped**: change nothing, end BLOCKED. Outside a `/nitm:autonomously` run, only the user's explicit Try again moves it on: `/nitm:factory start` or `rework` is not one, so publish `stuck` again (it shows the open retry question) and wait. In a run, Oracle may answer `retry_one_round` once per job: one more try or review round. After that the job waits for the user.
