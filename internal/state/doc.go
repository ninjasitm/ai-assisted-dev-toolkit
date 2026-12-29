// Package state is the durable, file-based persistence layer of the toolkit
// v7 engine (task T4). It stores:
//
//   - Jobs: revision-checked records of workflow progress and evidence
//     references (FR-5). Every update names the revision it was computed
//     from; a stale revision fails with ErrConflict instead of losing an
//     update.
//   - The action journal: replay-safe intent, attempt and outcome records for
//     external or privileged effects, keyed by contract.ActionID (FR-7). An
//     attempt interrupted before its outcome was recorded is reported as
//     uncertain and must be reconciled before any retry.
//   - Pending reconciliation entries for unmatched supplied features
//     (FR-13/FR-14, R8). They live outside job storage and survive job
//     deletion.
//   - Private, deduplicated local analytics counters (FR-10). Events carry
//     only identifiers, never free text, prompts, source or credentials.
//
// # Storage model
//
// Each record ("cell") is a directory of immutable revision files named by a
// zero-padded sequence number. A commit writes the complete envelope to a
// temporary file, fsyncs it, then hard-links it to the next sequence name.
// os.Link fails if that name already exists, which makes the commit an atomic
// compare-and-create across processes without lock files, daemons or a
// database. An interrupted commit leaves only an unreferenced temporary file
// (removed by Recover); readers never observe a partially written revision.
// Envelopes carry a SHA-256 digest of their record, and a revision whose
// digest does not verify is reported as ErrCorrupt rather than skipped.
//
// Revision files are never deleted or reused, so a sequence slot can be won
// by exactly one writer. Deletion writes a tombstone revision.
//
// Analytics is apart from this: a few files under one lock (analytics_store.go).
//
// # Limits
//
//   - The state directory must be on a local filesystem supporting hard links
//     (ext4, APFS, HFS+, NTFS, btrfs, xfs, ...). FAT/exFAT and some network
//     filesystems are unsupported; commits fail with an error rather than
//     degrade silently.
//   - History is retained; there is no online compaction.
//   - File modes are 0600/0700 on Unix. On Windows, privacy relies on the
//     user profile ACLs of the chosen directory.
//   - The store does not authenticate writers. Job and journal records are
//     progress, never authority (FR-7).
//
// The package uses the Go standard library only.
package state
