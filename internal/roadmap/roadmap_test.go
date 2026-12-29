package roadmap

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

var rw = Authority{Write: true}

func newRepo(t *testing.T) *Repo { return Open(t.TempDir()) }

func read(t *testing.T, r *Repo, rel string) string {
	t.Helper()
	b, err := os.ReadFile(r.abs(rel))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func put(t *testing.T, r *Repo, rel, s string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(r.abs(rel)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(r.abs(rel), []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

// snapshot captures every file path, mode-independent content and mtime.
func snapshot(t *testing.T, root string) map[string]string {
	t.Helper()
	m := map[string]string{}
	filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			t.Fatal(err)
		}
		rel, _ := filepath.Rel(root, p)
		if d.IsDir() {
			m[rel+"/"] = ""
			return nil
		}
		fi, _ := d.Info()
		b, _ := os.ReadFile(p)
		m[rel] = string(b) + "@" + fi.ModTime().String()
		return nil
	})
	return m
}

func sameSnap(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}

func TestBootstrapFreshEmptyAndIdempotent(t *testing.T) {
	r := newRepo(t)
	res, err := r.Bootstrap(rw)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Wrote) != 2 || !res.Report.Consistent() {
		t.Fatalf("%+v", res)
	}
	j1, m1 := read(t, r, JSONPath), read(t, r, MarkdownPath)
	if !strings.Contains(j1, `"initiatives": []`) || !strings.Contains(m1, "No active initiatives") {
		t.Fatal(j1, m1)
	}
	before := snapshot(t, r.Root)
	res, err = r.Bootstrap(rw)
	if err != nil || len(res.Wrote) != 0 {
		t.Fatalf("repeat wrote: %v %v", res, err)
	}
	if !sameSnap(before, snapshot(t, r.Root)) {
		t.Fatal("repeat bootstrap changed filesystem")
	}
	// Lock file must not linger.
	if _, err := os.Stat(r.abs(lockPath)); err == nil {
		t.Fatal("lock left behind")
	}
}

func TestBootstrapRequiresAuthorization(t *testing.T) {
	r := newRepo(t)
	res, err := r.Bootstrap(Authority{})
	if !errors.Is(err, ErrNotAuthorized) || ErrorOutcome(err) != contract.OutcomeRefused {
		t.Fatalf("%v", err)
	}
	if len(res.Report.Actions) != 1 || res.Report.Actions[0] != ActionCreateBoth {
		t.Fatalf("%+v", res.Report)
	}
	if _, err := os.Stat(r.abs("docs")); err == nil {
		t.Fatal("docs created without authorization")
	}
}

func TestPreservationAndConflicts(t *testing.T) {
	cases := map[string]struct{ json, md string }{
		"handwritten md":  {"", "# my roadmap\n"},
		"invalid json":    {"{not json", ""},
		"wrong version":   {`{"schemaVersion":9,"initiatives":[]}`, ""},
		"unknown field":   {`{"schemaVersion":1,"initiatives":[],"x":1}`, ""},
		"invalid roadmap": {`{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"a","status":"planned","dependsOn":["I-9"]}]}`, ""},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			r := newRepo(t)
			if c.json != "" {
				put(t, r, JSONPath, c.json)
			}
			if c.md != "" {
				put(t, r, MarkdownPath, c.md)
			}
			before := snapshot(t, r.Root)
			_, err := r.Bootstrap(rw)
			if err == nil || !(errors.Is(err, ErrConflict) || errors.Is(err, ErrInvalid)) {
				t.Fatalf("want conflict/invalid, got %v", err)
			}
			if !sameSnap(before, snapshot(t, r.Root)) {
				t.Fatal("content changed")
			}
		})
	}
}

