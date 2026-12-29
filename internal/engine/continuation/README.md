# CI continuation (`internal/engine/continuation`)

Noninteractive, replay-safe continuation of toolkit v7 jobs (T11, plan P1). One entry point:

```go
func Run(ctx context.Context, root, stateDir string, input []byte, host Host) (contract.Decision, error)
```

- `root`: the repository checkout that backs evidence files.
- `stateDir`: the engine state directory (`internal/state`).
- `input`: one versioned JSON request (below).
- `host`: the protected CI host, or `nil` for no trust.

`Run` returns an error **only** for malformed input or empty `root`/`stateDir`; the caller exits 1. Every other result is a `contract.Decision`, and its `ExitCode()` is the process exit status:

| Exit | Outcome | Typical blockers |
|---|---|---|
| 0 | `ok` | none. Next actions may still name agent work (`verify_tests`) or `await_operator_acceptance` |
| 1 | `failure` | `host_facts_invalid`, `evidence:<id>` (missing, altered or fabricated), `evidence_unattested:<id>`, `roadmap_inconsistent`, `job_not_found`, `state_corrupt`, `workflow_invalid` |
| 2 | `waiting` | `host_unavailable`, `publication_not_ready`, `concurrent_update`, `action_uncertain:<id>`, execution `in_flight`/`outcome_unconfirmed` |
| 3 | `decision_required` | workflow human gates (`confirm_plan`, `confirm_outcome`, `amend_and_reconfirm_outcome`, `review_protected_configuration`, …), `confirm_plan_only` |
| 4 | `refused` | `no_trusted_host`, `identity_missing`, `identity_mismatch`, `stale_revision`, `repository_mismatch`, `no_provider:<kind>`, execution `authority_refused` |

The most severe blocker sets the outcome (failure > refused > decision > waiting). Lists are bounded by `contract.MaxListItems`, most severe first.

## Exact CI request (schemaVersion 1)

Strict JSON: unknown fields are rejected. Approvals, readiness facts, acceptance, job identity and verified test IDs **cannot** be expressed in the request. The same file is `testdata/ci-resume.json` and is run by `TestDocumentedRequest`.

