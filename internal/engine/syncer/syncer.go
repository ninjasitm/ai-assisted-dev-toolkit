package syncer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/execution"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/secrettext"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

// Service must be configured only by a protected host. Adapter credentials stay
// outside the engine; neither project files nor snapshots can grant authority.
type Service struct {
	Scope         tracker.Scope
	Revision      string
	Host          authority.Host
	Restrictions  *authority.Restrictions
	Store         *state.Store
	Roadmap       *roadmap.Repo
	Adapter       tracker.Adapter
	Parent        tracker.ParentAdapter
	ParentChanges []ParentChange
}

// ParentChange is an explicit protected-host mapping, never a preview inference.
type ParentChange struct {
	Child          string `json:"child"`
	ExpectedParent string `json:"expectedParent"`
	DesiredParent  string `json:"desiredParent"`
}

// ReadIntent is the exact scope a host must authorize before discovery.
func (s *Service) ReadIntent() contract.ActionIntent {
	b, _ := json.Marshal(s.Scope)
	return contract.ActionIntent{Kind: contract.ActionKind("tracker_read"), Repository: s.Scope.Repository, Revision: s.Revision, Destination: s.Scope.Connection, Params: map[string]string{"scope": string(b)}}
}

type provider struct{ callbacks tracker.Callbacks }

func (p provider) Apply(ctx context.Context, id contract.ActionID, a contract.ActionIntent) (*state.ActionResult, error) {
	r, err := p.callbacks.ApplyAction(ctx, id, a)
	if err != nil {
		return nil, err
	}
	if r.Status != tracker.EffectApplied {
		return nil, tracker.ErrConflict
	}
	return &state.ActionResult{}, nil
}
func (p provider) Observe(ctx context.Context, _ contract.ActionID, a contract.ActionIntent) (execution.Observation, error) {
	r, err := p.callbacks.Inspect(ctx, a)
	if err != nil {
		return execution.Observation{State: execution.ObservedUnknown}, err
	}
	switch r.Status {
	case tracker.EffectApplied:
		return execution.Observation{State: execution.ObservedApplied, Result: &state.ActionResult{}}, nil
	case tracker.EffectNotApplied:
		return execution.Observation{State: execution.ObservedAbsent}, nil
	case tracker.EffectPartial:
		if a.Kind == contract.ActionRoadmapWrite && a.Params["operation"] == "resolve_pending" {
			return execution.Observation{State: execution.ObservedResumable}, nil
		}
	}
	return execution.Observation{State: execution.ObservedUnknown}, nil
}

type executorBridge struct{ executor *execution.Executor }

func (e executorBridge) Execute(ctx context.Context, intent contract.ActionIntent) error {
	r, err := e.executor.Execute(ctx, intent, intent.ID())
	if err != nil {
		return err
	}
	if r.Outcome != contract.OutcomeOK {
		return fmt.Errorf("syncer: execution %s: %s", r.Outcome, r.Code)
	}
	return nil
}

// replayOnly settles a previously attempted effect without issuing a new CAS.
type replayOnly struct {
	store     *state.Store
	callbacks tracker.Callbacks
}

func (r replayOnly) Execute(ctx context.Context, intent contract.ActionIntent) error {
	entry, err := r.store.GetAction(intent.ID())
	if err != nil || (entry.Status != state.ActionInFlight && entry.Status != state.ActionSucceeded) {
		return tracker.ErrConflict
	}
	observed, err := r.callbacks.Inspect(ctx, intent)
	if err != nil || observed.Status != tracker.EffectApplied {
		return tracker.ErrConflict
	}
	if entry.Status == state.ActionSucceeded {
		return nil
	}
	_, err = r.store.CompleteAttempt(entry.ID, entry.Attempts, &state.ActionResult{})
	if errors.Is(err, state.ErrAlreadySucceeded) {
		return nil
	}
	return err
}

