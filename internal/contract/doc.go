// Package contract defines the versioned, machine-readable contracts shared by
// the toolkit v7 engine services: decisions and exit semantics, stable action
// identities, evidence references, approvals and grants, roadmap and feature
// records, tracker references, pending reconciliation entries and handoffs.
//
// The package holds types, identity derivation and structural (per-record)
// validation only. Domain behavior such as routing, policy evaluation,
// persistence, roadmap graph validation and tracker synchronization belongs to
// the owning service packages.
//
// The package uses the Go standard library only.
package contract

// SchemaVersion is the current version of every top-level JSON contract in
// this package. Readers refuse documents with any other version.
const SchemaVersion = 1
