package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func (r *frig) gateIn(root, action string, paths []string, extra ...string) gateReply {
	r.t.Helper()
	req := gateRequest{SchemaVersion: 1, SessionID: "ses_1", Job: fjob, Incarnation: r.job().Incarnation, Action: action, Paths: paths}
	if paths == nil {
		req.Paths = []string{}
	}
	if len(extra) == 2 {
		req.Target, req.Revision = extra[0], extra[1]
	}
	data, _ := json.Marshal(req)
	out, code := gate(root, r.storeDir, data)
	if (code != contract.ExitOK) != (out.Decision == gateError) {
		r.t.Fatalf("exit %d for %+v", code, out)
	}
	return out
}

func (r *frig) gate(action string, extra ...string) gateReply {
	r.t.Helper()
	// A deploy runs in the main checkout.
	if action == "deploy" {
		return r.gateIn(r.main, action, nil, extra...)
	}
	return r.gateIn(r.wt, action, nil, extra...)
}

func (r *frig) writes(paths ...string) gateReply {
	r.t.Helper()
	return r.gateIn(r.wt, "write", paths)
}

func allow(t *testing.T, got gateReply) {
	t.Helper()
	if got.Decision != gateAllow || got.Next != "" {
		t.Fatalf("want allow, got %+v", got)
	}
}

func TestGateUnknownDamage(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	if got := bindingCell(t, node, "bound", "unknown damage"); got != "verified" {
		t.Fatal(got)
	}
}

func TestGateDamagedRecovery(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed")
	}
	for _, kind := range []string{"bind", "own"} {
		for _, page := range []string{"first", "second"} {
			t.Run(kind+"/"+page, func(t *testing.T) {
				if got := bindingCell(t, node, "bound", "damaged "+kind+" "+page); got != "verified" {
					t.Fatal(got)
				}
			})
		}
	}
}

func refused(t *testing.T, got gateReply, next string) {
	t.Helper()
	if got.Decision != gateRefuse || !strings.Contains(got.Next, next) || len(got.Next) > 1024 {
		t.Fatalf("want refusal %q, got %+v", next, got)
	}
}

// approach saves an approach review and records it when it passes.
func (r *frig) approach(verdict string, n int) {
	r.t.Helper()
	ref := "factory/jobs/" + fjob + "/round-1/approach-fit-" + strconv.Itoa(n) + ".md"
	content := "VERDICT: " + verdict + "\n"
	write(r.t, filepath.Join(r.main, ref), content)
	if verdict != "PASS" {
		return
	}
	plan, ok := latest(readDecisions(r.job()), kindPlan)
	if !ok {
		r.t.Fatal("no confirmed plan")
	}
	e := contract.NewEvidenceRef(contract.EvidenceReview, ref, contract.Digest([]byte(content)), plan.ContentDigest)
	r.run(r.cas("approach", map[string]any{"evidence": []any{e}}))
}

func (r *frig) settings(rows ...string) {
	r.t.Helper()
	write(r.t, filepath.Join(r.main, "factory/README.md"), "## Project settings\n\n| Setting | Value |\n| --- | --- |\n"+strings.Join(rows, "\n")+"\n")
}

func TestStageGates(t *testing.T) {
	r := newFactory(t)
	// A record cannot start past a gate.
	r.refused(map[string]any{"op": "create", "record": record("build")}, "gate_not_passed")
	r.create("spec")
	move := func(stage string) (factoryResult, contract.ExitCode) {
		return r.as(r.main, r.cas("update", map[string]any{"set": map[string]any{"stage": stage}}))
	}
	blocked := func(stage, next string) {
		t.Helper()
		out, code := move(stage)
		if code == contract.ExitOK || out.Code != "gate_not_passed" || !strings.HasPrefix(out.Error, next) || r.job().State == stage {
			t.Fatalf("%s: %d %+v", stage, code, out)
		}
	}
	blocked("plan", nextSpec)
	blocked("build", nextSpec)
	blocked("merged", nextSpec)
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.approve("r1", "spec_confirmation")
	blocked("build", nextPlan)
	blocked("review", nextPlan)
	r.set(map[string]any{"stage": "awaiting-plan"})
	r.approve("r2", "plan_confirmation")
	blocked("merged", nextApproach)
	r.approach("PASS", 1)
	r.reviewFiles("code")
	blocked("merged", nextComplete)
	r.set(map[string]any{"worktree_path": r.wt, "branch": "factory/" + fjob})
	head := git(t, r.wt, "rev-parse", "HEAD")
	write(t, filepath.Join(r.wt, "report.txt"), "ok\n")
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), head)
	r.set(map[string]any{"stage": "awaiting-human", "reviewedSha": head, "round": 1,
		"lenses": []string{"code"}, "reviews": map[string]any{"code": "PASS"}})
	// Approval binds the evidence, so completion comes first.
	r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "approval"}}, "unmet_prerequisite")
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	blocked("merged", nextApproval)
	r.approve("r3", "approval")
	if out := r.set(map[string]any{"stage": "merged"}); out.Stage != "merged" {
		t.Fatalf("%+v", out)
	}
}

