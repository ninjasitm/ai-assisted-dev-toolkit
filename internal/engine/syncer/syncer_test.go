package syncer

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/roadmap"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

type testHost struct {
	mu    sync.Mutex
	allow bool
}

func (h *testHost) Current(_ context.Context, a contract.ActionIntent) (authority.Facts, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.allow {
		return authority.Facts{}, errors.New("denied")
	}
	now := time.Now()
	sc := contract.GrantScope{Action: a.Kind, Repository: a.Repository, Revision: a.Revision, Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment}
	return authority.Facts{Now: now, HostProtections: true, Allowed: []contract.GrantScope{sc}, Grants: []authority.BoundGrant{{ActionID: a.ID(), Grant: contract.Grant{SchemaVersion: contract.SchemaVersion, ID: "grant", Scope: sc, Issuer: "operator", IssuedAt: now.Add(-time.Hour), ExpiresAt: now.Add(time.Hour)}}}}, nil
}
func (h *testHost) set(v bool) { h.mu.Lock(); defer h.mu.Unlock(); h.allow = v }

type adapter struct {
	mu      sync.Mutex
	calls   int
	offline bool
}

func (a *adapter) Discover(context.Context, tracker.Scope) (tracker.Snapshot, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.calls++
	if a.offline {
		return tracker.Snapshot{}, errors.New("offline")
	}
	return tracker.Snapshot{Complete: true}, nil
}
func setup(t *testing.T) (*Service, *testHost) {
	t.Helper()
	root := t.TempDir()
	st, err := state.Open(filepath.Join(root, "state"), state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	rm := roadmap.Open(root)
	if _, err = rm.Bootstrap(roadmap.Authority{Write: true}); err != nil {
		t.Fatal(err)
	}
	h := &testHost{allow: true}
	return &Service{Scope: tracker.Scope{Provider: contract.ProviderNone, Repository: "repo"}, Revision: "rev", Host: h, Store: st, Roadmap: rm}, h
}
func source() contract.PendingReconciliation {
	return contract.PendingReconciliation{SchemaVersion: contract.SchemaVersion, Feature: "F-1", Source: contract.SourceRef{Kind: contract.SourceDocument, Ref: "feature.md"}, RecordedAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func TestInvalidPendingInputDoesNotRepeatCredentials(t *testing.T) {
	const marker = "ghp_FAKEMARKERabcdefghijklmnopqrstuv"
	s, _ := setup(t)
	for _, mutate := range []func(*contract.PendingReconciliation){
		func(p *contract.PendingReconciliation) { p.Feature = marker },
		func(p *contract.PendingReconciliation) { p.Source.Kind = marker },
		func(p *contract.PendingReconciliation) { p.Source.Digest = marker },
		func(p *contract.PendingReconciliation) { p.LastResult = marker },
	} {
		for _, readOnly := range []bool{false, true} {
			p := source()
			mutate(&p)
			report, err := s.Sync(context.Background(), []contract.PendingReconciliation{p}, nil, readOnly)
			data, _ := json.Marshal(report)
			if strings.Contains(string(data), marker) || err != nil && strings.Contains(err.Error(), marker) {
				t.Errorf("invalid pending source repeated credential (preview=%v)", readOnly)
			}
		}
	}
}

func TestSynchronizationAuthorizationOfflineAndReplay(t *testing.T) {
	s, h := setup(t)
	a := &adapter{}
	s.Adapter = a
	s.Scope = tracker.Scope{Provider: contract.ProviderJira, Repository: "repo", Connection: "c", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}
	h.set(false)
	r, err := s.Sync(context.Background(), []contract.PendingReconciliation{source()}, nil, false)
	if err != nil || len(r.Unrecorded) != 1 || a.calls != 0 {
		t.Fatalf("denied %+v %v", r, err)
	}
	h.set(true)
	r, err = s.Sync(context.Background(), []contract.PendingReconciliation{source()}, nil, false)
	if err != nil || len(r.Pending) != 1 || len(r.Unrecorded) != 0 {
		t.Fatalf("record %+v %v", r, err)
	}
	r, err = s.Sync(context.Background(), []contract.PendingReconciliation{source()}, nil, false)
	if err != nil || len(r.Pending) != 1 {
		t.Fatalf("replay %+v %v", r, err)
	}
	a.mu.Lock()
	a.offline = true
	a.mu.Unlock()
	called := false
	r, err = s.Sync(context.Background(), nil, func(contract.PendingReconciliation) tracker.Candidate { called = true; return tracker.Candidate{} }, false)
	if err != nil || called || len(r.Pending) != 1 || len(r.Problems) == 0 {
		t.Fatalf("offline %+v %v", r, err)
	}
}
func TestReadOnlyNoTracker(t *testing.T) {
	s, _ := setup(t)
	r, err := s.Sync(context.Background(), []contract.PendingReconciliation{source()}, nil, true)
	if err != nil || len(r.Unrecorded) != 1 || len(r.Pending) != 0 {
		t.Fatalf("%+v %v", r, err)
	}
}
func TestInterruptedPartialRecovery(t *testing.T) {
	s, h := setup(t)
	ctx := context.Background()
	if _, _, err := s.Store.RecordPending(source()); err != nil {
		t.Fatal(err)
	}
	_, err := s.Roadmap.Mutate(roadmap.Authority{Write: true}, "", func(r *contract.Roadmap) error {
		r.Initiatives = append(r.Initiatives, contract.Initiative{ID: "I-1", Title: "Goal", Status: contract.StatusPlanned})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	rep, err := s.Roadmap.Inspect()
	if err != nil {
		t.Fatal(err)
	}
	f := contract.Feature{ID: "F-1", Path: "docs/features/one", Initiative: "I-1"}
	b, _ := json.Marshal(f)
	in := contract.ActionIntent{Kind: contract.ActionRoadmapWrite, Repository: "repo", Revision: "rev", Artifact: "F-1", Destination: "docs/roadmap.json", Params: map[string]string{"operation": "resolve_pending", "expected_digest": rep.JSONDigest, "feature": string(b)}}
	if _, _, err = s.Store.RecordIntent(in); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Store.BeginAttempt(in.ID()); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Roadmap.MutateWith(roadmap.Authority{Write: true}, roadmap.MutateOptions{Expect: rep.JSONDigest}, func(r *contract.Roadmap) error { r.Features = append(r.Features, f); return nil }); err != nil {
		t.Fatal(err)
	}
	h.set(false)
	if err = s.Guard().ResolveFeature(ctx, f, rep.JSONDigest); err == nil {
		t.Fatal("unauthorized recovery")
	}
	if _, err = s.Store.GetPending("F-1"); err != nil {
		t.Fatal(err)
	}
	h.set(true)
	if err = s.Guard().ResolveFeature(ctx, f, rep.JSONDigest); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Store.GetPending("F-1"); !errors.Is(err, state.ErrPendingResolved) {
		t.Fatalf("not retired: %v", err)
	}
	if err = s.Guard().ResolveFeature(ctx, f, rep.JSONDigest); err != nil {
		t.Fatal(err)
	}
}

type parentHost struct {
	mu     sync.Mutex
	value  string
	writes int
}

func (p *parentHost) Parent(_ context.Context, _, _, _, _ string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.value, nil
}
func (p *parentHost) CompareAndSetParentAuthorized(_ context.Context, id contract.ActionID, intent contract.ActionIntent, _ *authority.Restrictions) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if id != intent.ID() {
		return tracker.ErrConflict
	}
	old, next := intent.Params["expected_parent"], intent.Params["parent"]
	if p.value != old {
		return tracker.ErrConflict
	}
	p.value = next
	p.writes++
	return nil
}
func TestGuardParentCAS(t *testing.T) {
	s, h := setup(t)
	s.Scope = tracker.Scope{Provider: contract.ProviderJira, Repository: "repo", Connection: "c", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}
	p := &parentHost{value: "old"}
	s.Parent = p
	snap := tracker.Preview{Complete: true, Records: []tracker.Record{{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "child"}, Repository: "repo", Kind: "Story", ParentID: "old"}, {Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "new"}, Repository: "repo", Kind: "Epic"}}}
	h.set(false)
	if err := s.Guard().ChangeParent(context.Background(), snap, "child", "old", "new"); err == nil {
		t.Fatal("unauthorized")
	}
	h.set(true)
	if err := s.Guard().ChangeParent(context.Background(), snap, "child", "old", "new"); err != nil {
		t.Fatal(err)
	}
	if err := s.Guard().ChangeParent(context.Background(), snap, "child", "old", "new"); err != nil {
		t.Fatal(err)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.value != "new" || p.writes != 1 {
		t.Fatalf("%+v", p)
	}
}
func TestConcurrentPendingReplay(t *testing.T) {
	s, _ := setup(t)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = s.Sync(context.Background(), []contract.PendingReconciliation{source()}, nil, false)
		}()
	}
	wg.Wait()
	entries, err := s.Store.ListPending()
	if err != nil || len(entries) != 1 {
		t.Fatalf("%v %v", entries, err)
	}
}

func TestLocalPendingResolution(t *testing.T) {
	s, _ := setup(t)
	_, err := s.Roadmap.Mutate(roadmap.Authority{Write: true}, "", func(r *contract.Roadmap) error {
		r.Initiatives = append(r.Initiatives, contract.Initiative{ID: "I-1", Title: "Goal", Status: contract.StatusPlanned})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	lookup := func(p contract.PendingReconciliation) tracker.Candidate {
		rep, e := s.Roadmap.Inspect()
		if e != nil {
			t.Fatal(e)
		}
		return tracker.Candidate{Feature: contract.Feature{ID: p.Feature, Path: "docs/features/one", Initiative: "I-1"}, ExpectedDigest: rep.JSONDigest}
	}
	r, err := s.Sync(context.Background(), []contract.PendingReconciliation{source()}, lookup, false)
	if err != nil || len(r.Pending) != 0 || len(r.Problems) != 0 {
		t.Fatalf("%+v %v", r, err)
	}
	if _, err = s.Store.GetPending("F-1"); !errors.Is(err, state.ErrPendingResolved) {
		t.Fatal(err)
	}
	r, err = s.Sync(context.Background(), []contract.PendingReconciliation{source()}, lookup, false)
	if err != nil || len(r.Pending) != 0 || len(r.Problems) != 0 {
		t.Fatalf("%+v %v", r, err)
	}
}

type fixedAdapter struct{ snapshot tracker.Snapshot }

func (a fixedAdapter) Discover(context.Context, tracker.Scope) (tracker.Snapshot, error) {
	return a.snapshot, nil
}

type readOnlyHost struct{ testHost }

func (h *readOnlyHost) Current(ctx context.Context, a contract.ActionIntent) (authority.Facts, error) {
	if a.Kind == contract.ActionRoadmapWrite {
		return authority.Facts{}, errors.New("denied")
	}
	return h.testHost.Current(ctx, a)
}

func TestFirstAssociationRequiresScopedUnambiguousEvidenceAndAuthority(t *testing.T) {
	for _, tc := range []struct {
		name                                                     string
		ambiguous, wrongInitiative, wrongScope, deny, incomplete bool
		success                                                  bool
	}{
		{name: "authorized", success: true}, {name: "ambiguous", ambiguous: true}, {name: "wrong initiative", wrongInitiative: true}, {name: "wrong scope", wrongScope: true}, {name: "denied", deny: true}, {name: "incomplete", incomplete: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _ := setup(t)
			s.Scope = tracker.Scope{Provider: contract.ProviderJira, Repository: "repo", Connection: "c", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}
			epic := contract.TrackerRef{Connection: "c", Project: "P", ID: "epic"}
			story := contract.TrackerRef{Connection: "c", Project: "P", ID: "story"}
			_, err := s.Roadmap.Mutate(roadmap.Authority{Write: true}, "", func(r *contract.Roadmap) error {
				r.Initiatives = append(r.Initiatives, contract.Initiative{ID: "I-1", Title: "Goal", Status: contract.StatusPlanned, TrackerRefs: []contract.TrackerRef{epic}})
				if tc.ambiguous || tc.wrongInitiative {
					in := contract.Initiative{ID: "I-2", Title: "Other", Status: contract.StatusPlanned}
					if tc.ambiguous {
						in.TrackerRefs = []contract.TrackerRef{epic}
					}
					r.Initiatives = append(r.Initiatives, in)
				}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err = s.Store.RecordPending(source()); err != nil {
				t.Fatal(err)
			}
			s.Adapter = fixedAdapter{tracker.Snapshot{Complete: !tc.incomplete, Records: []tracker.Record{{Ref: epic, Repository: "repo", Kind: "Epic"}, {Ref: story, Repository: "repo", Kind: "Story", ParentID: "epic"}}}}
			if tc.deny {
				s.Host = &readOnlyHost{testHost: testHost{allow: true}}
			}
			if tc.wrongScope {
				story.Project = "OTHER"
			}
			lookup := func(p contract.PendingReconciliation) tracker.Candidate {
				rep, e := s.Roadmap.Inspect()
				if e != nil {
					t.Fatal(e)
				}
				initiative := "I-1"
				if tc.wrongInitiative {
					initiative = "I-2"
				}
				return tracker.Candidate{Feature: contract.Feature{ID: p.Feature, Path: "docs/features/one", Initiative: initiative, TrackerRefs: []contract.TrackerRef{story}}, ExpectedDigest: rep.JSONDigest}
			}
			for i := 0; i < 2; i++ {
				r, err := s.Sync(context.Background(), nil, lookup, false)
				if err != nil {
					t.Fatal(err)
				}
				if (len(r.Pending) == 0) != tc.success {
					t.Fatalf("iteration %d: %+v", i, r)
				}
			}
			rep, err := s.Roadmap.Inspect()
			if err != nil {
				t.Fatal(err)
			}
			want := 0
			if tc.success {
				want = 1
			}
			if len(rep.Roadmap.Features) != want {
				t.Fatalf("features: %+v", rep.Roadmap.Features)
			}
		})
	}
}