```json
{
  "schemaVersion": 1,
  "command": "resume",
  "job": "onboarding-fix",
  "repository": "github.com/example/app",
  "revision": "3f2c9a1",
  "requests": [
    { "kind": "task", "ref": "docs/features/onboarding/task.md" }
  ],
  "workflow": {
    "intakeRevision": "intake-1",
    "assessmentRevision": "intake-1",
    "implementation": { "id": "impl", "producer": "builder-session" }
  },
  "verification": [
    {
      "id": "ev_2be7870eddf73846c987a34a61277cd1ec0f79ffb81f876da112ed165ab49367",
      "kind": "test",
      "ref": "test-results/unit.txt",
      "digest": "sha256:85c845be1197f2052a9c450f1c50434d9bc46dc680f0491a63f3ba60c098e39b",
      "revision": "3f2c9a1"
    }
  ],
  "actions": [
    { "kind": "create_pr", "destination": "main" },
    { "kind": "merge", "destination": "main" },
    { "kind": "deploy", "environment": "production" }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `command` | yes | `resume` (reconcile, record, act) or `validate` (read-only: no filesystem, state or external writes; does not create `stateDir`) |
| `job` | yes | Job ID (`state.ValidJobID`) |
| `repository` | yes | Must equal the host's protected repository |
| `revision` | no | The event's revision. With a host, any other value than the protected revision is refused (`stale_revision`). Without a host it is the (untrusted) revision for local evidence binding |
| `requests` | no | Authoritative request references; when present, `resume` writes the handoff. When omitted, `resume` refreshes an existing handoff from its own references (see Handoff) |
| `workflow` | no | Agent progress: `mode`, `changed`, `uncertain`, `maintainerGates`, `intakeRevision`, `assessmentRevision`, `brainstormRevision`, `prd`, `prdReference`, `spec`, `plan`, `approach`, `implementation`, `rework` (`{id, revision, producer}`), `reworkClass`. **Under a host only the gating fields count**: `changed`, `uncertain`, `maintainerGates` and `mode: plan`. Subjects and revisions come from `Facts.Progress`. Without a host the request's progress is used, but nothing it says can pass a gate, because there are no approvals. `implementation.revision` is always forced to the current revision |
| `verification` | no | Test or verification `EvidenceRef`s with digests. Each is checked against `root`. One that fails (missing, altered, outside the repository) fails the run (exit 1). A digest alone never establishes passing tests: see `Facts.VerifiedTests` |
| `actions` | no | Up to 16 effects `{kind, artifact, destination, environment, params}`, run in order. Repository, revision and job come from protected facts, so the stable `ActionID` always binds the current revision |
| `restrict` | no | Project restriction: when present, even `[]`, it narrows operator policy to the listed `GrantScope`s. It never widens it. `null` means absent |

## Protected host protocol

```go
type Host interface {
    authority.Host                                     // Current(ctx, intent) (authority.Facts, error)
    Facts(ctx context.Context, job string) (Facts, error)
    Provider(kind contract.ActionKind) execution.Provider
}
```

The host is the trusted execution boundary. Its implementation must read protected storage: operator policy outside the repository, protected CI grants, or a credential broker. It must never read repository files, job records, CI event payloads or environment variables that the project controls.

- **`Facts`** is called once per run. An error means waiting (exit 2): nothing is written. Fields:

  | Field | Required | Meaning |
  |---|---|---|
  | `Repository`, `Revision` | yes | Repository identity and the current revision of the checkout under test |
  | `Identity` | yes | `{Job, Route, Mode}` from approved intake. Starts an absent job, and must equal the stored route and `workflow.mode` of an existing one; otherwise the run is refused (exit 4) and nothing is written. `Route` must be resumable: `supplied_task`, `fix_maintenance`, `full_feature`, `adjustment`, `plan_only` or `other`. `Mode` is `plan` or `factory` |
  | `Progress` | for any gate | The current subjects: intake, assessment and brainstorm revisions, `prd`/`prdReference`, `spec`, `plan`, `approach`, `implementation` (`id`, `producer`), `rework` and `reworkClass`. Approvals bind only to these exact subject revisions. `nil` fails closed at intake |
  | `VerifiedTests` | to pass tests | IDs of `EvidenceRef`s the host verified as successful required tests at `Revision` (for example from the protected CI test step). Tests pass only when at least one listed ID matches a digest-intact current ref in the request or on the job. A current request ref that is not listed fails the run, so a mix of valid and invalid evidence never passes |
  | `Approvals` | per gate | Independent verdicts and artifact confirmations (`contract.Approval`). Where a route requires a Spec, the gate B verdict and Plan confirmation must set `specRevision` to the confirmed Spec revision and be recorded after that confirmation |
  | `IntakeConfirmed`, `PlanOnlyConfirmed`, `MaintainerGates`, `DocumentationReady`, `ProtectedReady`, `PublicationReady` | per route | Authenticated readiness facts. A `plan_only` job needs `PlanOnlyConfirmed` on **every** protected run; without it the run returns `confirm_plan_only` (exit 3) and the job neither completes nor publishes |
  | `Initiative` | no | Approved roadmap initiative (`I-<n>`) this job delivers. A malformed value fails the run. Persisted as `roadmap.initiative` on an incomplete job, then bound at completion to the completion revision and attested evidence ID (below) |
  | `UnmatchedFeature` | for unlinked supplied features | Protected intake's stable feature ID, source reference and original timestamp. Execution requests a scoped `record_pending` write independently of delivery. `recover_pending` means persistence was unconfirmed. Keep the original source available to `syncer.Service.Sync` until reconciliation. Omit for routine tasks and known mappings. |
  | `Feature` | for managed-feature promotion | Stable feature ID (`F-<n>`) this job creates or adopts into the managed lifecycle. Its disposition comes **only** from the `docs/roadmap.json` feature registry. It is resolved as part of the existing Spec confirmation (plan-only: Plan confirmation), never as a separate gate. While unresolved, that same decision (`confirm_spec` / `confirm_plan`, exit 3) names the missing disposition and adds `register_feature_disposition`. A confirmation recorded without a disposition still fails closed. An initiative association always resolves it. Operational classification resolves it only with `NonProduct`, and never on `full_feature`. A pending reconciliation entry is not a disposition. When `Initiative` is empty, the registered initiative is inherited and bound for delivery as below. An `Initiative` that disagrees with the registry, or that the registry does not record, is a conflict in either direction: completion and its delivery binding revert, and the disputed initiative is never persisted. Omit for routine, supplied and fix work. A supplied `UnmatchedFeature` that the registry already maps is reused, and no pending entry is recorded |
  | `NonProduct` | for operational dispositions | Protected intake's explicit classification of `Feature` as genuinely non-product work (maintenance, tooling, operations). Without it, ambiguous managed routes (`adjustment`, `other`, `plan_only`) need an initiative association. The request cannot assert it. Operational maintenance on the exempt `fix_maintenance` and `supplied_task` routes needs no disposition |
  | `Acceptance` | no | Explicit operator acceptance (below) |
- **`Current`** is called by `execution.Executor` immediately before **each** privileged effect. It must return fresh policy, grants bound to the exact `ActionID`, revocations, time and `HostProtections`.
- **`Provider`** returns the protected provider for a kind, or nil to refuse it. Providers deduplicate on the `ActionID`, and `Observe` answers from the external system. They obtain credentials out of band.
- **`Acceptance`** must be the operator's explicit approval: `kind: acceptance`, `subject: job:<id>`, and `subjectRevision` equal to the job revision the operator saw in the decision or handoff. CI results, tests and publication never produce it.
- **Job creation:** protected tooling can also create a job directly with `continuation.Start(stateDir, Identity{...})`. Replaying `Start` for the same identity is a no-op. Later protected runs still require a matching `Facts.Identity`.

Do not pass a typed nil pointer as `Host`, because Go treats it as a non-nil interface. Pass a literal `nil` for no trust.

### Invoking from a protected target CI host

In a protected job, `nitm host ci validate` and `nitm host ci resume` use the operator command through `internal/hostcmd`. The command in the JSON request must match the selected subcommand. See [runner provisioning](../../../src/repo/docs/guides/ci-continuation.md). Only the protected context holds grant and credential access. An embedded Go wrapper can also link a host implementation and call `Run`:

```go
type ciHost struct{ /* protected clients: policy store, grant store, providers */ }