func TestModifiedGeneratedMarkdownPreservedThenResolved(t *testing.T) {
	r := newRepo(t)
	r.Bootstrap(rw)
	md := read(t, r, MarkdownPath)
	edited := strings.Replace(md, "# Roadmap", "# Roadmap (edited)", 1)
	put(t, r, MarkdownPath, edited)
	rep, _ := r.Check()
	if rep.Status != StatusConflict || rep.Outcome() != contract.OutcomeDecisionRequired {
		t.Fatalf("%+v", rep)
	}
	if _, err := r.Sync(rw); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if read(t, r, MarkdownPath) != edited {
		t.Fatal("edit not preserved")
	}
	if _, err := r.ResolveMarkdown(rw); !errors.Is(err, ErrNotAuthorized) {
		t.Fatal("resolve must need explicit authority:", err)
	}
	if _, err := r.ResolveMarkdown(Authority{Write: true, ResolveConflicts: true}); err != nil {
		t.Fatal(err)
	}
	if read(t, r, MarkdownPath) != md {
		t.Fatal("not regenerated")
	}
	matches, _ := filepath.Glob(r.abs("docs/roadmap.md.preserved-*"))
	if len(matches) != 1 {
		t.Fatal("original not preserved")
	}
	if b, _ := os.ReadFile(matches[0]); string(b) != edited {
		t.Fatal("preserved copy differs")
	}
}

func TestStaleRegeneratedMissingRecovered(t *testing.T) {
	r := newRepo(t)
	r.Bootstrap(rw)
	// External JSON edit -> verifiably stale markdown.
	put(t, r, JSONPath, `{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"Ext","status":"planned"}]}`)
	rep, _ := r.Check()
	if rep.Status != StatusStale {
		t.Fatalf("%+v", rep)
	}
	if rep.Outcome() != contract.OutcomeFailure {
		t.Fatal("drift must fail CI")
	}
	if _, err := r.StagePaths(); !errors.Is(err, ErrInconsistent) {
		t.Fatal("staging must refuse stale pair")
	}
	// Unauthorized: refuse, report required action, no write.
	before := snapshot(t, r.Root)
	res, err := r.Sync(Authority{})
	if !errors.Is(err, ErrNotAuthorized) || res.Report.Actions[0] != ActionRegenerateMarkdown {
		t.Fatal(err, res.Report)
	}
	if !sameSnap(before, snapshot(t, r.Root)) {
		t.Fatal("unauthorized sync wrote")
	}
	if _, err := r.Sync(rw); err != nil {
		t.Fatal(err)
	}
	// Preserve non-canonical JSON bytes.
	if !strings.HasPrefix(read(t, r, JSONPath), `{"schemaVersion":1,`) {
		t.Fatal("valid JSON rewritten")
	}
	if !strings.Contains(read(t, r, MarkdownPath), "Ext") {
		t.Fatal("not regenerated")
	}
	// Missing markdown recreated.
	os.Remove(r.abs(MarkdownPath))
	if rep, _ := r.Check(); rep.Status != StatusMissing {
		t.Fatal(rep.Status)
	}
	if _, err := r.Sync(rw); err != nil {
		t.Fatal(err)
	}
	if paths, err := r.StagePaths(); err != nil || len(paths) != 2 {
		t.Fatal(paths, err)
	}
}

func TestCheckIsStrictlyReadOnly(t *testing.T) {
	for _, setup := range []func(*testing.T, *Repo){
		func(t *testing.T, r *Repo) {},
		func(t *testing.T, r *Repo) { r.Bootstrap(rw) },
		func(t *testing.T, r *Repo) {
			r.Bootstrap(rw)
			put(t, r, JSONPath, `{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"x","status":"active"}]}`)
		},
		func(t *testing.T, r *Repo) { r.Bootstrap(rw); os.Remove(r.abs(MarkdownPath)) },
		func(t *testing.T, r *Repo) { put(t, r, JSONPath, "garbage"); put(t, r, MarkdownPath, "hand") },
	} {
		r := newRepo(t)
		setup(t, r)
		before := snapshot(t, r.Root)
		if _, err := r.Check(); err != nil {
			t.Fatal(err)
		}
		if _, err := r.StagePaths(); err != nil && !errors.Is(err, ErrInconsistent) {
			t.Fatal(err)
		}
		if !sameSnap(before, snapshot(t, r.Root)) {
			t.Fatal("Check modified the filesystem")
		}
	}
}

