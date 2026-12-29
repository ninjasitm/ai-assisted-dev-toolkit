# Tracker synchronization entry point

`engine.TrackerHost` (`tracker.go`) is the production call site for
`syncer.Service.Sync`. In protected CI, `nitm host tracker preview` and
`nitm host tracker sync` accept `{"schemaVersion":1}` on stdin. The verified
operator command supplies the scope, identity and candidate associations.
Preview requires read authorization and cannot apply changes. The standalone
commands have no grants:

- `nitm tracker sync` returns `refused` (exit 4) with the error
  `protected host required`. Flags without `--local` fail usage validation.
- `nitm tracker sync --local` records supplied pending sources in private
  local state and reports a supplied snapshot. It does **not** contact a
  tracker, obtain grants, change the roadmap or tracker, or resolve entries.
- `nitm tracker preview` compares a snapshot you supply on stdin with the
  local roadmap. It contacts no tracker, creates no state and accepts no
  authority.

## Local sync and preview inputs

The following runs an offline-only comparison and saves the supplied pending
source in a private directory outside the repository. The directory defaults
to the per-repository user configuration state directory if `--state` is
omitted. Existing state directories must not be accessible to group or others.
The snapshot and source are caller-supplied, not proof of association.

```sh
nitm tracker sync --local --root /path/to/repo --state /path/to/private/state <<'JSON'
{
  "schemaVersion": 1,
  "scope": {"Provider":"jira","Connection":"jira-main","Repository":"repo","Project":"APP","ParentKinds":["Epic"],"ChildKinds":["Story"]},
  "snapshot": {"Complete":true,"Offline":false,"Records":[
    {"Ref":{"Connection":"jira-main","Project":"APP","ID":"100"},"Repository":"repo","Kind":"Epic","Title":"Goal"},
    {"Ref":{"Connection":"jira-main","Project":"APP","ID":"101"},"Repository":"repo","Kind":"Story","ParentID":"100","Title":"Feature"}
  ]},
  "sources": [{"schemaVersion":1,"feature":"F-1","source":{"kind":"document","ref":"docs/features/F-1.md"},"recordedAt":"2026-01-01T00:00:00Z"}]
}
JSON
```

Run the same command again to revisit the durable pending list; unchanged
sources are idempotent. A source already recorded under a different reference
is reported as unrecorded, not replaced. Incomplete or offline snapshots
produce exit 2; conflicts produce exit 3. An unrecordable source is reported
in `unrecorded`. Invalid input or invalid state fails without claiming success.
The 4 MiB stdin limit and bounded output apply.

For a raw GitHub REST issues/milestones preview, provide locally fetched pages
as arrays (combine all pages before setting `complete` to true):

```sh
nitm tracker preview --root /path/to/repo <<'JSON'
{
  "scope":{"Provider":"github","Connection":"github-main","Repository":"owner/repo","Project":"owner/repo","ParentKinds":["Milestone"],"ChildKinds":["Issue"]},
  "github":{"complete":true,"offline":false,
    "milestones":[{"id":100,"number":1,"title":"Goal"}],
    "issues":[{"id":200,"number":2,"title":"Feature","milestone":{"id":100}},
              {"id":201,"number":3,"title":"Pull request","pull_request":{"url":"https://api.github.com/example"}}]}
}
JSON
```

The same `github` object may replace `snapshot` in local sync. GitHub issue
and milestone IDs are namespaced as `Issue:<id>` and `Milestone:<id>`; roadmap
tracker references must use those stable IDs. Pull requests are excluded.
The outer input and GitHub envelope reject unknown fields; raw provider records
may contain the other fields returned by GitHub. A preview alone creates no
state. Neither mode fetches pages or verifies their provenance.

## Host-supplied configuration (trusted)

| Field | Requirement |
| --- | --- |
| `Root` | Absolute repository root. The engine resolves symlinks and uses the canonical path. |
| `State` | Absolute private state directory, **outside** `Root`. If `State` is inside `Root` or equal to it, the engine refuses the configuration. |
| `Scope`, `Revision` | Exact discovery scope and subject revision. `Scope.Repository` and `Revision` are required. |
| `Host`, `Restrictions` | Protected authority facts, plus optional restrictive project overrides. |
| `Adapter`, `Parent` | Provider adapters that hold the credentials. The engine never runs provider CLIs. |
| `Sources` | Authoritative pending-feature sources (FR-13). Each one is validated; a single invalid source fails the whole run. |
| `Lookup` | Authoritative association lookup. It must not match by title similarity and must not classify product work as operational. |

Do not populate these fields from flags, environment variables, project files,
job records or tracker snapshots.

## Modes

| Method | Writes | Behaviour |
| --- | --- | --- |
| `Sync(ctx)` | Local state and roadmap, each write authorized and journaled | Explicit synchronization. Records missing pending entries, revisits every unresolved entry and applies authoritative, unambiguous mappings once discovery is complete and online. If a run is interrupted after its journaled write, the next run recovers and replays it: one association, and the pending entry is retired. |
| `BootstrapPreview(ctx)` | None | Automatic discovery at bootstrap. Discovery still requires a `tracker_read` authorization. Unrecorded sources are reported, not recorded. If the state directory is missing, the engine does not create it; it uses an empty throwaway store in the system temporary directory and removes it afterwards. |

## Outcome (bounded)

The engine returns `TrackerOutcome` with an exit code:

| Exit | Outcome | When |
| --- | --- | --- |
| 0 | `ok` | Discovery completed, or no external tracker is configured. Remaining pending entries are reported without a prompt. |
| 2 | `waiting` | The tracker is offline or unavailable, discovery is incomplete, a source could not be recorded (explicit sync only), or another problem occurred. Entries are retained and revisited on the next authorized sync. |
| 3 | `decision_required` | Conflicts or blocked tracker identities need a decision at an applicable gate. |
| 4 | `refused` | Discovery or a write was unauthorized. The outcome never reports a write that did not happen. |
| 1 | `failure` | Invalid host configuration, invalid sources, an inconsistent roadmap or unavailable state. |

Each list holds at most 50 entries, and provider text is cut to 256 bytes.
The `truncated` field counts the omitted entries. If identities are still too
large for the 64 KiB response limit, the engine drops every list and adds a
single problem saying so.

An unmatched or pending feature never blocks an otherwise authorized PR or
deployment.

## Limitations

- No host binary wires `TrackerHost` yet. `cmd/nitm` remains grant-free, and
  real adapters and authority hosts belong to the embedding host.
- `syncer.Report` reports problems only as text. The engine therefore
  detects refusal by matching that text: `unauthorized`, or the
  authority-refusal message. If the syncer changes its wording, refusals
  would be reported as `waiting`. Neither case grants anything or reports a
  write that did not happen.
- The engine has not been tested against a live tracker.