func (s *Service) changeParent(ctx context.Context, p tracker.Preview, change ParentChange) error {
	if len(p.Conflicts) != 0 {
		return tracker.ErrConflict
	}
	guard := s.Guard()
	// A fresh snapshot can already show the desired state after an interrupted
	// CAS. Validate its scoped identities through Guard but use an observe-only
	// executor: replay must never reverse a later external edit.
	for _, record := range p.Records {
		if record.Ref.ID != change.Child || change.ExpectedParent == change.DesiredParent {
			continue
		}
		if record.ParentID != change.DesiredParent {
			intent := contract.ActionIntent{Kind: contract.ActionTrackerWrite, Repository: s.Scope.Repository, Revision: s.Revision, Artifact: change.Child, Destination: s.Scope.Connection, Params: map[string]string{"operation": "set_parent", "project": s.Scope.Project, "workspace": s.Scope.Workspace, "expected_parent": change.ExpectedParent, "parent": change.DesiredParent}}
			entry, err := s.Store.GetAction(intent.ID())
			if err == nil && entry.Status == state.ActionSucceeded {
				return tracker.ErrConflict
			}
			if err != nil && !errors.Is(err, state.ErrNotFound) {
				return err
			}
		} else {
			p.Records = append([]tracker.Record(nil), p.Records...)
			for i := range p.Records {
				if p.Records[i].Ref.ID == change.Child {
					p.Records[i].ParentID = change.ExpectedParent
				}
			}
			guard.Executor = replayOnly{store: s.Store, callbacks: tracker.Callbacks{Repository: s.Scope.Repository, Scope: s.Scope, Roadmap: s.Roadmap, State: s.Store, Parent: s.Parent}}
			break
		}
	}
	return guard.ChangeParent(ctx, p, change.Child, change.ExpectedParent, change.DesiredParent)
}

// Guard creates a guarded, journaled mutation interface. Do not modify the
// returned guard or reuse it with another scope or revision.
func (s *Service) Guard() tracker.Guard {
	c := tracker.Callbacks{Repository: s.Scope.Repository, Scope: s.Scope, Roadmap: s.Roadmap, State: s.Store, Parent: s.Parent, Host: s.Host, Restrictions: s.Restrictions}
	p := provider{callbacks: c}
	e := &execution.Executor{Store: s.Store, Host: s.Host, Restrictions: s.Restrictions, Providers: map[contract.ActionKind]execution.Provider{contract.ActionRoadmapWrite: p, contract.ActionTrackerWrite: p}}
	return tracker.Guard{Scope: s.Scope, Revision: s.Revision, Host: s.Host, Restrictions: s.Restrictions, Executor: executorBridge{e}}
}

// Report is non-authoritative; unresolved records never block unrelated work.
type Report struct {
	Preview    PreviewResult
	Pending    []contract.PendingReconciliation
	Unrecorded []contract.PendingReconciliation
	Problems   []string
}