func TestStageGatesAutoMode(t *testing.T) {
	r := newFactory(t)
	r.complete()
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "merged", "approvalMode": "auto"}}), "gate_not_passed")
	r.settings("| APPROVAL_MODE | `auto` |")
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "merged", "approvalMode": "human"}}), "gate_not_passed")
	r.reported(1, map[string]string{"code": "CHANGES"})
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "merged", "reviews": map[string]any{"code": "CHANGES", "security": "PASS"}}}), "gate_not_passed")
	r.reported(1, map[string]string{"code": "PASS"})
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "merged"}}), "gate_not_passed")
	r.approverOK()
	r.set(map[string]any{"stage": "merged"})
}

func TestCompletionNeedsConfirmedPlan(t *testing.T) {
	r := newFactory(t)
	head, ev := r.built()
	write(t, filepath.Join(r.wt, "docs/f/plan.md"), "plan v2\n")
	req := r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()})
	r.refused(req, "gate_not_passed")
	write(t, filepath.Join(r.wt, "docs/f/plan.md"), "plan v1\n")
	if out := r.run(req); out.Completion != contract.CompletionComplete || head == "" {
		t.Fatalf("%+v", out)
	}
}

func TestPlanCoversTasks(t *testing.T) {
	r := newFactory(t)
	tasks := filepath.Join(r.main, "docs/f/tasks.md")
	write(t, tasks, "- [ ] 1. Build the list\n- [ ] 2. Test it\n")
	r.create("awaiting-spec")
	r.approve("r1", "spec_confirmation")
	r.set(map[string]any{"stage": "awaiting-plan"})

	d := r.publish("plan_confirmation")
	if pub := r.publishReq(map[string]any{"kind": "plan_confirmation"}); !strings.Contains(pub.Display, "----- tasks.md -----\n- [ ] 1. Build") {
		t.Fatalf("%q", pub.Display)
	}
	write(t, tasks, "- [ ] 1. Build the list\n- [ ] 2. Test it\n- [ ] 3. Ship it\n")
	expect(t, r.reply("r2", d, "approve", ""), "superseded", "changed_subject")

	d = r.approve("r3", "plan_confirmation")
	// Ticking, ticket keys and the keyed rename are progress, not new content.
	write(t, tasks, "- [x] 1. Build the list — PROJ-2\n- [X] 2. Test it — PROJ-3\n- [ ] 3. Ship it\n")
	if r.history(d.DecisionID).Stale {
		t.Fatal("progress made the confirmation stale")
	}
	if err := os.Rename(filepath.Join(r.main, "docs/f"), filepath.Join(r.main, "docs/PROJ-1-f")); err != nil {
		t.Fatal(err)
	}
	r.set(map[string]any{"feature_dir": "docs/PROJ-1-f", "issue_key": "PROJ-1"})
	r.set(map[string]any{"stage": "build"})
	// Any other change supersedes it, and so does removing the list.
	tasks = filepath.Join(r.main, "docs/PROJ-1-f/tasks.md")
	write(t, tasks, "- [x] 1. Delete the list — PROJ-2\n")
	if !r.history(d.DecisionID).Stale {
		t.Fatal("a changed task stayed confirmed")
	}
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"stage": "review"}}), "gate_not_passed")
	os.Remove(tasks)
	if !r.history(d.DecisionID).Stale {
		t.Fatal("a removed task list stayed confirmed")
	}
}

