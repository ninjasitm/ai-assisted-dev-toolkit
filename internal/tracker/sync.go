package tracker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

var ErrConflict = errors.New("tracker: conflicting or incomplete evidence")
var ErrUnsupported = errors.New("tracker: unsupported capability")

// Guard is supplied by the protected host. Executor must repeat authorization,
// compare current revision and expected values, journal effects, and reconcile
// uncertain outcomes before replay. The checks here cannot replace that boundary.
type Guard struct {
	Scope        Scope
	Revision     string
	Host         authority.Host
	Restrictions *authority.Restrictions
	Executor     Executor
}

func (g Guard) submit(ctx context.Context, kind contract.ActionKind, artifact, destination string, params map[string]string) error {
	if g.Scope.Repository == "" || g.Revision == "" || destination == "" || g.Executor == nil {
		return authority.ErrRefused
	}
	intent := contract.ActionIntent{Kind: kind, Repository: g.Scope.Repository, Revision: g.Revision, Artifact: artifact, Destination: destination, Params: params}
	if err := authority.Authorize(ctx, g.Host, intent, g.Restrictions); err != nil {
		return err
	}
	return g.Executor.Execute(ctx, intent)
}

// ChangeParent requests only the mapped native hierarchy field. The snapshot
// must have been fetched under this same scope. A changed parent is a conflict,
// not permission to reverse an external edit. The executor rechecks all facts.
func (g Guard) ChangeParent(ctx context.Context, p Preview, child, expectedParent, desiredParent string) error {
	if g.Scope.Provider == contract.ProviderNone {
		return ErrUnsupported
	}
	if !p.Complete || p.Offline || child == "" || expectedParent == "" || desiredParent == "" {
		return ErrConflict
	}
	var found *Record
	parentFound := false
	for i := range p.Records {
		r := &p.Records[i]
		if r.Ref.Connection != g.Scope.Connection || r.Ref.Project != g.Scope.Project || r.Repository != g.Scope.Repository || r.Workspace != g.Scope.Workspace {
			return ErrConflict
		}
		if r.Ref.ID == child {
			if found != nil {
				return ErrConflict
			}
			found = r
		}
		if r.Ref.ID == desiredParent && has(g.Scope.ParentKinds, r.Kind) {
			parentFound = true
		}
	}
	if found == nil || !has(g.Scope.ChildKinds, found.Kind) || !parentFound || found.ParentID != expectedParent || p.Blocked[contract.TrackerIdentity{Connection: g.Scope.Connection, ID: child}] || p.Blocked[contract.TrackerIdentity{Connection: g.Scope.Connection, ID: desiredParent}] {
		return ErrConflict
	}
	if expectedParent == desiredParent {
		return nil
	}
	return g.submit(ctx, contract.ActionTrackerWrite, child, g.Scope.Connection, map[string]string{"operation": "set_parent", "project": g.Scope.Project, "workspace": g.Scope.Workspace, "expected_parent": expectedParent, "parent": desiredParent})
}

// ResolveFeature requests a single journaled protected operation: compare the
// roadmap digest, register or associate the feature through roadmap.MutateWith,
// then retire the matching pending entry only after confirming the mutation.
// The executor must recover a crash between those steps by re-reading both.
func (g Guard) ResolveFeature(ctx context.Context, feature contract.Feature, expectedDigest string) error {
	if feature.Validate() != nil || expectedDigest == "" {
		return ErrConflict
	}
	raw, err := json.Marshal(feature)
	if err != nil {
		return err
	}
	return g.submit(ctx, contract.ActionRoadmapWrite, string(feature.ID), "docs/roadmap.json", map[string]string{"operation": "resolve_pending", "expected_digest": expectedDigest, "feature": string(raw)})
}

// RecoverPending asks the protected executor to register a source-backed pending
// record. It must use state.RecordPending and treat already-resolved as a no-op.
func (g Guard) RecoverPending(ctx context.Context, p contract.PendingReconciliation) error {
	p.SchemaVersion = contract.SchemaVersion
	if p.Validate() != nil {
		return fmt.Errorf("tracker: invalid pending source: %w", ErrConflict)
	}
	return g.submit(ctx, contract.ActionRoadmapWrite, string(p.Feature), "pending", map[string]string{"operation": "record_pending", "feature": string(p.Feature), "source_kind": string(p.Source.Kind), "source_ref": p.Source.Ref, "source_digest": p.Source.Digest, "recorded_at": p.RecordedAt.UTC().Format("2006-01-02T15:04:05.999999999Z07:00")})
}

// EquivalentKinds declares only mappings supported by the normalized adapter;
// account capability and access must still be established by the host.
func EquivalentKinds(provider contract.Provider, parent string) ([]string, []string, error) {
	switch provider {
	case contract.ProviderJira:
		if parent == "Epic" {
			return []string{"Epic"}, []string{"Story", "Task", "Bug"}, nil
		}
	case contract.ProviderGitHub:
		if parent == "Milestone" || parent == "Project" || parent == "Issue" {
			return []string{parent}, []string{"Issue"}, nil
		}
	case contract.ProviderGitLab:
		if parent == "Epic" || parent == "Milestone" {
			return []string{parent}, []string{"Issue"}, nil
		}
	case contract.ProviderLinear:
		if parent == "Project" || parent == "Initiative" {
			return []string{parent}, []string{"Issue"}, nil
		}
	}
	return nil, nil, ErrUnsupported
}

// Candidate is an authoritative, unambiguous association supplied by the host.
// An empty Feature leaves the entry pending with Reason; never infer one by title.
type Candidate struct {
	Feature        contract.Feature
	ExpectedDigest string
	Reason         contract.ReconcileResult
}

// ReconcilePending recovers missing source records and revisits every durable
// pending entry. Each write is separately scoped and failures do not prevent
// unrelated entries from being examined. The executor performs both roadmap
// mutation and pending retirement as one recoverable journaled operation.
func (g Guard) ReconcilePending(ctx context.Context, store PendingStore, sources []contract.PendingReconciliation, lookup func(contract.PendingReconciliation) Candidate) error {
	if store == nil || lookup == nil {
		return errors.New("tracker: pending store and lookup required")
	}
	var errs []error
	for _, p := range sources {
		if err := g.RecoverPending(ctx, p); err != nil {
			errs = append(errs, fmt.Errorf("recover %s: %w", p.Feature, err))
		}
	}
	entries, err := store.ListPending()
	if err != nil {
		return errors.Join(append(errs, err)...)
	}
	for _, p := range entries {
		c := lookup(p)
		if c.Feature.ID == "" {
			if !c.Reason.Valid() {
				errs = append(errs, fmt.Errorf("pending %s: missing reason", p.Feature))
			}
			continue
		}
		if c.Feature.ID != p.Feature {
			errs = append(errs, fmt.Errorf("pending %s: %w", p.Feature, ErrConflict))
			continue
		}
		if err := g.ResolveFeature(ctx, c.Feature, c.ExpectedDigest); err != nil {
			errs = append(errs, fmt.Errorf("resolve %s: %w", p.Feature, err))
		}
	}
	return errors.Join(errs...)
}
