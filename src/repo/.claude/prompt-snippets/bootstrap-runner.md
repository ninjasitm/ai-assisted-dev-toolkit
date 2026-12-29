# Bootstrap: protected tracker runner

Only when the operator has provisioned one. It needs no local adapter or engine: the operator's automation runs `nitm host tracker preview` there, via `TrackerHost.BootstrapPreview` (see `docs/guides/ci-continuation.md`), and you consume the result; ask the operator for it.

Consume its unchanged output only when it exits 0 with outcome `ok`. The output carries no scope, so records, or an empty result, prove none: verify separately, from the runner's own configuration or the operator, that its connection, project, workspace and repository match the roadmap (with no tracker refs yet, the confirmed tracker and this repository). A failed, mismatched or unverifiable result is not discovery: report "tracker discovery unavailable". A `truncated` count means partial results: report them as partial. Show matches, unmatched records, conflicts and completeness. Neither path authorizes tracker changes or associations, runner or adapter.
