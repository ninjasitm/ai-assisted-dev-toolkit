package engine

// One test per finding of the independent review of the job record.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func (r *frig) raw(req map[string]any) (factoryResult, contract.ExitCode) {
	r.t.Helper()
	req["incarnation"] = r.job().Incarnation
	return r.as(r.main, req)
}

// approved answers a gate with its approval and the digest that was shown.
func (r *frig) approve(replyID, kind string) *decision {
	r.t.Helper()
	d := r.publish(kind)
	expect(r.t, r.reply(replyID, d, "approve", ""), "recorded", "")
	return d
}

func (r *frig) history(id string) HistoryView {
	r.t.Helper()
	for _, h := range r.read().Jobs[0].History {
		if h.DecisionID == id {
			return h
		}
	}
	r.t.Fatalf("no history for %s", id)
	return HistoryView{}
}

func TestReviewChatAnswerNeedsViewedDigest(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	out, _ := r.raw(map[string]any{"op": "answer", "replyID": "r1", "decisionID": d.DecisionID,
		"answer": map[string]any{"selected": []string{"approve"}}})
	expect(t, out, "rejected", "invalid_answer")
	if r.job().State != "awaiting-spec" {
		t.Fatal(r.job().State)
	}
}

func TestReviewApprovalRechecksEvidenceAndDocuments(t *testing.T) {
	for name, path := range map[string]string{"evidence": "report.txt", "spec": "docs/f/spec.md", "plan": "docs/f/plan.md"} {
		for _, when := range []string{"before", "after"} {
			t.Run(name+" "+when, func(t *testing.T) {
				r := newFactory(t)
				r.complete()
				d := r.publish("approval")
				if when == "after" {
					expect(t, r.reply("r1", d, "approve", ""), "recorded", "")
				}
				write(t, filepath.Join(r.wt, path), "altered\n")
				if when == "before" {
					out := r.reply("r1", d, "approve", "")
					if out.Reply.Outcome == "recorded" {
						t.Fatalf("approved altered %s: %+v", name, out.Reply)
					}
					return
				}
				if !r.history(d.DecisionID).Stale {
					t.Fatal("approval still current in the view")
				}
				r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "merged"}}), "gate_not_passed")
			})
		}
	}
}

func TestReviewMainCheckoutApprovalDiesWithNewCommit(t *testing.T) {
	r := newFactory(t)
	head := git(t, r.main, "rev-parse", "HEAD")
	ev := r.inPlace(head)
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	d := r.approve("r1", "approval")
	accept := r.publish("acceptance")
	expect(t, r.reply("r2", accept, "accept", ""), "recorded", "")
	git(t, r.main, "commit", "-qm", "more", "--allow-empty")
	if !r.history(d.DecisionID).Stale || r.read().Jobs[0].Acceptance != contract.AcceptanceUnaccepted {
		t.Fatalf("%+v", r.read().Jobs[0])
	}
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "merged"}}), "gate_not_passed")
}

func TestReviewResumeKeepsForeignJobFiles(t *testing.T) {
	for name, content := range map[string]string{
		"not json":            "my notes, not JSON\n",
		"another object":      `{"mine": true}`,
		"another incarnation": `{"toolkit":7,"id":"001-demo","feature_dir":"docs/f","incarnation":"other"}`,
		"no incarnation":      `{"toolkit":7,"id":"001-demo","feature_dir":"docs/f"}`,
	} {
		t.Run(name, func(t *testing.T) {
			r := newFactory(t)
			r.create("spec")
			write(t, r.mirrorPath(), content)
			out, code := r.as(r.main, map[string]any{"op": "resume"})
			data, err := os.ReadFile(r.mirrorPath())
			if code == contract.ExitOK || err != nil || string(data) != content || !strings.Contains(out.Error, "move it") {
				t.Fatalf("%d %+v %q", code, out, data)
			}
			if err := os.Remove(r.mirrorPath()); err != nil {
				t.Fatal(err)
			}
			r.run(map[string]any{"op": "resume"})
		})
	}
}

// Plan-only is the route that skips the Spec; the job still builds. (The
// review asked for confirmation to finish it. The shipped skill and the v7
// Spec build it, so the transition stays.)
func TestReviewPlanOnlyStillBuilds(t *testing.T) {
	r := newFactory(t)
	rec := record("plan")
	rec["route"], rec["spec_route"] = "plan_only", "plan-only"
	r.run(map[string]any{"op": "create", "record": rec})
	r.set(map[string]any{"stage": "awaiting-plan"})
	r.approve("r1", "plan_confirmation")
	if j := r.job(); j.State != "build" || j.NextAction.Name != "build" {
		t.Fatalf("%+v", j.NextAction)
	}
}

