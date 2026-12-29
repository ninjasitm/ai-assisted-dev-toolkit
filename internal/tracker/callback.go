package tracker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// ParentAdapter is a protected host adapter. CompareAndSetParent must be atomic
// and must change only the native parent field. Neither method handles secrets.
type ParentAdapter interface {
	Parent(context.Context, string, string, string, string) (string, error)
	CompareAndSetParentAuthorized(context.Context, contract.ActionID, contract.ActionIntent, *authority.Restrictions) error
}

type EffectStatus string

const (
	EffectNotApplied EffectStatus = "not_applied"
	EffectApplied    EffectStatus = "applied"
	EffectPartial    EffectStatus = "partial"
	EffectConflict   EffectStatus = "conflict"
)

type EffectResult struct{ Status EffectStatus }

// Callbacks are domain operations for a protected journal executor. Apply must
// be called only after current exact-intent authorization, including on recovery.
// Inspect is read-only and cannot by itself authorize resumption or retirement.
type Callbacks struct {
	Repository   string
	Scope        Scope
	Roadmap      *roadmap.Repo
	State        *state.Store
	Parent       ParentAdapter
	Host         authority.Host
	Restrictions *authority.Restrictions
}

func exact(m map[string]string, keys ...string) bool {
	if len(m) != len(keys) {
		return false
	}
	for _, k := range keys {
		if _, ok := m[k]; !ok {
			return false
		}
	}
	return true
}
func (c Callbacks) check(a contract.ActionIntent) error {
	if a.Validate() != nil || a.Repository != c.Repository || c.Repository == "" || a.Job != "" || a.Environment != "" {
		return ErrConflict
	}
	switch a.Params["operation"] {
	case "record_pending":
		if a.Kind != contract.ActionRoadmapWrite || a.Destination != "pending" || !exact(a.Params, "operation", "feature", "source_kind", "source_ref", "source_digest", "recorded_at") || a.Artifact != a.Params["feature"] {
			return ErrConflict
		}
	case "resolve_pending":
		if a.Kind != contract.ActionRoadmapWrite || a.Destination != "docs/roadmap.json" || !exact(a.Params, "operation", "expected_digest", "feature") || a.Params["expected_digest"] == "" {
			return ErrConflict
		}
	case "set_parent":
		if a.Kind != contract.ActionTrackerWrite || c.Scope.Provider == contract.ProviderNone || a.Destination != c.Scope.Connection || c.Scope.Repository != c.Repository || c.Scope.Connection == "" || c.Scope.Project == "" || a.Artifact == "" || !exact(a.Params, "operation", "project", "workspace", "expected_parent", "parent") || a.Params["project"] != c.Scope.Project || a.Params["workspace"] != c.Scope.Workspace || a.Params["expected_parent"] == "" || a.Params["parent"] == "" {
			return ErrConflict
		}
	default:
		return ErrUnsupported
	}
	return nil
}
func pendingIntent(a contract.ActionIntent) (contract.PendingReconciliation, error) {
	t, err := time.Parse(time.RFC3339Nano, a.Params["recorded_at"])
	if err != nil {
		return contract.PendingReconciliation{}, ErrConflict
	}
	p := contract.PendingReconciliation{SchemaVersion: contract.SchemaVersion, Feature: contract.FeatureID(a.Params["feature"]), Source: contract.SourceRef{Kind: contract.SourceKind(a.Params["source_kind"]), Ref: a.Params["source_ref"], Digest: a.Params["source_digest"]}, RecordedAt: t}
	if p.Validate() != nil {
		return p, ErrConflict
	}
	return p, nil
}
func featureIntent(a contract.ActionIntent) (contract.Feature, error) {
	var f contract.Feature
	if err := json.Unmarshal([]byte(a.Params["feature"]), &f); err != nil || f.Validate() != nil || string(f.ID) != a.Artifact {
		return f, ErrConflict
	}
	return f, nil
}
func sameFeature(a, b contract.Feature) bool {
	return a.ID == b.ID && a.Path == b.Path && a.Initiative == b.Initiative && a.Classification == b.Classification && reflect.DeepEqual(a.Phases, b.Phases) && reflect.DeepEqual(a.TrackerRefs, b.TrackerRefs)
}
func featureIn(r *contract.Roadmap, id contract.FeatureID) *contract.Feature {
	if r != nil {
		for i := range r.Features {
			if r.Features[i].ID == id {
				return &r.Features[i]
			}
		}
	}
	return nil
}

