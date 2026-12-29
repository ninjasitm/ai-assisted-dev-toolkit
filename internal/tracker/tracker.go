// Package tracker provides read-only reconciliation proposals. Protected host
// adapters supply data; this package never runs provider commands or credentials.
package tracker

import (
	"context"
	"errors"
	"fmt"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

// Scope is an exact protected-host configuration, not a permission grant.
type Scope struct {
	Provider                                   contract.Provider
	Connection, Repository, Workspace, Project string
	ParentKinds, ChildKinds                    []string
}

// Record is normalized provider data. ParentID is a stable provider ID, never a key.
type Record struct {
	Ref                                          contract.TrackerRef
	Repository, Workspace, Kind, ParentID, Title string
}
type Snapshot struct {
	Records  []Record
	Complete bool
	Offline  bool
}
type Adapter interface {
	Discover(context.Context, Scope) (Snapshot, error)
}

// JiraIssue is the subset of a Jira REST issue required for hierarchy discovery.
type JiraIssue struct {
	ID     string `json:"id"`
	Key    string `json:"key"`
	Fields struct {
		Summary   string `json:"summary"`
		IssueType struct {
			Name string `json:"name"`
		} `json:"issuetype"`
		Project struct {
			Key string `json:"key"`
		} `json:"project"`
		Parent *struct {
			ID string `json:"id"`
		} `json:"parent"`
	} `json:"fields"`
}

func JiraRecord(s Scope, issue JiraIssue) Record {
	r := Record{Ref: contract.TrackerRef{Connection: s.Connection, Project: issue.Fields.Project.Key, ID: issue.ID, Key: issue.Key}, Repository: s.Repository, Workspace: s.Workspace, Kind: issue.Fields.IssueType.Name, Title: issue.Fields.Summary}
	if issue.Fields.Parent != nil {
		r.ParentID = issue.Fields.Parent.ID
	}
	return r
}

type Proposal struct {
	Feature           contract.FeatureID
	Current, Proposed string
	Record            contract.TrackerRef
}
type Preview struct {
	Records   []Record
	Excluded  []Record
	Unmatched []Record
	Conflicts []string
	Proposals []Proposal
	Complete  bool
	Offline   bool
	Blocked   map[contract.TrackerIdentity]bool
	// FirstAssociations contains unclaimed Stories with a uniquely mapped Epic.
	FirstAssociations map[contract.TrackerIdentity]string
}

func has(xs []string, x string) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

// Discover makes no mutations. Similar titles never establish identity.
func Discover(ctx context.Context, s Scope, a Adapter, initiatives []contract.Initiative, features []contract.Feature) (Preview, error) {
	var p Preview
	if s.Provider == contract.ProviderNone {
		p.Complete = true
		return p, nil
	}
	if !s.Provider.Valid() || s.Connection == "" || s.Repository == "" || s.Project == "" || a == nil || len(s.ParentKinds) == 0 || len(s.ChildKinds) == 0 {
		return p, errors.New("tracker: incomplete scope or capabilities")
	}
	snap, err := a.Discover(ctx, s)
	if err != nil {
		p.Offline = true
		return p, err
	}
	p.Complete = snap.Complete
	p.Offline = snap.Offline
	parents := map[contract.TrackerIdentity][]string{}
	for _, i := range initiatives {
		for _, r := range i.TrackerRefs {
			parents[r.Identity()] = append(parents[r.Identity()], i.ID)
		}
	}
	children := map[contract.TrackerIdentity][]contract.Feature{}
	for _, f := range features {
		for _, r := range f.TrackerRefs {
			children[r.Identity()] = append(children[r.Identity()], f)
		}
	}
	seen := map[contract.TrackerIdentity]bool{}
	duplicate := map[contract.TrackerIdentity]bool{}
	p.Blocked = duplicate
	p.FirstAssociations = map[contract.TrackerIdentity]string{}
	validParents := map[contract.TrackerIdentity]bool{}
	for _, r := range snap.Records {
		if r.Ref.Connection != s.Connection || r.Ref.Project != s.Project || r.Repository != s.Repository || r.Workspace != s.Workspace || r.Ref.ID == "" || (!has(s.ParentKinds, r.Kind) && !has(s.ChildKinds, r.Kind)) {
			p.Excluded = append(p.Excluded, r)
			continue
		}
		id := r.Ref.Identity()
		if seen[id] {
			duplicate[id] = true
			p.Conflicts = append(p.Conflicts, "duplicate tracker identity: "+r.Ref.ID)
			p.Complete = false
			continue
		}
		seen[id] = true
		p.Records = append(p.Records, r)
		if has(s.ParentKinds, r.Kind) {
			validParents[id] = true
		}
	}
	for _, r := range p.Records {
		id := r.Ref.Identity()
		if duplicate[id] {
			continue
		}
		if has(s.ParentKinds, r.Kind) {
			if len(parents[id]) != 1 {
				p.Unmatched = append(p.Unmatched, r)
				if len(parents[id]) > 1 {
					p.Conflicts = append(p.Conflicts, "ambiguous initiative: "+r.Ref.ID)
				}
			}
			continue
		}
		fs := children[id]
		parent := contract.TrackerIdentity{Connection: s.Connection, ID: r.ParentID}
		is := parents[parent]
		if len(fs) == 0 && len(is) == 1 && validParents[parent] && !duplicate[parent] {
			p.FirstAssociations[id] = is[0]
		}
		if len(fs) != 1 || len(is) != 1 || !validParents[parent] || duplicate[parent] {
			p.Unmatched = append(p.Unmatched, r)
			if len(fs) > 1 || len(is) > 1 {
				p.Conflicts = append(p.Conflicts, "ambiguous association: "+r.Ref.ID)
			}
			continue
		}
		if fs[0].Initiative != is[0] {
			p.Proposals = append(p.Proposals, Proposal{Feature: fs[0].ID, Current: fs[0].Initiative, Proposed: is[0], Record: r.Ref})
			p.Conflicts = append(p.Conflicts, "proposed reassignment: "+string(fs[0].ID))
		}
	}
	return p, nil
}

// Executor is a protected host boundary: it must persist and authorize the
// exact intent immediately before execution, check expected state and reconcile
// uncertain results before retrying. Preview is never authorization.
type Executor interface {
	Execute(context.Context, contract.ActionIntent) error
}

func Execute(ctx context.Context, e Executor, intent contract.ActionIntent) error {
	if e == nil || (intent.Kind != contract.ActionTrackerWrite && intent.Kind != contract.ActionRoadmapWrite) || intent.Validate() != nil || ctx.Err() != nil {
		return errors.New("tracker: invalid or unauthorized effect")
	}
	return e.Execute(ctx, intent)
}

// PendingStore is independent of job lifecycle; state.Store implements it.
type PendingStore interface {
	RecordPending(contract.PendingReconciliation) (contract.PendingReconciliation, bool, error)
	ListPending() ([]contract.PendingReconciliation, error)
	NotePendingAttempt(contract.FeatureID, contract.ReconcileResult) (contract.PendingReconciliation, error)
}

func RegisterPending(s PendingStore, p contract.PendingReconciliation) (bool, error) {
	if s == nil {
		return false, errors.New("tracker: pending store unavailable")
	}
	_, created, err := s.RecordPending(p)
	return created, err
}

// Revisit enumerates all pending entries, preserving them when no authorized
// resolution is available. The caller owns authorized roadmap writes and retirement.
func Revisit(s PendingStore, decide func(contract.PendingReconciliation) contract.ReconcileResult) ([]contract.PendingReconciliation, error) {
	if s == nil || decide == nil {
		return nil, errors.New("tracker: pending store and decision required")
	}
	entries, err := s.ListPending()
	if err != nil {
		return nil, err
	}
	var errs []error
	for _, p := range entries {
		r := decide(p)
		if !r.Valid() {
			errs = append(errs, fmt.Errorf("tracker: invalid result for %s", p.Feature))
			continue
		}
		if p.LastResult == r {
			continue
		}
		if _, err := s.NotePendingAttempt(p.Feature, r); err != nil {
			errs = append(errs, err)
		}
	}
	return entries, errors.Join(errs...)
}

var _ PendingStore = (*state.Store)(nil)
