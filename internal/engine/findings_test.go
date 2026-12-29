package engine

// One test per finding of the independent review of the gate, and per added
// contract item of plan-hooks.md section 2.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

const summaryText = "Adds the list."

// verdict records the approver's reply for the reviewed commit.
func (r *frig) verdict(verdict string) (factoryResult, contract.ExitCode) {
	r.t.Helper()
	r.report("decision.md", verdict+"\n")
	return r.as(r.main, r.cas("approver", map[string]any{"verdict": verdict,
		"decision": map[string]any{"kind": "approval", "prompt": summaryText}}))
}

func (r *frig) approverOK() {
	r.t.Helper()
	if out, code := r.verdict("APPROVE"); code != contract.ExitOK {
		r.t.Fatalf("%+v", out)
	}
}

const localSettings = "| MERGE_MODE | local |"

func previewSetting() []string {
	return []string{"| DEFAULT_BRANCH | main |", localSettings,
		`| PREVIEW_MERGE | {"enabled": true, "stack": {"url": "http://localhost:8080"}, "deployCommand": "make up"} |`}
}

// jsonOf is v as the app and the plugin receive it.
func jsonOf(t *testing.T, v any) map[string]any {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func objects(v any) (out []map[string]any) {
	list, _ := v.([]any)
	for _, x := range list {
		if m, ok := x.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func TestFindingAutoMergeNeedsApprover(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings, "| APPROVAL_MODE | auto |")
	refused(t, r.gate("merge", "main", head), "approver")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "merged"}}), "gate_not_passed")
	// Neither field can be written by an update.
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"autoApproval": map[string]any{"verdict": "APPROVE"}}}), "field_not_settable")
	r.approverOK()
	allow(t, r.gate("merge", "main", head))
	// A user-approval project never accepts it as the approval.
	r.settings("| DEFAULT_BRANCH | main |", localSettings, "| APPROVAL_MODE | human |")
	refused(t, r.gate("merge", "main", head), nextApproval)
	r.settings("| DEFAULT_BRANCH | main |", localSettings, "| APPROVAL_MODE | auto |")
	// A changed subject needs a new verdict.
	write(t, filepath.Join(r.main, "factory/jobs", fjob, "round-1/review-code.md"), "VERDICT: PASS\nrewritten\n")
	refused(t, r.gate("merge", "main", head), "approver")
	r.approverOK()
	if out, _ := r.verdict("ESCALATE"); out.Code != "" {
		t.Fatalf("%+v", out)
	}
	refused(t, r.gate("merge", "main", head), "approver")
}

func TestFindingPreviewNeedsApproverBeforeEachEffect(t *testing.T) {
	r := newFactory(t)
	r.ahead()
	head := r.complete()
	r.settings(previewSetting()...)
	r.set(map[string]any{"stage": "needs-human", "substate": "preview", "previewStep": "merge", "previewJobSha": head})
	refused(t, r.gate("merge", "main", head), "")
	refused(t, r.gate("preview", "main", head), "eligible preview")
	r.approverOK()
	allow(t, r.gate("preview", "main", head))
	before := git(t, r.main, "rev-parse", "HEAD")
	git(t, r.main, "merge", "-q", "--no-ff", "-m", "preview", head)
	commit := git(t, r.main, "rev-parse", "HEAD")
	r.set(map[string]any{"previewStep": "deploy", "previewCommit": commit})
	allow(t, r.gate("deploy", "make up", commit))
	// The evidence changes after the merge: nothing else may run.
	write(t, filepath.Join(r.wt, "report.txt"), "failed\n")
	refused(t, r.gate("deploy", "make up", commit), "preview deploy")
	refused(t, r.gate("merge", "main", head), "")
	write(t, filepath.Join(r.wt, "report.txt"), "ok\n")
	// Restoring what ran before is the recovery of a recorded failure.
	git(t, r.main, "reset", "-q", "--keep", before)
	prior := before
	r.set(map[string]any{"previewStep": "failure", "previewPriorRunning": map[string]any{"sha": prior}})
	write(t, filepath.Join(r.wt, "report.txt"), "failed\n")
	allow(t, r.gate("deploy", "make up", prior))
	refused(t, r.gate("deploy", "make up", commit), "preview deploy")
}

