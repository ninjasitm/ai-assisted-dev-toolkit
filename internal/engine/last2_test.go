package engine

import (
	"fmt"
	"strings"
	"testing"
)

func (r *frig) pendingOf(kind string) map[string]any {
	r.t.Helper()
	for _, p := range objects(r.jobView()["pending"]) {
		if p["kind"] == kind {
			return p
		}
	}
	r.t.Fatal("no pending " + kind)
	return nil
}

func TestViewAskedPrompt(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	r.question("q1", nil)
	p := r.pendingOf("question")
	if p["prompt"] != "Which? q1" || !strings.Contains(fmt.Sprint(p["subject"]), "Choose one:") {
		t.Fatal(p)
	}
	r.set(map[string]any{"stage": "needs-human"})
	r.publishReq(map[string]any{"kind": "stuck", "prompt": "The build timed out."})
	p = r.pendingOf("stuck")
	subject := fmt.Sprint(p["subject"])
	if p["prompt"] != "The build timed out." || strings.Contains(subject, "Round:") || strings.Contains(subject, "Reviewed:") ||
		!strings.Contains(subject, "Reason:\nThe build timed out.") {
		t.Fatalf("%q %v", subject, p["prompt"])
	}
	// Approval keeps its summary field instead.
	a := newFactory(t)
	a.complete()
	a.publish("approval")
	if got := a.pendingOf("approval")["prompt"]; got != nil {
		t.Fatal(got)
	}
}

func TestViewAcceptanceShowsWhatWasDelivered(t *testing.T) {
	merge := func(r *frig, head string) string {
		git(r.t, r.main, "merge", "-q", "--no-ff", "-m", "m", head)
		commit := git(r.t, r.main, "rev-parse", "HEAD")
		r.set(map[string]any{"stage": "merged", "merge": map[string]any{"mode": "local", "commit": commit}})
		git(r.t, r.main, "worktree", "remove", "--force", r.wt)
		return commit
	}
	check := func(r *frig, summary any, commit string) {
		r.t.Helper()
		r.publish("acceptance")
		p := r.pendingOf("acceptance")
		if p["changeSummary"] != summary || p["mergedCommit"] != commit || fmt.Sprint(p["testEvidence"]) != "[report.txt]" {
			r.t.Fatal(p["changeSummary"], p["mergedCommit"], p["testEvidence"])
		}
	}
	// The user's approval.
	r := newFactory(t)
	r.ahead()
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	r.approve("r1", "approval")
	check(r, summaryText, merge(r, head))
	// The approver's, in auto mode, after the worktree is gone.
	a := newFactory(t)
	a.ahead()
	head = a.complete()
	a.settings("| DEFAULT_BRANCH | main |", localSettings, "| APPROVAL_MODE | auto |")
	a.approverOK()
	check(a, summaryText, merge(a, head))
	// Nobody approved and nothing merged: neither is made up.
	n := newFactory(t)
	n.complete()
	n.publish("acceptance")
	p := n.pendingOf("acceptance")
	if p["changeSummary"] != nil || p["mergedCommit"] != nil || fmt.Sprint(p["testEvidence"]) != "[report.txt]" {
		t.Fatal(p)
	}
}
