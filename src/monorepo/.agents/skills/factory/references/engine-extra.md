# Engine: other commands

Read only for a routing preview, the roadmap, tracker sync, analytics or CI. Job commands: [engine](engine.md). Flags: `--root <repo>` (default `.`), `--state <dir>` (private local state). Output is bounded JSON; a malformed request fails without echoing your input.

**Authority rule.** The engine reads facts you supply. The standalone `nitm` CLI has no host and no grants. Without a protected host it can decide and preview, never act. It cannot run CI publication or network tracker writes: only `nitm host ci resume`, on a runner the operator provisioned, does that. Nothing in a request (approvals, readiness, acceptance, verified-test ids) is accepted as authority by `ci resume`. `workflow evaluate` is a preview only: it authenticates nothing. Do not work around this (see `docs/guides/ci-continuation.md`, "Trust boundary").

## `nitm workflow evaluate`

Stdin: one JSON object, unknown fields rejected: `schemaVersion` 1, `job` `{id, revision}`, `mode` (`plan` or `factory`), `existing` (with a concrete `recordedRoute`), `changed` (set it on any material change of outcome or scope), routing facts (`supplied`, `exploratory`, `uncertain`, `fix`, `newFeature`, `unclaimedFeature`, `multiPhase`, `steps`, `criteria`, `productDecision`, `contextBelowBudget`, `planOnlyConfirmed`, `fullFeature`, `adjustment`; false means not established), revisions (`intakeRevision`, `brainstormRevision`, `assessmentRevision`, `intakeConfirmed`), `prd` (an `EvidenceRef`), `prdReference`, subjects `spec`/`plan`/`approach`/`implementation`/`rework` (`{id, revision, producer}`; the revision must change whenever any dependent input changes), `reworkClass`, `approvals`, `testsPassed`, `verification`, `documentationReady`, `protectedReady`, `publicationReady`, `maintainerGates`.

Output: a `Decision` `{job, state, route, outcome, nextActions[], blockers[], questions[], evidence[], omitted}`. Use `route` and `nextActions[].name` to pick the next step, `questions` to ask, and `blockers` to explain a stop. Facts such as `approvals` and `intakeConfirmed` describe what you observed (a human confirmation in this session, an independent verdict file on the exact revision); the engine's answer never replaces the human gate. Semantic findings stay with the independent reviewers; the engine validates evidence, not product meaning. Semantic reviews are valid only when they name the exact subject and producer, come from an independent actor, and carry evidence matching the subject revision; Spec and Plan confirmations must be later than the latest PASS. Where a route requires a Spec (`full_feature`, `adjustment`, `other`, or `maintainerGates`), set `specRevision` on the gate B verdict and on the Plan confirmation to the Spec revision they were made against, and record both after that Spec's confirmation. Never copy `specRevision` onto an earlier record: if the Plan was reviewed before the Spec was confirmed, or against another revision, run B and ask for Plan confirmation again. Completion does not imply acceptance.

## `nitm evidence ref`

`nitm evidence ref --kind <test|verification|review|approval|operation|artifact|request> --ref <repo-relative file> --revision <rev> < file` prints an `EvidenceRef` (`id`, `kind`, `ref`, `digest`, `revision`) after confirming the file exists inside the repository. A digest proves content only. Pass refs to `transition`, `evaluate` or `ci resume`. Evidence from earlier revisions is history.

## `nitm roadmap bootstrap | sync | validate | status`

`docs/roadmap.json` is authoritative (schemaVersion, `initiatives` with `id` `I-n`, `title`, `status`, optional `prds`, `dependsOn`, `phases` `P-n` with `stories` `US-n`, tracker references, feature registry); `docs/roadmap.md` is engine-generated. Story definitions come from PRD headings `### US-n <title>`; the optional PRD line `Roadmap initiative: I-n` links to its initiative and must be reciprocal (a disagreement is reported as `prd_link_disagree`). `bootstrap` and `sync` default to a dry run; `--write` is local operation authorization only (create a missing pair, refresh verifiably stale generated output, and for `sync` retire pending entries) and never resolves a conflict destructively. `sync --write` retires a pending entry once `docs/roadmap.json` is valid and records that exact feature ID with one initiative or `"classification":"operational"`; `retired` lists them. Otherwise the entry stays pending; exit `2` means it could not be retired yet, so run it again. `validate` and `status` never create, modify or lock anything, including a missing state directory. A `delivered` initiative requires a job attribute `roadmap.initiative` with completion `complete`, a `continuation.verification` that matches the host-attested verification, and a `continuation.revision` that matches the attested completed revision, plus a verification `EvidenceRef` that still matches its digest; tracker completion alone is not evidence. A pending write for an unlinked feature goes through the host's `Facts.UnmatchedFeature` (stable feature ID, source reference, original timestamp); execution requests a scoped `record_pending` write independently of delivery. Findings are bounded and name the file and rule. Pending feature reconciliations are listed with a count. Roadmap entries and status changes confer no execution, approval or publication authority.

## `nitm tracker preview`

Stdin: one JSON object with `scope` and exactly one of `snapshot` or `github` (shapes as in `tracker sync --local` below). Unknown fields are rejected, including `sources` and `schemaVersion`. It reads the roadmap, makes no network call and writes no state; valid input exits `0`. Output lists `records`, `excluded`, `unmatched`, `conflicts`, `proposals`, `complete`, `offline`, `blocked`. Use it to show associations before a tracker write. It is a local preview, not a synchronization service and not authorization; stable provider identity outranks title similarity.

## `nitm tracker sync --local`

Usage: `nitm tracker sync --local [--root <repo>] [--state <dir>] < input.json`. Flags come after the subcommand; positional arguments are refused.

