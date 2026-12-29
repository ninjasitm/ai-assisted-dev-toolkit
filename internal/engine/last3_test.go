package engine

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func TestMockupImagesAreBound(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec\n")
	// Backticks are not code in HTML, and attributes are escaped.
	write(t, filepath.Join(r.main, "design/a.html"), "<p>`<img src=\"m&amp;n.png\">`</p><img src=\"https://x/y.png\">")
	write(t, filepath.Join(r.main, "design/m&n.png"), "one")
	rec := record("awaiting-spec")
	rec["mockup_files"] = map[string]any{"spec": []string{"design/a.html"}}
	r.run(map[string]any{"op": "create", "record": rec})
	d := r.publish("spec_confirmation")
	if got := fmt.Sprint(r.pendingOf("spec_confirmation")["inputs"]); !strings.Contains(got, "design/a.html") || !strings.Contains(got, "design/m&n.png") {
		t.Fatal(got)
	}
	expect(t, r.reply("r1", d, "approve", ""), "recorded", "")
	// The same image then voids an approval that was given.
	write(t, filepath.Join(r.main, "docs/f/plan.md"), "plan\n")
	r.set(map[string]any{"stage": "awaiting-plan"})
	r.approve("r2", "plan_confirmation")
	r.approach("PASS", 1)
	for name, content := range map[string]string{"docs/f/spec.md": "spec\n", "docs/f/plan.md": "plan\n",
		"design/a.html": "<p>`<img src=\"m&amp;n.png\">`</p><img src=\"https://x/y.png\">", "design/m&n.png": "one"} {
		write(t, filepath.Join(r.wt, name), content)
	}
	r.set(map[string]any{"stage": "build", "worktree_path": r.wt, "branch": "factory/" + fjob})
	r.ahead()
	head := git(t, r.wt, "rev-parse", "HEAD")
	write(t, filepath.Join(r.wt, "report.txt"), "ok\n")
	ev := contract.NewEvidenceRef(contract.EvidenceTest, "report.txt", contract.Digest([]byte("ok\n")), head)
	r.reviewFiles("code", "security")
	r.set(map[string]any{"stage": "awaiting-human", "reviewedSha": head, "round": 1,
		"lenses": []string{"code", "security"}, "reviews": map[string]any{"code": "PASS", "security": "PASS"}})
	r.run(r.cas("completion", map[string]any{"evidence": []any{ev}, "documentation": documented()}))
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	r.approve("r3", "approval")
	allow(t, r.gate("merge", "main", head))
	write(t, filepath.Join(r.wt, "design/m&n.png"), "two")
	if got := r.gate("merge", "main", head); got.Decision == "allow" {
		t.Fatal("a changed mockup image kept the approval")
	}
}

func TestMockupImagesFollowTheAttachmentRules(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, "docs/f/spec.md"), "spec\n")
	write(t, filepath.Join(r.main, "design/a.html"), `<img src="gone.png">`)
	rec := record("awaiting-spec")
	rec["mockup_files"] = map[string]any{"spec": []string{"design/a.html"}}
	r.run(map[string]any{"op": "create", "record": rec})
	r.refused(r.cas("publish", map[string]any{"decision": map[string]any{"kind": "spec_confirmation"}}), "missing_attachment")
}

func TestCreateArchivesOldClosedJobs(t *testing.T) {
	r := newFactory(t)
	r.jobNamed("002-old", "merged")
	r.jobNamed("003-open", "build")
	cleanupNow = func() time.Time { return time.Now().Add(8 * 24 * time.Hour) }
	t.Cleanup(func() { cleanupNow = time.Now })
	// Not complete, so it owes no acceptance.
	out := r.run(map[string]any{"op": "create", "job": "004-new", "record": record("spec")})
	if out.Job.ID != "004-new" || out.Stage != "spec" || out.Mirror != "factory/jobs/004-new/job.json" {
		t.Fatalf("%+v", out)
	}
	for id, place := range map[string]string{"002-old": "archive", "003-open": "jobs", "004-new": "jobs"} {
		if _, err := os.Stat(filepath.Join(r.main, "factory", place, id, "job.json")); err != nil {
			t.Fatal(id, err)
		}
	}
}
