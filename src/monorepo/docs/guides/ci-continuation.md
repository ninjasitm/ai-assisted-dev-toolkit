# CI Continuation (toolkit v7)

How a target project resumes a toolkit job from CI. This guide is **non-activating**: nothing here registers a workflow, creates a credential or grants authority. Provisioning a protected runner is an operator action taken outside the project. Copy the example only after your operator has reviewed it. Pilot support for any CI provider is not claimed.

Authoritative references (in the toolkit module): `internal/engine/cli.go` (the `nitm host` dispatch), `internal/hostcmd/` (protocol, transport and adapters), `internal/authority/` (policy, standing rules and grants), `internal/engine/continuation/README.md`, `internal/workflow/README.md`, `internal/engine/roadmaps/roadmaps.go` and `internal/engine/tracker.md`. If this guide and those disagree, they win.

## Engine commands

Every command prints one JSON outcome and exits 0 ok, 1 failure, 2 waiting, 3 decision required, 4 refused: `nitm workflow evaluate`, `evidence ref`, `ci resume`, `roadmap bootstrap|sync|validate|status`, `tracker preview`, `tracker sync --local` (private pending reconciliation, no remote effects), `analytics record|summary`, `runtime handle`. Roadmap writes need an explicit `--write`. Harness wrappers stay thin: call the binary, report its outcome, and never infer approval, acceptance or publication authority from output.

## What runs where

| Piece | Trust | Can do |
| --- | --- | --- |
| Standalone `nitm` CLI (`nitm ci resume`, `nitm tracker preview`, `nitm tracker sync --local`) | **Untrusted.** No host, no grants | Read-only validation, reconcile evidence, record digest-intact evidence, local previews. It cannot pass tests, approve, accept, run CI publication, perform network tracker writes or any other external effect. Requested actions are refused (`no_trusted_host`, exit 4) |
| Protected invocation (`nitm host ci validate\|resume`, `nitm host tracker preview\|sync`) on an operator-provisioned protected runner | **Trusted** only where the operator provisioned it. Reads operator policy and live facts from protected storage | Everything the operator authorized, one effect at a time, revalidated immediately before each. Inactive unless the operator provisions it |
| Host command (`command.path` in `host.json`) | **Operator-controlled**, pinned by SHA-256, outside the project | Performs provider reads and writes, re-reads policy and revocations at each effect, and deduplicates by action ID. Holds its own provider credentials |

Interactive Factory approval is confined to its displayed push and request in that session. It cannot be passed to CI or used to override a refusal.