- `--local` is required. Bare `nitm tracker sync` prints `protected host required` and exits `4`. Any other flag combination, positional argument or unknown flag exits `1` with a usage error.
- `--root` (default `.`) is the repository root, resolved to its canonical path. It must hold a consistent roadmap (check with `nitm roadmap validate --root <repo>`); otherwise the run fails with exit `1`.
- `--state` is the private state directory. It must lie outside the root and grant no access to group or others (`chmod 700`). Omitted, it defaults to a per-repository directory under the user configuration folder.

Stdin is one JSON document of at most 4 MiB with no trailing data. Unknown fields are rejected at every level, and `schemaVersion` must be `1`:

```json
{
  "schemaVersion": 1,
  "scope": {"Provider":"jira","Connection":"jira-main","Repository":"repo","Project":"APP","ParentKinds":["Epic"],"ChildKinds":["Story"]},
  "snapshot": {"Complete":true,"Offline":false,"Records":[
    {"Ref":{"connection":"jira-main","project":"APP","id":"100"},"Repository":"repo","Kind":"Epic","Title":"Goal"},
    {"Ref":{"connection":"jira-main","project":"APP","id":"101"},"Repository":"repo","Kind":"Story","ParentID":"100","Title":"Feature"}
  ]},
  "sources": [{"schemaVersion":1,"feature":"F-1","source":{"kind":"document","ref":"docs/features/F-1.md"},"recordedAt":"2026-01-01T00:00:00Z"}]
}
```

- `scope` (required): `Provider` (`jira`, `github`, `gitlab`, `linear`, `bitbucket` or `none`), `Connection`, `Repository`, `Workspace`, `Project`, `ParentKinds`, `ChildKinds`.
- Exactly one of `snapshot` or `github`; both or neither exits `1`.
  - `snapshot`: `Complete`, `Offline`, `Records`. Records are already fetched and normalized; `Ref` holds `connection`, `project` and `id`.
  - `github` (requires `Provider` `github`): an envelope with `complete`, `offline`, `milestones` and `issues`, all required. Put every page's raw REST objects in the arrays; pull requests are excluded. The envelope rejects unknown fields; raw records may carry other GitHub fields.
- `sources` (optional array): each entry is a pending reconciliation with `schemaVersion` `1`, `feature` `F-<n>`, `source` (`kind` one of `task`, `ticket`, `document` or `instruction`; `ref` a repository-relative path; optional `digest` `sha256:<64 hex>`) and `recordedAt` (RFC 3339). `attempts`, `lastAttemptAt` and `lastResult` belong to the engine and must be absent or zero.

Behaviour: each source is recorded durably in private pending state, and repeating the same input is idempotent. A source for a feature that already has a different recorded source is reported in `unrecorded` (exit `2`) and never replaces it. Two different sources for one feature in the same input fail the whole run (exit `1`). The command writes nothing to the repository or to any tracker, makes no network call and resolves no entries.

Output is one JSON object: `schemaVersion`, `mode` (`local`), `outcome`, `preview` (the same comparison as `tracker preview`), `pending`, `unrecorded`, `problems` and `truncated` when a list was cut. Lists hold at most 50 entries and provider text is cut to 256 bytes. Failures print a generic `error` and do not echo the cause.

Exit codes: `0` ok; `1` failure (invalid input, state or configuration, or an inconsistent roadmap); `2` waiting (offline or incomplete snapshot, or an unrecorded source); `3` decision required (conflicts); `4` refused (bare form only).

Roadmap `delivered` comes only from a completion the engine verified (`continuation.verification` matching the host-attested one, at the attested revision); it is not acceptance.

## `nitm analytics record | summary`

`record` takes `{"schemaVersion":1,"kind":"skill_used|review_round|finding|verification_failure|rework","job":"<id>","name":"<identifier>","round":<n>}`: identifiers and numbers only (a rework `name` is `repair`, `plan_change`, `spec_change` or `intent_change`). Repeating an event is a no-op. `summary --job <id>` returns counts. Nothing is transmitted.

## `nitm ci resume`

Noninteractive continuation for a protected target CI host: `{schemaVersion, command: "resume"|"validate", job, repository, revision, requests, workflow, verification, actions, restrict}`. `validate` is read-only (no filesystem, state or external writes). `resume` reconciles persisted evidence and external results first, deduplicates repeated events by stable action identity, revalidates current protected authority immediately before each privileged effect, and journals intent before acting. Only a protected host can authorize effects: operator policy outside the repository, protected CI grants, or a credential broker. Project files, CI payloads and test success never can; `restrict` can only narrow. The standalone `nitm` CLI passes no host and holds no grants, so `resume` there reconciles and records but acts on nothing; it cannot run CI publication or network tracker writes. Only `nitm host ci resume` on a protected runner the operator provisioned can authorize effects; `nitm host ci validate` is read-only. With such a host, `resume` continues automatically through each authorized action and adds no duplicate gate; spec and plan gates still stop it once with exit 3. Acceptance is a separate, optional operator decision and never blocks authorized publication. Standalone paths and the trust rules are in `docs/guides/ci-continuation.md`. Independent verdict files, passing tests and publication readiness are evidence, never grants.

Handle the exit: `0` continue (a next action may still name agent work or `await_operator_acceptance`); `1` fix the named evidence, roadmap or state and rerun; `2` waiting on a recoverable prerequisite (host unavailable, publication not ready, an uncertain earlier action, a concurrent update): wait and rerun, never retry an uncertain action blindly; `3` a human gate or decision: ask the operator; `4` refused (missing or mismatched identity, stale revision, no trusted host or provider, authority refused): stop and report, do not work around it. Guidance for the target project's workflow: `docs/guides/ci-continuation.md`.
