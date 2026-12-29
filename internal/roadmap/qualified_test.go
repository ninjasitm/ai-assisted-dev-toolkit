package roadmap

import (
	"errors"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func twoInitiatives() contract.Roadmap {
	rm := contract.Roadmap{SchemaVersion: 1, Initiatives: []contract.Initiative{
		{ID: "I-1", Title: "A", Status: contract.StatusActive, Phases: []contract.Phase{
			{ID: "P-1", Title: "a1"},
			{ID: "P-2", Title: "a2", DependsOn: []string{"P-1", "I-1/P-1"}}}},
		{ID: "I-2", Title: "B", Status: contract.StatusPlanned, Phases: []contract.Phase{
			{ID: "P-1", Title: "b1", DependsOn: []string{"I-1/P-2"}}}},
	}}
	rm.Normalize()
	return rm
}

func TestParsePhaseRef(t *testing.T) {
	for ref, want := range map[string]bool{"P-1": true, "I-2/P-3": true, "I-2/": false, "/P-1": false,
		"I-0/P-1": false, "P-0": false, "I-1/P-1/P-2": false, "X-1/P-1": false, "": false} {
		if _, _, ok := contract.ParsePhaseRef(ref); ok != want {
			t.Errorf("%q: got %v", ref, ok)
		}
	}
	if i, p, _ := contract.ParsePhaseRef("I-2/P-3"); i != "I-2" || p != "P-3" {
		t.Fatal(i, p)
	}
}

func TestQualifiedPhaseDependencies(t *testing.T) {
	rm := twoInitiatives()
	if err := Validate(rm); err != nil {
		t.Fatal(err)
	}
	bad := map[string]func(*contract.Roadmap){
		"cross cycle": func(r *contract.Roadmap) {
			r.Initiatives[0].Phases[0].DependsOn = []string{"I-2/P-1"}
		},
		"qualified self": func(r *contract.Roadmap) {
			r.Initiatives[0].Phases[0].DependsOn = []string{"I-1/P-1"}
		},
		"same-init cycle": func(r *contract.Roadmap) {
			r.Initiatives[0].Phases[0].DependsOn = []string{"P-2"}
		},
		"missing initiative": func(r *contract.Roadmap) {
			r.Initiatives[1].Phases[0].DependsOn = []string{"I-9/P-1"}
		},
		"missing phase":       func(r *contract.Roadmap) { r.Initiatives[1].Phases[0].DependsOn = []string{"I-1/P-9"} },
		"missing local phase": func(r *contract.Roadmap) { r.Initiatives[1].Phases[0].DependsOn = []string{"P-9"} },
		"malformed":           func(r *contract.Roadmap) { r.Initiatives[1].Phases[0].DependsOn = []string{"I-1/P-1/x"} },
	}
	for name, f := range bad {
		r := twoInitiatives()
		f(&r)
		if err := Validate(r); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	// Interleaved cross-initiative phases without a phase cycle are valid.
	r := twoInitiatives()
	r.Initiatives[0].Phases[0].DependsOn = nil
	r.Initiatives[0].Phases = append(r.Initiatives[0].Phases, contract.Phase{ID: "P-3", Title: "a3", DependsOn: []string{"I-2/P-1"}})
	if err := Validate(r); err != nil {
		t.Fatal(err)
	}
	// Feature phases stay local: qualified refs are rejected.
	r.Features = []contract.Feature{{ID: "F-1", Path: "docs/f", Initiative: "I-1", Phases: []string{"I-2/P-1"}}}
	if err := Validate(r); err == nil {
		t.Fatal("qualified feature phase accepted")
	}
	r.Features[0].Phases = []string{"P-1"}
	if err := Validate(r); err != nil {
		t.Fatal(err)
	}
	// Rendering shows qualified dependencies deterministically.
	out := string(Render(twoInitiatives(), contract.Digest([]byte("x"))))
	if !strings.Contains(out, "depends on: I-1/P-2") || !strings.Contains(out, "depends on: P-1, I-1/P-1") {
		t.Fatal(out)
	}
}

func TestQualifiedDepsEndToEndWithRepo(t *testing.T) {
	r := newRepo(t)
	if _, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error { *rm = twoInitiatives(); return nil }); err != nil {
		t.Fatal(err)
	}
	// Cycle introduced by mutation: nothing written.
	before := snapshot(t, r.Root)
	_, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		rm.Initiatives[0].Phases[0].DependsOn = []string{"I-2/P-1"}
		return nil
	})
	if !errors.Is(err, ErrInvalid) || !sameSnap(before, snapshot(t, r.Root)) {
		t.Fatal(err)
	}
}

func deliver(rm *contract.Roadmap) error {
	rm.Initiatives[0].Status = contract.StatusDelivered
	return nil
}

