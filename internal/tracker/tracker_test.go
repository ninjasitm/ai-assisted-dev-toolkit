package tracker

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

type fixture Snapshot

func (f fixture) Discover(context.Context, Scope) (Snapshot, error) { return Snapshot(f), nil }
func TestJiraPreviewMoveAndPartial(t *testing.T) {
	s := Scope{Provider: contract.ProviderJira, Connection: "c", Repository: "r", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}
	parse := func(data string) Record {
		var i JiraIssue
		if err := json.Unmarshal([]byte(data), &i); err != nil {
			t.Fatal(err)
		}
		return JiraRecord(s, i)
	}
	epic := parse(`{"id":"1","key":"P-NEW","fields":{"summary":"Epic","issuetype":{"name":"Epic"},"project":{"key":"P"}}}`)
	story := parse(`{"id":"2","key":"P-2","fields":{"issuetype":{"name":"Story"},"project":{"key":"P"},"parent":{"id":"1"}}}`)
	in := []contract.Initiative{{ID: "I-2", TrackerRefs: []contract.TrackerRef{{Connection: "c", ID: "1", Key: "P-OLD"}}}}
	fs := []contract.Feature{{ID: "F-1", Initiative: "I-1", TrackerRefs: []contract.TrackerRef{{Connection: "c", ID: "2"}}}}
	p, err := Discover(context.Background(), s, fixture{Records: []Record{epic, story}, Complete: false}, in, fs)
	if err != nil || p.Complete || len(p.Proposals) != 1 || p.Proposals[0].Proposed != "I-2" || fs[0].Initiative != "I-1" {
		t.Fatalf("preview %#v %v", p, err)
	}
	p, err = Discover(context.Background(), s, fixture{Records: []Record{epic, epic, story}}, in, fs)
	if err != nil || len(p.Proposals) != 0 {
		t.Fatalf("duplicate %#v %v", p, err)
	}
}
func TestEffectFailsClosed(t *testing.T) {
	if Execute(context.Background(), nil, contract.ActionIntent{}) == nil {
		t.Fatal("nil executor accepted")
	}
}

func TestEquivalentMappings(t *testing.T) {
	for _, tc := range []struct {
		p      contract.Provider
		parent string
	}{{contract.ProviderGitHub, "Milestone"}, {contract.ProviderGitLab, "Epic"}, {contract.ProviderLinear, "Project"}} {
		parents, children, err := EquivalentKinds(tc.p, tc.parent)
		if err != nil {
			t.Fatal(err)
		}
		s := Scope{Provider: tc.p, Connection: "c", Repository: "r", Project: "P", ParentKinds: parents, ChildKinds: children}
		parent := Record{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "1"}, Repository: "r", Kind: tc.parent}
		child := Record{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: "2"}, Repository: "r", Kind: "Issue", ParentID: "1"}
		p, err := Discover(context.Background(), s, fixture{Records: []Record{parent, child}, Complete: true}, []contract.Initiative{{ID: "I-1", TrackerRefs: []contract.TrackerRef{parent.Ref}}}, []contract.Feature{{ID: "F-1", Initiative: "I-2", TrackerRefs: []contract.TrackerRef{child.Ref}}})
		if err != nil || len(p.Proposals) != 1 {
			t.Fatalf("%s: %#v %v", tc.p, p, err)
		}
	}
	if _, _, err := EquivalentKinds(contract.ProviderBitbucket, "Milestone"); err != ErrUnsupported {
		t.Fatal("unsupported mapping accepted")
	}
}
