package roadmap

import (
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// 13.3: moving F-1 from the web app to the API app keeps its identity,
// initiative and phase allocation and writes only the roadmap pair.
func TestScenario13CrossAppMove(t *testing.T) {
	r := newRepo(t)
	put(t, r, "apps/web/unrelated.txt", "keep")
	if _, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		if _, err := AddInitiative(rm, contract.Initiative{Title: "x", Phases: []contract.Phase{{ID: "P-1", Title: "p"}}}); err != nil {
			return err
		}
		_, err := RegisterFeature(rm, "apps/web/docs/features/a", "I-1", []string{"P-1"}, false)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	before := snapshot(t, r.Root)
	const moved = "apps/api/docs/features/a"
	if _, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		if err := RenameFeaturePath(rm, "F-1", moved); err != nil {
			return err
		}
		id, err := RegisterFeature(rm, moved, "I-1", []string{"P-1"}, false)
		if id != "F-1" {
			t.Fatalf("duplicate identity %s", id)
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	rep, err := r.Inspect()
	if err != nil {
		t.Fatal(err)
	}
	want := []contract.Feature{{ID: "F-1", Path: moved, Initiative: "I-1", Phases: []string{"P-1"}}}
	if !reflect.DeepEqual(rep.Roadmap.Features, want) {
		t.Fatalf("%+v", rep.Roadmap.Features)
	}
	after := snapshot(t, r.Root)
	for path, v := range after {
		if before[path] != v && filepath.ToSlash(path) != JSONPath && filepath.ToSlash(path) != MarkdownPath {
			t.Fatalf("unrelated path changed: %s", path)
		}
	}
	if len(after) != len(before) {
		t.Fatal("files added or removed")
	}
	stage, err := r.StagePaths()
	if err != nil || !reflect.DeepEqual(stage, []string{JSONPath, MarkdownPath}) {
		t.Fatalf("staging %v %v", stage, err)
	}
}

// 13.4: two PRDs that both define US-1 need distinct qualified allocations.
func TestScenario13SameStoryNumberInTwoPRDs(t *testing.T) {
	const a, b = contract.StoryRef("apps/a/prd.md#US-1"), contract.StoryRef("apps/b/prd.md#US-1")
	rm := contract.Roadmap{SchemaVersion: 1}
	if _, err := AddInitiative(&rm, contract.Initiative{Title: "x", PRDs: []string{"apps/a/prd.md", "apps/b/prd.md"},
		Phases: []contract.Phase{{ID: "P-1", Title: "a"}, {ID: "P-2", Title: "b"}}}); err != nil {
		t.Fatal(err)
	}
	if err := AllocateStory(&rm, "I-1", "P-1", a); err != nil {
		t.Fatal(err)
	}
	if err := AllocateStory(&rm, "I-1", "P-2", b); err != nil {
		t.Fatalf("qualified stories conflated: %v", err)
	}
	rm.Normalize()
	if err := Validate(rm); err != nil {
		t.Fatal(err)
	}
	if err := AllocateStory(&rm, "I-1", "P-2", a); !errors.Is(err, ErrConflict) {
		t.Fatalf("one story in two phases: %v", err)
	}
	rm.Initiatives[0].Phases[1].Stories = []contract.StoryRef{"US-1"}
	if err := Validate(rm); err == nil {
		t.Fatal("bare ambiguous story accepted")
	}
}