func (h *ciHost) Facts(ctx context.Context, job string) (continuation.Facts, error) {
    // From protected storage: identity, progress subjects, verified test IDs,
    // approvals, readiness and acceptance for the current revision.
}
func (h *ciHost) Current(ctx context.Context, in contract.ActionIntent) (authority.Facts, error) {
    // Read current operator policy, grants bound to in.ID(), revocations, time, host protections.
}
func (h *ciHost) Provider(k contract.ActionKind) execution.Provider { /* PR, merge, deploy clients */ }

func main() {
    input, _ := io.ReadAll(os.Stdin)
    d, err := continuation.Run(ctx, repoRoot, stateDir, input, &ciHost{ /* ... */ })
    if err != nil {
        os.Exit(int(contract.ExitFailure))
    }
    contract.Encode(os.Stdout, d)
    os.Exit(int(d.ExitCode()))
}
```

The default CLI passes `host = nil`.

## Behavior

0. **Roadmap refresh (FR-6).** On a protected `resume` (not `/nitm:plan`), stale or missing generated `docs/roadmap.md` with valid `docs/roadmap.json` is regenerated through the journaled executor (the provider re-checks the approved digest pair under the roadmap writer lock with `roadmap.Repo.SyncExpected`) as `roadmap_write` `{artifact, destination: docs/roadmap.md, params: {operation: regenerate_markdown, source_digest, markdown_digest}}`. This needs a protected grant bound to that exact intent. Without one nothing is written or journaled, and `regenerate_roadmap_markdown` is reported. Conflicting, invalid or absent roadmap files are never touched, and `validate` and nil hosts never write.
1. **Reconcile.** `resume` runs `state.Recover`; `validate` opens the store with `state.OpenExisting` and never creates anything. A corrupt record fails the run. The job is loaded, or started from `Facts.Identity`. Under a host its stored route and mode must agree with `Facts.Identity`. With a nil host an absent job is `job_not_found`.
2. **Evidence.** Request evidence and job evidence bound to the current revision are rechecked against `root` by digest. Evidence from earlier revisions is history. Only refs the host lists in `VerifiedTests` count as passing tests, so a nil host never passes tests. Digest-intact request evidence is recorded on incomplete jobs, also without a host.
3. **Evaluate.** `workflow.Evaluate` runs with the stored route (`existing: true`), so `plan_only` and every other resumable route continue through their gates. Under a host, subjects come from `Facts.Progress`. Without a host every authenticated fact is false.
4. **Transition.** This step runs only with a host, as one revision-checked commit:
   - The job is marked `complete` when the workflow reaches `complete` (implementation, attested tests and reconciled documentation, FR-8) or `publication_ready`. Documentation is checked at completion only, so work already complete at the same revision is not gated again. Protected configuration and publication readiness gate publication only. In the same commit the attested evidence is put on the job, `continuation.revision` records the revision, and `continuation.verification` records the exact attested evidence ID. A `verification`-kind ref is preferred, because roadmap delivery accepts only that kind.
   - The work changed when the current revision differs from `continuation.revision`, `changed` is set, the host supplies a different `Initiative`, or the job lacks `continuation.verification`. Completion, acceptance and publication then revert to `in_progress`, `unaccepted` and `none`. `continuation.revision`, `continuation.verification` and `roadmap.initiative` are removed, and the host must supply the initiative again. A lost acceptance is recorded in `continuation.invalidated_acceptance`.
   - At the same completion revision, with no change, a later attested `verification` record replaces a `test`-only proof through `execution.Lifecycle.UpgradeProof`. The record is added (the earlier proof stays on the job) and becomes `continuation.verification`. A genuine prior acceptance that is still current stays accepted: its record is unchanged, the proof it approved is kept in `execution.acceptance.proof`, only its work fingerprint is re-recorded for this upgrade, and no prompt is added. The handoff and a replay agree. A stale acceptance is never revived, and changed work or a new revision still invalidates acceptance. A weaker or unattested proof never replaces a stronger one.
   - A concurrent writer yields `concurrent_update` (exit 2). Rerun the job.
5. **Uncertain actions.** Earlier in-flight journal entries for the job that this run does not execute are reconciled by `Observe` only, never retried. Every protected `resume` then re-derives a pending publication from the recorded request (`Lifecycle.ResyncPublication`), journal only, so a result settled by an interrupted earlier run is never left stale. An observation-only resume therefore publishes once every requested action is confirmed. A partially journaled chain stays `pending`.
6. **Acceptance.** A host `Acceptance` is applied through `execution.Lifecycle.Accept`. If it is stale, belongs to another job or arrives before completion, it is not applied. Re-acceptance is then offered as `await_operator_acceptance`, or as `reaccept_changed_work` after invalidation. Neither blocks publication.
7. **Effects.** Effects run only with a host, in `resume`, when the workflow state is `publication_ready`, after the roadmap check (below) passes, and only when the run has **no blocker of any kind** (integrity, readiness, roadmap, uncertain action or decision). They run in order through `execution.Executor`: intent is journaled first, `authority.Authorize` runs immediately before each effect, and lost acknowledgments are reconciled. Execution stops at the first effect that does not succeed. The whole request is recorded as `pending` (`Lifecycle.SyncRequested`) **before** the first effect. Afterwards publication is derived from the journal for that request and stays `pending` unless every requested action succeeded, including actions refused before journaling. A replayed event returns the recorded results without a new effect. **Roadmap check:** every run, `resume` or `validate`, with or without actions, runs `roadmaps.Run(root, stateDir, "validate", false)` read-only after the transition. When it fails (invalid JSON, independently modified Markdown, PRD or delivery-evidence problems), a `publication_ready` job is reported as `complete` with `roadmap_inconsistent` (exit 1). Recorded completion is unaffected. Before completion the failure is reported as `reconcile_roadmap` without blocking. Target repositories need the bootstrapped `docs/roadmap.json` and `docs/roadmap.md` pair.
8. **Handoff.** When `requests` are present, `resume` writes the validated handoff to `<stateDir>/handoffs/<job>.json` atomically. When they are omitted and a handoff already exists, `resume` refreshes it from that handoff's own request references, so it is never left stale. The prior file is read safely: a regular, non-symlinked file in a non-symlinked directory, at most 1 MiB, strictly decoded, structurally valid, and for the same job and repository. The references confer no authority. A prior handoff that is unsafe, malformed or foreign fails the run with `handoff_failed` and is not replaced. With no prior handoff and no references, nothing is written. `validate` never writes the handoff. It lists open questions (human-decision and authorization blockers), decisions already made (confirmed outcome, plan-only confirmation, registered feature disposition, applied verdicts and confirmations), and the applicable approvals (`workflow.Applicable`: current, non-superseded, independent records only). Host acceptance records are never copied; only the lifecycle's current acceptance appears. The file is listed in `decision.evidence` as `nitm-state://handoffs/<job>.json` with its digest.

Completion, publication and acceptance stay independent. Completed-but-unaccepted work publishes when it is authorized.

### Job attributes

- `continuation.revision`: the revision at which completion was established.
- `continuation.verification`: the exact host-attested evidence ID recorded at completion.
- `roadmap.initiative`: the protected initiative association.

Roadmap delivery validation (`internal/engine/roadmaps`) accepts a `delivered` initiative only through a complete job carrying all three attributes. The job's evidence must include a `verification` record whose ID is `continuation.verification`, whose revision is `continuation.revision`, and whose digest still matches the checkout. Historical evidence of other revisions, and evidence the host never attested, does not count.
- `continuation.invalidated_acceptance`: the revision whose acceptance was invalidated.
- `workflow.mode`: read only. `plan` means the job never executes.

### Not covered here

Tracker reconciliation belongs to other T11 composition.