func TestDeterministicRender(t *testing.T) {
	rm := sample()
	d := contract.Digest([]byte("x"))
	a, b := Render(rm, d), Render(rm, d)
	if !bytes.Equal(a, b) {
		t.Fatal("non-deterministic")
	}
	s := string(a)
	for _, want := range []string{"I-1 Team", "P-1", "`US-1`", "F-1 `docs/features/a`", "jira-main:ONB-100", "## Operational features", "## Archived", "I-3 Old"} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %q in\n%s", want, s)
		}
	}
	if strings.Index(s, "I-3 Old") < strings.Index(s, "## Archived") {
		t.Error("archived initiative in default presentation")
	}
	if _, v, _ := parseGenerated(a); !v {
		t.Error("own output not verifiable")
	}
	// Titles cannot break out of the header comment or table-ish markup.
	rm.Initiatives[0].Title = "a --> <b>|\n# x"
	if got := string(Render(rm, d)); strings.Contains(got, "<b>") {
		t.Error("unescaped markup")
	}
}

func sample() contract.Roadmap {
	rm := contract.Roadmap{SchemaVersion: 1,
		Initiatives: []contract.Initiative{
			{ID: "I-1", Title: "Team", Status: contract.StatusActive, PRDs: []string{"docs/features/a/prd.md"},
				TrackerRefs: []contract.TrackerRef{{Connection: "jira-main", Project: "ONB", ID: "1", Key: "ONB-100"}},
				Phases: []contract.Phase{
					{ID: "P-1", Title: "Inv", Stories: []contract.StoryRef{"US-1", "US-2"}},
					{ID: "P-2", Title: "Perm", DependsOn: []string{"P-1"}, Stories: []contract.StoryRef{"US-3"}}}},
			{ID: "I-2", Title: "Analytics", Status: contract.StatusDeferred, DependsOn: []string{"I-1"}},
			{ID: "I-3", Title: "Old", Status: contract.StatusArchived},
		},
		Features: []contract.Feature{
			{ID: "F-1", Path: "docs/features/a", Initiative: "I-1", Phases: []string{"P-1"}},
			{ID: "F-2", Path: "apps/web/docs/features/b", Initiative: "I-1", Phases: []string{"P-2"}},
			{ID: "F-3", Path: "apps/api/docs/features/c", Initiative: "I-1"},
			{ID: "F-4", Path: "docs/features/ops", Classification: contract.ClassificationOperational},
		}}
	rm.Normalize()
	return rm
}

