package tracker

import (
	"context"
	"reflect"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

var scenarioScope = Scope{Provider: contract.ProviderJira, Connection: "c", Repository: "r", Project: "P", ParentKinds: []string{"Epic"}, ChildKinds: []string{"Story"}}

func scenarioRecord(id, key, kind, parent, title string) Record {
	return Record{Ref: contract.TrackerRef{Connection: "c", Project: "P", ID: id, Key: key}, Repository: "r", Kind: kind, ParentID: parent, Title: title}
}

// 14.4: identical titles never join two identities.
func TestScenario14EqualTitlesDistinctIDs(t *testing.T) {
	records := []Record{scenarioRecord("1", "P-1", "Epic", "", "Goal"),
		scenarioRecord("20", "P-20", "Story", "1", "Search"), scenarioRecord("21", "P-21", "Story", "", "Search")}
	initiatives := []contract.Initiative{{ID: "I-1", TrackerRefs: []contract.TrackerRef{records[0].Ref}}}
	features := []contract.Feature{{ID: "F-1", Initiative: "I-1", TrackerRefs: []contract.TrackerRef{records[1].Ref}}}
	p, err := Discover(context.Background(), scenarioScope, fixture{Records: records, Complete: true}, initiatives, features)
	if err != nil || len(p.Unmatched) != 1 || p.Unmatched[0].Ref.ID != "21" || len(p.Proposals) != 0 || len(p.FirstAssociations) != 0 {
		t.Fatalf("linked by title: %+v %v", p, err)
	}
	// With no stored link at all, neither is guessed.
	p, err = Discover(context.Background(), scenarioScope, fixture{Records: records, Complete: true}, initiatives, []contract.Feature{{ID: "F-1", Initiative: "I-1"}})
	if err != nil || len(p.Unmatched) != 2 || len(p.Proposals) != 0 {
		t.Fatalf("guessed: %+v %v", p, err)
	}
}

// 14.5: a renamed, re-keyed child moved to another epic is proposed for
// reassignment by stable ID; neither side is changed.
func TestScenario14RenamedMovedChild(t *testing.T) {
	records := []Record{scenarioRecord("1", "P-1", "Epic", "", "Old goal"), scenarioRecord("2", "P-2", "Epic", "", "New goal"),
		scenarioRecord("20", "P-99", "Story", "2", "Renamed story")}
	initiatives := []contract.Initiative{{ID: "I-1", TrackerRefs: []contract.TrackerRef{records[0].Ref}}, {ID: "I-2", TrackerRefs: []contract.TrackerRef{records[1].Ref}}}
	features := []contract.Feature{{ID: "F-1", Initiative: "I-1", TrackerRefs: []contract.TrackerRef{{Connection: "c", Project: "P", ID: "20", Key: "P-20"}}}}
	beforeF, beforeR := features[0], records[2]
	p, err := Discover(context.Background(), scenarioScope, fixture{Records: records, Complete: true}, initiatives, features)
	want := []Proposal{{Feature: "F-1", Current: "I-1", Proposed: "I-2", Record: records[2].Ref}}
	if err != nil || !p.Complete || !reflect.DeepEqual(p.Proposals, want) || len(p.Unmatched) != 0 ||
		!reflect.DeepEqual(features[0], beforeF) || records[2] != beforeR {
		t.Fatalf("%+v %v", p, err)
	}
}
