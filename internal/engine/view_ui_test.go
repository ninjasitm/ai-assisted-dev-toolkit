package engine

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// planned takes a new job to stage build with its Spec and Plan confirmed.
func (r *frig) planned() {
	r.t.Helper()
	r.create("awaiting-spec")
	r.publish("spec_confirmation")
	r.approve("p1", "spec_confirmation")
	r.set(map[string]any{"stage": "awaiting-plan"})
	r.publish("plan_confirmation")
	r.approve("p2", "plan_confirmation")
}

func (r *frig) jobView() map[string]any {
	r.t.Helper()
	return objects(jsonOf(r.t, r.read())["jobs"])[0]
}

func next(job map[string]any) any { return job["nextAction"].(map[string]any)["name"] }

func TestViewApproachReviewIsNext(t *testing.T) {
	r := newFactory(t)
	r.planned()
	if got := next(r.jobView()); got != "review_approach" {
		t.Fatal(got)
	}
	r.approach("PASS", 1)
	if got := next(r.jobView()); got != "build" {
		t.Fatal(got)
	}
	// A newer review takes the pass away.
	write(t, filepath.Join(r.main, "factory/jobs", fjob, "round-1/approach-fit-2.md"), "VERDICT: CHANGES\n")
	job := r.jobView()
	if next(job) != "review_approach" || job["stage"] != "build" {
		t.Fatal(job)
	}
	// An unconfirmed Plan comes first.
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan v2\n")
	if got := next(r.jobView()); got != "build" {
		t.Fatal(got)
	}
}

func TestViewIssueURLAndMerged(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	for given, want := range map[string]any{"https://tracker.example/browse/AB-1": "https://tracker.example/browse/AB-1",
		"http://tracker.example/1": nil, "https://u:p@tracker.example/1": nil, "javascript:alert(1)": nil} {
		// No transition sets issue_url; an adopted record can hold it.
		f, err := openReader(r.main, r.storeDir)
		if err != nil {
			t.Fatal(err)
		}
		j := r.job()
		j.Factory["issue_url"] = quoted(given)
		if got := jsonOf(t, f.view(j))["issueURL"]; got != want {
			t.Fatal(given, got)
		}
	}
	if r.jobView()["merged"] != false {
		t.Fatal("not merged")
	}
	r.set(map[string]any{"merge": map[string]any{"mode": "local", "commit": "abc"}})
	if r.jobView()["merged"] != true {
		t.Fatal("merged")
	}
}

func TestViewTrackerReferences(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	for _, key := range []string{"PROJ-123", "#123", "owner/repo#123", "group/sub/project#123"} {
		r.set(map[string]any{"issue_key": key, "issue_url": "https://tracker.example/issue/123"})
		if got := r.jobView(); got["issueKey"] != key || got["issueURL"] != "https://tracker.example/issue/123" {
			t.Fatalf("%s: %+v", key, got)
		}
	}
	r.set(map[string]any{"issue_key": "not recognized", "issue_url": "https://tracker.example/issue/123"})
	if got := r.jobView(); got["issueKey"] != nil || got["issueURL"] != "https://tracker.example/issue/123" {
		t.Fatalf("URL lost without recognized key: %+v", got)
	}
}

func TestViewReviewArtifactsAndOverflow(t *testing.T) {
	r := newFactory(t)
	r.create("spec")
	folder := filepath.Join(r.main, "factory/jobs", fjob)
	write(t, filepath.Join(folder, "round-1/review-code.md"), "VERDICT: CHANGES\nfix it\n")
	write(t, filepath.Join(folder, "round-2/review-code.md"), "VERDICT: PASS\r\n")
	write(t, filepath.Join(folder, "round-2/review-ux.md"), "Looks fine. VERDICT: PASS\n")
	found := map[string]string{}
	for _, a := range objects(r.jobView()["artifacts"]) {
		if a["lens"] != nil {
			found[fmt.Sprint(a["round"], "/", a["lens"])] = fmt.Sprint(a["verdict"])
		}
	}
	if len(found) != 3 || found["1/code"] != "CHANGES" || found["2/code"] != "PASS" || found["2/ux"] != "<nil>" {
		t.Fatal(found)
	}
	if r.jobView()["artifactsOmitted"] != nil {
		t.Fatal("nothing is left out")
	}
	for i := range 300 {
		write(t, filepath.Join(folder, fmt.Sprintf("spec-%03d.md", i)), "x\n")
	}
	job := r.jobView()
	listed, omitted := len(objects(job["artifacts"])), job["artifactsOmitted"]
	// The four documents of the feature, three reports and 300 records.
	if listed != 256 || omitted != float64(307-256) {
		t.Fatal(listed, omitted)
	}
}

