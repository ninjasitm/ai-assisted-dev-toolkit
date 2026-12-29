package roadmaps

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/state"
)

func put(t *testing.T, root, rel, body string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func run(t *testing.T, root, sd, cmd string, w bool) (*Output, contract.ExitCode) {
	t.Helper()
	v, code, err := Run(root, sd, cmd, w)
	if err != nil {
		t.Fatal(err)
	}
	return v.(*Output), code
}

func snapshot(t *testing.T, dir string) map[string]string {
	t.Helper()
	m := map[string]string{}
	filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
		if err == nil {
			b, _ := os.ReadFile(p)
			m[p] = fi.Mode().String() + string(b)
		}
		return nil
	})
	return m
}

func same(a, b map[string]string) bool {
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

func TestBootstrapDryRunThenWriteThenValidate(t *testing.T) {
	root := t.TempDir()
	sd := filepath.Join(t.TempDir(), "missing-state")
	before := snapshot(t, root)
	out, code := run(t, root, sd, "bootstrap", false)
	if code != contract.ExitOK || !out.DryRun || len(out.Actions) == 0 || len(out.Wrote) != 0 {
		t.Fatalf("dry run: %+v code=%d", out, code)
	}
	if !same(before, snapshot(t, root)) {
		t.Fatal("dry run wrote")
	}
	if _, err := os.Stat(sd); err == nil {
		t.Fatal("dry run created state dir")
	}
	if _, code := run(t, root, sd, "validate", false); code != contract.ExitFailure {
		t.Fatalf("validate missing pair code=%d", code)
	}
	out, code = run(t, root, "", "bootstrap", true)
	if code != contract.ExitOK || len(out.Wrote) != 2 {
		t.Fatalf("write: %+v", out)
	}
	if out, code = run(t, root, sd, "validate", false); code != contract.ExitOK {
		t.Fatalf("validate: %+v", out)
	}
	if _, err := os.Stat(sd); err == nil {
		t.Fatal("validate created state dir")
	}
	out, _ = run(t, root, sd, "bootstrap", true)
	if len(out.Wrote) != 0 {
		t.Fatal("not idempotent")
	}
	if _, err := os.Stat(sd); err == nil {
		t.Fatal("write mode created state dir")
	}
}

func TestStaleAndConflict(t *testing.T) {
	root := t.TempDir()
	run(t, root, "", "bootstrap", true)
	md := filepath.Join(root, "docs/roadmap.md")
	orig, _ := os.ReadFile(md)
	os.WriteFile(md, append(orig, []byte("\nhand edit\n")...), 0o644)
	before := snapshot(t, root)
	out, code := run(t, root, "", "validate", true) // write ignored for validate
	if code != contract.ExitDecisionRequired || out.Status == "consistent" {
		t.Fatalf("conflict: %+v code=%d", out, code)
	}
	if _, code = run(t, root, "", "sync", true); code != contract.ExitDecisionRequired {
		t.Fatalf("sync conflict code=%d", code)
	}
	if !same(before, snapshot(t, root)) {
		t.Fatal("conflict overwritten")
	}
	os.WriteFile(md, orig, 0o644)
	put(t, root, "docs/roadmap.json", `{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"x","status":"planned"}]}`)
	out, code = run(t, root, "", "validate", false)
	if code != contract.ExitFailure || out.Status != "stale" {
		t.Fatalf("stale: %+v", out)
	}
	if _, code = run(t, root, "", "sync", false); code != contract.ExitOK {
		t.Fatal("dry sync")
	}
	if _, code = run(t, root, "", "validate", false); code != contract.ExitFailure {
		t.Fatal("dry sync wrote")
	}
	run(t, root, "", "sync", true)
	if _, code = run(t, root, "", "validate", false); code != contract.ExitOK {
		t.Fatal("sync did not reconcile")
	}
}

func roadmapJSON(status string) string {
	return `{"schemaVersion":1,"initiatives":[{"id":"I-1","title":"x","status":"` + status +
		`","prds":["docs/prd.md"],"phases":[{"id":"P-1","title":"p","stories":["US-1"]}]}]}`
}

func setup(t *testing.T, status, prd string) string {
	root := t.TempDir()
	put(t, root, "docs/prd.md", prd)
	put(t, root, "docs/roadmap.json", roadmapJSON(status))
	run(t, root, "", "sync", true)
	return root
}

func TestPRDReferences(t *testing.T) {
	root := setup(t, "planned", "# PRD\n### US-1 One\n")
	if out, code := run(t, root, "", "validate", false); code != 0 {
		t.Fatalf("%+v", out)
	}
	put(t, root, "docs/prd.md", "# PRD\n### US-1 One\n### US-2 Two\nRoadmap initiative: I-2\n")
	out, code := run(t, root, "", "validate", false)
	codes := map[string]bool{}
	for _, f := range out.Findings {
		codes[f.Code] = true
	}
	if code != contract.ExitFailure || !codes["story_unallocated"] || !codes["prd_link_disagree"] {
		t.Fatalf("%+v", out.Findings)
	}
	os.Remove(filepath.Join(root, "docs/prd.md"))
	out, code = run(t, root, "", "validate", false)
	if code != contract.ExitFailure || out.Findings[0].Code != "prd_missing" {
		t.Fatalf("%+v", out.Findings)
	}
}

func TestDeliveredEvidenceFailClosed(t *testing.T) {
	root := setup(t, "delivered", "### US-1\n")
	sd := filepath.Join(t.TempDir(), "state")
	// no state dir: fail closed, nothing created
	out, code := run(t, root, sd, "validate", false)
	if code != contract.ExitFailure {
		t.Fatalf("%+v", out)
	}
	if _, err := os.Stat(sd); err == nil {
		t.Fatal("created state")
	}
	st, err := state.Open(sd, state.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if _, code = run(t, root, sd, "validate", false); code != contract.ExitFailure {
		t.Fatal("no jobs must fail")
	}
	put(t, root, "docs/verify.txt", "all good")
	ref := contract.NewEvidenceRef(contract.EvidenceVerification, "docs/verify.txt", contract.Digest([]byte("all good")), "r2")
	old := contract.NewEvidenceRef(contract.EvidenceVerification, "docs/verify.txt", contract.Digest([]byte("all good")), "r1")
	attrs := map[string]string{AttrInitiative: "I-1", AttrCompletionRevision: "r2"}
	j, err := st.CreateJob(state.Job{ID: "job-1", State: "intake", Route: contract.RouteFullFeature, Attributes: attrs})
	if err != nil {
		t.Fatal(err)
	}
	j, err = st.AddEvidence("job-1", j.Revision, ref, old)
	if err != nil {
		t.Fatal(err)
	}
	set := func(f func(*state.Job)) {
		t.Helper()
		cur, err := st.GetJob("job-1")
		if err != nil {
			t.Fatal(err)
		}
		if _, err = st.UpdateJob("job-1", cur.Revision, func(x *state.Job) error { f(x); return nil }); err != nil {
			t.Fatal(err)
		}
	}
	set(func(x *state.Job) { x.Attributes[AttrVerification] = ref.ID })
	if _, code = run(t, root, sd, "validate", false); code != contract.ExitFailure {
		t.Fatal("incomplete job must not support delivery")
	}
	set(func(x *state.Job) { x.Completion = contract.CompletionComplete; delete(x.Attributes, AttrVerification) })
	if _, code = run(t, root, sd, "validate", false); code != contract.ExitFailure {
		t.Fatal("unattested evidence must not support delivery")
	}
	set(func(x *state.Job) { x.Attributes[AttrVerification] = old.ID })
	if _, code = run(t, root, sd, "validate", false); code != contract.ExitFailure {
		t.Fatal("historical evidence of another revision must not support delivery")
	}
	set(func(x *state.Job) { x.Attributes[AttrVerification] = ref.ID; x.Attributes[AttrInitiative] = "I-2" })
	if _, code = run(t, root, sd, "validate", false); code != contract.ExitFailure {
		t.Fatal("evidence for another initiative must not support delivery")
	}
	set(func(x *state.Job) { x.Attributes[AttrInitiative] = "I-1" })
	if out, code = run(t, root, sd, "validate", false); code != contract.ExitOK {
		t.Fatalf("%+v", out)
	}
	put(t, root, "docs/verify.txt", "tampered")
	if _, code = run(t, root, sd, "validate", false); code != contract.ExitFailure {
		t.Fatal("tampered evidence must fail")
	}
}

func TestStatusPending(t *testing.T) {
	root := t.TempDir()
	run(t, root, "", "bootstrap", true)
	sd := filepath.Join(t.TempDir(), "state")
	st, _ := state.Open(sd, state.Options{})
	_, _, err := st.RecordPending(contract.PendingReconciliation{Feature: "F-1",
		Source: contract.SourceRef{Kind: contract.SourceTicket, Ref: "ABC-1"}})
	if err != nil {
		t.Fatal(err)
	}
	out, code := run(t, root, sd, "status", false)
	if code != contract.ExitOK || out.PendingCount != 1 || !out.StateAvailable {
		t.Fatalf("%+v", out)
	}
}

func TestUnknownCommand(t *testing.T) {
	if _, code, err := Run(t.TempDir(), "", "nope", false); err == nil || code != contract.ExitRefused {
		t.Fatal("want refusal")
	}
}
