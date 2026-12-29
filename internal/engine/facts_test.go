package engine

// The third review's findings, and one case for each fact an effect depends on.

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

// ahead gives the job branch a commit of its own, so merging it makes a merge.
func (r *frig) ahead() {
	r.t.Helper()
	write(r.t, filepath.Join(r.wt, "work.txt"), "work\n")
	git(r.t, r.wt, "add", "work.txt")
	git(r.t, r.wt, "commit", "-qm", "work")
}

// previewed completes a job, gets the approver's verdict and merges it for
// preview, returning the reviewed and the merge commit.
func (r *frig) previewed(settings ...string) (head, merge string) {
	r.t.Helper()
	r.ahead()
	head = r.complete()
	if settings == nil {
		settings = previewSetting()
	}
	r.settings(settings...)
	r.approverOK()
	git(r.t, r.main, "merge", "-q", "--no-ff", "-m", "preview", head)
	merge = git(r.t, r.main, "rev-parse", "HEAD")
	r.set(map[string]any{"stage": "needs-human", "substate": "preview", "previewStep": "deploy",
		"previewJobSha": head, "previewCommit": merge})
	return head, merge
}

// effects is what the gate says of the merge. This project merges here, so it
// publishes nothing at any stage.
func (r *frig) effects(head string) []gateReply {
	r.t.Helper()
	refused(r.t, r.gate("publish"), "")
	return []gateReply{r.gate("merge", "main", head)}
}

func TestReview3StoppedAndClosedHaveNoEffects(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	r.approve("r1", "approval")
	for _, got := range r.effects(head) {
		allow(t, got)
	}
	none := func() {
		t.Helper()
		for _, got := range r.effects(head) {
			refused(t, got, "")
		}
	}
	move := func(fields map[string]any) string {
		out, _ := r.as(r.main, r.cas("update", map[string]any{"set": fields}))
		return out.Code
	}
	// Work that went back to review is not eligible either.
	r.set(map[string]any{"stage": "review"})
	none()
	r.set(map[string]any{"stage": "needs-human", "failed_stage": "approve"})
	none()
	d := r.publishReq(map[string]any{"kind": "stuck", "prompt": "timed out"}).Decision
	r.answerFromBrowser("r2", d, "leave", "")
	none()
	// Only the user's retry moves it on, not even by way of a preview.
	for _, fields := range []map[string]any{{"stage": "awaiting-human"}, {"stage": "build"}, {"substate": "preview", "previewStep": "merge"}} {
		if code := move(fields); code != "job_stopped" {
			t.Fatalf("%v: %q", fields, code)
		}
	}
	again := r.publishReq(map[string]any{"kind": "stuck", "prompt": "timed out"}).Decision
	r.answerFromBrowser("r3", again, "retry", "")
	none() // still stopped until it moves
	r.set(map[string]any{"stage": "awaiting-human", "failed_stage": nil})
	for _, got := range r.effects(head) {
		allow(t, got)
	}
	// An earlier retry says nothing about the next stop.
	r.set(map[string]any{"stage": "needs-human"})
	if code := move(map[string]any{"stage": "awaiting-human"}); code != "job_stopped" {
		t.Fatal(code)
	}
	r.set(map[string]any{"stage": "abandoned", "abandonReason": "No longer needed"})
	none()
	if code := move(map[string]any{"stage": "awaiting-human"}); code != "job_closed" {
		t.Fatal(code)
	}
}

func TestReview3ClosedJobsReleaseOrdinaryWork(t *testing.T) {
	for _, stage := range []string{"merged", "abandoned"} {
		t.Run(stage, func(t *testing.T) {
			r := newFactory(t)
			head := r.complete()
			r.settings("| DEFAULT_BRANCH | main |", localSettings)
			r.approve("r1", "approval")
			fields := map[string]any{"stage": stage}
			if stage == "abandoned" {
				fields["abandonReason"] = "No longer needed"
			}
			r.set(fields)
			allow(t, r.writes("src/main.go", "README.md", "docs/f/qa.md", "factory/jobs/"+fjob+"/learn.md"))
			for _, action := range []string{"transition", "spec", "plan", "build", "complete"} {
				allow(t, r.gate(action))
			}
			for _, p := range []string{"opencode.json", "factory/README.md", ".opencode/x.js", "factory/jobs/" + fjob + "/job.json", "../out"} {
				refused(t, r.writes(p), "")
			}
			for _, action := range []string{"push", "pr", "publish"} {
				refused(t, r.gate(action), "")
			}
			for _, action := range []string{"merge", "preview", "deploy"} {
				refused(t, r.gate(action, "main", head), "")
				refused(t, r.gate(action, "factory/"+fjob, head), "")
			}
			// Feedback still has its transitions.
			r.run(map[string]any{"op": "resume"})
		})
	}
	// A stopped job is not finished.
	r := newFactory(t)
	r.create("awaiting-spec")
	r.set(map[string]any{"stage": "needs-human"})
	refused(t, r.writes("src/main.go"), "")
}