The standalone CLI never becomes privileged because CI ran it. See [Protected invocation](#protected-invocation) for the commands that the provisioning turns on, and [Standalone paths](#standalone-paths-no-host) for what runs without it.

## Trust boundary

- **Installing or upgrading `nitm` never enables the host.** The same binary ships everywhere. The `host` commands act only when the operator's files exist on a protected runner and pass every check in [Provisioning](#provisioning-operator-outside-the-project). Nothing enables them from inside the project: not a flag, an environment variable, a request field, a repository file, a job record or a CI payload.
- **Protected CI only.** Provision the host only on a runner used for protected delivery: a protected branch or environment, and secrets unavailable to untrusted pull-request code. Never provision it on a developer workstation or on a runner that executes pull-request code.
- **Authority comes only from the protected host.** Operator policy (`policy.json`) and the live facts that the host command returns (grants, standing rules, revocations, host protections) come from protected storage outside the repository. They are never read from repository files, job records, event payloads or project-controlled environment variables.
- **Project code never runs privileged.** The host command is a pinned program the operator provisions outside the project. A project cannot name a command, credential, host identity or proof, and the host takes none of them from the request.
- **Deny every direct workaround.** Do not vendor or copy the `internal/` packages, run a modified or unverified `nitm` binary on a protected runner, script around its exit codes, or call git push, a forge CLI, a deploy tool or a tracker API from a CI step to stand in for a protected effect. Do not put approval, acceptance, verification or grant values in a request to make an action run. If a workaround looks necessary, stop and report it to the operator.

## Protected invocation

Run each command from the checkout root. The checkout root is the working directory, and the command takes no path or identity flags.

| Command | Stdin | Effects |
| --- | --- | --- |
| `nitm host ci validate` | A continuation request with `"command":"validate"` | Read-only. Apply is refused unconditionally |
| `nitm host ci resume` | A continuation request with `"command":"resume"` | Reconciles first, then performs each authorized external action one at a time, journaling intent before it acts |
| `nitm host tracker preview` | `{"schemaVersion":1}` | Read-only discovery and comparison. No mutations |
| `nitm host tracker sync` | `{"schemaVersion":1}` | Authorized tracker and roadmap writes, one at a time, journaled |

Tracker input is only `schemaVersion`. Scope, mappings, authority and identity are never accepted on stdin. Output and exit codes follow the table in [Exit codes](#exit-codes). When the host cannot open, the command prints `protected host required` and exits 4 without naming the cause. Work through [Recovery and rollback](#recovery-and-rollback) rather than guessing.

### Provisioning (operator, outside the project)

`<config>` below is the runner user's configuration directory: `${XDG_CONFIG_HOME:-$HOME/.config}` on Linux and `$HOME/Library/Application Support` on macOS. Protected invocation runs on Linux and macOS only. On other platforms it refuses, and the standalone commands are unaffected.

| Path | Requirement |
| --- | --- |
| `<config>/nitm/` | Directory owned by the runner user, mode `0700` |
| `<config>/nitm/protected-state/` | Created in advance, owned by the runner user, mode `0700`. Holds the persistent journal. Never share it between repositories or runners |
| `<config>/nitm/host.json` | Regular file owned by the runner user, with no group or other permission bits (`0600`) |
| `<config>/nitm/policy.json` | Regular file owned by the runner user, with no group or other write bits (`0600` recommended) |
| `command.path` (the host command) | Regular file owned by root or the runner user, not group- or world-writable. Outside the checkout and outside `<config>/nitm/`. It must not contain the checkout either |

Every path component must be free of symlinks. Every ancestor directory must be owned by root or the runner user and must not be group- or world-writable, except a root-owned sticky directory. The checkout must not lie inside `<config>/nitm/` and must not contain it, so do not run from a home directory that holds the configuration directory. The checks are strict. If any one fails, the host refuses.

`host.json` takes exactly these keys, with no nulls, no unknown keys and no duplicates:

```json
{
  "version": 1,
  "protection": "operator-provisioned-runner",
  "repository": "example/repo",
  "workflowRefs": ["example/repo/.github/workflows/nitm.yml@refs/heads/main"],
  "environments": ["protected-delivery"],
  "command": {
    "path": "/opt/nitm-host/bin/host-command",
    "sha256": "<64 lowercase hex characters of the reviewed command bytes>"
  },
  "timeoutSeconds": 120
}
```

- **`version`** is the schema version of `host.json` itself. It must be the integer `1`. It is not the protocol.
- **`protection`** must be exactly `operator-provisioned-runner`. Any other value is an unsupported protection model and refuses.
- **`repository`** uses the `owner/repo` form, the same string that `GITHUB_REPOSITORY` carries. It must equal the repository the host command attests at `hello`, the `repository` in `policy.json` scopes and the `repository` in every request. A mismatch refuses every call.
- **`workflowRefs`** and **`environments`** must match the run identity that the host command attests. An empty `environments` list means no environment is allowed. An empty value never means a wildcard.
- **`timeoutSeconds`** is 1 to 600.

`policy.json` is the operator's allow-list. Version 1 lists exact scopes and has no `selectors` key. Use a full 40- or 64-character lowercase revision for an exact revision:

```json
{
  "version": 1,
  "allowed": [
    { "action": "merge", "repository": "example/repo", "revision": "3f2c9a1b7d4e5f60718293a4b5c6d7e8f9012345", "destination": "main", "environment": "protected-delivery" }
  ]
}
```

Version 2 adds a required `selectors` array next to `allowed`, which must also be present (use `[]` when there are no exact scopes). Each selector has exactly four keys, and each key is required:

- `scope`: an object with a valid `action` and a non-empty `repository`. The optional `revision`, `artifact`, `destination` and `environment` fields are literal strings. Omit them or use `""`. A value is never a wildcard.
- `protectedRevision`: `true` binds the selector to future revisions that protected CI attests. It requires `scope.revision` to be `""`. Use `false` otherwise.
- `artifactFromFacts`: `true` binds the selector to an artifact that protected attestation supplies. It requires `scope.artifact` to be `""`. Use `false` otherwise.
- `params`: an object of string values that must match the action's parameters exactly. Use `{}` when there are none. A `null` value refuses the file.

```json
{
  "version": 2,
  "allowed": [],
  "selectors": [
    {
      "scope": {
        "action": "merge",
        "repository": "example/repo",
        "revision": "",
        "artifact": "",
        "destination": "main",
        "environment": "protected-delivery"
      },
      "protectedRevision": true,
      "artifactFromFacts": false,
      "params": {}
    }
  ]
}
```

Unknown keys anywhere in the file, duplicate keys, or a selector that omits any of its four keys refuse the whole file. `policy.json` only restricts. An action is permitted only when the policy and the host command's live facts both allow its exact scope. Neither is enough alone.

### Authority, grants and expiry

- **Exact grants** come from the host command's live facts. Each one is bound to a single action ID and one exact scope (action, repository, revision, artifact, destination and environment), and it expires.
- **Standing rules** come from the host command's live facts, not from `policy.json`. Each has an `id`, an `issuer`, `issuedAt`, `expiresAt`, a `revokedAt` that is `null` while the rule is live, and a `selector`. A rule covers an action only while it is live and unexpired. When a rule is selected for an action, that action is refused if it also has an exact grant.
- **Ephemeral grants.** A standing rule issues a grant for one action ID and one revision. It expires at the earlier of 15 minutes after the check and the rule's `expiresAt`. Nothing is reused across actions.
- **Rechecks.** Authority is rechecked immediately before every effect. The host command must also re-read operator policy, live revocations and protections atomically with the effect. A check made earlier in the run is not enough.
- **Revocation never falls back.** A revoked or expired rule never falls back to another rule or to any other authority for the same action.

## Host command responsibilities (operator)

The host command is a program that the operator reviews, pins and provisions. The toolkit sends it one fixed operation at a time.

- **Two versions, not one.** `host.json` `version` (`1`) versions the configuration file. The envelope `protocol` (`nitm-hostcmd/1`) versions the stdin and stdout exchange with the command. The toolkit sets the protocol on every request and expects it on every reply. Neither value is taken from the project.
- **Envelope.** The command reads one JSON envelope on stdin with exactly the keys `protocol`, `id` (32 lowercase hex characters, random per call), `op`, `repository` and `request`. It writes one envelope with exactly the keys `protocol`, `id`, `op` and `ok`. On success it adds `response`, an object. On failure it adds `error`, an object with only `code`: `refused`, `conflict`, `not_found` or `unavailable`. Messages are never sent, because host text could leak. Requests and replies are capped at 1 MiB and parsed strictly, with no duplicate keys and no unknown fields. Stderr is discarded, so never rely on it.
- **Shapes.** The toolkit checks every reply against the exact field names, case-sensitively, before it decodes. Every field without `omitempty` is required, even when zero or empty. `null` is allowed only for pointer fields. Strings, numbers, booleans, structs, times, lists and map values must not be `null`. An empty list is `[]`. Aliases such as `Repository` for `repository` are refused.
- **Operations.** The toolkit sends only `hello`, `facts`, `current`, `observe`, `apply`, `discover`, `parent.get` and `parent.cas`. Any other operation is never sent.
- **Identity.** `hello` returns the run identity with exactly these keys: `repository` (`owner/repo`), `revision` (a full lowercase 40- or 64-character hex commit), `workflowRef`, `environment`, a non-empty `runId` and `protected: true`. Refuse any run that is not protected. The toolkit reattests identity before and after every call and rejects drift.
- **Apply and observe.** `apply` request: `{id, intent, identity}`; response: `{identity, state, result}`. Only state `applied` counts as success. `observe` reports `applied`, `absent` or `unknown`. `apply` must deduplicate atomically by action ID and recheck authority in the same step as the effect. If it cannot prove that nothing happened, it replies `unavailable`, which the toolkit treats as uncertain.
- **Tracker requests and responses.**
  - `facts`: request `{identity, purpose: "tracker"}`; response `{identity, scope, sources, candidates, restrictions, parentChanges}`. `restrictions` is `null` or an authority restrictions object of exact scopes. `parentChanges` lists operator-supplied `{child, expectedParent, desiredParent}` requests, with no duplicate child and no empty field. Preview never uses them.
  - `discover`: request `{identity, scope}`; response `{identity, scope, snapshot}`. It answers only for the scope the toolkit already authenticated.
  - `parent.get`: request `{identity, connection, project, workspace, child}`; response `{identity, parent}`.
  - `parent.cas`: request `{identity, id, intent, restrictions}`; response `{identity, id, applied}`.
- **`parent.cas` obligations (broker).** The broker must do all of the following in one atomic step, and it cannot rely on the engine's earlier check:
  - Recheck the attested protected run, the exact intent and the `id`, operator limits, current project restrictions (intersected with the supplied ones), policy expiry and revocation, and host protections, at effect time.
  - Use `id` as the stable journal action ID. It must equal the intent's exact hash. Refuse an ID that was used with a different intent.
  - Deduplicate by ID and exact intent, and record the deduplication atomically with the effect.
  - Compare and set only the native parent field, and only when it equals `expectedParent`. Otherwise do not change it.
  - Return `applied: false` only when nothing changed. A lost or unprovable outcome is `unavailable` and stays uncertain.
  - A prior `current` response or request-supplied restrictions are never authority on their own.
- **Environment.** The command starts with only `PATH=/usr/bin:/bin`, `LC_ALL=C`, `HOME` and `NITM_HOSTCMD_PROTOCOL`. CI secrets are not inherited. Provider credentials come from the command's own protected storage.
- **Execution.** The toolkit runs a private, read-only copy of the verified command with no arguments and no shell. `argv[0]` is that copy's path, so the command must be self-contained and must not rely on sibling files by relative path. `timeoutSeconds` kills the whole process group.
- **Attestation and reviews.** The command attests the protected run's identity, repository, immutable revision, allowed workflow and environment, and required checks. Operator and independent reviewer records are issued only by the designated human or reviewer, never by the project or by CI.

## Standalone paths (no host)

These run without grants and are safe to use from CI or locally:

- `nitm ci resume` with `command: validate` (read-only: no files, state or external calls).
- `nitm roadmap validate --root .` and `nitm roadmap status --root .`: read-only. `roadmap bootstrap` and `roadmap sync` write only with an explicit `--write`, and only local files.
- `nitm evidence ref`: prints an `EvidenceRef` for a repository file.
- `nitm workflow evaluate`: a preview only.
- `nitm tracker preview`: a normalized snapshot in, a local result out. No network, no state.
- `nitm tracker sync --local`: records supplied pending sources in private local state and reports an offline comparison of a supplied snapshot. It has **no remote effects**: no tracker writes, no network calls and no grants. Arguments and the stdin format are in the engine reference.
- `nitm analytics record|summary`: local records only. Nothing is transmitted.

Without a provisioned host, `nitm tracker sync` (with no `--local`) and `nitm ci resume` requests for external actions refuse with exit 4, as before.

## Tracker host

- **Preview and discovery are read-only.** `nitm host tracker preview` needs read authorization only. It never writes and never applies associations.
- **Writes are separate.** `nitm host tracker sync` writes only where the operator authorized the exact `tracker_write` or `roadmap_write` scope. Each write is journaled under its stable action ID, and a replay observes the native parent before it writes again.
- **Parent updates require explicit requests.** Sync applies only the `parentChanges` the operator supplied through the protected command. It requires complete, conflict-free scoped discovery and separate write authority. Project `restrictions` can narrow that authority and never widen it. If the parent changed, preserve it and report the conflict. Never overwrite it.
- **Bootstrap discovery.** A configured, authorized CLI or MCP adapter can read scoped work for offline `nitm tracker preview`. Alternatively, operator automation can run `nitm host tracker preview` on a protected runner. Accept only an authenticated successful result for the matching connection, project, workspace and repository. Report partial discovery explicitly. If no authorized source is available, report `tracker discovery unavailable` and continue with the local roadmap. Preview grants no write permission.

## Authorized host behavior

These rules apply only when a protected host really exists, was provisioned as described above, and holds live grants:

- **Automatic continuation is preserved.** `ci resume` reconciles persisted evidence and external results first, then revalidates authority immediately before each effect, one at a time, journaling intent first. The run continues through every action the operator already authorized, with the exit codes in the table below (0 continue, 2 wait and re-run, 3 human decision, 4 refused).
- **Plan-only intake.** One operator decision can confirm the outcome and eligible plan-only route together. Verify the job, mode and `plan_only` route in `Facts.Identity`, and match `Facts.Progress.IntakeRevision` and `AssessmentRevision` to the decision’s current revision. Only then set both `Facts.IntakeConfirmed` and `Facts.PlanOnlyConfirmed` from that decision. Never infer one from the other. The Plan artifact still requires its own confirmation after independent review.
- **No duplicate gates.** A grant is the approval for the action it names. The host checks that grant; it does not ask again. It must not add a second approval, confirmation or acceptance prompt for an action the engine already reports as permitted.
- **Human gates still stop the run once.** Required Spec and Plan confirmations surface as exit 3. Resume after the operator answers. Acceptance is optional and independent: `await_operator_acceptance` can appear with exit 0 and does not block authorized publication. On a route that requires a Spec, the protected host must supply `specRevision` on the gate B verdict and Plan confirmation, taken from what was recorded when each was made.
- **Replays add no effects.** Repeated events return recorded results (see Replay).
- **Still no authority from inputs.** CI inputs, passing tests, verdict files and publication readiness never authorize an effect.

CI inputs, writable project state and passing tests never imply approval. Acceptance is an explicit operator approval bound to the job revision.

## Request and outcome

`nitm ci resume` and `nitm host ci` read one strict `schemaVersion: 1` JSON request on stdin (unknown fields are rejected) and write one JSON decision on stdout: job and revision identity, current state, permitted next action, blockers and evidence references. See the request fields in `internal/engine/continuation/README.md`. The `repository` must equal `host.json` exactly, and the `revision` must equal the full attested revision.

Minimal read-only request: standalone `nitm ci resume` with `command: validate` uses no external calls or writes. Protected `nitm host ci validate` checks provisioning, creates a temporary private command copy and calls `hello` and `facts`. It leaves project and workflow state unchanged and cannot publish. A malformed reply fails (1), temporary unavailability waits (2), and identity or protection mismatches refuse (4).

```json
{ "schemaVersion": 1, "command": "validate", "job": "onboarding-fix", "repository": "example/repo", "revision": "3f2c9a1b7d4e5f60718293a4b5c6d7e8f9012345" }
```

## Exit codes

| Exit | Outcome | CI should |
| --- | --- | --- |
| 0 | `ok`: reconciled or continuation permitted | Pass. Next actions may still name agent work or `await_operator_acceptance` |
| 1 | `failure`: execution, validation or integrity | Fail the job. Read `blockers` (altered evidence, inconsistent roadmap, corrupt state) |
| 2 | `waiting`: recoverable external prerequisite | Do not fail. Re-run later (retry or schedule) |
| 3 | `decision_required`: a human gate | Stop and escalate to a person. Do not retry |
| 4 | `refused`: outside applicable authority | Stop and escalate. Retrying cannot help until authority or identity is fixed |

Treat any other status, empty output or a crash as failure.

## Replay

Events repeat: re-runs, duplicate deliveries, lost acknowledgments. A resume reconciles persisted evidence and external results first and deduplicates effects by their stable action identity, so a replayed event returns the recorded results without a new effect. An in-flight action whose outcome is unknown is observed, never retried blindly, and reports waiting (exit 2). A tracker sync that replays reuses the journaled action ID for the same exact intent. A run on a newer revision reverts completion, acceptance and publication; it does not carry old approvals forward.

## Recovery and rollback

- **Refusal (`protected host required`, exit 4).** Do not edit the project to get around it. Check each provisioning row above: owners, modes, symlinks, the `protected-state` directory, `version` (must be `1`) and `protection` in `host.json`, the `sha256` against the reviewed command bytes, the `repository` against the attested identity, and that the checkout does not overlap `<config>/nitm/`. The envelope `protocol` (`nitm-hostcmd/1`) is set by the toolkit and is not a `host.json` key, so do not add one. Then run `nitm host ci validate`, which is read-only, before anything else.
- **Uncertain action (exit 2).** Wait, then re-run `nitm host ci resume`. The host command observes the same action ID before any retry. Never delete `protected-state` and never change an action ID to force a retry. Either would risk a duplicate effect.
- **Uncertain tracker write.** If `nitm host tracker sync` ends with an uncertain or `unavailable` result, re-run `nitm host tracker sync` with the same `protected-state`. Before any `parent.cas`, the engine re-inspects the parent with `parent.get` and reuses the journaled action ID for the same exact intent. The re-run then ends in one of three states:
  - **Target already applied (recovery, not a conflict).** The journal entry is in flight or already succeeded, and a fresh read-only inspection shows the parent equal to the desired parent for that exact intent. The engine settles the entry with no new CAS and never reverses a later edit. The sync then continues under the normal exit rules, and exits 0 when it is complete.
  - **Conflict (exit 3, decision required).** The parent is neither the expected nor the desired parent. Or the journal entry already succeeded while a fresh snapshot no longer shows the target. Or a snapshot shows the target but the journal does not match. Keep the parent as found, report the conflict to the operator, and do not retry until a person decides. Never edit the parent by hand.
  - **Still uncertain (exit 2).** The inspection cannot prove the outcome. Wait and re-run. Do not restore an older journal.
- **Disable.** Remove or rename `host.json`. Every `nitm host` command then refuses with exit 4, while the standalone commands are unaffected. Use this to stop protected delivery at once.
- **Revoke.** Set `revokedAt` on the standing rule in the host command's live facts, or remove the scope from `policy.json`. The next effect is refused, because authority is rechecked immediately before each one. Revocation never falls back to another rule.
- **Expire.** Standing rules stop at their `expiresAt`. Extend them only by the operator's new rule, never by editing a project file.
- **Roll back the host command.** Restore the previously reviewed command bytes at `command.path`, set `sha256` in `host.json` to match them, and run `nitm host ci validate`. Keep the current `protected-state`. Never restore an older journal.
- **Stale private copies.** After a crash, `<config>/nitm/.hostcmd-*` directories may remain. Remove them only when no `nitm host` process is running.
- **Test locally.** Toolkit maintainers exercise the protocol with the Go tests under `internal/hostcmd/`, `internal/authority/` and `internal/engine/`, which use synthetic fixtures and no provider. Operators should rehearse the whole flow on a non-production runner first.

## Roadmap validation

`nitm roadmap validate --root .` reports roadmap inconsistencies without modifying files or state. `roadmap bootstrap` and `roadmap sync` only write with an explicit `--write`, which grants no execution, approval or publication authority. Publication through a protected host requires the bootstrapped `docs/roadmap.json` and `docs/roadmap.md` pair to validate. Never resolve a roadmap conflict by overwriting handwritten content.

## Example (not active)

Store this under a name that does not load automatically (for example `docs/guides/examples/ci-continue.example.yml`). It is not placed under `.github/workflows/` and the toolkit does not do that for you. It runs only on a runner the operator provisioned with `nitm` and `jq`. The workflow provisions nothing and installs nothing. It verifies the binary and fails closed when anything is missing.

```yaml
# EXAMPLE ONLY. Review, adapt and register deliberately.
# Runs only on an operator-provisioned protected runner. Nothing here installs nitm or jq.
name: continue-job
on:
  workflow_dispatch:
    inputs:
      job: { required: true }
permissions: { contents: read }
jobs:
  resume:
    if: github.ref == 'refs/heads/main'                # your protected branch
    runs-on: [self-hosted, protected-delivery]         # label of your provisioned runner only
    environment: protected-delivery                    # protected environment with required reviewers
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - name: Verify provisioned binary and tools
        shell: bash
        env:
          NITM_BIN: /opt/nitm/bin/nitm                 # provisioned by the operator, outside the checkout
          NITM_SHA256_FILE: /opt/nitm/provisioning/nitm.sha256   # operator's digest record, "<sha256>  <absolute path>"
        run: |
          set -euo pipefail
          test -x "$NITM_BIN" || { echo "::error::nitm is not provisioned"; exit 1; }
          test -r "$NITM_SHA256_FILE" || { echo "::error::nitm digest record is missing"; exit 1; }
          sha256sum -c "$NITM_SHA256_FILE" || { echo "::error::nitm digest mismatch"; exit 1; }
          command -v jq >/dev/null || { echo "::error::jq is not provisioned"; exit 1; }
      - name: Resume
        shell: bash
        env:
          NITM_BIN: /opt/nitm/bin/nitm
          JOB: ${{ inputs.job }}                       # passed as data, never spliced into the script
          REPOSITORY: ${{ github.repository }}         # must equal host.json "repository" (owner/repo)
          REVISION: ${{ github.sha }}                  # must equal the revision the protected run attests
        run: |
          set -euo pipefail
          request=$(jq -n --arg job "$JOB" --arg repository "$REPOSITORY" --arg revision "$REVISION" \
            '{schemaVersion: 1, command: "resume", job: $job, repository: $repository, revision: $revision}') || exit 1
          code=0
          printf '%s\n' "$request" | "$NITM_BIN" host ci resume > outcome.json || code=$?
          cat outcome.json
          case $code in
            0) exit 0 ;;
            2) echo "waiting: re-run later"; exit 0 ;;
            3) echo "::error::human decision required"; exit 3 ;;
            4) echo "::error::refused"; exit 4 ;;
            *) exit 1 ;;
          esac
```

Notes on the example:

- The `nitm.sha256` record is written by the operator when the binary is provisioned, in `sha256sum` format with the absolute path. Its absence, a mismatch, or a missing `jq` stops the job before any request is sent.
- `job` comes from the dispatch input. It is passed through `env` and encoded by `jq --arg`, so it cannot change the request's shape or run shell code.
- `repository` and `revision` come from the runner's own GitHub context. A mismatch with `host.json`, the attested identity or the policy refuses the run with exit 4.
- The workflow holds no credential. The host command reads its provider credentials from its own protected storage, and `host.json` and `policy.json` live in the runner user's configuration directory, not in the file or the repository.

## Human escalation

On exit 3 or 4, stop automation and present the `blockers` and `evidence` from `outcome.json` to the operator. A person approves, accepts or fixes authority through the protected channel; CI resumes afterwards. Never add a bypass, a retry loop for exit 3 or 4, or an approval flag in the request.
