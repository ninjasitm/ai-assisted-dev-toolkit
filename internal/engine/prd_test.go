package engine

// A full feature reaches its Spec with a PRD grounded in confirmed intake or
// separately confirmed, and a resume
// says when the build location holds uncommitted work.

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func TestSpecNeedsTheConfirmedPRD(t *testing.T) {
	r := newFactory(t)
	rec := record("awaiting-spec")
	delete(rec, "outcome")
	create := map[string]any{"op": "create", "record": rec}
	r.refused(create, "gate_not_passed")
	rec["stage"] = "spec"
	r.run(map[string]any{"op": "create", "record": rec})
	refusedFor := func(how string) {
		t.Helper()
		out, _ := r.as(r.main, r.cas("update", map[string]any{"set": map[string]any{"stage": "awaiting-spec"}}))
		if out.Code != "gate_not_passed" || !strings.Contains(out.Error, "outcome.prd") {
			t.Fatal(how, out.Code, out.Error)
		}
		refused(t, r.writes("docs/f/spec.md"), "outcome.prd")
	}
	// A draft on disk is not a confirmed PRD.
	refusedFor("draft")
	r.set(map[string]any{"outcome": map[string]any{"prd": "docs/f/none.md"}})
	refusedFor("missing file")
	// Asked and not yet confirmed.
	r.set(map[string]any{"outcome": map[string]any{"prd": "docs/f/prd.md"}})
	d := r.publishReq(map[string]any{"kind": "question", "subjectID": "prd", "path": "docs/f/prd.md", "prompt": "Confirm?",
		"selection": "one", "choices": []any{map[string]any{"id": "confirm", "label": "Confirm"},
			map[string]any{"id": "changes", "label": "Changes", "effect": "request_changes"}}}).Decision
	refusedFor("unanswered")
	r.answerFromBrowser("r1", d, "changes", "more")
	refusedFor("changes asked")
	d = r.publishReq(map[string]any{"kind": "question", "subjectID": "prd", "path": "docs/f/prd.md", "prompt": "Confirm now?",
		"selection": "one", "choices": []any{map[string]any{"id": "confirm", "label": "Confirm"},
			map[string]any{"id": "changes", "label": "Changes", "effect": "request_changes"}}}).Decision
	r.answerFromBrowser("r2", d, "confirm", "")
	allow(t, r.writes("docs/f/spec.md"))
	r.set(map[string]any{"stage": "awaiting-spec"})

	// The record does not say that another route needs one.
	o := newFactory(t)
	other := record("awaiting-spec")
	delete(other, "outcome")
	other["route"] = "other"
	o.run(map[string]any{"op": "create", "record": other})
}

func TestSpecAllowsPRDThatOnlyRecordsConfirmedIntake(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	allow(t, r.writes("docs/f/spec.md"))
	r.set(map[string]any{"stage": "awaiting-spec"})
}

func TestResumeReportsUncommittedWork(t *testing.T) {
	r := newFactory(t)
	r.create("build")
	r.set(map[string]any{"worktree_path": r.wt, "branch": "factory/" + fjob})
	resume := func() factoryResult {
		out, code := r.as(r.main, map[string]any{"op": "resume"})
		if code != contract.ExitOK {
			t.Fatal(out.Error)
		}
		return out
	}
	if got := resume().Uncommitted; got != nil {
		t.Fatal(got)
	}
	write(t, filepath.Join(r.wt, "docs/f/spec.md"), "edited\n")
	write(t, filepath.Join(r.wt, "new.txt"), "new\n")
	got := resume().Uncommitted
	if got == nil || strings.Join(got.Paths, " ") != "docs/f/spec.md new.txt" || !strings.Contains(got.Note, "who") {
		t.Fatalf("%+v", got)
	}
	// Nothing is blocked by it.
	r.set(map[string]any{"size": "small"})
}