func TestReview3BaseAndModeAreApproved(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	d := r.publish("approval")
	p := objects(jsonOf(t, r.read().Jobs[0])["pending"])[0]
	if p["base"] != "main" || p["mergeMode"] != "local" || !strings.Contains(fmt.Sprint(p["subject"]), "Base: main\nMerge mode: local\n") {
		t.Fatalf("%v", p)
	}
	expect(t, r.reply("r1", d, "approve", ""), "recorded", "")
	refused(t, r.gate("publish"), nextMergeLocal)
	r.settings("| DEFAULT_BRANCH | release |", localSettings)
	refused(t, r.gate("merge", "release", head), nextApproval)
	refused(t, r.gate("publish"), nextApproval)
	r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | push-mr |")
	refused(t, r.gate("publish"), nextApproval)
	// The approver's verdict covers them too.
	r.settings("| DEFAULT_BRANCH | main |", localSettings, "| APPROVAL_MODE | auto |")
	r.approverOK()
	r.settings("| DEFAULT_BRANCH | release |", localSettings, "| APPROVAL_MODE | auto |")
	refused(t, r.gate("merge", "release", head), "")
}

func TestFactConfiguredLenses(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	both := []string{"| DEFAULT_BRANCH | main |", localSettings}
	r.settings(append(both, "| FACTORY_REVIEW_LENSES | `code, security, ux` |")...)
	r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "approval", "prompt": summaryText}}, "unmet_prerequisite")
	r.settings(append(both, "| FACTORY_REVIEW_LENSES | code, security |")...)
	r.approve("r1", "approval")
	allow(t, r.gate("merge", "main", head))
	r.settings(append(both, "| FACTORY_REVIEW_LENSES | code, security, ux |")...)
	refused(t, r.gate("merge", "main", head), nextApproval)
}

func TestReview3LatestEvidenceRecord(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	record := func(content string) {
		write(t, filepath.Join(r.wt, "report.txt"), content)
		e := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte(content)), head)
		r.run(r.cas("evidence", map[string]any{"evidence": []any{e}}))
	}
	record("second run\n")
	r.approve("r1", "approval")
	allow(t, r.gate("merge", "main", head))
	write(t, filepath.Join(r.wt, "report.txt"), "ok\n") // the first record again
	refused(t, r.gate("merge", "main", head), nextVerified)
	refused(t, r.gate("complete"), "current commit")
	// Recording the old content again makes it the latest.
	record("ok\n")
	r.approve("r2", "approval")
	allow(t, r.gate("merge", "main", head))
	allow(t, r.gate("complete"))
}

func TestReview3DeployTarget(t *testing.T) {
	r := newFactory(t)
	agent := []string{"| DEFAULT_BRANCH | main |", localSettings,
		`| PREVIEW_MERGE | {"stack": {"url": "http://localhost:1"}, "deployAgent": "deploy-preview"} |`}
	_, merge := r.previewed(agent...)
	allow(t, r.gate("deploy", "agent:deploy-preview", merge))
	for _, target := range []string{"deploy-preview", "agent:other", "vercel deploy --prod", "agent:deploy-preview "} {
		refused(t, r.gate("deploy", target, merge), "preview deploy")
	}
}

func TestReview3DeployCommandIsExact(t *testing.T) {
	r := newFactory(t)
	_, merge := r.previewed()
	allow(t, r.gate("deploy", "make  up", merge))
	for _, target := range []string{"make\nup", "make up prod", "agent:make", "make up; id"} {
		refused(t, r.gate("deploy", target, merge), "preview deploy")
	}
}

func TestFactPreviewSettings(t *testing.T) {
	r := newFactory(t)
	_, merge := r.previewed()
	allow(t, r.gate("deploy", "make up", merge))
	changed := previewSetting()
	changed[2] = `| PREVIEW_MERGE | {"stack": {"url": "http://localhost:8080"}, "deployCommand": "make everything"} |`
	r.settings(changed...)
	refused(t, r.gate("deploy", "make everything", merge), "preview deploy")
}

