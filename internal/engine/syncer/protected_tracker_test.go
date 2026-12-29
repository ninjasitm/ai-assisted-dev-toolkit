package syncer

import (
	"context"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

type revokeOnParentRead struct {
	host   *testHost
	writes int
}

func (p *revokeOnParentRead) Parent(context.Context, string, string, string, string) (string, error) {
	p.host.set(false)
	return "old", nil
}
func (p *revokeOnParentRead) CompareAndSetParentAuthorized(context.Context, contract.ActionID, contract.ActionIntent, *authority.Restrictions) error {
	p.writes++
	return nil
}

func TestRevocationDuringParentInspectionPreventsCAS(t *testing.T) {
	s, _ := parentFixture(t, "old", true)
	h := s.Host.(*testHost)
	p := &revokeOnParentRead{host: h}
	s.Parent = p
	r, err := s.Sync(context.Background(), nil, nil, false)
	if err != nil || p.writes != 0 || len(r.Problems) == 0 {
		t.Fatalf("revocation not enforced: %+v %v writes=%d", r, err, p.writes)
	}
}

func parentFixture(t *testing.T, parent string, complete bool) (*Service, *parentHost) {
	t.Helper()
	s, _ := setup(t)
	s.Scope = tracker.Scope{Provider: contract.ProviderJira, Repository: "repo", Connection: "c", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}
	p := &parentHost{value: parent}
	s.Parent = p
	s.Adapter = snapshotAdapter{tracker.Snapshot{Complete: complete, Records: []tracker.Record{
		{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "child"}, Repository: "repo", Kind: "Story", ParentID: parent},
		{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "new"}, Repository: "repo", Kind: "Epic"},
	}}}
	s.ParentChanges = []ParentChange{{Child: "child", ExpectedParent: "old", DesiredParent: "new"}}
	return s, p
}
func TestParentChangesRequireExplicitRequestCompleteDiscoveryAndAuthorization(t *testing.T) {
	for _, tc := range []struct {
		name                                 string
		preview, complete, request, restrict bool
	}{
		{"preview", true, true, true, false}, {"partial", false, false, true, false}, {"no request", false, true, false, false}, {"restricted", false, true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, p := parentFixture(t, "old", tc.complete)
			if !tc.request {
				s.ParentChanges = nil
			}
			if tc.restrict {
				s.Restrictions = &authority.Restrictions{Allowed: []contract.GrantScope{{Action: contract.ActionKind("tracker_read"), Repository: "repo", Revision: "rev", Destination: "c"}}}
			}
			r, err := s.Sync(context.Background(), nil, nil, tc.preview)
			if err != nil || p.writes != 0 {
				t.Fatalf("unexpected effect: %+v %v writes=%d", r, err, p.writes)
			}
			if tc.restrict && len(r.Problems) == 0 {
				t.Fatal("missing restriction refusal")
			}
		})
	}
}
func TestParentChangeAndReplay(t *testing.T) {
	s, p := parentFixture(t, "old", true)
	r, err := s.Sync(context.Background(), nil, nil, false)
	if err != nil || len(r.Problems) != 0 || len(r.Preview.Conflicts) != 0 || p.writes != 1 || p.value != "new" {
		t.Fatalf("first sync: %+v %v %+v", r, err, p)
	}
	s.Adapter = snapshotAdapter{tracker.Snapshot{Complete: true, Records: []tracker.Record{
		{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "child"}, Repository: "repo", Kind: "Story", ParentID: "new"},
		{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "new"}, Repository: "repo", Kind: "Epic"},
	}}}
	r, err = s.Sync(context.Background(), nil, nil, false)
	if err != nil || len(r.Problems) != 0 || len(r.Preview.Conflicts) != 0 || p.writes != 1 {
		t.Fatalf("replay: %+v %v writes=%d", r, err, p.writes)
	}
	// A later external change must not be hidden by the successful journal.
	p.value = "old"
	original, _ := parentFixture(t, "old", true)
	s.Adapter = original.Adapter
	r, err = s.Sync(context.Background(), nil, nil, false)
	if err != nil || len(r.Preview.Conflicts) == 0 || p.writes != 1 {
		t.Fatalf("drift: %+v %v writes=%d", r, err, p.writes)
	}
}
func TestParentChangeRecoversInFlightAndRejectsConflict(t *testing.T) {
	s, p := parentFixture(t, "new", true)
	in := contract.ActionIntent{Kind: contract.ActionTrackerWrite, Repository: "repo", Revision: "rev", Artifact: "child", Destination: "c", Params: map[string]string{"operation": "set_parent", "project": "P", "workspace": "", "expected_parent": "old", "parent": "new"}}
	if _, _, err := s.Store.RecordIntent(in); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Store.BeginAttempt(in.ID()); err != nil {
		t.Fatal(err)
	}
	r, err := s.Sync(context.Background(), nil, nil, false)
	if err != nil || len(r.Problems) != 0 || len(r.Preview.Conflicts) != 0 || p.writes != 0 {
		t.Fatalf("recovery %+v %v", r, err)
	}
	entry, err := s.Store.GetAction(in.ID())
	if err != nil || entry.Status != state.ActionSucceeded {
		t.Fatalf("journal %+v %v", entry, err)
	}
	s2, p2 := parentFixture(t, "other", true)
	r, err = s2.Sync(context.Background(), nil, nil, false)
	if err != nil || len(r.Preview.Conflicts) == 0 || p2.writes != 0 {
		t.Fatalf("conflict %+v %v", r, err)
	}
}