func TestReviewEveryMarkdownImageFormIsBound(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "![diagram]\n![Two words][]\n![full][ref]\n![in [nested] alt](n.png)\n![paren](p(1).png)\n![next]\n\n"+
		"[diagram]: diagram.png\n[two words]: two.png \"title\"\n[ref]:\n  ref.png\n> [next]: next.png\n")
	names := []string{"diagram.png", "two.png", "ref.png", "n.png", "p(1).png", "next.png"}
	for _, name := range names {
		write(t, filepath.Join(r.main, "docs/f", name), "v1 "+name)
	}
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	got := map[string]bool{}
	for _, a := range d.Attachments {
		got[a.Path] = true
	}
	for _, name := range names {
		if !got["docs/f/"+name] {
			t.Errorf("%s is not bound", name)
		}
	}
}

func TestReviewPlanApprovalBoundToItsSpec(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	r.approve("r1", "spec_confirmation")
	r.set(map[string]any{"stage": "awaiting-plan"})
	plan := r.approve("r2", "plan_confirmation")
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.approve("r3", "spec_confirmation")
	if !r.history(plan.DecisionID).Stale {
		t.Fatal("the plan approval is current under another spec")
	}
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "build"}}), "gate_not_passed")
	// The exact Spec revision restores it.
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v1\n")
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.approve("r4", "spec_confirmation")
	if r.history(plan.DecisionID).Stale {
		t.Fatal("same revision, still stale")
	}
}

func TestReviewRejectedRepliesReplayAfterEviction(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	first := r.reply("bad0", d, "maybe", "")
	expect(t, first, "rejected", "invalid_answer")
	for n := 1; n <= maxFailedReplies+4; n++ {
		r.reply(fmt.Sprintf("bad%d", n), d, "maybe", "")
	}
	// The same id with a now valid payload is still the used id.
	expect(t, r.reply("bad0", d, "approve", ""), "rejected", "invalid_answer")
	expect(t, r.reply("bad0", d, "maybe", ""), "rejected", "invalid_answer")
	if r.job().State != "awaiting-spec" {
		t.Fatal("an evicted reply id was accepted")
	}
}

func TestReviewViewCarriesWhatTheAppShows(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("approval")
	expect(t, r.reply("r1", d, "changes", "Cover the empty list"), "recorded", "")
	write(t, filepath.Join(r.main, "factory/jobs", fjob, "intake.md"), "## Original request\ndo it\n")
	write(t, filepath.Join(r.main, "factory/jobs", fjob, "round-1", "review-code.md"), "VERDICT: PASS\n")
	data, err := json.Marshal(r.read())
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"round":1`, `"verdicts":{"code":"PASS","security":"PASS"}`, `"updatedAt":"`,
		`"requestedChanges":[{`, `"Cover the empty list"`, `"docs/f/spec.md"`, `"factory/jobs/001-demo/intake.md"`,
		`"factory/jobs/001-demo/round-1/review-code.md"`, `"report.txt"`} {
		if !strings.Contains(string(data), want) {
			t.Errorf("view lacks %s", want)
		}
	}
	if strings.Contains(string(data), r.main) || strings.Contains(string(data), r.wt) {
		t.Error("view carries an absolute path")
	}
}

func TestArtifactsAreServedByListedIDOnly(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	write(t, filepath.Join(r.main, "factory/jobs", fjob, "intake.md"), "asked\n")
	outside := filepath.Join(filepath.Dir(r.main), "secret")
	write(t, outside, "secret")
	if err := os.Remove(filepath.Join(r.main, "docs/f/qa.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(r.main, "docs/f/qa.md")); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, a := range r.read().Jobs[0].Artifacts {
		data, err := ReadFactoryArtifact(r.main, r.storeDir, fjob, a.ID)
		if err != nil || !a.Available {
			t.Fatalf("%+v %v", a, err)
		}
		got[a.Name] = string(data)
	}
	if got["docs/f/spec.md"] != "spec v1\n" || got["factory/jobs/001-demo/intake.md"] != "asked\n" || got["docs/f/qa.md"] != "" {
		t.Fatalf("%v", got)
	}
	for _, id := range []string{attachmentID("docs/f/qa.md"), attachmentID("../secret"), "docs/f/spec.md", ""} {
		if data, err := ReadFactoryArtifact(r.main, r.storeDir, fjob, id); err == nil {
			t.Fatalf("%q served %q", id, data)
		}
	}
}