func TestMutateCannotBypassDeliveryEvidence(t *testing.T) {
	ver := contract.NewEvidenceRef(contract.EvidenceVerification, "ev/v.json", contract.Digest([]byte("v")), "r1")
	test := contract.NewEvidenceRef(contract.EvidenceTest, "ev/t.json", contract.Digest([]byte("t")), "r1")
	r := newRepo(t)
	r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		AddInitiative(rm, contract.Initiative{Title: "x", Status: contract.StatusActive})
		return nil
	})
	attempts := map[string]func(*contract.Roadmap) error{
		"direct field edit": deliver,
		"new delivered": func(rm *contract.Roadmap) error {
			_, err := AddInitiative(rm, contract.Initiative{Title: "y", Status: contract.StatusDelivered})
			return err
		},
	}
	for name, fn := range attempts {
		before := snapshot(t, r.Root)
		_, err := r.Mutate(rw, "", fn)
		if !errors.Is(err, ErrNoEvidence) || !sameSnap(before, snapshot(t, r.Root)) {
			t.Fatalf("%s: %v", name, err)
		}
		_, err = r.MutateWith(rw, MutateOptions{Evidence: map[string][]contract.EvidenceRef{"I-1": {test}, "I-2": {test}}}, fn)
		if !errors.Is(err, ErrNoEvidence) {
			t.Fatalf("%s with test evidence: %v", name, err)
		}
	}
	// Evidence that fails content verification is ignored.
	_, err := r.MutateWith(rw, MutateOptions{
		Evidence:       map[string][]contract.EvidenceRef{"I-1": {ver}},
		VerifyEvidence: func(contract.EvidenceRef) error { return errors.New("digest mismatch") },
	}, deliver)
	if !errors.Is(err, ErrNoEvidence) {
		t.Fatal(err)
	}
	if _, err := r.MutateWith(rw, MutateOptions{Evidence: map[string][]contract.EvidenceRef{"I-1": {ver}}}, deliver); err != nil {
		t.Fatal(err)
	}
	// Delivered does not imply anything else; reverting to planned is refused even directly.
	_, err = r.Mutate(rw, "", func(rm *contract.Roadmap) error { rm.Initiatives[0].Status = contract.StatusPlanned; return nil })
	if !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	// External edits are detected by audit.
	rm := twoInitiatives()
	rm.Initiatives[0].Status = contract.StatusDelivered
	if f := AuditDelivered(rm, nil); len(f) != 1 || f[0].Subject != "I-1" {
		t.Fatal(f)
	}
	if f := AuditDelivered(rm, map[string][]contract.EvidenceRef{"I-1": {ver}}); len(f) != 0 {
		t.Fatal(f)
	}
}

func TestMutatePreservationAndApprovedReassignment(t *testing.T) {
	r := newRepo(t)
	r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		*rm = twoInitiatives()
		rm.Initiatives[0].PRDs = []string{"docs/p.md"}
		rm.Initiatives[0].Phases[0].Stories = []contract.StoryRef{"US-1"}
		rm.Features = []contract.Feature{{ID: "F-1", Path: "docs/f", Initiative: "I-1", Phases: []string{"P-1"}}}
		return nil
	})
	refused := map[string]func(*contract.Roadmap) error{
		"move story": func(rm *contract.Roadmap) error {
			rm.Initiatives[0].Phases[0].Stories = nil
			rm.Initiatives[0].Phases[1].Stories = []contract.StoryRef{"US-1"}
			return nil
		},
		"move feature initiative": func(rm *contract.Roadmap) error {
			rm.Features[0].Initiative, rm.Features[0].Phases = "I-2", []string{"P-1"}
			return nil
		},
		"reclassify feature": func(rm *contract.Roadmap) error {
			rm.Features[0].Initiative, rm.Features[0].Phases, rm.Features[0].Classification = "", nil, contract.ClassificationOperational
			return nil
		},
	}
	for name, fn := range refused {
		before := snapshot(t, r.Root)
		if _, err := r.Mutate(rw, "", fn); !errors.Is(err, ErrNotAuthorized) || !sameSnap(before, snapshot(t, r.Root)) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if _, err := r.MutateWith(rw, MutateOptions{ApprovedReassignment: true}, refused["move story"]); err != nil {
		t.Fatal(err)
	}
	// Removal is never allowed, approved or not; rename keeps identity.
	for name, fn := range map[string]func(*contract.Roadmap) error{
		"drop initiative": func(rm *contract.Roadmap) error { rm.Initiatives = rm.Initiatives[:1]; return nil },
		"drop feature":    func(rm *contract.Roadmap) error { rm.Features = nil; return nil },
		"drop phase":      func(rm *contract.Roadmap) error { rm.Initiatives[0].Phases = rm.Initiatives[0].Phases[:1]; return nil },
	} {
		if _, err := r.MutateWith(rw, MutateOptions{ApprovedReassignment: true}, fn); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if _, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		return RenameFeaturePath(rm, "F-1", "apps/web/docs/f")
	}); err != nil {
		t.Fatal(err)
	}
	// Adding new features/initiatives/allocations needs no approval.
	if _, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		if _, err := RegisterFeature(rm, "docs/g", "I-2", nil, false); err != nil {
			return err
		}
		return AllocateStory(rm, "I-1", "P-2", "US-2")
	}); err != nil {
		t.Fatal(err)
	}
}