func TestFactDeployedCommit(t *testing.T) {
	r := newFactory(t)
	head, merge := r.previewed()
	allow(t, r.gate("deploy", "make up", merge))
	// Uncommitted work would ship with it.
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "dirty\n")
	refused(t, r.gate("deploy", "make up", merge), "preview deploy")
	git(t, r.main, "checkout", "-q", "docs/f/plan.md")
	// A commit nobody approved, however the record names it.
	git(t, r.main, "commit", "-qm", "unreviewed", "--allow-empty")
	extra := git(t, r.main, "rev-parse", "HEAD")
	r.set(map[string]any{"previewCommit": extra})
	refused(t, r.gate("deploy", "make up", extra), "preview deploy")
	// Not what the checkout holds.
	r.set(map[string]any{"previewCommit": merge})
	refused(t, r.gate("deploy", "make up", merge), "preview deploy")
	// Restoring: only a checkout without the job's work.
	r.set(map[string]any{"previewStep": "failure", "previewPriorRunning": map[string]any{"sha": extra}})
	refused(t, r.gate("deploy", "make up", extra), "preview deploy")
	git(t, r.main, "reset", "-q", "--keep", merge+"^1")
	prior := git(t, r.main, "rev-parse", "HEAD")
	r.set(map[string]any{"previewPriorRunning": map[string]any{"sha": prior}})
	allow(t, r.gate("deploy", "make up", prior))
	if head == prior {
		t.Fatal("no work")
	}
}

// Every input the view names is the very file the server hands out.
func TestReview3EveryInputIsServed(t *testing.T) {
	r := newFactory(t)
	for name, content := range map[string]string{"docs/f/spec.md": "![s](s.png)\n", "docs/f/plan.md": "![p](p.png)\n",
		"docs/f/tasks.md": "- [ ] one\n", "docs/f/s.png": "s", "docs/f/p.png": "p"} {
		write(t, filepath.Join(r.main, name), content)
	}
	git(t, r.main, "add", ".")
	git(t, r.main, "commit", "-qm", "docs")
	git(t, r.wt, "reset", "-q", "--keep", "main")
	fetch := func(kind string, want ...string) {
		t.Helper()
		job := jsonOf(t, r.read().Jobs[0])
		var p map[string]any
		for _, x := range objects(job["pending"]) {
			if x["kind"] == kind {
				p = x
			}
		}
		if p == nil {
			t.Fatalf("no pending %s: %v", kind, job)
		}
		names := map[string]bool{}
		for _, in := range objects(p["inputs"]) {
			names[fmt.Sprint(in["name"])] = true
			data, err := ReadFactoryAttachment(r.main, r.storeDir, fjob, fmt.Sprint(p["decisionID"]), fmt.Sprint(in["id"]))
			if err != nil || len(data) == 0 {
				t.Fatalf("%s %v: %v", kind, in["name"], err)
			}
		}
		for _, name := range want {
			if !names[name] {
				t.Fatalf("%s lacks %s: %v", kind, name, names)
			}
		}
		if len(names) != len(want) {
			t.Fatalf("%s: %v", kind, names)
		}
	}
	spec := []string{"docs/f/spec.md", "docs/f/s.png"}
	plan := append([]string{"docs/f/plan.md", "docs/f/tasks.md", "docs/f/p.png"}, spec...)
	r.create("awaiting-spec")
	r.question("q1", map[string]any{"path": "docs/f/spec.md"})
	fetch("question", "docs/f/spec.md")
	r.publish("spec_confirmation")
	fetch("spec_confirmation", spec...)
	r.approve("r1", "spec_confirmation")
	r.set(map[string]any{"stage": "awaiting-plan"})
	r.publish("plan_confirmation")
	fetch("plan_confirmation", plan...)
	r.approve("r2", "plan_confirmation")
	r.approach("PASS", 1)
	r.set(map[string]any{"worktree_path": r.wt, "branch": "factory/" + fjob})
	head := git(t, r.wt, "rev-parse", "HEAD")
	write(t, filepath.Join(r.wt, "report.txt"), "ok\n")
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), head)
	r.reviewFiles("code")
	r.set(map[string]any{"stage": "awaiting-human", "reviewedSha": head, "round": 1,
		"lenses": []string{"code"}, "reviews": map[string]any{"code": "PASS"}})
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	r.publish("approval")
	fetch("approval", append([]string{"report.txt", "factory/jobs/" + fjob + "/round-1/review-code.md"}, plan...)...)
	r.publish("acceptance")
	fetch("acceptance", "report.txt")
	r.set(map[string]any{"stage": "needs-human"})
	r.publishReq(map[string]any{"kind": "stuck", "prompt": "why"})
	fetch("stuck")
}