func TestFindingPublicationActions(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	for _, mode := range []string{"local", "push-mr"} {
		r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | "+mode+" |")
		refused(t, r.gate("publish"), nextApproval)
	}
	for _, mode := range []string{"local", "push-mr"} {
		r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | "+mode+" |")
		r.approve("r-"+mode, "approval")
		if mode == "local" {
			refused(t, r.gate("publish"), nextMergeLocal)
		} else {
			allow(t, r.gate("publish"))
		}
		refused(t, r.gate("push"), "factory publish")
		refused(t, r.gate("pr"), "factory publish")
	}
	// A merged job has no effects left; ordinary work goes on.
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	r.approve("r-merge", "approval")
	r.set(map[string]any{"stage": "merged"})
	allow(t, r.gate("transition"))
	allow(t, r.writes("factory/jobs/"+fjob+"/learn.md", "docs/f/qa.md", "docs/roadmap.json", "src/main.go"))
	for _, p := range []string{"opencode.json", "factory/jobs/" + fjob + "/job.json"} {
		refused(t, r.writes(p), "")
	}
	for _, action := range []string{"push", "pr", "publish"} {
		refused(t, r.gate(action), "")
	}
	for _, action := range []string{"merge", "preview", "deploy"} {
		refused(t, r.gate(action, "main", head), "")
	}
}

func TestFindingMergeTargets(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	refused(t, r.gate("merge", "main", head), "settings") // none at all
	r.settings("| DEFAULT_BRANCH | main |")
	refused(t, r.gate("merge", "main", head), "settings")
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	r.approve("r-ok", "approval")
	allow(t, r.gate("merge", "main", head))
	allow(t, r.gate("merge", "factory/"+fjob, head))
	for _, target := range []string{"release", "refs/heads/main", "origin/main", "factory/002-other"} {
		refused(t, r.gate("merge", target, head), "main")
	}
	// The record cannot name another branch as the exception.
	r.set(map[string]any{"branch": "release"})
	refused(t, r.gate("merge", "release", head), "main")
}

func TestFindingApproachReviewIsBound(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	r.approve("r1", "spec_confirmation")
	r.set(map[string]any{"stage": "awaiting-plan"})
	plan := r.approve("r2", "plan_confirmation")
	r.set(map[string]any{"worktree_path": r.wt, "branch": "factory/" + fjob})
	head := git(t, r.wt, "rev-parse", "HEAD")
	write(t, filepath.Join(r.wt, "report.txt"), "ok\n")
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), head)
	completion := func() map[string]any {
		return r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()})
	}
	// Neither completion nor review without it.
	r.refused(completion(), "gate_not_passed")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "review"}}), "gate_not_passed")
	// A passing file alone ties nothing to the Plan.
	ref := "factory/jobs/" + fjob + "/round-1/approach-fit-1.md"
	write(t, filepath.Join(r.main, ref), "VERDICT: PASS\n")
	refused(t, r.writes("src/main.go"), nextApproach)
	record := func(digest, content string) factoryResult {
		e := contract.NewEvidenceRef(contract.EvidenceReview, ref, contract.Digest([]byte(content)), digest)
		out, _ := r.as(r.main, r.cas("approach", map[string]any{"evidence": []any{e}}))
		return out
	}
	if out := record(contract.Digest([]byte("another plan")), "VERDICT: PASS\n"); out.Code == "" {
		t.Fatalf("recorded for another plan: %+v", out)
	}
	if out := record(plan.ContentDigest, "VERDICT: PASS\n"); out.Code != "" {
		t.Fatalf("%+v", out)
	}
	allow(t, r.writes("src/main.go"))
	// A new Plan leaves the old review behind, however new the file is.
	write(t, filepath.Join(r.wt, "docs/f/plan.md"), "plan v2\n")
	r.set(map[string]any{"stage": "awaiting-plan"})
	next := r.approve("r3", "plan_confirmation")
	write(t, filepath.Join(r.main, ref), "VERDICT: PASS\n")
	refused(t, r.writes("src/main.go"), nextApproach)
	r.refused(completion(), "gate_not_passed")
	if out := record(next.ContentDigest, "VERDICT: PASS\n"); out.Code != "" {
		t.Fatalf("%+v", out)
	}
	r.run(completion())
}