func TestGateWrites(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	allow(t, r.writes()) // nothing to write
	if err := os.Remove(filepath.Join(r.main, "docs/f/prd.md")); err != nil {
		t.Fatal(err)
	}
	// Outcome before Spec, for a full feature.
	refused(t, r.writes("docs/f/spec.md"), "outcome")
	write(t, filepath.Join(r.main, "docs/f/prd.md"), "prd\n")
	allow(t, r.writes("docs/f/spec.md"))
	allow(t, r.gate("spec"))
	// Confirmed Spec before Plan.
	refused(t, r.writes("docs/f/plan.md"), nextSpec)
	refused(t, r.writes("docs/f/tasks.md"), nextSpec)
	refused(t, r.gate("plan"), nextSpec)
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.approve("r1", "spec_confirmation")
	allow(t, r.writes("docs/f/plan.md", "docs/f/tasks.md", "factory/jobs/"+fjob+"/intake.md", "docs/roadmap.json"))
	allow(t, r.gate("plan"))
	// Plan and approach review before implementation, in every checkout.
	refused(t, r.writes("docs/f/plan.md", "src/main.go"), nextPlan)
	refused(t, r.gate("build"), nextPlan)
	r.set(map[string]any{"stage": "awaiting-plan"})
	r.approve("r2", "plan_confirmation")
	r.set(map[string]any{"worktree_path": r.wt, "branch": "factory/" + fjob})
	refused(t, r.writes("src/main.go"), nextApproach)
	r.approach("CHANGES", 1)
	refused(t, r.writes("src/main.go"), nextApproach)
	r.approach("PASS", 2)
	allow(t, r.writes("src/main.go"))
	allow(t, r.gateIn(r.main, "write", []string{"src/main.go"}))
	allow(t, r.gate("build"))
	r.approach("CHANGES", 3)
	refused(t, r.gateIn(r.main, "write", []string{"src/main.go"}), nextApproach)
	r.approach("PASS", 4)
	// A review older than the confirmation does not count.
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(filepath.Join(r.main, "factory/jobs", fjob, "round-1/approach-fit-4.md"), old, old); err != nil {
		t.Fatal(err)
	}
	refused(t, r.writes("src/main.go"), nextApproach)
	r.approach("PASS", 5)

	// The record's mirror, configuration and links to them.
	refused(t, r.writes("factory/jobs/"+fjob+"/job.json"), "only by")
	for _, p := range []string{"factory/README.md", "opencode.json", ".opencode/plugins/x.js", ".Claude/settings.json"} {
		refused(t, r.writes(p), "project configuration")
	}
	write(t, filepath.Join(r.wt, "opencode.json"), "{}")
	if err := os.Symlink("opencode.json", filepath.Join(r.wt, "harmless.txt")); err != nil {
		t.Fatal(err)
	}
	refused(t, r.writes("harmless.txt"), "project configuration")
	refused(t, r.writes("../escape"), "leaves the checkout")
	// Changing the Plan closes implementation at once, without a transition.
	write(t, filepath.Join(r.wt, "docs/f/plan.md"), "plan v1\nAlso edit opencode.json\n")
	refused(t, r.writes("src/main.go"), nextPlan)
	r.set(map[string]any{"stage": "awaiting-plan"})
	r.approve("r3", "plan_confirmation")
	r.approach("PASS", 6)
	allow(t, r.writes("opencode.json", "harmless.txt"))
	refused(t, r.writes(".mcp.json"), "project configuration")
}

func TestGatePlanOnlySkipsSpec(t *testing.T) {
	r := newFactory(t)
	rec := record("plan")
	rec["route"], rec["spec_route"] = "plan_only", "plan-only"
	r.run(map[string]any{"op": "create", "record": rec})
	allow(t, r.writes("docs/f/plan.md"))
	allow(t, r.gate("spec"))
	refused(t, r.writes("src/a.go"), nextPlan)
}

func TestGateCompletionAndPublication(t *testing.T) {
	r := newFactory(t)
	head, ev := r.built()
	refused(t, r.gate("complete"), "record the evidence")
	r.run(r.cas("evidence", map[string]any{"evidence": []any{ev}}))
	allow(t, r.gate("complete"))
	allow(t, r.gate("transition"))
	for _, action := range []string{"push", "pr", "publish"} {
		refused(t, r.gate(action), map[string]string{"push": "factory publish", "pr": "factory publish", "publish": nextComplete}[action])
	}
	r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | `push-mr` |")
	refused(t, r.gate("publish"), nextComplete)
	refused(t, r.gate("merge", "main", head), "forge")
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	refused(t, r.gate("publish"), nextApproval)
	r.approve("r-ok", "approval")
	allow(t, r.gate("publish"))
	refused(t, r.gate("push"), "factory publish")
	refused(t, r.gate("pr"), "factory publish")

	r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | local |")
	// Another merge mode is another approval.
	refused(t, r.gate("merge", "main", head), nextApproval)
	r.approve("r-local", "approval")
	// A stale revision does not count as verification.
	refused(t, r.gate("merge", "main", strings.Repeat("0", 40)), "full SHA")
	refused(t, r.gate("merge", "pr:7", head), "forge")
	allow(t, r.gate("merge", "main", head))
	allow(t, r.gate("merge", "factory/"+fjob, strings.Repeat("0", 40)))
	refused(t, r.gate("deploy", "vercel deploy", head), "preview deploy")
	refused(t, r.gate("preview", "main", head), "not in an eligible preview")
	// The agent leaves for the default branch to merge: still approved.
	allow(t, r.gateIn(r.main, "merge", nil, "main", head))
	git(t, r.wt, "commit", "-qm", "more", "--allow-empty")
	refused(t, r.gate("merge", "main", head), nextApproval)
	refused(t, r.gate("complete"), "current commit")
}

