package hostcmd

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/syncer"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

type fakeTrackerIdentity struct {
	id    RunIdentity
	calls int
	drift bool
}

func TestTrackerFactsPreservesRestrictionsAndRejectsAmbiguousChanges(t *testing.T) {
	id := RunIdentity{Repository: "repo", Revision: "rev", RunID: "run"}
	h := NewTracker(nil, &fakeTrackerIdentity{id: id}, id)
	facts := TrackerFacts{Identity: id, Restrictions: &authority.Restrictions{Allowed: []contract.GrantScope{}}, ParentChanges: []syncer.ParentChange{{Child: "child", ExpectedParent: "old", DesiredParent: "new"}}}
	h.invoke = func(_ context.Context, _ string, _ any, out any) error {
		b, _ := json.Marshal(facts)
		return json.Unmarshal(b, out)
	}
	got, err := h.Facts(context.Background())
	if err != nil || got.Restrictions == nil || len(got.Restrictions.Allowed) != 0 || len(got.ParentChanges) != 1 {
		t.Fatalf("facts: %+v %v", got, err)
	}
	facts.ParentChanges = append(facts.ParentChanges, facts.ParentChanges[0])
	if _, err := h.Facts(context.Background()); err == nil {
		t.Fatal("accepted duplicate child changes")
	}
}

func (f *fakeTrackerIdentity) RunIdentity(context.Context) (RunIdentity, error) {
	f.calls++
	id := f.id
	if f.drift && f.calls > 1 {
		id.RunID = "other"
	}
	return id, nil
}
func TestTrackerBindsFactsAndDiscoveryToRun(t *testing.T) {
	id := RunIdentity{Repository: "repo", Revision: "revision", RunID: "run", Protected: true}
	scope := tracker.Scope{Provider: contract.ProviderJira, Connection: "jira", Repository: "repo", Project: "P"}
	ci := &fakeTrackerIdentity{id: id}
	h := NewTracker(nil, ci, id)
	h.invoke = func(_ context.Context, op string, _ any, out any) error {
		var value any
		switch op {
		case "facts":
			value = TrackerFacts{Identity: id, Scope: scope}
		case "discover":
			value = struct {
				Identity RunIdentity      `json:"identity"`
				Scope    tracker.Scope    `json:"scope"`
				Snapshot tracker.Snapshot `json:"snapshot"`
			}{id, scope, tracker.Snapshot{Complete: true}}
		default:
			t.Fatalf("unexpected operation %s", op)
		}
		b, _ := json.Marshal(value)
		return json.Unmarshal(b, out)
	}
	if _, err := h.Facts(context.Background()); err != nil {
		t.Fatal(err)
	}
	if s, err := h.Discover(context.Background(), scope); err != nil || !s.Complete {
		t.Fatalf("discovery: %+v %v", s, err)
	}
	other := scope
	other.Project = "other"
	if _, err := h.Discover(context.Background(), other); err == nil {
		t.Fatal("accepted scope drift")
	}
	ci.calls = 0
	ci.drift = true
	if _, err := h.Facts(context.Background()); err == nil {
		t.Fatal("accepted identity drift")
	}
}
func TestTrackerParentCASAndConflict(t *testing.T) {
	id := RunIdentity{Repository: "repo", Revision: "rev", RunID: "run"}
	ci := &fakeTrackerIdentity{id: id}
	h := NewTracker(nil, ci, id)
	h.scope = tracker.Scope{Provider: contract.ProviderJira, Connection: "jira", Project: "P", Repository: "repo"}
	intent := contract.ActionIntent{Kind: contract.ActionTrackerWrite, Repository: "repo", Revision: "rev", Destination: "jira", Artifact: "child", Params: map[string]string{"operation": "set_parent", "project": "P", "workspace": "", "expected_parent": "old", "parent": "new"}}
	actionID := intent.ID()
	restrictions := &authority.Restrictions{Allowed: []contract.GrantScope{{Action: contract.ActionTrackerWrite, Repository: "repo", Revision: "rev", Artifact: "child", Destination: "jira"}}}
	applied := false
	replyID := actionID
	h.invoke = func(_ context.Context, op string, request, out any) error {
		if op != "parent.cas" {
			t.Fatalf("unexpected op %s", op)
		}
		var r struct {
			Identity     RunIdentity             `json:"identity"`
			ID           contract.ActionID       `json:"id"`
			Intent       contract.ActionIntent   `json:"intent"`
			Restrictions *authority.Restrictions `json:"restrictions"`
		}
		data, _ := json.Marshal(request)
		if err := json.Unmarshal(data, &r); err != nil {
			t.Fatal(err)
		}
		if r.Identity != id || r.ID != actionID || r.Intent.ID() != actionID || r.Restrictions == nil || len(r.Restrictions.Allowed) != 1 || r.Intent.Params["expected_parent"] != "old" || r.Intent.Params["parent"] != "new" {
			t.Fatalf("bad CAS: %+v", r)
		}
		b, _ := json.Marshal(struct {
			Identity RunIdentity       `json:"identity"`
			ID       contract.ActionID `json:"id"`
			Applied  bool              `json:"applied"`
		}{id, replyID, applied})
		return json.Unmarshal(b, out)
	}
	if err := h.CompareAndSetParentAuthorized(context.Background(), actionID, intent, restrictions); err == nil {
		t.Fatal("accepted CAS conflict")
	}
	applied = true
	if err := h.CompareAndSetParentAuthorized(context.Background(), actionID, intent, restrictions); err != nil {
		t.Fatal(err)
	}
	replyID = ""
	if err := h.CompareAndSetParentAuthorized(context.Background(), actionID, intent, restrictions); err == nil {
		t.Fatal("accepted wrong response ID")
	}
	if err := h.CompareAndSetParentAuthorized(context.Background(), "", intent, restrictions); err == nil {
		t.Fatal("accepted wrong action ID")
	}
	intent.Destination = "other"
	if err := h.CompareAndSetParentAuthorized(context.Background(), intent.ID(), intent, nil); err == nil {
		t.Fatal("accepted wrong scope")
	}
	if err := h.CompareAndSetParent(context.Background(), "jira", "P", "", "child", "old", "new"); err == nil {
		t.Fatal("accepted raw CAS")
	}
}