func TestFindingRoundLimit(t *testing.T) {
	r := newFactory(t)
	r.built()
	r.reported(3, map[string]string{"code": "CHANGES", "security": "PASS"})
	round := func(n int) map[string]any { return r.cas("update", map[string]any{"set": map[string]any{"round": n}}) }
	r.set(map[string]any{"round": 3, "reviews": map[string]any{"code": "CHANGES", "security": "PASS"}})
	r.refused(round(4), "round_limit")
	r.refused(round(2), "round_limit")
	r.refused(r.cas("update", map[string]any{"unset": []string{"lenses"}}), "round_limit")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"roundGrant": 4}}), "field_not_settable")
	r.set(map[string]any{"stage": "needs-human"})
	stuck := func() *decision {
		return r.publishReq(map[string]any{"kind": "stuck", "prompt": "rounds ran out"}).Decision
	}
	r.answerFromBrowser("r1", stuck(), answerOneMore, "")
	r.refused(round(5), "round_limit")
	r.reported(4, map[string]string{"code": "CHANGES", "security": "PASS"})
	r.set(map[string]any{"round": 4})
	r.refused(round(5), "round_limit")
	// A second answer for the next stop grants one more, again.
	r.answerFromBrowser("r2", stuck(), answerOneMore, "")
	r.reported(5, map[string]string{"code": "CHANGES", "security": "PASS"})
	r.set(map[string]any{"round": 5})
	r.refused(round(6), "round_limit")
}

func TestFindingResumePagesUnreadAnswers(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	long := strings.Repeat("x", maxFeedbackBytes)
	var ids []string
	for n := 0; n < 10; n++ {
		d := r.question("q"+strconv.Itoa(n), nil)
		r.answerFromBrowser("r"+strconv.Itoa(n), d, "a", long)
		ids = append(ids, d.DecisionID)
	}
	var got []string
	for page := 0; page < 5 && len(got) < len(ids); page++ {
		out := r.run(map[string]any{"op": "resume"})
		for _, u := range out.UserInput {
			got = append(got, u.DecisionID)
		}
		left, _ := jsonOf(t, out)["unreadRemaining"].(float64)
		if int(left) != len(ids)-len(got) {
			t.Fatalf("page %d: remaining %v after %d", page, left, len(got))
		}
		unread := 0
		for _, id := range ids {
			if r.history(id).Delivery == "saved" {
				unread++
			}
		}
		if unread != len(ids)-len(got) {
			t.Fatalf("page %d: %d unread, %d returned", page, unread, len(got))
		}
	}
	if !slices.Equal(got, ids) {
		t.Fatalf("got %v want %v", got, ids)
	}
}

func TestFindingWaiterOwnership(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	ch := r.waiting(context.Background(), "", time.Minute)
	r.answerFromBrowser("r1", d, "approve", "")
	r.own(d, "ses_a")
	// What the waiter took stays its own.
	result(t, ch)
	if got := r.claim("ses_a"); got["status"] != "pending" {
		t.Fatalf("after the waiter returned: %v", got)
	}

	// An answer no waiter took is free, unless that cannot be told.
	r.set(map[string]any{"stage": "awaiting-plan"})
	d = r.publish("plan_confirmation")
	r.answerFromBrowser("r2", d, "approve", "")
	r.own(d, "ses_b")
	if got := r.claim("ses_b"); got["status"] != "granted" {
		t.Fatalf("no waiter: %v", got)
	}
	unix := runtime.GOOS == "linux" || runtime.GOOS == "darwin"
	if !unix || os.Geteuid() == 0 {
		return
	}
	dir, j := waiterDir(r.storeDir, fjob), r.job()
	if err := os.Chmod(dir, 0o300); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0o700)
	if v := (&factoryRun{stateDir: r.storeDir}).receiver(j); v.Receiver != "unknown" || v.Waiter != "" {
		t.Fatalf("%+v", v)
	}
}

func TestFindingPlanNamesExactPaths(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "Update `opencode.json.example`, sub/.mcp.json and .codex/config.toml.bak.\nThen edit .vscode/mcp.json.\n")
	r.create("build")
	r.approach("PASS", 1)
	for _, p := range []string{"opencode.json", ".mcp.json", ".codex/config.toml", ".codex/config"} {
		refused(t, r.writes(p), "project configuration")
	}
	allow(t, r.writes(".vscode/mcp.json", ".codex/config.toml.bak"))
}

