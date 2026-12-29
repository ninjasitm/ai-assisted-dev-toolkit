package engine

// Recorded verdicts must be what the report files say, refusals name what is at
// fault without printing it, and only the user's retry undoes "Leave it
// stopped".

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func (r *frig) report(name, content string) {
	r.t.Helper()
	write(r.t, filepath.Join(r.main, "factory/jobs", fjob, name), content)
}

const codeReport = "round-1/review-code.md"

var badReports = map[string]string{
	"changes": "VERDICT: CHANGES\nSECRET\n", "malformed": "SECRET looks fine. VERDICT: PASS\n",
	"second line": "SECRET\nVERDICT: PASS\n", "empty": "",
}

func TestRecordedReviewsMatchTheirReports(t *testing.T) {
	r := newFactory(t)
	r.create("build")
	set := func() (factoryResult, contract.ExitCode) {
		return r.as(r.main, r.cas("update", map[string]any{"set": map[string]any{"round": 1,
			"lenses": []string{"code"}, "reviews": map[string]any{"code": "PASS"}}}))
	}
	check := func(name string) {
		t.Helper()
		out, _ := set()
		if out.Code != "report_mismatch" || !strings.Contains(out.Error, codeReport) || strings.Contains(out.Error, "SECRET") {
			t.Fatal(name, out.Code, out.Error)
		}
	}
	check("missing")
	for name, content := range badReports {
		r.report(codeReport, content)
		check(name)
	}
	r.report(codeReport, "VERDICT: PASS\r\n")
	if out, code := set(); code != contract.ExitOK {
		t.Fatal(out.Error)
	}
	// No report is owed by a lens that gave no verdict.
	r.set(map[string]any{"round": 2, "reviews": map[string]any{"code": "pending"}})
	r.set(map[string]any{"reviews": map[string]any{"code": "BLOCKED"}})
}

func TestEffectsReadTheReviewReports(t *testing.T) {
	for name, content := range badReports {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t)
			r.ahead()
			head := r.complete()
			r.settings("| DEFAULT_BRANCH | main |", localSettings)
			// The record says PASS; the file does not.
			r.report(codeReport, content)
			r.refused(r.cas("publish", map[string]any{"decision": map[string]any{"kind": "approval", "prompt": summaryText}}), "unmet_prerequisite")
			if got := r.gate("merge", "main", head); got.Decision != gateRefuse {
				t.Fatal(got)
			}
			r.refused(r.cas("publish", map[string]any{"decision": map[string]any{"kind": "acceptance"}}), "unmet_prerequisite")
		})
	}
}

func TestApproverReportMatchesItsVerdict(t *testing.T) {
	r := newFactory(t)
	r.ahead()
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings, "| APPROVAL_MODE | auto |")
	approve := func() factoryResult {
		out, _ := r.as(r.main, r.cas("approver", map[string]any{"verdict": "APPROVE",
			"decision": map[string]any{"kind": "approval", "prompt": summaryText}}))
		return out
	}
	for _, content := range []string{"", "ESCALATE\n", "SECRET APPROVE\n", "VERDICT: CHANGES\n"} {
		r.report("decision.md", content)
		if out := approve(); out.Code != "report_mismatch" || !strings.Contains(out.Error, "decision.md") || strings.Contains(out.Error, "SECRET") {
			t.Fatal(content, out.Code, out.Error)
		}
	}
	r.report("decision.md", "VERDICT: APPROVE\n")
	if out := approve(); out.Code != "" {
		t.Fatal(out.Error)
	}
	r.report("decision.md", "APPROVE\nRound: 1\n")
	allow(t, r.gate("merge", "main", head))
	r.report("decision.md", "ESCALATE\n")
	refused(t, r.gate("merge", "main", head), "decision.md")
}

func TestPreviewReadsTheApproverReport(t *testing.T) {
	r := newFactory(t)
	head, merge := r.previewed()
	allow(t, r.gate("deploy", "make up", merge))
	r.report("decision.md", "ESCALATE\n")
	if got := r.gate("deploy", "make up", merge); got.Decision != gateRefuse {
		t.Fatal(head, got)
	}
}