func TestViewHistoryPickup(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	q := r.question("q1", nil)
	r.answerFromBrowser("r1", q, "a", "")
	d := r.publish("spec_confirmation")
	r.answerFromBrowser("r2", d, "approve", "")
	entry := func(id string) map[string]any {
		t.Helper()
		for _, h := range objects(r.jobView()["history"]) {
			if h["decisionID"] == id {
				return h
			}
		}
		t.Fatal(id)
		return nil
	}
	h := entry(d.DecisionID)
	if h["requiresPickup"] != true || fmt.Sprint(h["selectedLabels"]) != "[Approve]" {
		t.Fatal(h)
	}
	r.run(map[string]any{"op": "resume"})
	if h := entry(d.DecisionID); h["requiresPickup"] != false {
		t.Fatal(h)
	}
	// Leaving a job stopped asks nothing of the agent.
	r.set(map[string]any{"stage": "needs-human"})
	stuck := r.publishReq(map[string]any{"kind": "stuck", "prompt": "why"}).Decision
	r.answerFromBrowser("r3", stuck, "leave", "")
	if h := entry(stuck.DecisionID); h["requiresPickup"] != false || h["delivery"] != "saved" || fmt.Sprint(h["selectedLabels"]) != "[Leave it stopped]" {
		t.Fatal(h)
	}
}

func TestViewWorkDecisionsAndProjectName(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	r.publish("approval")
	p := objects(r.jobView()["pending"])[0]
	if p["changeSummary"] != summaryText || p["reviewedSha"] != head {
		t.Fatal(p)
	}
	if got := jsonOf(t, r.read())["projectName"]; got != "repo" {
		t.Fatal(got)
	}
	// The same from a linked worktree.
	v, err := ReadFactory(r.wt, r.storeDir)
	if err != nil || v.ProjectName != "repo" {
		t.Fatal(v.ProjectName, err)
	}
	for _, root := range []string{r.main, r.wt, filepath.Join(r.main, "docs")} {
		main, common, err := FactoryRoots(root)
		if err != nil || main != r.main || common != filepath.Join(r.main, ".git") {
			t.Fatal(root, main, common, err)
		}
	}
	if _, _, err := FactoryRoots(os.TempDir()); err == nil {
		t.Fatal("not a repository")
	}
}

// Approve in the app authorizes the merge step for that exact work, no more.
func TestViewAppApprovalAuthorizesOnlyTheMerge(t *testing.T) {
	for _, mode := range []string{"local", "push-mr"} {
		t.Run(mode, func(t *testing.T) {
			r := newFactory(t)
			r.ahead()
			head := r.complete()
			before := git(t, r.main, "rev-parse", "HEAD")
			r.settings("| DEFAULT_BRANCH | main |", "| MERGE_MODE | "+mode+" |", previewSetting()[2])
			d := r.publish("approval")
			refused(t, r.gate("merge", "main", head), "")
			r.answerFromBrowser("r1", d, "approve", "")
			if mode == "local" {
				allow(t, r.gate("merge", "main", head))
			} else {
				refused(t, r.gate("merge", "main", head), "on the forge")
			}
			refused(t, r.gate("merge", "other", head), "")
			refused(t, r.gate("merge", "main", before), "")
			refused(t, r.gate("push"), nextPublish)
			refused(t, r.gate("pr"), nextPublish)
			refused(t, r.gate("deploy", "make up", head), "")
			refused(t, r.gate("deploy", "vercel deploy --prod", head), "")
			if h := r.history(d.DecisionID); h.Channel != "local-browser" || h.PickedUpAt != "" {
				t.Fatalf("%+v", h)
			}
			// Recording the answer does nothing by itself.
			if git(t, r.main, "rev-parse", "HEAD") != before {
				t.Fatal("moved")
			}
		})
	}
}