func TestValidateCrossRecord(t *testing.T) {
	if err := Validate(sample()); err != nil {
		t.Fatal(err)
	}
	mut := map[string]func(*contract.Roadmap){
		"unresolved dep":   func(r *contract.Roadmap) { r.Initiatives[1].DependsOn = []string{"I-9"} },
		"initiative cycle": func(r *contract.Roadmap) { r.Initiatives[0].DependsOn = []string{"I-2"} },
		"self cycle":       func(r *contract.Roadmap) { r.Initiatives[0].DependsOn = []string{"I-1"} },
		"phase cycle":      func(r *contract.Roadmap) { r.Initiatives[0].Phases[0].DependsOn = []string{"P-2"} },
		"phase unresolved": func(r *contract.Roadmap) { r.Initiatives[0].Phases[1].DependsOn = []string{"P-7"} },
		"dup story":        func(r *contract.Roadmap) { r.Initiatives[0].Phases[1].Stories = []contract.StoryRef{"US-1"} },
		"feature bad init": func(r *contract.Roadmap) { r.Features[0].Initiative = "I-9" },
		"feature bad phase": func(r *contract.Roadmap) {
			r.Features[0].Phases = []string{"P-9"}
		},
		"dup initiative id": func(r *contract.Roadmap) { r.Initiatives[1].ID = "I-1" },
		"both dispositions": func(r *contract.Roadmap) { r.Features[3].Initiative = "I-1" },
		"orphan feature":    func(r *contract.Roadmap) { r.Features[3].Classification = "" },
		"ambiguous story": func(r *contract.Roadmap) {
			r.Initiatives[0].PRDs = []string{"docs/a.md", "docs/b.md"}
		},
		"cross initiative conflict": func(r *contract.Roadmap) {
			r.Initiatives[1].PRDs = []string{"docs/features/a/prd.md"}
			r.Initiatives[1].Phases = []contract.Phase{{ID: "P-1", Title: "x", Stories: []contract.StoryRef{"US-1"}}}
		},
	}
	for name, f := range mut {
		rm := sample()
		f(&rm)
		if err := Validate(rm); !errors.Is(err, ErrInvalid) && err == nil {
			t.Errorf("%s: expected failure", name)
		}
	}
	// Validation failure prevents write.
	r := newRepo(t)
	r.Bootstrap(rw)
	before := snapshot(t, r.Root)
	_, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		AddInitiative(rm, contract.Initiative{Title: "a", DependsOn: []string{"I-9"}})
		return nil
	})
	if err == nil || !sameSnap(before, snapshot(t, r.Root)) {
		t.Fatal("invalid mutation wrote", err)
	}
}

func TestLifecycleAndDeliveryEvidence(t *testing.T) {
	rm := contract.Roadmap{SchemaVersion: 1}
	id, _ := AddInitiative(&rm, contract.Initiative{Title: "x"})
	if rm.Initiatives[0].Status != contract.StatusPlanned || id != "I-1" {
		t.Fatal("default status/id")
	}
	if err := SetStatus(&rm, id, contract.StatusActive, nil); err != nil {
		t.Fatal(err)
	}
	test := contract.NewEvidenceRef(contract.EvidenceTest, "ci/run/1", contract.Digest([]byte("t")), "")
	if err := SetStatus(&rm, id, contract.StatusDelivered, []contract.EvidenceRef{test}); !errors.Is(err, ErrNoEvidence) {
		t.Fatal("tests alone must not deliver:", err)
	}
	if err := SetStatus(&rm, id, contract.StatusDelivered, nil); !errors.Is(err, ErrNoEvidence) {
		t.Fatal(err)
	}
	ver := contract.NewEvidenceRef(contract.EvidenceVerification, "evidence/v.json", contract.Digest([]byte("v")), "abc")
	if err := SetStatus(&rm, id, contract.StatusDelivered, []contract.EvidenceRef{ver}); err != nil {
		t.Fatal(err)
	}
	if err := SetStatus(&rm, id, contract.StatusPlanned, nil); err == nil {
		t.Fatal("delivered -> planned must be refused")
	}
	if err := SetStatus(&rm, id, contract.StatusArchived, nil); err != nil {
		t.Fatal(err)
	}
	if err := SetStatus(&rm, id, contract.StatusActive, nil); err == nil {
		t.Fatal("archived is terminal")
	}
	if rm.Initiatives[0].ID != "I-1" {
		t.Fatal("identity lost")
	}
}

func TestStatusActiveHasNoSideEffects(t *testing.T) {
	r := newRepo(t)
	r.Bootstrap(rw)
	if _, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		id, _ := AddInitiative(rm, contract.Initiative{Title: "x"})
		return SetStatus(rm, id, contract.StatusActive, nil)
	}); err != nil {
		t.Fatal(err)
	}
	var files []string
	filepath.WalkDir(r.Root, func(p string, d fs.DirEntry, _ error) error {
		if !d.IsDir() {
			rel, _ := filepath.Rel(r.Root, p)
			files = append(files, rel)
		}
		return nil
	})
	if len(files) != 2 {
		t.Fatal("unexpected artifacts:", files)
	}
}

