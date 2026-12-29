package roadmaps

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

const initiatives = `{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"Bulk close","status":"active"},{"id":"I-2","title":"Other","status":"active"}],"features":[`

func feature(id, path, disposition string) string {
	return `{"id":"` + id + `","path":"docs/features/` + path + `",` + disposition + `}`
}

// pendingRepo has a consistent roadmap without features and a pending entry
// for each id.
func pendingRepo(t *testing.T, ids ...contract.FeatureID) (string, string, *state.Store) {
	t.Helper()
	root, sd := t.TempDir(), filepath.Join(t.TempDir(), "state")
	put(t, root, "docs/roadmap.json", initiatives+`]}`)
	run(t, root, "", "sync", true)
	st, err := state.Open(sd, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if _, _, err := st.RecordPending(contract.PendingReconciliation{Feature: id,
			Source: contract.SourceRef{Kind: contract.SourceDocument, Ref: "docs/features/bulk-close/spec.md"}}); err != nil {
			t.Fatal(err)
		}
	}
	return root, sd, st
}

func link(t *testing.T, root string, features ...string) {
	t.Helper()
	put(t, root, "docs/roadmap.json", initiatives+strings.Join(features, ",")+`]}`)
}

func TestSyncRetiresLinkedPendingOnce(t *testing.T) {
	for name, tc := range map[string]struct {
		disposition    string
		initiative     string
		classification contract.Classification
	}{
		"initiative":  {`"initiative":"I-2"`, "I-2", ""},
		"operational": {`"classification":"operational"`, "", contract.ClassificationOperational},
	} {
		t.Run(name, func(t *testing.T) {
			root, sd, st := pendingRepo(t, "F-1", "F-2")
			// The job that supplied the feature is gone; the entry is not.
			j, err := st.CreateJob(state.Job{ID: "job-1", State: "intake", Route: contract.RouteSuppliedTask})
			if err != nil {
				t.Fatal(err)
			}
			if err := st.DeleteJob("job-1", j.Revision); err != nil {
				t.Fatal(err)
			}
			link(t, root, feature("F-1", "bulk-close", tc.disposition))
			out, code := run(t, root, sd, "sync", true)
			if code != contract.ExitOK || len(out.Retired) != 1 || out.Retired[0] != "F-1" ||
				out.PendingCount != 1 || out.Pending[0].Feature != "F-2" {
				t.Fatalf("first: %+v code=%d", out, code)
			}
			r, err := st.GetPendingResolution("F-1")
			if err != nil || r.Initiative != tc.initiative || r.Classification != tc.classification ||
				r.Source.Ref != "docs/features/bulk-close/spec.md" {
				t.Fatalf("%+v %v", r, err)
			}
			before, docs := snapshot(t, sd), snapshot(t, root)
			for i := 0; i < 2; i++ {
				if out, code = run(t, root, sd, "sync", true); code != contract.ExitOK || len(out.Retired) != 0 || out.PendingCount != 1 {
					t.Fatalf("repeat: %+v code=%d", out, code)
				}
			}
			// A later move of the feature does not reopen or rewrite the entry.
			if !same(before, snapshot(t, sd)) || !same(docs, snapshot(t, root)) {
				t.Fatal("repeat wrote")
			}
			link(t, root, feature("F-1", "bulk-close", `"initiative":"I-1"`))
			if out, code = run(t, root, sd, "sync", true); code != contract.ExitOK || len(out.Retired) != 0 || !same(before, snapshot(t, sd)) {
				t.Fatalf("moved: %+v code=%d", out, code)
			}
		})
	}
}