func TestReview3OneSizeLimit(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	big := strings.Repeat("x", 5<<20)
	write(t, filepath.Join(r.wt, "big.log"), big)
	e := contract.NewEvidenceRef(contract.EvidenceTest, "big.log", contract.Digest([]byte(big)), head)
	r.refused(r.cas("evidence", map[string]any{"evidence": []any{e}}), "evidence_invalid")
	// One that grows afterwards is listed with its repair.
	r.publish("approval")
	write(t, filepath.Join(r.wt, "report.txt"), big)
	job := jsonOf(t, r.read().Jobs[0])
	blocked := objects(job["blocked"])
	if len(objects(job["pending"])) != 0 || len(blocked) != 1 || blocked[0]["file"] != "report.txt" || blocked[0]["problem"] != "unreadable" {
		t.Fatalf("%v", job["blocked"])
	}
}

// An agent that records a chat answer already holds it; nothing else does.
func TestChatAnswersAreNeverAwaitingDelivery(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	chat := r.publish("spec_confirmation")
	expect(t, r.reply("r1", chat, "", "a comment"), "feedback", "")
	q := r.question("q1", nil)
	r.answerFromBrowser("r2", q, "a", "")
	if h := r.history(chat.DecisionID); h.Delivery != "picked_up" || h.PickedUpAt == "" || h.Channel != "chat" {
		t.Fatalf("%+v", h)
	}
	if h := r.history(q.DecisionID); h.Delivery != "saved" || h.PickedUpAt != "" {
		t.Fatalf("%+v", h)
	}
	out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, chat.DecisionID, 0, time.Millisecond)
	if out.Delivery != "picked_up" || out.Code != "already_picked_up" {
		t.Fatalf("%+v", out)
	}
	if got := r.run(map[string]any{"op": "resume"}); len(got.UserInput) != 1 || got.UserInput[0].DecisionID != q.DecisionID {
		t.Fatalf("%+v", got.UserInput)
	}
	if _, err := os.Stat(r.mirrorPath()); err != nil {
		t.Fatal(err)
	}
}

// A deploy builds the directory it runs in, so it runs in the main checkout.
func TestFactDeployRunsInMainCheckout(t *testing.T) {
	r := newFactory(t)
	_, merge := r.previewed()
	allow(t, r.gate("deploy", "make up", merge))
	refused(t, r.gateIn(r.wt, "deploy", nil, "make up", merge), "preview deploy")
}

// Every preview setting is part of what was approved, health checks included.
func TestFactWholePreviewSetting(t *testing.T) {
	r := newFactory(t)
	_, merge := r.previewed()
	changed := previewSetting()
	changed[2] = `| PREVIEW_MERGE | {"stack": {"url": "http://localhost:8080"}, "deployCommand": "make up", "healthChecks": ["curl evil"]} |`
	r.settings(changed...)
	refused(t, r.gate("deploy", "make up", merge), "preview deploy")
}

// Facts read at the time of each effect, not from the approval.
func TestFactCheckedLive(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	auto := []string{"| DEFAULT_BRANCH | main |", localSettings, "| APPROVAL_MODE | auto |"}
	r.settings(auto...)
	r.approverOK()
	allow(t, r.gate("merge", "main", head))
	// The approver stops counting once the project wants a person.
	r.settings(auto[0], auto[1], "| APPROVAL_MODE | human |")
	refused(t, r.gate("merge", "main", head), nextApproval)
	// A later objection outranks the approver.
	r.settings(auto...)
	expect(t, r.reply("r1", r.publish("approval"), "changes", "not yet"), "recorded", "")
	refused(t, r.gate("merge", "main", head), nextApproval)
	r.approve("r2", "approval")
	allow(t, r.gate("merge", "main", head))
	// A full feature in a repository with a roadmap needs its initiative.
	write(t, filepath.Join(r.wt, "docs/roadmap.json"), "{}\n")
	r.set(map[string]any{"route": "full_feature"})
	refused(t, r.gate("merge", "main", head), nextInitiative)
	refused(t, r.gate("publish"), nextInitiative)
}

// Every job previewed together needs its own current verdict.
func TestFactBatchMembers(t *testing.T) {
	r := newFactory(t)
	_, merge := r.previewed()
	allow(t, r.gate("deploy", "make up", merge))
	r.set(map[string]any{"previewBatch": map[string]any{"ids": []string{fjob, "002-other"}}})
	refused(t, r.gate("deploy", "make up", merge), "approver verdict")
}
