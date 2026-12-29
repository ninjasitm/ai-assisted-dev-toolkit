package engine

// The issue link, linked images, and delivery decided by the claim alone.

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func TestIssueURLIsRecordedForDisplay(t *testing.T) {
	r := newFactory(t)
	rec := record("spec")
	rec["issue_url"] = "https://tracker.example/browse/AB-1"
	r.run(map[string]any{"op": "create", "record": rec})
	if got := r.jobView()["issueURL"]; got != "https://tracker.example/browse/AB-1" {
		t.Fatal(got)
	}
	r.set(map[string]any{"issue_url": "https://tracker.example/i?id=2"})
	gate := r.gate("build")
	for name, bad := range map[string]any{"http": "http://tracker.example/1", "script": "javascript:alert(1)",
		"credentials": "https://u:p@tracker.example/1", "empty user": "https://@tracker.example/1", "no host": "https:///1",
		"long": "https://tracker.example/" + strings.Repeat("a", 2048), "number": 7, "newline": "https://tracker.example/\n1"} {
		r.refused(r.cas("update", map[string]any{"set": map[string]any{"issue_url": bad}}), "invalid_record")
		if got := r.jobView()["issueURL"]; got != "https://tracker.example/i?id=2" {
			t.Fatal(name, got)
		}
	}
	r.set(map[string]any{"issue_url": nil})
	if got := r.jobView()["issueURL"]; got != nil {
		t.Fatal(got)
	}
	if after := r.gate("build"); after != gate {
		t.Fatal(gate, after)
	}
}

func TestArtifactsListLinkedImages(t *testing.T) {
	r := newFactory(t)
	for name, content := range map[string]string{
		"docs/f/spec.md": "![s](s.png) ![gone](gone.png) ![secret](../../.env) ![out](../../../x.png)\n",
		"design/a.html":  `<img src="m.jpg"><img src="https://x/y.png">`,
		"docs/f/s.png":   "s", "design/m.jpg": "m", ".env": "KEY=1", "docs/f/q.png": "q",
		"factory/jobs/" + fjob + "/round-1/review-ux.md": "VERDICT: PASS\n![q](../../../../docs/f/q.png)\n",
	} {
		write(t, filepath.Join(r.main, name), content)
	}
	rec := record("awaiting-spec")
	rec["mockup_files"] = map[string]any{"spec": []string{"design/a.html"}}
	r.run(map[string]any{"op": "create", "record": rec})
	images := func() map[string]string {
		t.Helper()
		out := map[string]string{}
		for _, a := range objects(r.jobView()["artifacts"]) {
			if a["kind"] == "image" {
				data, err := ReadFactoryArtifact(r.main, r.storeDir, fjob, fmt.Sprint(a["id"]))
				if err != nil {
					t.Fatal(a["name"], err)
				}
				out[fmt.Sprint(a["name"])] = string(data)
			}
		}
		return out
	}
	want := "map[design/m.jpg:m docs/f/q.png:q docs/f/s.png:s]"
	if got := fmt.Sprint(images()); got != want {
		t.Fatal(got)
	}
	// Images come last, so they never push a document out of the limit.
	for i := range 300 {
		write(t, filepath.Join(r.main, "factory/jobs", fjob, fmt.Sprintf("spec-%03d.md", i)), "x\n")
	}
	job := r.jobView()
	// Four documents, one report, 300 records and three images.
	if n := len(objects(job["artifacts"])); n != 256 || job["artifactsOmitted"] != float64(308-256) {
		t.Fatal(n, job["artifactsOmitted"])
	}
}

// A session that is gone keeps the ownership; the answer is not lost.
func TestResumeFindsAnAnswerAnotherSessionOwns(t *testing.T) {
	r := newFactory(t)
	r.create("awaiting-spec")
	first := r.publish("spec_confirmation")
	r.own(first, "ses_gone")
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec v2\n")
	second := r.publish("spec_confirmation")
	if got := r.own(second, "ses_new"); got != "owned" {
		t.Fatal(got)
	}
	r.answerFromBrowser("r1", second, "approve", "")
	if got := r.claim("ses_new"); got["status"] != "none" {
		t.Fatal(got)
	}
	out := r.run(map[string]any{"op": "resume"})
	data, _ := json.Marshal(out.UserInput)
	if len(out.UserInput) != 1 || out.UserInput[0].DecisionID != second.DecisionID {
		t.Fatal(string(data))
	}
	if h := r.history(second.DecisionID); h.PickedUpAt == "" {
		t.Fatal("not picked up")
	}
}
