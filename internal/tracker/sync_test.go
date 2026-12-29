package tracker

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/authority"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

type testHost struct {
	allow    bool
	revision string
}

func (h testHost) Current(_ context.Context, a contract.ActionIntent) (authority.Facts, error) {
	if !h.allow || a.Revision != h.revision {
		return authority.Facts{}, nil
	}
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	s := contract.GrantScope{Action: a.Kind, Repository: a.Repository, Revision: a.Revision, Artifact: a.Artifact, Destination: a.Destination, Environment: a.Environment}
	grant := contract.Grant{SchemaVersion: contract.SchemaVersion, ID: "g", Issuer: "operator", Scope: s, IssuedAt: now.Add(-time.Hour), ExpiresAt: now.Add(time.Hour)}
	return authority.Facts{Allowed: []contract.GrantScope{s}, Grants: []authority.BoundGrant{{Grant: grant, ActionID: a.ID()}}, HostProtections: true, Now: now}, nil
}

type journal struct {
	seen    map[contract.ActionID]bool
	effects int
	intents []contract.ActionIntent
}

func (j *journal) Execute(_ context.Context, a contract.ActionIntent) error {
	if !j.seen[a.ID()] {
		j.seen[a.ID()] = true
		j.effects++
		j.intents = append(j.intents, a)
	}
	return nil
}
func TestGuardedParentReplay(t *testing.T) {
	s := Scope{Provider: contract.ProviderJira, Connection: "c", Repository: "r", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}
	rec := func(id, kind, parent string) Record {
		return Record{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: id}, Repository: "r", Kind: kind, ParentID: parent}
	}
	p := Preview{Complete: true, Records: []Record{rec("1", "Epic", ""), rec("2", "Epic", ""), rec("3", "Story", "1")}}
	j := &journal{seen: map[contract.ActionID]bool{}}
	g := Guard{Scope: s, Revision: "rev", Host: testHost{allow: true, revision: "rev"}, Executor: j}
	for i := 0; i < 2; i++ {
		if err := g.ChangeParent(context.Background(), p, "3", "1", "2"); err != nil {
			t.Fatal(err)
		}
	}
	if j.effects != 1 || len(j.intents[0].Params) != 5 || j.intents[0].Params["parent"] != "2" {
		t.Fatalf("unexpected effects %#v", j)
	}
	g.Host = testHost{allow: false}
	if !errors.Is(g.ChangeParent(context.Background(), p, "3", "1", "2"), authority.ErrRefused) {
		t.Fatal("unauthorized write")
	}
	g.Host = testHost{allow: true, revision: "other"}
	if !errors.Is(g.ChangeParent(context.Background(), p, "3", "1", "2"), authority.ErrRefused) {
		t.Fatal("stale revision accepted")
	}
	g.Host = testHost{allow: true, revision: "rev"}
	p.Complete = false
	if !errors.Is(g.ChangeParent(context.Background(), p, "3", "1", "2"), ErrConflict) {
		t.Fatal("partial data accepted")
	}
	p.Complete = true
	p.Offline = true
	if !errors.Is(g.ChangeParent(context.Background(), p, "3", "1", "2"), ErrConflict) {
		t.Fatal("offline accepted")
	}
	p.Offline = false
	if !errors.Is(g.ChangeParent(context.Background(), p, "3", "other", "2"), ErrConflict) {
		t.Fatal("external move overwritten")
	}
}