func TestGatePreview(t *testing.T) {
	r := newFactory(t)
	r.ahead()
	head, ev := r.built()
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | local |",
		`| PREVIEW_MERGE | {"enabled": true, "stack": {"name": "s", "url": "http://localhost:8080"}, "deployCommand": "docker compose up -d --build"} |`)
	preview := map[string]any{"stage": "needs-human", "substate": "preview", "previewStep": "merge", "previewJobSha": head}
	refused(t, r.gate("merge", "main", head), nextApproval)
	r.set(preview)
	refused(t, r.gate("merge", "main", head), nextApproval)
	r.approverOK()
	allow(t, r.gate("merge", "main", head))
	allow(t, r.gate("preview", "main", head))
	refused(t, r.gate("merge", "main", strings.Repeat("1", 40)), nextApproval)
	git(t, r.main, "merge", "-q", "--no-ff", "-m", "preview", head)
	commit := git(t, r.main, "rev-parse", "HEAD")
	r.set(map[string]any{"previewStep": "deploy", "previewCommit": commit})
	allow(t, r.gate("deploy", "docker  compose up -d --build", commit))
	refused(t, r.gate("deploy", "vercel deploy --prod", commit), "preview deploy")
	refused(t, r.gate("deploy", "docker compose up -d --build", head), "preview deploy")
	// The user's QA pass is recorded from preview.
	r.approve("r-pass", "approval")
	// A remote stack is not a preview.
	r.settings("| DEFAULT_BRANCH | main |", `| PREVIEW_MERGE | {"stack": {"url": "https://prod.example.com"}, "deployCommand": "docker compose up -d --build"} |`)
	refused(t, r.gate("deploy", "docker compose up -d --build", commit), "preview deploy")
}

func TestGateBindingAndErrors(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	inc := r.job().Incarnation
	ask := func(root, store, incarnation string) gateReply {
		data, _ := json.Marshal(gateRequest{1, "ses_1", fjob, incarnation, nil, "write", []string{"src/x"}, "", "", nil})
		out, _ := gate(root, store, data)
		return out
	}
	// Unrelated repositories are never gated, with or without a same-named job.
	other := newFactory(t)
	otherStore := filepath.Join(filepath.Dir(r.storeDir), "other")
	allow(t, ask(other.main, otherStore, inc))
	other.storeDir = otherStore
	other.create("spec")
	allow(t, ask(other.main, otherStore, inc))
	allow(t, ask(t.TempDir(), r.storeDir, inc))
	// A mismatch in the job's own repository is an error.
	if got := ask(r.main, r.storeDir, "someone-else"); got.Decision != gateError {
		t.Fatalf("%+v", got)
	}
	for _, bad := range []string{``, `{}`, `{"schemaVersion":1,"sessionID":"s","job":"001-demo","incarnation":"i","action":"write"}`,
		`{"schemaVersion":1,"sessionID":"s","job":"001-demo","incarnation":"i","action":"erase","paths":[]}`,
		`{"schemaVersion":1,"sessionID":"s","job":"001-demo","incarnation":"i","action":"merge","paths":[],"extra":1}`,
		`{"schemaVersion":1,"sessionID":"s","job":"001-demo","incarnation":"../x","action":"write","paths":[]}`,
		strings.Repeat(" ", maxGateBytes+1)} {
		if got, code := gate(r.main, r.storeDir, []byte(bad)); got.Decision != gateError || code == contract.ExitOK {
			t.Fatalf("%.80s: %+v", bad, got)
		}
	}
	// Reads only.
	before := snapshot(t, r.main, r.wt, r.storeDir, filepath.Join(filepath.Dir(r.storeDir), "index"))
	ask(r.main, r.storeDir, inc)
	ask(r.wt, r.storeDir, inc)
	after := snapshot(t, r.main, r.wt, r.storeDir, filepath.Join(filepath.Dir(r.storeDir), "index"))
	// Its own counts are the one thing the gate adds.
	for _, files := range []map[string]string{before, after} {
		for k := range files {
			if strings.HasPrefix(k, filepath.Join(r.storeDir, "analytics")) || k == filepath.Join(r.storeDir, "tmp") {
				delete(files, k)
			}
		}
	}
	if len(before) != len(after) {
		t.Fatal("the gate wrote")
	}
	for k, v := range before {
		if after[k] != v {
			t.Fatalf("the gate changed %s", k)
		}
	}
}