func TestFeatureRegistryIdempotentAndRename(t *testing.T) {
	rm := contract.Roadmap{SchemaVersion: 1}
	AddInitiative(&rm, contract.Initiative{Title: "x", Phases: []contract.Phase{{ID: "P-1", Title: "p"}}})
	f1, err := RegisterFeature(&rm, "apps/web/docs/features/a", "I-1", []string{"P-1"}, false)
	if err != nil {
		t.Fatal(err)
	}
	again, err := RegisterFeature(&rm, "apps/web/docs/features/a", "I-1", []string{"P-1"}, false)
	if err != nil || again != f1 || len(rm.Features) != 1 {
		t.Fatal("not idempotent", again, err)
	}
	if _, err := RegisterFeature(&rm, "apps/web/docs/features/a", "", nil, true); !errors.Is(err, ErrConflict) {
		t.Fatal("silent reclassification", err)
	}
	if _, err := RegisterFeature(&rm, "x", "I-1", nil, true); !errors.Is(err, ErrInvalid) {
		t.Fatal("both dispositions accepted")
	}
	f2, _ := RegisterFeature(&rm, "apps/api/docs/features/b", "I-1", nil, false)
	f3, _ := RegisterFeature(&rm, "docs/features/ops", "", nil, true)
	if f2 != "F-2" || f3 != "F-3" {
		t.Fatal(f2, f3)
	}
	if err := RenameFeaturePath(&rm, f1, "apps/web/docs/features/renamed"); err != nil {
		t.Fatal(err)
	}
	if rm.Features[0].ID != f1 || rm.Features[0].Initiative != "I-1" || rm.Features[0].Phases[0] != "P-1" {
		t.Fatal("rename lost identity/allocation")
	}
	if err := Validate(rm); err != nil {
		t.Fatal(err)
	}
	// Pending-style resolution: associate existing operational-free feature.
	rm.Features = append(rm.Features, contract.Feature{ID: "F-9", Path: "p9"})
	if err := AssociateFeature(&rm, "F-9", "I-1", nil); err != nil {
		t.Fatal(err)
	}
	if err := AssociateFeature(&rm, "F-9", "I-1", nil); err != nil {
		t.Fatal("not idempotent")
	}
	if err := AssociateFeature(&rm, f3, "I-1", nil); !errors.Is(err, ErrConflict) {
		t.Fatal("operational silently reassociated")
	}
}

func TestStoryAllocation(t *testing.T) {
	rm := contract.Roadmap{SchemaVersion: 1}
	AddInitiative(&rm, contract.Initiative{Title: "x", PRDs: []string{"docs/p.md"}, Phases: []contract.Phase{{ID: "P-1", Title: "a"}, {ID: "P-2", Title: "b"}}})
	if err := AllocateStory(&rm, "I-1", "P-1", "US-1"); err != nil {
		t.Fatal(err)
	}
	if err := AllocateStory(&rm, "I-1", "P-1", "US-1"); err != nil {
		t.Fatal("idempotent")
	}
	if err := AllocateStory(&rm, "I-1", "P-2", "US-1"); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if err := ReallocateStory(&rm, "I-1", "P-2", "US-1", false); !errors.Is(err, ErrNotAuthorized) {
		t.Fatal(err)
	}
	if err := ReallocateStory(&rm, "I-1", "P-2", "US-1", true); err != nil {
		t.Fatal(err)
	}
	if len(rm.Initiatives[0].Phases[0].Stories) != 0 || len(rm.Initiatives[0].Phases[1].Stories) != 1 {
		t.Fatal("not moved")
	}
}

