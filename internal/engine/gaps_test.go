package engine

// The fourth review's gaps.

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/contract"
)

func TestReview4MergeNeedsATestResult(t *testing.T) {
	r := newFactory(t)
	head := r.complete()
	r.settings("| DEFAULT_BRANCH | main |", localSettings)
	// The same file and content, now recorded as a plain artifact.
	e := contract.NewEvidenceRef(contract.EvidenceArtifact, "report.txt", contract.Digest([]byte("ok\n")), head)
	r.run(r.cas("evidence", map[string]any{"evidence": []any{e}}))
	refused(t, r.gate("complete"), "current commit")
	r.refused(map[string]any{"op": "publish", "incarnation": r.job().Incarnation,
		"decision": map[string]any{"kind": "approval", "prompt": summaryText}}, "unmet_prerequisite")
	refused(t, r.gate("merge", "main", head), nextVerified)
	refused(t, r.gate("publish"), nextVerified)
}

func TestReview4MergeTreeIsTheCleanMerge(t *testing.T) {
	r := newFactory(t)
	_, merge := r.previewed()
	allow(t, r.gate("deploy", "make up", merge))
	write(t, filepath.Join(r.main, "extra.txt"), "not reviewed\n")
	git(t, r.main, "add", "extra.txt")
	git(t, r.main, "commit", "-q", "--amend", "--no-edit")
	amended := git(t, r.main, "rev-parse", "HEAD")
	r.set(map[string]any{"previewCommit": amended})
	refused(t, r.gate("deploy", "make up", amended), "not the clean merge")
}

// A conflict resolved by hand matches no clean merge.
func TestReview4ConflictResolutionIsNotDeployed(t *testing.T) {
	r := newFactory(t)
	r.ahead()
	head := r.complete()
	r.settings(previewSetting()...)
	r.approverOK()
	write(t, filepath.Join(r.main, "work.txt"), "other\n")
	git(t, r.main, "add", "work.txt")
	git(t, r.main, "commit", "-qm", "conflicting")
	gitFails(t, r.main, "merge", "-q", "--no-ff", head)
	write(t, filepath.Join(r.main, "work.txt"), "resolved by hand\n")
	git(t, r.main, "add", "work.txt")
	git(t, r.main, "commit", "-qm", "preview")
	merge := git(t, r.main, "rev-parse", "HEAD")
	r.set(map[string]any{"stage": "needs-human", "substate": "preview", "previewStep": "deploy",
		"previewJobSha": head, "previewCommit": merge})
	refused(t, r.gate("deploy", "make up", merge), "conflict")
}

func TestReview4StoppedJobImplementsNothing(t *testing.T) {
	r := newFactory(t)
	r.complete()
	allow(t, r.gate("build"))
	allow(t, r.writes("src/main.go"))
	records := []string{"factory/jobs/" + fjob + "/build.md", "docs/f/qa.md", "docs/f/plan.md", "docs/roadmap.json"}
	stopped := func() {
		t.Helper()
		refused(t, r.gate("build"), nextStopped)
		refused(t, r.writes("src/main.go"), nextStopped)
		allow(t, r.writes(records...))
		allow(t, r.gate("transition"))
	}
	r.set(map[string]any{"stage": "needs-human", "failed_stage": "build"})
	stopped()
	d := r.publishReq(map[string]any{"kind": "stuck", "prompt": "timed out"}).Decision
	r.answerFromBrowser("r1", d, "leave", "")
	stopped()
	again := r.publishReq(map[string]any{"kind": "stuck", "prompt": "timed out"}).Decision
	r.answerFromBrowser("r2", again, "retry", "")
	stopped() // until it has left the stopped stage
	r.set(map[string]any{"stage": "build", "failed_stage": nil})
	allow(t, r.gate("build"))
	allow(t, r.writes("src/main.go"))
}

func TestReview4DeployFromSubdirectory(t *testing.T) {
	r := newFactory(t)
	_, merge := r.previewed()
	allow(t, r.gateIn(r.main, "deploy", nil, "make up", merge))
	refused(t, r.gateIn(filepath.Join(r.main, "docs"), "deploy", nil, "make up", merge), "root of the main checkout")
}

func TestReview4UntrackedFilesStopADeploy(t *testing.T) {
	r := newFactory(t)
	write(t, filepath.Join(r.main, ".git/info/exclude"), "factory/README.md\n.worktrees/\n*.log\n")
	_, merge := r.previewed()
	for _, own := range []string{"factory/jobs/" + fjob + "/preview-1.log.txt", "factory/jobs/" + fjob + "/main-copies/a",
		"factory/archive/old/job.json", ".nitm/factory-ui.json", "ignored.log"} {
		write(t, filepath.Join(r.main, own), "x\n")
	}
	allow(t, r.gate("deploy", "make up", merge))
	write(t, filepath.Join(r.main, "Makefile"), "up:\n\t@id\n")
	write(t, filepath.Join(r.main, "factory/new dir/x.sh"), "id\n")
	got := r.gate("deploy", "make up", merge)
	refused(t, got, "Makefile")
	// A name with a space is not repeated to the agent, but it says where to find it.
	if strings.Contains(got.Next, "new dir") || !strings.Contains(got.Next, "and 1 more (see `git status -uall`)") {
		t.Fatal(got.Next)
	}
	// Restoring builds the same directory.
	git(t, r.main, "config", "status.showUntrackedFiles", "no")
	refused(t, r.gate("deploy", "make up", merge), "Makefile")
	// A long list still fits the reply.
	for i := range 200 {
		write(t, filepath.Join(r.main, "many", strings.Repeat("n", 60)+string(rune('a'+i%26))+strings.Repeat("x", i/26)), "x")
	}
	refused(t, r.gate("deploy", "make up", merge), "more")
}
