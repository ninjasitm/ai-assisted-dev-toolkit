package engine

// Appendix scenarios, engine (E) lane. Each case is named by its scenario ID.

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine/continuation"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/tracker"
)

// 02.2: exploration brainstorms, assesses, waits on open questions and only
// then classifies, writing nothing at any step.
func TestScenario02ExplorationWaitsWithoutWrites(t *testing.T) {
	root := t.TempDir()
	const head = `{"schemaVersion":1,"job":{"id":"abc","revision":"v1"},"mode":"factory","exploratory":true,`
	for _, step := range []struct {
		facts, next string
		code        contract.ExitCode
	}{
		{`"intakeRevision":"i1"}`, "brainstorm", contract.ExitOK},
		{`"intakeRevision":"i1","brainstormRevision":"i1"}`, "assess_intake_grill_me", contract.ExitOK},
		{`"intakeRevision":"i1","brainstormRevision":"i1","assessmentRevision":"i1","uncertain":true}`, "clarify_and_classify", contract.ExitDecisionRequired},
		// The answer is new intake: it is brainstormed again before classifying.
		{`"intakeRevision":"i2","brainstormRevision":"i1","assessmentRevision":"i1"}`, "brainstorm", contract.ExitOK},
		{`"intakeRevision":"i2","brainstormRevision":"i2","assessmentRevision":"i2"}`, "classify", contract.ExitOK},
	} {
		got := cli(t, root, "workflow evaluate", head+step.facts, step.code)
		if !strings.Contains(got, `"name":"`+step.next+`"`) || strings.Contains(got, `"name":"build"`) {
			t.Fatalf("want %s: %s", step.next, got)
		}
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("exploration wrote %v %v", entries, err)
	}
}

// 14.1: no tracker or an unsupported adapter is reported, never claimed as
// synchronized, and does not block unrelated local work.
func TestScenario14NoTrackerOrUnsupportedAdapter(t *testing.T) {
	for _, tc := range []struct {
		name     string
		provider contract.Provider
		code     contract.ExitCode
		complete bool
	}{
		{"no tracker", contract.ProviderNone, contract.ExitOK, true},
		{"unsupported adapter", contract.ProviderBitbucket, contract.ExitWaiting, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, _, _ := trackerFixture(t)
			h.Scope = tracker.Scope{Provider: tc.provider, Repository: "repo", Connection: "c"}
			h.Adapter = nil
			before := tree(t, h.Root)
			o, code := h.Sync(context.Background())
			if code != tc.code || o.Preview.Complete != tc.complete || len(o.Preview.Records) != 0 || len(o.Pending) != 1 {
				t.Fatalf("%d %+v", code, o)
			}
			if !tc.complete && !strings.Contains(strings.Join(o.Problems, ";"), "unavailable") {
				t.Fatalf("gap not reported: %+v", o.Problems)
			}
			sameTree(t, before, tree(t, h.Root))
			if _, err := continuation.Start(h.State, continuation.Identity{Job: "j1", Route: contract.RouteSuppliedTask, Mode: "factory"}); err != nil {
				t.Fatal(err)
			}
			got := cli(t, h.Root, "ci resume", `{"schemaVersion":1,"command":"resume","job":"j1","repository":"repo","workflow":{"intakeRevision":"i","assessmentRevision":"i"}}`, contract.ExitOK, "--state", h.State)
			if !strings.Contains(got, `"name":"build"`) {
				t.Fatalf("unrelated work blocked: %s", got)
			}
			s, err := state.OpenExisting(h.State, state.Options{})
			if err != nil {
				t.Fatal(err)
			}
			if p, err := s.ListPending(); err != nil || len(p) != 1 {
				t.Fatalf("pending lost: %v %v", p, err)
			}
		})
	}
}