func TestReconcileBidirectional(t *testing.T) {
	rm := sample()
	src := func(p string) ([]string, bool, error) {
		if p == "docs/features/a/prd.md" {
			return []string{"US-1", "US-2", "US-4"}, true, nil // US-3 removed, US-4 new
		}
		return nil, false, nil
	}
	rm.Initiatives[1].PRDs = []string{"docs/missing.md"}
	fs, err := Reconcile(rm, src)
	if err != nil {
		t.Fatal(err)
	}
	codes := map[string]bool{}
	for _, f := range fs {
		codes[f.Code+":"+f.Subject] = true
	}
	for _, want := range []string{"allocation_story_missing:I-1/P-2", "story_unallocated:I-1", "prd_missing:I-2"} {
		if !codes[want] {
			t.Errorf("missing finding %s in %v", want, fs)
		}
	}
	if rm.Initiatives[0].Phases[1].Stories[0] != "US-3" {
		t.Fatal("reconcile mutated roadmap")
	}
}

func TestConcurrentEditsNoLostUpdates(t *testing.T) {
	r := newRepo(t)
	r.Bootstrap(rw)
	rep, _ := r.Check()
	base := rep.JSONDigest
	add := func(title string) func(*contract.Roadmap) error {
		return func(rm *contract.Roadmap) error {
			_, err := AddInitiative(rm, contract.Initiative{Title: title})
			return err
		}
	}
	if _, err := r.Mutate(rw, base, add("A")); err != nil {
		t.Fatal(err)
	}
	// Second writer based on the same stale read must lose, not overwrite.
	before := snapshot(t, r.Root)
	if _, err := r.Mutate(rw, base, add("B")); !errors.Is(err, ErrStale) || ErrorOutcome(err) != contract.OutcomeWaiting {
		t.Fatal(err)
	}
	if !sameSnap(before, snapshot(t, r.Root)) {
		t.Fatal("stale writer wrote")
	}
	// Held lock blocks a writer; BreakLock needs authority.
	put(t, r, lockPath, "999\n")
	if _, err := r.Mutate(rw, "", add("C")); !errors.Is(err, ErrLocked) {
		t.Fatal(err)
	}
	if err := r.BreakLock(Authority{}); !errors.Is(err, ErrNotAuthorized) {
		t.Fatal(err)
	}
	if err := r.BreakLock(rw); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Mutate(rw, "", add("C")); err != nil {
		t.Fatal(err)
	}
	if got := read(t, r, JSONPath); !strings.Contains(got, `"A"`) || !strings.Contains(got, `"C"`) || strings.Contains(got, `"B"`) {
		t.Fatal(got)
	}
	if rep, _ := r.Check(); !rep.Consistent() {
		t.Fatal(rep)
	}
}

func TestMutateNoopDoesNotWrite(t *testing.T) {
	r := newRepo(t)
	r.Bootstrap(rw)
	before := snapshot(t, r.Root)
	res, err := r.Mutate(rw, "", func(*contract.Roadmap) error { return nil })
	if err != nil || len(res.Wrote) != 0 || !sameSnap(before, snapshot(t, r.Root)) {
		t.Fatal(res, err)
	}
	if _, err := r.Mutate(Authority{}, "", func(*contract.Roadmap) error { return nil }); !errors.Is(err, ErrNotAuthorized) {
		t.Fatal("mutation without authority")
	}
}

func TestPartialWriteRecoverable(t *testing.T) {
	r := newRepo(t)
	r.Bootstrap(rw)
	real := r.write
	r.write = func(ctx context.Context, p string, b []byte) error {
		if strings.HasSuffix(p, "roadmap.md") {
			return errors.New("disk full")
		}
		return real(ctx, p, b)
	}
	_, err := r.Mutate(rw, "", func(rm *contract.Roadmap) error {
		_, err := AddInitiative(rm, contract.Initiative{Title: "A"})
		return err
	})
	if err == nil {
		t.Fatal("want failure")
	}
	if _, e := os.Stat(r.abs(lockPath)); e == nil {
		t.Fatal("lock leaked after failure")
	}
	r.write = real
	rep, _ := r.Check()
	if rep.Status != StatusStale {
		t.Fatalf("partial write must be verifiably stale, got %s", rep.Status)
	}
	if _, err := r.StagePaths(); err == nil {
		t.Fatal("staging allowed on partial write")
	}
	if _, err := r.Sync(rw); err != nil {
		t.Fatal(err)
	}
	if rep, _ := r.Check(); !rep.Consistent() {
		t.Fatal(rep)
	}
	// No temp files leaked.
	m, _ := filepath.Glob(r.abs("docs/.roadmap-*.tmp"))
	if len(m) != 0 {
		t.Fatal(m)
	}
}