func TestUnbind(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	run := func(terminal bool, typed string) (hookResult, contract.ExitCode) {
		out, code, err := unbind(r.wt, r.storeDir, fjob, terminal, strings.NewReader(typed), io.Discard)
		if err != nil {
			t.Fatal(err)
		}
		return out, code
	}
	for _, c := range []struct {
		terminal bool
		typed    string
		code     string
	}{{false, fjob + "\n", "terminal_required"}, {true, "yes\n", "not_confirmed"}, {true, "", "not_confirmed"}, {true, "001-demo-x\n", "not_confirmed"}} {
		if out, code := run(c.terminal, c.typed); code == contract.ExitOK || out.Code != c.code {
			t.Fatalf("%+v: %+v", c, out)
		}
	}
	if got := r.writes("src/x"); got.Decision != gateRefuse {
		t.Fatalf("%+v", got)
	}
	// Piped input through the real command is not a terminal, and no flag helps.
	for _, args := range [][]string{{"factory", "unbind", fjob}, {"factory", "unbind", fjob, "--yes"}, {"factory", "unbind", "--force", fjob}} {
		var stdout bytes.Buffer
		code := Run(context.Background(), append(args, "--root", r.main, "--state", r.storeDir), strings.NewReader(fjob+"\n"), &stdout)
		if code == contract.ExitOK {
			t.Fatalf("%v: %s", args, stdout.String())
		}
	}
	devnull, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer devnull.Close()
	if isTerminal(devnull) {
		t.Fatal("/dev/null passes for a terminal")
	}
	if out, code := run(true, fjob+"\n"); code != contract.ExitOK {
		t.Fatalf("%+v", out)
	}
	if got := r.writes("src/x"); got.Decision != gateUnbound {
		t.Fatalf("%+v", got)
	}
	// Other transitions leave it released; resume binds again.
	r.set(map[string]any{"size": "small"})
	if got := r.writes("src/x"); got.Decision != gateUnbound {
		t.Fatalf("%+v", got)
	}
	r.run(map[string]any{"op": "resume"})
	if got := r.writes("src/x"); got.Decision != gateRefuse {
		t.Fatalf("%+v", got)
	}
}