// Inspect reports partial when roadmap mutation succeeded but retirement did
// not. It never writes, even when recovery is possible.
func (c Callbacks) Inspect(ctx context.Context, a contract.ActionIntent) (EffectResult, error) {
	if err := c.check(a); err != nil {
		return EffectResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return EffectResult{}, err
	}
	result := func(s EffectStatus) (EffectResult, error) { return EffectResult{Status: s}, nil }
	switch a.Params["operation"] {
	case "set_parent":
		if c.Parent == nil {
			return EffectResult{}, ErrUnsupported
		}
		v, err := c.Parent.Parent(ctx, c.Scope.Connection, c.Scope.Project, c.Scope.Workspace, a.Artifact)
		if err != nil {
			return EffectResult{}, err
		}
		if v == a.Params["parent"] {
			return result(EffectApplied)
		}
		if v == a.Params["expected_parent"] {
			return result(EffectNotApplied)
		}
		return result(EffectConflict)
	case "record_pending":
		if c.State == nil {
			return EffectResult{}, ErrUnsupported
		}
		p, err := pendingIntent(a)
		if err != nil {
			return EffectResult{}, err
		}
		current, err := c.State.GetPending(p.Feature)
		if err == nil {
			if current.Source != p.Source {
				return result(EffectConflict)
			}
			return result(EffectApplied)
		}
		if errors.Is(err, state.ErrPendingResolved) {
			r, e := c.State.GetPendingResolution(p.Feature)
			if e != nil {
				return EffectResult{}, e
			}
			if r.Source != p.Source {
				return result(EffectConflict)
			}
			return result(EffectApplied)
		}
		if errors.Is(err, state.ErrNotFound) {
			return result(EffectNotApplied)
		}
		return EffectResult{}, err
	case "resolve_pending":
		if c.State == nil || c.Roadmap == nil {
			return EffectResult{}, ErrUnsupported
		}
		f, err := featureIntent(a)
		if err != nil {
			return EffectResult{}, err
		}
		rep, err := c.Roadmap.Inspect()
		if err != nil {
			return EffectResult{}, err
		}
		if rep.Roadmap == nil || !rep.Consistent() {
			return result(EffectConflict)
		}
		existing := featureIn(rep.Roadmap, f.ID)
		matches := existing != nil && sameFeature(*existing, f)
		_, err = c.State.GetPending(f.ID)
		if err == nil {
			if matches {
				return result(EffectPartial)
			}
			if rep.JSONDigest != a.Params["expected_digest"] {
				return result(EffectConflict)
			}
			return result(EffectNotApplied)
		}
		if errors.Is(err, state.ErrPendingResolved) {
			r, e := c.State.GetPendingResolution(f.ID)
			if e != nil {
				return EffectResult{}, e
			}
			if matches && r.Initiative == f.Initiative && r.Classification == f.Classification {
				return result(EffectApplied)
			}
			return result(EffectConflict)
		}
		if errors.Is(err, state.ErrNotFound) {
			return result(EffectConflict)
		}
		return EffectResult{}, err
	}
	return EffectResult{}, ErrUnsupported
}

// Apply requires protected executor authorization for this exact intent. A
// partial result must be reauthorized before Apply is invoked again.
func (c Callbacks) Apply(ctx context.Context, a contract.ActionIntent) (EffectResult, error) {
	return c.ApplyAction(ctx, a.ID(), a)
}

// ApplyAction preserves the journal's stable action ID through the provider.
func (c Callbacks) ApplyAction(ctx context.Context, id contract.ActionID, a contract.ActionIntent) (EffectResult, error) {
	if !id.Valid() || id != a.ID() {
		return EffectResult{}, ErrConflict
	}
	observed, err := c.Inspect(ctx, a)
	if err != nil {
		return observed, err
	}
	if observed.Status == EffectApplied {
		return observed, nil
	}
	if observed.Status == EffectConflict {
		return observed, ErrConflict
	}
	switch a.Params["operation"] {
	case "set_parent":
		if err = authority.Authorize(ctx, c.Host, a, c.Restrictions); err == nil {
			err = c.Parent.CompareAndSetParentAuthorized(ctx, id, a, c.Restrictions)
		}
	case "record_pending":
		var p contract.PendingReconciliation
		p, err = pendingIntent(a)
		if err == nil {
			_, _, err = c.State.RecordPending(p)
		}
	case "resolve_pending":
		var f contract.Feature
		f, err = featureIntent(a)
		if err != nil {
			break
		}
		if observed.Status == EffectNotApplied {
			_, err = c.Roadmap.MutateWith(roadmap.Authority{Write: true}, roadmap.MutateOptions{Expect: a.Params["expected_digest"], ApprovedReassignment: true}, func(r *contract.Roadmap) error {
				old := featureIn(r, f.ID)
				if old == nil {
					r.Features = append(r.Features, f)
					return nil
				}
				if old.Path != f.Path || !reflect.DeepEqual(old.Phases, f.Phases) || !reflect.DeepEqual(old.TrackerRefs, f.TrackerRefs) {
					return fmt.Errorf("%w: feature metadata changed", ErrConflict)
				}
				old.Initiative = f.Initiative
				old.Classification = f.Classification
				return nil
			})
			if err != nil {
				break
			}
		}
		if ctx.Err() != nil {
			return EffectResult{Status: EffectPartial}, ctx.Err()
		}
		err = c.Roadmap.WithLockedConsistent(roadmap.Authority{Write: true}, func(rep *roadmap.Report) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			existing := featureIn(rep.Roadmap, f.ID)
			if existing == nil || !sameFeature(*existing, f) {
				return ErrConflict
			}
			current, err := c.Inspect(ctx, a)
			if err != nil {
				return err
			}
			if current.Status == EffectApplied {
				return nil
			}
			if current.Status != EffectPartial {
				return ErrConflict
			}
			_, err = c.State.ResolvePending(f.ID, state.PendingResolution{Initiative: f.Initiative, Classification: f.Classification})
			return err
		})
	}
	if err != nil {
		return EffectResult{}, err
	}
	return c.Inspect(ctx, a)
}