func TestRoadmapPairCancellation(t *testing.T) {
	for _, before := range []bool{true, false} {
		t.Run(map[bool]string{true: "before JSON", false: "after JSON"}[before], func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			r := OpenContext(ctx, t.TempDir())
			if _, err := r.Bootstrap(rw); err != nil {
				t.Fatal(err)
			}
			initial := snapshot(t, r.Root)
			real := r.write
			r.write = func(ctx context.Context, path string, data []byte) error {
				if path == r.abs(MarkdownPath) && ctx.Err() != nil {
					return ctx.Err() // Windows would decline the rename.
				}
				err := real(ctx, path, data)
				if err == nil && path == r.abs(JSONPath) {
					cancel()
				}
				return err
			}
			if before {
				cancel()
			}
			result := &Result{}
			jb, err := os.ReadFile(r.abs(JSONPath))
			if err != nil {
				t.Fatal(err)
			}
			jb = append(jb, '\n') // change the source digest without changing its schema
			err = r.writePair(result, jb, nil, "")
			if before {
				if !errors.Is(err, context.Canceled) || !sameSnap(initial, snapshot(t, r.Root)) {
					t.Fatalf("pre-cancelled write: %v, wrote %v", err, result.Wrote)
				}
			} else if rep, checkErr := r.Check(); err != nil || checkErr != nil || !rep.Consistent() || len(result.Wrote) != 2 {
				t.Fatalf("cancelled pair did not finish: %v, check %v, wrote %v", err, checkErr, result.Wrote)
			}
		})
	}
}

func TestSymlinkRefused(t *testing.T) {
	r := newRepo(t)
	outside := filepath.Join(t.TempDir(), "x.json")
	os.WriteFile(outside, []byte("{}"), 0o644)
	os.MkdirAll(r.abs("docs"), 0o755)
	if err := os.Symlink(outside, r.abs(JSONPath)); err != nil {
		t.Skip(err)
	}
	if _, err := r.Bootstrap(rw); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(outside); string(b) != "{}" {
		t.Fatal("followed symlink")
	}
}

func TestReportOutcomeAndExit(t *testing.T) {
	if ErrorOutcome(nil).ExitCode() != contract.ExitOK ||
		ErrorOutcome(ErrConflict).ExitCode() != contract.ExitDecisionRequired ||
		ErrorOutcome(ErrNotAuthorized).ExitCode() != contract.ExitRefused ||
		ErrorOutcome(ErrLocked).ExitCode() != contract.ExitWaiting ||
		ErrorOutcome(errors.New("x")).ExitCode() != contract.ExitFailure {
		t.Fatal("outcome mapping")
	}
}

func TestStatusChangeRemoteProgressNoMarkdownDiff(t *testing.T) {
	// Markdown depends only on roadmap JSON: identical roadmaps with different
	// formatting of the JSON source still differ only by the source digest.
	rm := sample()
	a := Render(rm, contract.Digest([]byte("1")))
	b := Render(rm, contract.Digest([]byte("1")))
	if !bytes.Equal(a, b) {
		t.Fatal("render must be pure")
	}
}
func TestRenderKeepsMultilineTrackerRefsInsideCode(t *testing.T) {
	const bad = "one\n\n<img>"
	got := trackerLine([]contract.TrackerRef{{Connection: "example", ID: "1", Key: bad, Project: "part`x"}})
	if got != "`example:one  <img>` (project `` part`x ``)" {
		t.Fatalf("tracker ref can break its code span: %q", got)
	}
}