// waiting starts `factory wait` and returns its result channel once it holds
// the job.
func (r *frig) waiting(ctx context.Context, decisionID string, timeout time.Duration) <-chan factoryResult {
	r.t.Helper()
	done := make(chan factoryResult, 1)
	go func() {
		out, _, _ := waitFor(ctx, r.wt, r.storeDir, fjob, decisionID, timeout, 10*time.Millisecond)
		done <- out
	}()
	if runtime.GOOS == "linux" || runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		dir := waiterDir(r.storeDir, fjob)
		cell := ""
		if decisionID != "" {
			cell = (&factoryRun{stateDir: r.storeDir}).cellDir(r.job(), decisionID)
		}
		for n := 0; !waiterHeld(dir) || (cell != "" && !waiterHeld(cell)); n++ {
			if n > 500 {
				r.t.Fatal("no waiter appeared")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	return done
}

func result(t *testing.T, ch <-chan factoryResult) factoryResult {
	t.Helper()
	select {
	case out := <-ch:
		if out.replied != nil {
			out.replied()
		}
		return out
	case <-time.After(10 * time.Second):
		t.Fatal("wait did not return")
		return factoryResult{}
	}
}

func (r *frig) answerFromBrowser(replyID string, d *decision, selected, feedback string) {
	r.t.Helper()
	answer := map[string]any{"feedback": feedback}
	if selected != "" {
		answer["selected"] = []string{selected}
	}
	out, code := r.browser(map[string]any{"op": "answer", "incarnation": r.job().Incarnation, "replyID": replyID,
		"decisionID": d.DecisionID, "viewedDigest": d.ContentDigest, "answer": answer})
	if code != contract.ExitOK {
		r.t.Fatalf("%+v", out)
	}
}

func TestWait(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	ctx := context.Background()
	once := func(id string) (factoryResult, contract.ExitCode) {
		out, code, err := waitFor(ctx, r.main, r.storeDir, fjob, id, 0, time.Millisecond)
		if err != nil {
			t.Fatal(err)
		}
		return out, code
	}
	if out, code := once(""); out.Code != "no_pending_decision" || code != contract.ExitRefused {
		t.Fatalf("%+v", out)
	}
	if out, _ := once("nope"); out.Code != "no_pending_decision" {
		t.Fatalf("%+v", out)
	}
	d := r.publish("spec_confirmation")
	if out, code := once(""); out.Code != "pending" || code != contract.ExitWaiting || out.DecisionID != d.DecisionID {
		t.Fatalf("%+v", out)
	}
	if out := result(t, r.waiting(ctx, "", 30*time.Millisecond)); out.Code != "timeout" {
		t.Fatalf("%+v", out)
	}
	// Interrupted, then run again: nothing is lost.
	stop, cancel := context.WithCancel(ctx)
	ch := r.waiting(stop, "", time.Minute)
	cancel()
	if out := result(t, ch); out.Code != "interrupted" {
		t.Fatalf("%+v", out)
	}
	// Of two waiters one gets the answer; neither writes.
	first, second := r.waiting(ctx, "", time.Minute), r.waiting(ctx, d.DecisionID, time.Minute)
	if v := r.read().Jobs[0].Delivery; (runtime.GOOS == "linux" || runtime.GOOS == "darwin" || runtime.GOOS == "windows") != (v.Receiver == "waiting") {
		t.Fatalf("%+v", v)
	}
	r.answerFromBrowser("r1", d, "approve", "")
	revision := r.job().Revision
	got := 0
	for _, ch := range []<-chan factoryResult{first, second} {
		out := result(t, ch)
		if out.Code == "delivered_elsewhere" && len(out.UserInput) == 0 {
			continue
		}
		got++
		if out.Code != "answered" || out.Outcome != contract.OutcomeOK || out.Channel != "local-browser" || out.Delivery != "saved" ||
			out.Stage != "plan" || len(out.UserInput) != 1 || out.UserInput[0].Selected[0] != "approve" || out.Job.Revision != revision {
			t.Fatalf("%+v", out)
		}
	}
	if got != 1 {
		t.Fatalf("%d waiters got it", got)
	}
	if r.job().Revision != revision || r.read().Jobs[0].Delivery.Receiver == "waiting" {
		t.Fatal("wait wrote, or still counts as waiting")
	}
	// Saved until the agent's resume takes it; twice is harmless.
	if h := r.history(d.DecisionID); h.Delivery != "saved" || h.PickedUpAt != "" {
		t.Fatalf("%+v", h)
	}
	if out, _ := once(""); out.Code != "answered" || out.DecisionID != d.DecisionID {
		t.Fatalf("%+v", out)
	}
	r.run(map[string]any{"op": "resume"})
	h, revision := r.history(d.DecisionID), r.job().Revision
	r.run(map[string]any{"op": "resume"})
	if h.Delivery != "picked_up" || h.PickedUpAt == "" || r.history(d.DecisionID).PickedUpAt != h.PickedUpAt || r.job().Revision != revision {
		t.Fatalf("%+v", h)
	}
	if out, code := once(d.DecisionID); out.Code != "already_picked_up" || code != contract.ExitOK {
		t.Fatalf("%+v", out)
	}
	// A chat answer is already with the agent.
	r.set(map[string]any{"stage": "awaiting-plan"})
	chat := r.approve("r2", "plan_confirmation")
	if r.history(chat.DecisionID).Delivery != "picked_up" {
		t.Fatal("chat answer left unread")
	}
}

func TestWaitSuperseded(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	ch := r.waiting(context.Background(), "", time.Minute)
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	if out := result(t, ch); out.Code != "superseded" || out.Outcome != contract.OutcomeRefused {
		t.Fatalf("%+v", out)
	}
	next := r.publish("spec_confirmation")
	if out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond); out.Code != "superseded" || next.DecisionID == d.DecisionID {
		t.Fatalf("%+v", out)
	}
}

func TestRespondPicksUp(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	d := r.publish("spec_confirmation")
	r.answerFromBrowser("r1", d, "changes", "Shorter")
	if r.history(d.DecisionID).Delivery != "saved" {
		t.Fatal("not saved")
	}
	r.run(map[string]any{"op": "respond", "incarnation": r.job().Incarnation, "decisionID": d.DecisionID, "response": "Done"})
	if r.history(d.DecisionID).Delivery != "picked_up" {
		t.Fatal("not picked up")
	}
}

func TestStuckJob(t *testing.T) {
	r := newFactory(t)
	head, _ := r.built()
	publish := func(reason string) map[string]any {
		return map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
			"decision": map[string]any{"kind": "stuck", "prompt": reason}}
	}
	r.refused(publish("why"), "unmet_prerequisite") // not stopped
	r.set(map[string]any{"stage": "needs-human", "failed_stage": "approve", "round": 1})
	r.refused(publish(" "), "invalid_request")
	out := r.run(publish("approver timed out"))
	d := out.Decision
	for _, want := range []string{"Failed stage: approve", "Reviewed: " + head, "approver timed out", "- code: PASS", "[retry] Try again (retry)", "[leave] Leave it stopped"} {
		if !strings.Contains(out.Display, want) {
			t.Fatalf("%s lacks %s", out.Display, want)
		}
	}
	// Leaving it changes nothing, and it can be asked again.
	before := r.job().Factory
	r.answerFromBrowser("r1", d, "leave", "")
	if j := r.job(); j.State != "needs-human" || j.NextAction.Name != "resolve_blocker" || string(j.Factory["reviews"]) != string(before["reviews"]) {
		t.Fatalf("%+v", j.NextAction)
	}
	// Try again moves nothing itself: the resume rules do, with every gate.
	d = r.run(publish("approver timed out")).Decision
	r.answerFromBrowser("r2", d, "retry", "use the other model")
	j := r.job()
	if j.State != "needs-human" || j.NextAction.Name != "retry_failed_stage" || strings.Contains(j.NextAction.Instruction, "one more") ||
		string(j.Factory["round"]) != "1" || string(j.Factory["reviews"]) != string(before["reviews"]) {
		t.Fatalf("%+v", j.NextAction)
	}
	resumed := r.run(map[string]any{"op": "resume", "decisionID": d.DecisionID})
	if resumed.UserInput[0].Feedback != "use the other model" || r.history(d.DecisionID).Delivery != "picked_up" {
		t.Fatalf("%+v", resumed.UserInput)
	}
	// The job moves on: the old answer is history, not stale, and no longer acted on.
	r.set(map[string]any{"stage": "review", "failed_stage": nil})
	if r.job().NextAction.Name != "review" || r.history(d.DecisionID).Stale {
		t.Fatalf("%+v", r.job().NextAction)
	}

	// The round limit: the choice says it grants one more round.
	r.reported(3, map[string]string{"code": "CHANGES", "security": "PASS"})
	r.set(map[string]any{"stage": "needs-human", "round": 3, "reviews": map[string]any{"code": "CHANGES", "security": "PASS"}})
	d = r.run(publish("retries exhausted after round 3")).Decision
	if d.Choices[0].ID != answerOneMore || !strings.Contains(d.Choices[0].Label, "one more review round") {
		t.Fatalf("%+v", d.Choices)
	}
	// No round beyond the limit without the answer.
	r.refused(r.cas("update", map[string]any{"set": map[string]any{"round": 4}}), "round_limit")
	// Moved on before the answer: superseded.
	r.reported(3, map[string]string{"security": "CHANGES"})
	r.set(map[string]any{"reviews": map[string]any{"code": "CHANGES", "security": "CHANGES"}})
	expect(t, r.reply("r3", d, answerOneMore, ""), "superseded", "changed_subject")
	d = r.run(publish("retries still exhausted after round 3")).Decision
	r.answerFromBrowser("r4", d, answerOneMore, "")
	if !strings.Contains(r.job().NextAction.Instruction, "exactly one more review round") {
		t.Fatalf("%+v", r.job().NextAction)
	}
	// A rework starts a new cycle of rounds.
	write(t, filepath.Join(r.main, "factory/jobs", fjob, "rework-1.md"), "Starts at round: 4\n")
	d = r.run(publish("builder blocked")).Decision
	if d.Choices[0].ID != answerRetry {
		t.Fatalf("%+v", d.Choices)
	}
	r.set(map[string]any{"stage": "review"})
	if out, _, _ := waitFor(context.Background(), r.main, r.storeDir, fjob, d.DecisionID, 0, time.Millisecond); out.Code != "superseded" {
		t.Fatalf("%+v", out)
	}
}