func TestFindingRenameComparesPathAndDigest(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "![a](a.png) ![b](b.png)\n")
	write(t, filepath.Join(r.main, "docs/f/a.png"), "first")
	write(t, filepath.Join(r.main, "docs/f/b.png"), "second")
	r.create("awaiting-spec")
	d := r.approve("r1", "spec_confirmation")
	if err := os.Rename(filepath.Join(r.main, "docs/f"), filepath.Join(r.main, "docs/g")); err != nil {
		t.Fatal(err)
	}
	r.set(map[string]any{"feature_dir": "docs/g"})
	if r.history(d.DecisionID).Stale {
		t.Fatal("a plain rename made it stale")
	}
	write(t, filepath.Join(r.main, "docs/g/a.png"), "second")
	write(t, filepath.Join(r.main, "docs/g/b.png"), "first")
	if !r.history(d.DecisionID).Stale {
		t.Fatal("swapped images kept the approval")
	}
}

func TestContractApprovalSummary(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	for _, prompt := range []string{"", "  \n"} {
		r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
			"decision": map[string]any{"kind": "approval", "prompt": prompt}}, "invalid_request")
	}
	r.refused(r.cas("approver", map[string]any{"verdict": "APPROVE"}), "invalid_request")
	out := r.publishReq(map[string]any{"kind": "approval", "prompt": summaryText})
	for _, want := range []string{summaryText, head, "Round: 1", "- code: PASS", "factory/jobs/" + fjob + "/round-1/review-code.md sha256:", "report.txt sha256:", "Spec: sha256:", "Plan: sha256:"} {
		if !strings.Contains(out.Display, want) {
			t.Fatalf("%s lacks %q", out.Display, want)
		}
	}
	// The approver covers the very same subject.
	r.approverOK()
	var auto struct{ SubjectDigest string }
	if err := json.Unmarshal(r.job().Factory["autoApproval"], &auto); err != nil || auto.SubjectDigest != out.Decision.ContentDigest {
		t.Fatalf("%s != %s", auto.SubjectDigest, out.Decision.ContentDigest)
	}
	// Another summary is another subject.
	next := r.publishReq(map[string]any{"kind": "approval", "prompt": "Removes the list."}).Decision
	if next.ContentDigest == out.Decision.ContentDigest {
		t.Fatal("the summary is not bound")
	}
}

// Every file the approval digest covers is named in the view, served by its
// ID, and reported with its name when it changes or goes.
func TestContractViewLinksEveryBoundInput(t *testing.T) {
	r := newFactory(t)
	images := map[string]string{"docs/f/s.png": "s", "docs/f/p.png": "p", "docs/f/t.png": "t", "design/spec.png": "ms", "design/plan.png": "mp"}
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "![s](s.png)\n")
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "![p](p.png)\n")
	write(t, filepath.Join(r.main, "docs/f/tasks.md"), "- [ ] one ![t](t.png)\n")
	for name, content := range images {
		write(t, filepath.Join(r.main, name), content)
	}
	git(t, r.main, "add", ".")
	git(t, r.main, "commit", "-qm", "docs")
	git(t, r.wt, "reset", "-q", "--keep", "main")
	r.create("spec")
	r.set(map[string]any{"mockup_files": map[string]any{"spec": []string{"design/spec.png"}, "plan": []string{"design/plan.png"}}})
	r.gates("build")
	r.set(map[string]any{"worktree_path": r.wt, "branch": "factory/" + fjob})
	head := git(t, r.wt, "rev-parse", "HEAD")
	write(t, filepath.Join(r.wt, "report.txt"), "ok\n")
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), head)
	r.reviewFiles("code", "security")
	r.set(map[string]any{"stage": "awaiting-human", "reviewedSha": head, "round": 1,
		"lenses": []string{"code", "security"}, "reviews": map[string]any{"code": "PASS", "security": "PASS"}})
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	d := r.publish("approval")

	files := map[string]string{"report.txt": filepath.Join(r.wt, "report.txt")}
	for _, name := range []string{"docs/f/spec.md", "docs/f/plan.md", "docs/f/tasks.md"} {
		files[name] = filepath.Join(r.wt, name)
	}
	for name := range images {
		files[name] = filepath.Join(r.wt, name)
	}
	for _, lens := range []string{"code", "security"} {
		name := "factory/jobs/" + fjob + "/round-1/review-" + lens + ".md"
		files[name] = filepath.Join(r.main, name)
	}
	pending := func() map[string]any { return objects(jsonOf(t, r.read().Jobs[0])["pending"])[0] }
	ids := map[string]string{}
	for _, in := range objects(pending()["inputs"]) {
		ids[fmt.Sprint(in["name"])] = fmt.Sprint(in["id"])
	}
	if len(ids) != len(files) {
		t.Fatalf("linked %d of %d: %v", len(ids), len(files), ids)
	}
	for name, path := range files {
		want, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		got, err := ReadFactoryAttachment(r.main, r.storeDir, fjob, d.DecisionID, ids[name])
		if err != nil || string(got) != string(want) {
			t.Fatalf("%s: %q %v", name, got, err)
		}
		for _, problem := range []string{"changed", "missing"} {
			if problem == "changed" {
				write(t, path, string(want)+"x")
			} else if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			job := jsonOf(t, r.read().Jobs[0])
			blocked := objects(job["blocked"])
			if len(objects(job["pending"])) != 0 || len(blocked) != 1 || blocked[0]["file"] != name || blocked[0]["problem"] != problem ||
				!strings.Contains(fmt.Sprint(blocked[0]["repair"]), name) {
				t.Fatalf("%s %s: %v", name, problem, job["blocked"])
			}
			write(t, path, string(want))
		}
	}
	if p := pending(); p["counted"] != true {
		t.Fatalf("%v", p["counted"])
	}
}