func TestRefusalsNameTheFault(t *testing.T) {
	r := newFactory(t)
	r.create("build")
	named := func(req map[string]any, code string, want ...string) {
		t.Helper()
		out, _ := r.as(r.main, req)
		if out.Code != code || strings.Contains(out.Error, "SECRET") {
			t.Fatal(out.Code, out.Error)
		}
		for _, w := range want {
			if !strings.Contains(out.Error, w) {
				t.Fatalf("%q lacks %q", out.Error, w)
			}
		}
	}
	number := r.cas("update", map[string]any{"set": map[string]any{"size": "small"}})
	number["expectedRevision"] = 7
	named(number, "invalid_request", "expectedRevision")
	named(r.cas("update", map[string]any{"colour": "SECRET"}), "invalid_request", "unknown field")
	named(r.cas("update", map[string]any{"set": map[string]any{"owner": "SECRET"}}), "field_not_settable", "owner")
	named(r.cas("update", map[string]any{"unset": []string{"toolkit"}}), "field_not_settable", "toolkit")
	named(map[string]any{"op": "create", "job": "002-x", "record": map[string]any{"owner": "SECRET"}}, "field_not_settable", "owner")

	write(t, filepath.Join(r.main, "out.txt"), "SECRET\n")
	ref := contract.NewEvidenceRef(contract.EvidenceTest, "out.txt", contract.Digest([]byte("other")), "abc")
	named(r.cas("evidence", map[string]any{"evidence": []any{ref}}), "evidence_invalid", "out.txt", r.main, "digest")
	ref = contract.NewEvidenceRef(contract.EvidenceTest, "none.txt", contract.Digest(nil), "abc")
	named(r.cas("evidence", map[string]any{"evidence": []any{ref}}), "evidence_invalid", "none.txt", "missing")

	head := git(t, r.main, "rev-parse", "HEAD")
	ref = contract.NewEvidenceRef(contract.EvidenceArtifact, "out.txt", contract.Digest([]byte("SECRET\n")), head)
	named(r.cas("completion", map[string]any{"evidence": []any{ref}, "documentation": documented()}),
		"verification_required", "test or verification", head, "out.txt")

	named(r.cas("approach", map[string]any{"evidence": []any{ref}}), "approach_invalid",
		"factory/jobs/"+fjob+"/round-<N>/approach-fit-<j>.md", "VERDICT: PASS")

	s := newFactory(t)
	s.create("awaiting-spec")
	out, _ := s.as(s.main, s.cas("update", map[string]any{"set": map[string]any{"stage": "build"}}))
	if !strings.Contains(out.Error, "docs/f/spec.md in the main checkout") {
		t.Fatal(out.Error)
	}
}

func TestOnlyTheRetryAnswerUndoesLeaveStopped(t *testing.T) {
	r := newFactory(t)
	r.built()
	r.set(map[string]any{"stage": "needs-human", "failed_stage": "review"})
	stuck := func() *decision {
		return r.publishReq(map[string]any{"kind": "stuck", "prompt": "why"}).Decision
	}
	r.answerFromBrowser("r1", stuck(), "leave", "")
	still := func(how string) {
		t.Helper()
		if j := r.job(); j.State != "needs-human" || text(j.Factory, "substate") == "preview" || j.NextAction.Name != "resolve_blocker" {
			t.Fatal(how, j.State, j.NextAction.Name)
		}
		if got := r.writes("src/a.go"); got.Decision == "allow" {
			t.Fatal(how, got)
		}
	}
	for _, set := range []map[string]any{{"stage": "build"}, {"stage": "review"}, {"stage": "spec"}, {"stage": "merged"},
		{"substate": "preview"}, {"stage": "build", "substate": nil}} {
		r.refused(r.cas("update", map[string]any{"set": set}), "job_stopped")
		still("set")
	}
	stuck()
	still("republished")
	r.publishReq(map[string]any{"kind": "stuck", "prompt": "another reason"})
	still("new reason")
	r.run(map[string]any{"op": "resume"})
	still("resume")
	r.refused(map[string]any{"op": "create", "record": record("build")}, "job_exists")
	r.refused(map[string]any{"op": "adopt"}, "already_adopted")
	if err := os.Remove(filepath.Join(r.main, "factory/jobs", fjob, "job.json")); err != nil {
		t.Fatal(err)
	}
	r.refused(map[string]any{"op": "create", "record": record("build")}, "job_exists")
	r.run(map[string]any{"op": "resume"})
	still("started again")
}