func TestSessionReports(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	report := func(bound bool, incarnation string) contract.ExitCode {
		data, _ := json.Marshal(sessionReport{1, fjob, incarnation, "ses_9", bound})
		var stdout bytes.Buffer
		return Run(context.Background(), []string{"factory", "session", "--root", r.wt, "--state", r.storeDir}, bytes.NewReader(data), &stdout)
	}
	receiver := func() DeliveryView { return r.read().Jobs[0].Delivery }
	if v := receiver(); v.Receiver != "unknown" || v.SessionSeenAt != "" {
		t.Fatalf("%+v", v)
	}
	if report(true, "wrong") != contract.ExitRefused || receiver().Receiver != "unknown" {
		t.Fatal("a report for another incarnation counted")
	}
	before := r.job().Revision
	if report(true, r.job().Incarnation) != contract.ExitRefused {
		t.Fatal("a session bound to nothing counted")
	}
	r.boundTo("ses_9", fjob)
	if report(true, r.job().Incarnation) != contract.ExitOK || r.job().Revision != before {
		t.Fatal("report failed or changed the record")
	}
	if v := receiver(); v.Receiver != "session" || v.SessionSeenAt == "" {
		t.Fatalf("%+v", v)
	}
	if report(false, r.job().Incarnation) != contract.ExitOK || receiver().Receiver != "unknown" {
		t.Fatal("dropped session still counted")
	}
}

// The gate and answers race writers: every reply is a whole decision, and a
// changed subject is never allowed afterwards.
func TestGateRacesTransitions(t *testing.T) {
	r := newFactory(t)
	r.create("build")
	r.approach("PASS", 1)
	inc := r.job().Incarnation
	var wg sync.WaitGroup
	stop := make(chan struct{})
	seen := make(chan gateReply, 4096)
	for n := 0; n < 4; n++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			data, _ := json.Marshal(gateRequest{1, "s", fjob, inc, nil, "write", []string{"src/x"}, "", "", nil})
			for {
				select {
				case <-stop:
					return
				default:
				}
				out, _ := gate(r.wt, r.storeDir, data)
				select {
				case seen <- out:
				default:
					return
				}
			}
		}()
	}
	for n := 0; n < 10; n++ {
		r.set(map[string]any{"round": n + 1})
		r.run(map[string]any{"op": "resume"})
	}
	close(stop)
	wg.Wait()
	close(seen)
	for out := range seen {
		if out.Decision != gateAllow {
			t.Fatalf("%+v", out)
		}
	}
}

// ---- the shared wire contract ----

type wireCase struct {
	Name     string          `json:"name"`
	State    string          `json:"state"`
	Request  map[string]any  `json:"request"`
	Response json.RawMessage `json:"response"`
	Exit     int             `json:"exit"`
}