func TestContractLeaveKeepsOneRetry(t *testing.T) {
	r := newFactory(t)
	r.built()
	r.reported(3, map[string]string{"code": "CHANGES", "security": "PASS"})
	r.set(map[string]any{"stage": "needs-human", "round": 3, "reviews": map[string]any{"code": "CHANGES", "security": "PASS"}})
	publish := func(reason string) *decision {
		return r.publishReq(map[string]any{"kind": "stuck", "prompt": reason}).Decision
	}
	first := publish("rounds ran out")
	r.answerFromBrowser("r1", first, "leave", "")
	list := readDecisions(r.job())
	next := list[len(list)-1].DecisionID
	pending := func() []map[string]any { return objects(jsonOf(t, r.read().Jobs[0])["pending"]) }
	only := func() map[string]any {
		t.Helper()
		p := pending()
		if len(p) != 1 || p[0]["decisionID"] != next || p[0]["counted"] != false {
			t.Fatalf("%q %v", next, p)
		}
		if choices := objects(p[0]["choices"]); len(choices) != 1 || choices[0]["id"] != answerOneMore {
			t.Fatalf("%v", choices)
		}
		return p[0]
	}
	only()
	// A replay, a stale submission and another publication add nothing.
	replay, _ := r.browser(map[string]any{"op": "answer", "incarnation": r.job().Incarnation, "replyID": "r1",
		"decisionID": first.DecisionID, "viewedDigest": first.ContentDigest, "answer": map[string]any{"feedback": "", "selected": []string{"leave"}}})
	if replay.Reply == nil || replay.Reply.Outcome != "recorded" {
		t.Fatalf("%+v", replay)
	}
	expect(t, r.reply("r2", first, "leave", ""), "superseded", "already_decided")
	if again := publish("another wording"); again.DecisionID != next {
		t.Fatalf("a second decision: %+v", again)
	}
	only()
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"round": 4}}), "round_limit")
	d := &decision{DecisionID: next, ContentDigest: fmt.Sprint(only()["contentDigest"])}
	expect(t, r.reply("r3", d, "leave", ""), "rejected", "invalid_answer")
	r.answerFromBrowser("r4", d, answerOneMore, "")
	r.reported(4, map[string]string{"code": "CHANGES", "security": "PASS"})
	r.set(map[string]any{"round": 4})
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"round": 5}}), "round_limit")
	if len(pending()) != 0 {
		t.Fatalf("%v", pending())
	}
}

func TestContractAcceptanceChoices(t *testing.T) {
	r := newFactory(t)
	r.complete()
	d := r.publish("acceptance")
	if len(d.Choices) != 2 || d.Choices[0].ID != "accept" || d.Choices[1].ID != "changes" {
		t.Fatalf("%+v", d.Choices)
	}
}