// Sync performs one explicit synchronization. sources and lookup are trusted
// host-provided authoritative inputs, never guesses based on title. lookup
// must not classify product work as operational. readOnly forbids all writes.
// A failed or incomplete discovery retains pending records and never applies
// tracker-derived candidates. Local-only configurations may resolve locally.
func (s *Service) Sync(ctx context.Context, sources []contract.PendingReconciliation, lookup func(contract.PendingReconciliation) tracker.Candidate, readOnly bool) (Report, error) {
	var out Report
	if s == nil || s.Store == nil || s.Roadmap == nil || s.Scope.Repository == "" || s.Revision == "" {
		return out, errors.New("syncer: incomplete service")
	}
	rep, err := s.Roadmap.Inspect()
	if err != nil {
		return out, err
	}
	if rep.Roadmap == nil || !rep.Consistent() {
		return out, errors.New("syncer: roadmap is not consistent")
	}
	canResolve := s.Scope.Provider == contract.ProviderNone
	var discovered tracker.Preview
	if s.Scope.Provider != contract.ProviderNone {
		intent := s.ReadIntent()
		if s.Scope.Connection == "" || s.Adapter == nil {
			out.Problems = append(out.Problems, "tracker discovery unavailable")
		} else if err := authority.Authorize(ctx, s.Host, intent, s.Restrictions); err != nil {
			out.Problems = append(out.Problems, "tracker discovery unauthorized")
		} else {
			var p tracker.Preview
			p, err = tracker.Discover(ctx, s.Scope, s.Adapter, rep.Roadmap.Initiatives, rep.Roadmap.Features)
			discovered = p
			out.Preview = previewResult(p)
			if err != nil {
				out.Problems = append(out.Problems, "tracker discovery unavailable or offline")
			} else {
				canResolve = out.Preview.Complete && !out.Preview.Offline
			}
		}
	} else {
		out.Preview.Complete = true
	}
	guard := s.Guard()
	if !readOnly && len(s.ParentChanges) != 0 && s.Scope.Provider == contract.ProviderNone {
		out.Preview.Conflicts = append(out.Preview.Conflicts, "parent changes require an external tracker")
	}
	if !readOnly && canResolve && s.Scope.Provider != contract.ProviderNone {
		for _, change := range s.ParentChanges {
			if err := s.changeParent(ctx, discovered, change); err != nil {
				if errors.Is(err, tracker.ErrConflict) || errors.Is(err, tracker.ErrUnsupported) {
					out.Preview.Conflicts = append(out.Preview.Conflicts, "parent change conflict: "+secrettext.Diagnostic(change.Child))
				} else {
					out.Problems = append(out.Problems, secrettext.Diagnostic(fmt.Sprintf("parent change %s: %v", change.Child, err)))
				}
			}
		}
	}
	for _, p := range sources {
		if p.Validate() != nil {
			out.Problems = append(out.Problems, "invalid pending feature source; correct the protected intake record")
			continue
		}
		if !readOnly {
			if err := guard.RecoverPending(ctx, p); err != nil {
				out.Unrecorded = append(out.Unrecorded, p)
				out.Problems = append(out.Problems, secrettext.Diagnostic(fmt.Sprintf("record %s: %v", p.Feature, err)))
			}
			continue
		}
		_, err := s.Store.GetPending(p.Feature)
		if errors.Is(err, state.ErrNotFound) {
			out.Unrecorded = append(out.Unrecorded, p)
		} else if err != nil && !errors.Is(err, state.ErrPendingResolved) {
			return out, err
		}
	}
	entries, err := s.Store.ListPending()
	if err != nil {
		return out, err
	}
	if !readOnly && canResolve && lookup != nil {
		owners := map[contract.TrackerIdentity]contract.FeatureID{}
		for _, f := range rep.Roadmap.Features {
			for _, ref := range f.TrackerRefs {
				owners[ref.Identity()] = f.ID
			}
		}
		for _, p := range entries {
			c := lookup(p)
			if c.Feature.ID == "" {
				continue
			}
			if c.Feature.ID != p.Feature {
				out.Problems = append(out.Problems, "candidate feature identity mismatch: "+string(p.Feature))
				continue
			}
			conflict := false
			for _, proposal := range out.Preview.Proposals {
				if proposal.Feature == p.Feature {
					conflict = true
				}
			}
			for _, ref := range c.Feature.TrackerRefs {
				if owner := owners[ref.Identity()]; owner != "" && owner != p.Feature {
					conflict = true
				}
				if s.Scope.Provider != contract.ProviderNone && ref.Connection == s.Scope.Connection {
					if ref.Project != s.Scope.Project {
						conflict = true
					}
					found := false
					for _, record := range out.Preview.Records {
						if record.Ref.Identity() == ref.Identity() {
							found = true
						}
					}
					if !found {
						conflict = true
					}
				}
				for _, id := range out.Preview.Blocked {
					if id == ref.Identity() {
						conflict = true
					}
				}
				for _, record := range out.Preview.Unmatched {
					if record.Ref.Identity() == ref.Identity() {
						mapped := out.Preview.firstAssociations[ref.Identity()]
						if mapped == "" || mapped != c.Feature.Initiative {
							conflict = true
						}
					}
				}
			}
			if conflict {
				out.Problems = append(out.Problems, "tracker association conflict: "+string(p.Feature))
				continue
			}
			if err := guard.ResolveFeature(ctx, c.Feature, c.ExpectedDigest); err != nil {
				out.Problems = append(out.Problems, secrettext.Diagnostic(fmt.Sprintf("resolve %s: %v", p.Feature, err)))
			} else {
				for _, ref := range c.Feature.TrackerRefs {
					owners[ref.Identity()] = p.Feature
				}
			}
		}
	}
	out.Pending, err = s.Store.ListPending()
	return out, err
}