func wireCases(t *testing.T) []wireCase {
	t.Helper()
	data, err := os.ReadFile("../../test/fixtures/v7/gate-wire.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct{ Cases []wireCase }
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	return doc.Cases
}

// wireRig sets up the engine side a fixture case names.
func wireRig(t *testing.T, state string) (*frig, string) {
	t.Helper()
	r := newFactory(t)
	r.create("spec")
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.approve("r1", "spec_confirmation")
	if state != "spec-confirmed" {
		r.set(map[string]any{"stage": "awaiting-plan"})
		r.approve("r2", "plan_confirmation")
		r.approach("PASS", 1)
	}
	incarnation := r.job().Incarnation
	switch state {
	case "unbound":
		if _, code, _ := unbind(r.main, r.storeDir, fjob, true, strings.NewReader(fjob+"\n"), io.Discard); code != contract.ExitOK {
			t.Fatal("unbind failed")
		}
	case "lost":
		if err := os.RemoveAll(filepath.Join(r.storeDir, "jobs", fjob)); err != nil {
			t.Fatal(err)
		}
	}
	return r, incarnation
}

func TestGateWireFixtures(t *testing.T) {
	cases := wireCases(t)
	for _, want := range []string{gateAllow, gateRefuse, gateUnbound, gateError} {
		if !slices.ContainsFunc(cases, func(c wireCase) bool { return bytes.Contains(c.Response, []byte(`"`+want+`"`)) }) {
			t.Errorf("no %s case", want)
		}
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			r, incarnation := wireRig(t, c.State)
			c.Request["incarnation"] = incarnation
			data, _ := json.Marshal(c.Request)
			var stdout bytes.Buffer
			code := Run(context.Background(), []string{"factory", "gate", "--root", r.wt, "--state", r.storeDir}, bytes.NewReader(data), &stdout)
			var want bytes.Buffer
			if err := json.Compact(&want, c.Response); err != nil {
				t.Fatal(err)
			}
			if int(code) != c.Exit || strings.TrimSpace(stdout.String()) != want.String() {
				t.Fatalf("exit %d %s, want %d %s", code, stdout.String(), c.Exit, want.String())
			}
		})
	}
}

// The plugin's own interceptor, asking a built engine.
func TestPluginAsksBuiltEngine(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil || runtime.GOOS != "linux" {
		t.Skip("needs node and the default Linux state location")
	}
	bin := filepath.Join(t.TempDir(), "nitm")
	if out, err := exec.Command("go", "build", "-o", bin, "../../cmd/nitm").CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	adapter, err := filepath.Abs("../../bin/runtime-v7/opencode-adapter.mjs")
	if err != nil {
		t.Fatal(err)
	}
	r := newFactory(t)
	config := t.TempDir()
	// The plugin passes no flags, so the engine uses its default state.
	t.Setenv("XDG_CONFIG_HOME", config)
	r.storeDir, err = factoryStateDir(gitRepo{Checkout: r.main, Main: r.main, Common: filepath.Join(r.main, ".git")}, "")
	if err != nil {
		t.Fatal(err)
	}
	r.create("spec")
	r.boundTo("ses_1", fjob)
	r.set(map[string]any{"stage": "awaiting-spec"})
	r.approve("r1", "spec_confirmation")
	script := filepath.Join(t.TempDir(), "ask.mjs")
	write(t, script, `
`+boundSession(adapter)+`const interceptor = createInterceptor({ sessions, directory, engine: async () => ({ file: engine }), timeoutMs: 5000 })
try {
  await interceptor.before({ tool: "write", sessionID: "ses_1", input: { path: process.env.TARGET } })
  console.log("allowed")
} catch (error) {
  console.log(error.message)
}
`)
	ask := func(target, want string) {
		t.Helper()
		cmd := exec.Command(node, script, bin, r.wt, fjob, r.job().Incarnation)
		cmd.Env = append(os.Environ(), "TARGET="+target)
		out, err := cmd.CombinedOutput()
		if err != nil || strings.TrimSpace(string(out)) != want {
			t.Fatalf("%s: %v %s", target, err, out)
		}
	}
	ask("docs/f/plan.md", "allowed")
	ask("src/main.go", "nitm: "+nextPlan+" The engine read docs/f/plan.md in the main checkout.")
	if _, code, _ := unbind(r.main, "", fjob, true, strings.NewReader(fjob+"\n"), io.Discard); code != contract.ExitOK {
		t.Fatal("unbind failed")
	}
	ask("src/main.go", "allowed")
}

// boundSession is the plugin's own session code with one stored receipt.
func boundSession(adapter string) string {
	return `import { createInterceptor, createSessions } from ` + strconvQuote("file://"+adapter) + `
const [engine, directory, job, incarnation] = process.argv.slice(2)
const sessions = createSessions({
  session: { get: async () => ({ location: { directory } }) },
  storage: { get: async () => ({ job, incarnation, last: 0 }), scan: async () => ({ entries: [] }) },
})
`
}

func strconvQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