// Everything but a valid roadmap naming this exact feature keeps the entry.
func TestSyncKeepsPending(t *testing.T) {
	linked := feature("F-1", "bulk-close", `"initiative":"I-1"`)
	for name, tc := range map[string]struct {
		features []string
		code     contract.ExitCode
	}{
		"unlinked, similar initiative title": {nil, contract.ExitOK},
		"another feature on the same path":   {[]string{feature("F-9", "bulk-close", `"initiative":"I-1"`)}, contract.ExitOK},
		"two candidates":                     {[]string{linked, feature("F-1", "other", `"initiative":"I-2"`)}, contract.ExitFailure},
		"initiative and classification":      {[]string{feature("F-1", "bulk-close", `"initiative":"I-1","classification":"operational"`)}, contract.ExitFailure},
		"no disposition":                     {[]string{`{"id":"F-1","path":"docs/features/bulk-close"}`}, contract.ExitFailure},
		"unknown initiative":                 {[]string{feature("F-1", "bulk-close", `"initiative":"I-7"`)}, contract.ExitFailure},
		"invalid json":                       {[]string{linked, `{`}, contract.ExitFailure},
	} {
		t.Run(name, func(t *testing.T) {
			root, sd, st := pendingRepo(t, "F-1")
			link(t, root, tc.features...)
			before := snapshot(t, sd)
			for i := 0; i < 2; i++ { // offline repeats change nothing
				if out, code := run(t, root, sd, "sync", true); code != tc.code || len(out.Retired) != 0 {
					t.Fatalf("%+v code=%d", out, code)
				}
			}
			if _, err := st.GetPending("F-1"); err != nil || !same(before, snapshot(t, sd)) {
				t.Fatalf("entry changed: %v", err)
			}
		})
	}
	t.Run("conflicting markdown", func(t *testing.T) {
		root, sd, _ := pendingRepo(t, "F-1")
		link(t, root, linked)
		put(t, root, "docs/roadmap.md", "# Mine\n")
		before := snapshot(t, sd)
		if out, code := run(t, root, sd, "sync", true); code != contract.ExitDecisionRequired || !same(before, snapshot(t, sd)) {
			t.Fatalf("%+v code=%d", out, code)
		}
	})
	t.Run("not a sync write", func(t *testing.T) {
		root, sd, _ := pendingRepo(t, "F-1")
		link(t, root, linked)
		run(t, root, "", "sync", true)
		before := snapshot(t, sd)
		for _, cmd := range []string{"sync", "bootstrap", "validate", "status"} {
			if out, code := run(t, root, sd, cmd, false); code != contract.ExitOK || out.PendingCount != 1 || !same(before, snapshot(t, sd)) {
				t.Fatalf("%s: %+v code=%d", cmd, out, code)
			}
		}
	})
	t.Run("roadmap locked", func(t *testing.T) {
		root, sd, _ := pendingRepo(t, "F-1")
		link(t, root, linked)
		run(t, root, "", "sync", true)
		put(t, root, "docs/.roadmap.lock", "1\n")
		before := snapshot(t, sd)
		out, code := run(t, root, sd, "sync", true)
		if code != contract.ExitWaiting || out.PendingCount != 1 || out.Message == "" || !same(before, snapshot(t, sd)) {
			t.Fatalf("%+v code=%d", out, code)
		}
	})
}

func TestConcurrentSyncsRetireOnce(t *testing.T) {
	root, sd, st := pendingRepo(t, "F-1")
	link(t, root, feature("F-1", "bulk-close", `"initiative":"I-1"`))
	run(t, root, "", "sync", true)
	var wg sync.WaitGroup
	var mu sync.Mutex
	retired := 0
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v, code, err := Run(root, sd, "sync", true)
			mu.Lock()
			defer mu.Unlock()
			if err != nil || (code != contract.ExitOK && code != contract.ExitWaiting) {
				t.Errorf("code=%d err=%v", code, err)
				return
			}
			retired += len(v.(*Output).Retired)
		}()
	}
	wg.Wait()
	files, err := os.ReadDir(filepath.Join(sd, "pending", "F-1"))
	if err != nil || retired != 1 || len(files) != 2 {
		t.Fatalf("retired %d times, %d files, %v", retired, len(files), err)
	}
	if _, err := st.GetPending("F-1"); !errors.Is(err, state.ErrPendingResolved) {
		t.Fatal(err)
	}
}
